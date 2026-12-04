import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import fs from "node:fs";
import fsp from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { z } from "zod";
import {
  IS_WIN,
  SUMMARY_MAX,
  asText,
  dirKey,
  gitStatus,
  isEntrypoint,
  makeErrorResult,
  nonEmpty,
  optionalNonEmpty,
  readLogTail,
  resolveFromPath,
  spawnLogged,
  timeoutSchema,
} from "./shared.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const TASK_FILE = ".dsh-task.md";
const LOG_FILE = ".dsh-worker.log";
const PATCH_FILE = ".dsh-model-patch.yml";
const INTERNAL_FILES = new Set([TASK_FILE, LOG_FILE, PATCH_FILE]);
const DSH_PROFILE = process.env.DSH_PROFILE || "headless";
const lastSessions = new Map();

export function resolveDshInvocation() {
  if (process.env.DSH_BIN) {
    const envBin = process.env.DSH_BIN;
    return /\.(?:mjs|cjs|js)$/i.test(envBin)
      ? { bin: process.execPath, prefixArgs: [envBin], display: envBin }
      : { bin: envBin, prefixArgs: [], display: envBin };
  }

  const home = os.homedir();
  const relJs = path.join("node_modules", "@deepseek-ai", "dsh", "lib", "bin.js");
  const dshCmd = IS_WIN ? resolveFromPath(["dsh.cmd"]) : null;
  const jsCandidates = [
    path.resolve(__dirname, "..", relJs),
    path.join(home, ".gemini", "antigravity", "mcp-servers", "dsh-worker", relJs),
    ...(dshCmd ? [path.join(path.dirname(dshCmd), relJs)] : []),
    ...(IS_WIN
      ? [
          ...(process.env.APPDATA ? [path.join(process.env.APPDATA, "npm", relJs)] : []),
          path.join(path.dirname(process.execPath), relJs),
        ]
      : [
          path.resolve(path.dirname(process.execPath), "..", "lib", relJs),
          path.join("/usr/local/lib", relJs),
          path.join(home, ".npm-global", "lib", relJs),
        ]),
  ];

  for (const jsPath of jsCandidates) {
    if (fs.existsSync(jsPath)) return { bin: process.execPath, prefixArgs: [jsPath], display: jsPath };
  }

  if (!IS_WIN) {
    const binPath = resolveFromPath(["dsh"]);
    if (binPath) return { bin: binPath, prefixArgs: [], display: binPath };
  }
  return null;
}

export function parseDshOutput(stdout, stderr = "") {
  let sessionId = null;
  let finalText = null;
  const texts = [];
  const errors = [];

  for (const line of stdout.split(/\r?\n/)) {
    if (!line.startsWith("{")) continue;
    try {
      const obj = JSON.parse(line);
      if (typeof obj.sessionId === "string" && obj.sessionId) sessionId = obj.sessionId;
      if (obj.type === "final") {
        if (typeof obj.text === "string" && obj.text.trim()) finalText = obj.text;
        if (obj.reason?.kind === "error" && obj.reason?.error?.message) errors.push(obj.reason.error.message);
      } else if (obj.type === "text" && typeof obj.text === "string" && obj.text.trim()) {
        texts.push(obj.text);
      } else if (obj.type === "error" && typeof obj.message === "string") {
        errors.push(obj.message);
      }
    } catch {}
  }

  const raw = finalText || (texts.length ? texts.join("\n") : errors.length ? errors.join("\n") : `${stdout}\n${stderr}`.trim());
  return { sessionId, summary: raw.slice(-SUMMARY_MAX) };
}

export function buildModelPatchYaml(modelSpec) {
  const idx = modelSpec.indexOf("/");
  const hasProvider = idx > 0 && idx < modelSpec.length - 1;
  const cfgLines = hasProvider
    ? [`    provider: ${JSON.stringify(modelSpec.slice(0, idx))}`, `    model: ${JSON.stringify(modelSpec.slice(idx + 1))}`]
    : [`    model: ${JSON.stringify(modelSpec.replace(/^\/+|\/+$/g, ""))}`];
  return ['- id: agent-default-model', '  name: "@deepseek-ai/dsh-agent-default-model"', "  config:", ...cfgLines, ""].join("\n");
}

async function runDsh({ workdir, taskContent, prompt, model, sessionId, isRework, timeoutSec }) {
  const dir = path.resolve(workdir);
  const logPath = path.join(dir, LOG_FILE);
  if (!(await fsp.stat(dir).catch(() => null))?.isDirectory()) {
    return makeErrorResult(logPath, `Invalid workdir (missing or not a directory): ${dir}`);
  }

  const inv = resolveDshInvocation();
  if (!inv) {
    return makeErrorResult(
      logPath,
      'DSH CLI (@deepseek-ai/dsh) not found. Install with "npm install -g @deepseek-ai/dsh" (Node >= 24.9) or set DSH_BIN, or fall back to opencode_dispatch.',
    );
  }

  let resumeId = sessionId;
  if (isRework && !resumeId) {
    resumeId = lastSessions.get(dirKey(dir)) ?? parseDshOutput(await fsp.readFile(logPath, "utf8").catch(() => "")).sessionId;
    if (!resumeId) {
      return makeErrorResult(logPath, `No previous DSH session found for ${dir}. Run dsh_dispatch first or pass session_id.`);
    }
  }

  const taskFile = path.join(dir, TASK_FILE);
  const patchFile = path.join(dir, PATCH_FILE);
  const cliArgs = ["--profile", DSH_PROFILE];
  if (model) cliArgs.push("--patch", patchFile);
  cliArgs.push("--json", "--permission-mode", "workspace-write", "--approval-policy", "never");
  if (resumeId) cliArgs.push("--session-id", resumeId);
  cliArgs.push(prompt);

  let run;
  try {
    await fsp.writeFile(taskFile, taskContent, "utf8");
    if (model) await fsp.writeFile(patchFile, buildModelPatchYaml(model), "utf8");
    run = await spawnLogged({
      bin: inv.bin,
      args: [...inv.prefixArgs, ...cliArgs],
      cwd: dir,
      logPath,
      header: `# ${new Date().toISOString()} dsh (${inv.display}) ${cliArgs.slice(0, -1).join(" ")}`,
      timeoutSec,
    });
  } finally {
    await fsp.rm(taskFile, { force: true });
    await fsp.rm(patchFile, { force: true });
  }

  const { sessionId: sid, summary } = parseDshOutput(run.stdout, run.stderr);
  const effectiveSid = sid || resumeId || null;
  if (effectiveSid) lastSessions.set(dirKey(dir), effectiveSid);

  return {
    status: run.timedOut ? "timeout" : run.exitCode === 0 && !run.spawnError ? "success" : "error",
    exit_code: run.exitCode,
    session_id: effectiveSid,
    changed_files: await gitStatus(dir, INTERNAL_FILES),
    summary: run.spawnError
      ? `Failed to start dsh (${inv.display}): ${run.spawnError.message}`
      : run.timedOut && !summary
        ? `Timed out after ${timeoutSec}s. Check ${logPath} for details.`
        : summary,
    log_path: logPath,
  };
}

const server = new McpServer({ name: "dsh-worker", version: "1.0.0" });

server.tool(
  "dsh_dispatch",
  "Delegate a coding task to the local DeepSeek Harness (DSH) CLI worker via .dsh-task.md in workdir.",
  {
    workdir: nonEmpty("Absolute path of the project directory"),
    instructions: nonEmpty("Full task instructions (target, spec, constraints, done criteria)"),
    model: optionalNonEmpty("Optional model override in provider/model or model format"),
    timeout_sec: timeoutSchema,
  },
  async ({ workdir, instructions, model, timeout_sec }) =>
    asText(
      await runDsh({
        workdir,
        taskContent: instructions,
        prompt: `Read ${TASK_FILE} in the current working directory and execute all instructions strictly. Do not leave ${TASK_FILE} modified.`,
        model,
        isRework: false,
        timeoutSec: timeout_sec,
      }),
    ),
);

server.tool(
  "dsh_rework",
  "Send rework feedback to the DSH worker, resuming session_id if given or the last session for workdir.",
  {
    workdir: nonEmpty("Absolute path of the project directory"),
    feedback: nonEmpty("Review feedback or test failures to fix"),
    session_id: optionalNonEmpty("Session ID returned by dsh_dispatch"),
    model: optionalNonEmpty("Optional model override in provider/model or model format"),
    timeout_sec: timeoutSchema,
  },
  async ({ workdir, feedback, session_id, model, timeout_sec }) =>
    asText(
      await runDsh({
        workdir,
        taskContent: feedback,
        prompt: `Read ${TASK_FILE} in the current working directory and apply all rework feedback strictly. Do not leave ${TASK_FILE} modified.`,
        model,
        sessionId: session_id,
        isRework: true,
        timeoutSec: timeout_sec,
      }),
    ),
);

server.tool(
  "dsh_read_log",
  "Return the last lines of workdir/.dsh-worker.log.",
  {
    workdir: nonEmpty("Absolute path of the project directory"),
    tail_lines: z.number().int().positive().max(5000).default(100).describe("Number of lines (default 100)"),
  },
  async ({ workdir, tail_lines }) => readLogTail(workdir, LOG_FILE, tail_lines),
);

if (isEntrypoint(import.meta.url)) {
  await server.connect(new StdioServerTransport());
}
