import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import fsp from "node:fs/promises";
import os from "node:os";
import path from "node:path";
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

const LOG_FILE = ".opencode-worker.log";
const DEFAULT_AGENT = process.env.OPENCODE_AGENT || "build";
const lastSessions = new Map();

const agentSchema = optionalNonEmpty("Optional OpenCode agent (default OPENCODE_AGENT or 'build'; e.g. 'plan' for read-only)");
const autoApproveSchema = z.boolean().default(true).describe("Pass --auto to auto-approve permissions (default true)");

export function resolveOpencodeBin() {
  if (process.env.OPENCODE_BIN) return process.env.OPENCODE_BIN;
  const home = os.homedir();
  const candidates = IS_WIN
    ? [
        path.join(home, ".local", "bin", "opencode.exe"),
        path.join(home, ".opencode", "bin", "opencode.exe"),
        path.join(home, ".local", "bin", "opencode.cmd"),
      ]
    : [path.join(home, ".local", "bin", "opencode"), path.join(home, ".opencode", "bin", "opencode")];
  for (const c of candidates) {
    if (isRegularFile(c)) return c;
  }
  return resolveFromPath(IS_WIN ? ["opencode.exe", "opencode.cmd", "opencode.bat"] : ["opencode"]) || "opencode";
}

export function parseOpencodeOutput(stdout, stderr = "") {
  let sessionId = null;
  let hasError = false;
  const texts = [];
  const errors = [];

  for (const line of stdout.split(/\r?\n/)) {
    if (!line.startsWith("{")) continue;
    try {
      const obj = JSON.parse(line);
      const sid = obj.sessionID ?? obj.part?.sessionID;
      if (typeof sid === "string" && sid) sessionId = sid;
      if (obj.type === "text" && typeof obj.part?.text === "string") {
        texts.push(obj.part.text);
      } else if (obj.type === "error") {
        hasError = true;
        const msg =
          typeof obj.error === "string"
            ? obj.error
            : obj.error?.message || obj.message || JSON.stringify(obj.error ?? obj);
        errors.push(String(msg));
        texts.push(`[error] ${msg}`);
      }
    } catch {}
  }

  const raw = texts.length ? texts.join("\n") : errors.length ? errors.join("\n") : `${stdout}\n${stderr}`.trim();
  return { sessionId, summary: raw.slice(-SUMMARY_MAX), hasError, errorMessages: errors };
}

async function runOpenCode({
  workdir,
  taskContent,
  promptTemplate,
  model,
  agent,
  autoApprove,
  sessionId,
  isRework,
  timeoutSec,
  extra,
}) {
  const dir = path.resolve(workdir);
  const logPath = path.join(dir, LOG_FILE);
  if (!(await fsp.stat(dir).catch(() => null))?.isDirectory()) {
    return makeErrorResult(logPath, `Invalid workdir (missing or not a directory): ${dir}`, "not_found");
  }

  if (!tryAcquireWorkdir(dir)) {
    return makeErrorResult(
      logPath,
      `Another worker task is already running in ${dir}. Wait for it to finish or use a separate git worktree.`,
      "busy",
    );
  }

  const taskId = makeTaskId();
  const taskName = `.opencode-task-${taskId}.md`;
  const taskFile = path.join(dir, taskName);

  try {
    let resumeId = sessionId;
    if (isRework && !resumeId) {
      resumeId = lastSessions.get(dirKey(dir)) ?? parseOpencodeOutput(await fsp.readFile(logPath, "utf8").catch(() => "")).sessionId;
    }

    const bin = resolveOpencodeBin();
    const effectiveModel = model || process.env.OPENCODE_MODEL?.trim() || undefined;
    const effectiveAgent = agent || process.env.OPENCODE_AGENT?.trim() || DEFAULT_AGENT;
    const args = ["run"];
    if (autoApprove) args.push("--auto");
    args.push("--agent", effectiveAgent, "--format", "json");
    if (resumeId) args.push("-s", resumeId);
    else if (isRework) args.push("-c");
    if (effectiveModel) args.push("-m", effectiveModel);
    args.push(promptTemplate(taskName));

    await fsp.writeFile(taskFile, taskContent, "utf8");
    const run = await spawnLogged({
      bin,
      args,
      cwd: dir,
      logPath,
      header: `# ${new Date().toISOString()} ${bin} ${args.slice(0, -1).join(" ")}`,
      timeoutSec,
      extra,
      progressLabel: "opencode",
    });

    const parsed = parseOpencodeOutput(run.stdout, run.stderr);
    const effectiveSid = parsed.sessionId || resumeId || null;
    if (effectiveSid) lastSessions.set(dirKey(dir), effectiveSid);

    return buildWorkerResult({
      run,
      parsed,
      sessionId: effectiveSid,
      dir,
      logPath,
      timeoutSec,
      spawnFailureMessage: run.spawnError
        ? `Failed to start opencode (${bin}): ${run.spawnError.message}. Install OpenCode CLI or set OPENCODE_BIN.`
        : "",
    });
  } finally {
    await fsp.rm(taskFile, { force: true });
    releaseWorkdir(dir);
  }
}

const server = new McpServer({ name: "opencode-worker", version: "1.1.0" });

server.tool(
  "opencode_dispatch",
  "Delegate a coding task to the local OpenCode CLI worker via a task file in workdir.",
  {
    workdir: nonEmpty("Absolute path of the project directory"),
    instructions: nonEmpty("Full task instructions (target, spec, constraints, done criteria)"),
    model: optionalNonEmpty("Optional model in provider/model format (defaults to OPENCODE_MODEL env or CLI default)"),
    agent: agentSchema,
    auto_approve: autoApproveSchema,
    timeout_sec: timeoutSchema,
  },
  async ({ workdir, instructions, model, agent, auto_approve, timeout_sec }, extra) =>
    asText(
      await runOpenCode({
        workdir,
        taskContent: instructions,
        promptTemplate: (file) => `Read ${file} in the current working directory and execute all instructions strictly. Do not leave ${file} modified.`,
        model,
        agent,
        autoApprove: auto_approve,
        isRework: false,
        timeoutSec: timeout_sec,
        extra,
      }),
    ),
);

server.tool(
  "opencode_rework",
  "Send rework feedback to the OpenCode worker, resuming session_id if given or the last session for workdir.",
  {
    workdir: nonEmpty("Absolute path of the project directory"),
    feedback: nonEmpty("Review feedback or test failures to fix"),
    session_id: optionalNonEmpty("Session ID returned by opencode_dispatch"),
    model: optionalNonEmpty("Optional model in provider/model format (defaults to OPENCODE_MODEL env or CLI default)"),
    agent: agentSchema,
    auto_approve: autoApproveSchema,
    timeout_sec: timeoutSchema,
  },
  async ({ workdir, feedback, session_id, model, agent, auto_approve, timeout_sec }, extra) =>
    asText(
      await runOpenCode({
        workdir,
        taskContent: feedback,
        promptTemplate: (file) => `Read ${file} in the current working directory and apply all rework feedback strictly. Do not leave ${file} modified.`,
        model,
        agent,
        autoApprove: auto_approve,
        sessionId: session_id,
        isRework: true,
        timeoutSec: timeout_sec,
        extra,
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
