import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import fsp from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { z } from "zod";
import {
  IS_WIN,
  SUMMARY_MAX,
  asText,
  buildWorkerResult,
  dirKey,
  isEntrypoint,
  isRegularFile,
  makeErrorResult,
  makeTaskId,
  nonEmpty,
  optionalNonEmpty,
  readLogTail,
  releaseWorkdir,
  resolveFromPath,
  spawnLogged,
  timeoutSchema,
  tryAcquireWorkdir,
} from "./shared.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const LOG_FILE = ".dsh-worker.log";
const DSH_PROFILE = process.env.DSH_PROFILE || "headless";
const lastSessions = new Map();

const permissionModeSchema = z
  .enum(["read-only", "workspace-write", "danger-full-access"])
  .default("workspace-write")
  .describe("DSH permission preset (default 'workspace-write'; use 'read-only' for inspection tasks)");
const approvalPolicySchema = z
  .enum(["never", "ask"])
  .default("never")
  .describe("DSH approval policy (default 'never' for non-interactive runs)");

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
    if (isRegularFile(jsPath)) return { bin: process.execPath, prefixArgs: [jsPath], display: jsPath };
  }

  const binPath = resolveFromPath(IS_WIN ? ["dsh.exe", "dsh.cmd", "dsh.bat"] : ["dsh"]);
  if (binPath) return { bin: binPath, prefixArgs: [], display: binPath };
  return null;
}

export function parseDshOutput(stdout, stderr = "") {
  let sessionId = null;
  let finalText = null;
  let hasError = false;
  const texts = [];
  const errors = [];

  for (const line of stdout.split(/\r?\n/)) {
    if (!line.startsWith("{")) continue;
    try {
      const obj = JSON.parse(line);
      if (typeof obj.sessionId === "string" && obj.sessionId) sessionId = obj.sessionId;
      if (obj.type === "final") {
        if (typeof obj.text === "string" && obj.text.trim()) finalText = obj.text;
        if (obj.reason?.kind === "error") {
          hasError = true;
          const msg = obj.reason?.error?.message || obj.reason?.error?.code || "DSH turn ended with error";
          errors.push(String(msg));
        }
      } else if (obj.type === "text" && typeof obj.text === "string" && obj.text.trim()) {
        texts.push(obj.text);
      } else if (obj.type === "error") {
        hasError = true;
        errors.push(typeof obj.message === "string" ? obj.message : JSON.stringify(obj.error ?? obj));
      }
    } catch {}
  }

  const raw = finalText || (texts.length ? texts.join("\n") : errors.length ? errors.join("\n") : `${stdout}\n${stderr}`.trim());
  return { sessionId, summary: raw.slice(-SUMMARY_MAX), hasError, errorMessages: errors };
}

export function buildModelPatchYaml(modelSpec) {
  const idx = modelSpec.indexOf("/");
  const hasProvider = idx > 0 && idx < modelSpec.length - 1;
  const cfgLines = hasProvider
    ? [`    provider: ${JSON.stringify(modelSpec.slice(0, idx))}`, `    model: ${JSON.stringify(modelSpec.slice(idx + 1))}`]
    : [`    model: ${JSON.stringify(modelSpec.replace(/^\/+|\/+$/g, ""))}`];
  return ['- id: agent-default-model', '  name: "@deepseek-ai/dsh-agent-default-model"', "  config:", ...cfgLines, ""].join("\n");
}

async function runDsh({
  workdir,
  taskContent,
  promptTemplate,
  model,
  sessionId,
  isRework,
  permissionMode,
  approvalPolicy,
  timeoutSec,
  extra,
}) {
  const dir = path.resolve(workdir);
  const logPath = path.join(dir, LOG_FILE);
  if (!(await fsp.stat(dir).catch(() => null))?.isDirectory()) {
    return makeErrorResult(logPath, `Invalid workdir (missing or not a directory): ${dir}`, "not_found");
  }

  const inv = resolveDshInvocation();
  if (!inv) {
    return makeErrorResult(
      logPath,
      'DSH CLI (@deepseek-ai/dsh) not found. Install with "npm install -g @deepseek-ai/dsh" (Node >= 24.9) or set DSH_BIN, or fall back to opencode_dispatch.',
      "not_found",
    );
  }

  if (!tryAcquireWorkdir(dir)) {
    return makeErrorResult(
      logPath,
      `Another worker task is already running in ${dir}. Wait for it to finish or use a separate git worktree.`,
      "busy",
    );
  }

  const taskId = makeTaskId();
  const taskName = `.dsh-task-${taskId}.md`;
  const patchName = `.dsh-model-patch-${taskId}.yml`;
  const taskFile = path.join(dir, taskName);
  const patchFile = path.join(dir, patchName);

  try {
    let resumeId = sessionId;
    if (isRework && !resumeId) {
      resumeId = lastSessions.get(dirKey(dir)) ?? parseDshOutput(await fsp.readFile(logPath, "utf8").catch(() => "")).sessionId;
      if (!resumeId) {
        return makeErrorResult(logPath, `No previous DSH session found for ${dir}. Run dsh_dispatch first or pass session_id.`);
      }
    }

    const effectiveModel = model || process.env.DSH_MODEL?.trim() || undefined;
    const prompt = promptTemplate(taskName);
    const cliArgs = ["--profile", DSH_PROFILE];
    if (effectiveModel) cliArgs.push("--patch", patchFile);
    cliArgs.push("--json", "--permission-mode", permissionMode, "--approval-policy", approvalPolicy);
    if (resumeId) cliArgs.push("--session-id", resumeId);
    cliArgs.push(prompt);

    await fsp.writeFile(taskFile, taskContent, "utf8");
    if (effectiveModel) await fsp.writeFile(patchFile, buildModelPatchYaml(effectiveModel), "utf8");

    const run = await spawnLogged({
      bin: inv.bin,
      args: [...inv.prefixArgs, ...cliArgs],
      cwd: dir,
      logPath,
      header: `# ${new Date().toISOString()} dsh (${inv.display}) ${cliArgs.slice(0, -1).join(" ")}`,
      timeoutSec,
      extra,
      progressLabel: "dsh",
    });

    const parsed = parseDshOutput(run.stdout, run.stderr);
    const effectiveSid = parsed.sessionId || resumeId || null;
    if (effectiveSid) lastSessions.set(dirKey(dir), effectiveSid);

    return buildWorkerResult({
      run,
      parsed,
      sessionId: effectiveSid,
      dir,
      logPath,
      timeoutSec,
      spawnFailureMessage: run.spawnError ? `Failed to start dsh (${inv.display}): ${run.spawnError.message}` : "",
    });
  } finally {
    await fsp.rm(taskFile, { force: true });
    await fsp.rm(patchFile, { force: true });
    releaseWorkdir(dir);
  }
}

const server = new McpServer({ name: "dsh-worker", version: "1.1.0" });

server.tool(
  "dsh_dispatch",
  "Delegate a coding task to the local DeepSeek Harness (DSH) CLI worker via a task file in workdir.",
  {
    workdir: nonEmpty("Absolute path of the project directory"),
    instructions: nonEmpty("Full task instructions (target, spec, constraints, done criteria)"),
    model: optionalNonEmpty("Optional model override in provider/model or model format (defaults to DSH_MODEL env or profile)"),
    permission_mode: permissionModeSchema,
    approval_policy: approvalPolicySchema,
    timeout_sec: timeoutSchema,
  },
  async ({ workdir, instructions, model, permission_mode, approval_policy, timeout_sec }, extra) =>
    asText(
      await runDsh({
        workdir,
        taskContent: instructions,
        promptTemplate: (file) => `Read ${file} in the current working directory and execute all instructions strictly. Do not leave ${file} modified.`,
        model,
        isRework: false,
        permissionMode: permission_mode,
        approvalPolicy: approval_policy,
        timeoutSec: timeout_sec,
        extra,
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
    model: optionalNonEmpty("Optional model override in provider/model or model format (defaults to DSH_MODEL env or profile)"),
    permission_mode: permissionModeSchema,
    approval_policy: approvalPolicySchema,
    timeout_sec: timeoutSchema,
  },
  async ({ workdir, feedback, session_id, model, permission_mode, approval_policy, timeout_sec }, extra) =>
    asText(
      await runDsh({
        workdir,
        taskContent: feedback,
        promptTemplate: (file) => `Read ${file} in the current working directory and apply all rework feedback strictly. Do not leave ${file} modified.`,
        model,
        sessionId: session_id,
        isRework: true,
        permissionMode: permission_mode,
        approvalPolicy: approval_policy,
        timeoutSec: timeout_sec,
        extra,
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
