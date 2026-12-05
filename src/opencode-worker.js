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

const TASK_FILE = ".opencode-task.md";
const LOG_FILE = ".opencode-worker.log";
const INTERNAL_FILES = new Set([TASK_FILE, LOG_FILE]);
const OPENCODE_AGENT = process.env.OPENCODE_AGENT || "build";

export function resolveOpencodeBin({
  env = process.env,
  home = os.homedir(),
  execPath = process.execPath,
  isWin = IS_WIN,
} = {}) {
  if (env.OPENCODE_BIN) return env.OPENCODE_BIN;
  const candidates = isWin
    ? [path.join(home, ".local", "bin", "opencode.exe"), path.join(home, ".opencode", "bin", "opencode.exe")]
    : [path.join(home, ".local", "bin", "opencode"), path.join(home, ".opencode", "bin", "opencode")];
  for (const c of candidates) {
    if (fs.existsSync(c)) return c;
  }

  const fromPath = resolveFromPath(isWin ? ["opencode.exe"] : ["opencode"], env.PATH);
  if (fromPath) return fromPath;

  if (isWin) {
    const relExe = path.join("node_modules", "opencode-ai", "bin", "opencode.exe");
    const ocCmd = resolveFromPath(["opencode.cmd"], env.PATH);
    const npmCandidates = [
      ...(ocCmd ? [path.join(path.dirname(ocCmd), relExe)] : []),
      ...(env.APPDATA ? [path.join(env.APPDATA, "npm", relExe)] : []),
      path.join(path.dirname(execPath), relExe),
    ];
    for (const c of npmCandidates) {
      if (fs.existsSync(c)) return c;
    }
  }
  return "opencode";
}

export function parseOpencodeOutput(stdout, stderr = "") {
  let sessionId = null;
  const texts = [];
  for (const line of stdout.split(/\r?\n/)) {
    if (!line.startsWith("{")) continue;
    try {
      const obj = JSON.parse(line);
      const sid = obj.sessionID ?? obj.part?.sessionID;
      if (typeof sid === "string" && sid) sessionId = sid;
      if (obj.type === "text" && typeof obj.part?.text === "string") texts.push(obj.part.text);
      else if (obj.type === "error") texts.push(`[error] ${JSON.stringify(obj.error ?? obj)}`);
    } catch {}
  }
  const raw = texts.length ? texts.join("\n") : `${stdout}\n${stderr}`.trim();
  return { sessionId, summary: raw.slice(-SUMMARY_MAX) };
}

async function runOpenCode({ workdir, taskContent, prompt, model, sessionId, continueLast, timeoutSec }) {
  const dir = path.resolve(workdir);
  const logPath = path.join(dir, LOG_FILE);
  if (!(await fsp.stat(dir).catch(() => null))?.isDirectory()) {
    return makeErrorResult(logPath, `Invalid workdir (missing or not a directory): ${dir}`);
  }

  const bin = resolveOpencodeBin();
  const args = ["run", "--auto", "--agent", OPENCODE_AGENT, "--format", "json"];
  if (sessionId) args.push("-s", sessionId);
  else if (continueLast) args.push("-c");
  if (model) args.push("-m", model);
  args.push(prompt);

  const taskFile = path.join(dir, TASK_FILE);
  let run;
  try {
    await fsp.writeFile(taskFile, taskContent, "utf8");
    run = await spawnLogged({
      bin,
      args,
      cwd: dir,
      logPath,
      header: `# ${new Date().toISOString()} ${bin} ${args.slice(0, -1).join(" ")}`,
      timeoutSec,
    });
  } finally {
    await fsp.rm(taskFile, { force: true });
  }

  const { sessionId: sid, summary } = parseOpencodeOutput(run.stdout, run.stderr);
  return {
    status: run.timedOut ? "timeout" : run.exitCode === 0 && !run.spawnError ? "success" : "error",
    exit_code: run.exitCode,
    session_id: sid,
    changed_files: await gitStatus(dir, INTERNAL_FILES),
    summary: run.spawnError
      ? `Failed to start opencode (${bin}): ${run.spawnError.message}. Install OpenCode CLI or set OPENCODE_BIN.`
      : run.timedOut && !summary
        ? `Timed out after ${timeoutSec}s. Check ${logPath} for details.`
        : summary,
    log_path: logPath,
  };
}

const server = new McpServer({ name: "opencode-worker", version: "1.0.0" });

server.tool(
  "opencode_dispatch",
  "Delegate a coding task to the local OpenCode CLI worker via .opencode-task.md in workdir.",
  {
    workdir: nonEmpty("Absolute path of the project directory"),
    instructions: nonEmpty("Full task instructions (target, spec, constraints, done criteria)"),
    model: optionalNonEmpty("Optional model in provider/model format"),
    timeout_sec: timeoutSchema,
  },
  async ({ workdir, instructions, model, timeout_sec }) =>
    asText(
      await runOpenCode({
        workdir,
        taskContent: instructions,
        prompt: `Read ${TASK_FILE} in the current working directory and execute all instructions strictly.`,
        model,
        timeoutSec: timeout_sec,
      }),
    ),
);

server.tool(
  "opencode_rework",
  "Send rework feedback to the OpenCode worker, resuming session_id if given or the last session.",
  {
    workdir: nonEmpty("Absolute path of the project directory"),
    feedback: nonEmpty("Review feedback or test failures to fix"),
    session_id: optionalNonEmpty("Session ID returned by opencode_dispatch"),
    timeout_sec: timeoutSchema,
  },
  async ({ workdir, feedback, session_id, timeout_sec }) =>
    asText(
      await runOpenCode({
        workdir,
        taskContent: feedback,
        prompt: `Read ${TASK_FILE} in the current working directory and apply all rework feedback strictly.`,
        sessionId: session_id,
        continueLast: !session_id,
        timeoutSec: timeout_sec,
      }),
    ),
);

server.tool(
  "opencode_read_log",
  "Return the last lines of workdir/.opencode-worker.log.",
  {
    workdir: nonEmpty("Absolute path of the project directory"),
    tail_lines: z.number().int().positive().max(5000).default(100).describe("Number of lines (default 100)"),
  },
  async ({ workdir, tail_lines }) => readLogTail(workdir, LOG_FILE, tail_lines),
);

if (isEntrypoint(import.meta.url)) {
  await server.connect(new StdioServerTransport());
}
