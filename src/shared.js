import { spawn } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import fsp from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { z } from "zod";

export const IS_WIN = process.platform === "win32";
export const SUMMARY_MAX = 1500;
const DEFAULT_MAX_LOG_BYTES = 5 * 1024 * 1024;
const MAX_MEM_BYTES = 2 * 1024 * 1024;
const INTERNAL_FILE_RE = /^\.(?:dsh|opencode)-(?:task(?:-[a-f0-9]+)?\.md|model-patch(?:-[a-f0-9]+)?\.yml|worker\.log(?:\.\d+)?)$/;

const activeWorkdirs = new Set();

export const dirKey = (dir) => (IS_WIN ? dir.toLowerCase() : dir);
export const makeTaskId = () => crypto.randomUUID().slice(0, 8);
export const asText = (obj) => ({ content: [{ type: "text", text: JSON.stringify(obj, null, 2) }] });
export const nonEmpty = (desc) => z.string().trim().min(1).describe(desc);
export const optionalNonEmpty = (desc) => z.string().trim().min(1).optional().describe(desc);
export const timeoutSchema = z.number().int().positive().max(3600).default(300).describe("Timeout in seconds (default 300)");

export function isRegularFile(filePath) {
  try {
    return fs.statSync(filePath).isFile();
  } catch {
    return false;
  }
}

export function isEntrypoint(metaUrl) {
  if (!process.argv[1]) return false;
  try {
    return dirKey(fs.realpathSync(process.argv[1])) === dirKey(fs.realpathSync(fileURLToPath(metaUrl)));
  } catch {
    return dirKey(path.resolve(process.argv[1])) === dirKey(fileURLToPath(metaUrl));
  }
}

export function isInternalWorkerFile(relPath) {
  const base = path.basename(relPath.replace(/^"+|"+$/g, "").trim());
  return INTERNAL_FILE_RE.test(base);
}

export function tryAcquireWorkdir(dir) {
  const key = dirKey(dir);
  if (activeWorkdirs.has(key)) return false;
  activeWorkdirs.add(key);
  return true;
}

export function releaseWorkdir(dir) {
  activeWorkdirs.delete(dirKey(dir));
}

export function getMaxLogBytes() {
  const n = Number(process.env.WORKER_LOG_MAX_BYTES);
  return Number.isFinite(n) && n >= 1024 ? Math.floor(n) : DEFAULT_MAX_LOG_BYTES;
}

export function classifyError(text = "") {
  const s = String(text);
  if (/rate[\s_-]*limit|too many requests|\b429\b/i.test(s)) return "rate_limit";
  if (/quota|insufficient[\s_-]*balance|credit|billing|\b402\b/i.test(s)) return "quota";
  if (/missing[\s_-]*credential|unauthori[sz]ed|invalid[\s_-]*api[\s_-]*key|forbidden|auth(?:entication)?[\s_-]*(?:failed|error|required)|\b401\b|\b403\b/i.test(s)) {
    return "auth";
  }
  if (/region|hosted outside|country|geo[\s_-]*block|select global/i.test(s)) return "region";
  if (/enoent|not found|does not exist/i.test(s)) return "not_found";
  return "cli_error";
}

export const makeErrorResult = (logPath, summary, errorType = "cli_error") => ({
  status: "error",
  error_type: errorType,
  exit_code: null,
  session_id: null,
  changed_files: [],
  diff_stat: "",
  summary,
  log_path: logPath,
});

export function resolveFromPath(candidates) {
  const dirs = (process.env.PATH || "").split(path.delimiter).filter(Boolean);
  for (const dir of dirs) {
    for (const name of candidates) {
      const full = path.join(dir, name);
      if (isRegularFile(full)) return full;
    }
  }
  return null;
}

function quoteCmdArg(arg) {
  const s = String(arg);
  if (!/[\s"&|<>^()%!]/.test(s) && s.length > 0) return s;
  return `"${s.replace(/"/g, '""')}"`;
}

export function prepareSpawn(bin, args) {
  if (IS_WIN && /\.(?:cmd|bat)$/i.test(bin)) {
    const cmdLine = `"${[bin, ...args].map(quoteCmdArg).join(" ")}"`;
    return {
      command: process.env.ComSpec || "cmd.exe",
      spawnArgs: ["/d", "/s", "/c", cmdLine],
      verbatim: true,
    };
  }
  return { command: bin, spawnArgs: args, verbatim: false };
}

export function killTree(child) {
  if (!child?.pid) {
    try { child?.kill("SIGKILL"); } catch {}
    return;
  }
  if (IS_WIN) {
    spawn("taskkill", ["/PID", String(child.pid), "/T", "/F"], {
      shell: false,
      windowsHide: true,
      stdio: "ignore",
    }).on("error", () => {
      try { child.kill("SIGKILL"); } catch {}
    });
    return;
  }
  const sendGroup = (sig) => {
    try {
      process.kill(-child.pid, sig);
    } catch {
      try { child.kill(sig); } catch {}
    }
  };
  sendGroup("SIGTERM");
  setTimeout(() => sendGroup("SIGKILL"), 2000).unref();
}

function runGit(cwd, args) {
  return new Promise((resolve) => {
    let out = "";
    const p = spawn("git", ["-c", "core.quotepath=false", ...args], {
      cwd,
      shell: false,
      windowsHide: true,
      stdio: ["ignore", "pipe", "ignore"],
    });
    p.stdout.setEncoding("utf8");
    p.stdout.on("data", (d) => (out += d));
    p.on("error", () => resolve(null));
    p.on("close", (code) => resolve(code === 0 ? out : null));
  });
}

export async function gitStatus(cwd) {
  const out = await runGit(cwd, ["status", "--short"]);
  if (out === null) return [];
  return out.split(/\r?\n/).filter((l) => l.trim() && !isInternalWorkerFile(l.slice(3)));
}

export async function gitDiffStat(cwd) {
  const out = await runGit(cwd, ["diff", "--stat"]);
  return out ? out.trim() : "";
}

async function rotateLogIfNeeded(logPath, maxBytes) {
  const stat = await fsp.stat(logPath).catch(() => null);
  if (stat && stat.size >= maxBytes) {
    const backup = `${logPath}.1`;
    await fsp.rm(backup, { force: true }).catch(() => {});
    await fsp.rename(logPath, backup).catch(() => {});
  }
}

function appendBounded(buf, chunk) {
  const next = buf + chunk;
  return next.length > MAX_MEM_BYTES ? next.slice(-MAX_MEM_BYTES) : next;
}

export async function spawnLogged({ bin, args, cwd, logPath, header, timeoutSec, extra, progressLabel = "worker" }) {
  const maxLogBytes = getMaxLogBytes();
  await rotateLogIfNeeded(logPath, maxLogBytes);

  let stdout = "";
  let stderr = "";
  let timedOut = false;
  let aborted = false;
  let spawnError = null;
  let exitCode = null;
  let writtenBytes = (await fsp.stat(logPath).catch(() => null))?.size || 0;
  let truncatedLogged = false;
  const logStream = fs.createWriteStream(logPath, { flags: "a", encoding: "utf8" });

  const writeLog = (text) => {
    if (truncatedLogged) return;
    const bytes = Buffer.byteLength(text, "utf8");
    if (writtenBytes + bytes > maxLogBytes) {
      const remain = Math.max(0, maxLogBytes - writtenBytes);
      if (remain > 0) logStream.write(Buffer.from(text, "utf8").subarray(0, remain).toString("utf8").replace(/\uFFFD+$/, ""));
      logStream.write(`\n[log truncated at ${maxLogBytes} bytes]\n`);
      writtenBytes = maxLogBytes;
      truncatedLogged = true;
      return;
    }
    logStream.write(text);
    writtenBytes += bytes;
  };

  const progressToken = extra?._meta?.progressToken;
  let progressTick = 0;
  const sendProgress = (message) => {
    if (progressToken === undefined || typeof extra?.sendNotification !== "function") return;
    progressTick += 1;
    Promise.resolve(
      extra.sendNotification({
        method: "notifications/progress",
        params: { progressToken, progress: progressTick, message },
      }),
    ).catch(() => {});
  };

  const { command, spawnArgs, verbatim } = prepareSpawn(bin, args);
  const startedAt = Date.now();

  try {
    writeLog(`${header}\n`);
    sendProgress(`Starting ${progressLabel} in ${cwd}`);
    exitCode = await new Promise((resolve) => {
      const child = spawn(command, spawnArgs, {
        cwd,
        shell: false,
        windowsHide: true,
        windowsVerbatimArguments: verbatim,
        detached: !IS_WIN,
        stdio: ["ignore", "pipe", "pipe"],
        env: { ...process.env, LANG: "en_US.UTF-8", LC_ALL: "en_US.UTF-8", PYTHONIOENCODING: "utf-8", NO_COLOR: "1" },
      });

      const timer = setTimeout(() => {
        timedOut = true;
        killTree(child);
      }, timeoutSec * 1000);

      const heartbeat =
        progressToken !== undefined
          ? setInterval(() => sendProgress(`${progressLabel} running (${Math.round((Date.now() - startedAt) / 1000)}s elapsed)`), 5000)
          : null;
      heartbeat?.unref?.();

      const onAbort = () => {
        aborted = true;
        killTree(child);
      };
      if (extra?.signal) {
        if (extra.signal.aborted) onAbort();
        else extra.signal.addEventListener("abort", onAbort, { once: true });
      }

      const cleanup = () => {
        clearTimeout(timer);
        if (heartbeat) clearInterval(heartbeat);
        extra?.signal?.removeEventListener?.("abort", onAbort);
      };

      child.stdout.setEncoding("utf8");
      child.stderr.setEncoding("utf8");
      child.stdout.on("data", (t) => {
        stdout = appendBounded(stdout, t);
        writeLog(t);
      });
      child.stderr.on("data", (t) => {
        stderr = appendBounded(stderr, t);
        writeLog(t);
      });
      child.on("error", (e) => {
        spawnError = e;
        cleanup();
        resolve(null);
      });
      child.on("close", (code) => {
        cleanup();
        resolve(code);
      });
    });
    sendProgress(`Finished ${progressLabel} (exit=${exitCode ?? "null"})`);
  } finally {
    await new Promise((r) => logStream.end(r));
  }

  return { stdout, stderr, timedOut, aborted, spawnError, exitCode };
}

export async function buildWorkerResult({ run, parsed, sessionId, dir, logPath, timeoutSec, spawnFailureMessage }) {
  let status = "success";
  let errorType = null;
  if (run.timedOut) {
    status = "timeout";
    errorType = "timeout";
  } else if (run.aborted) {
    status = "error";
    errorType = "aborted";
  } else if (run.spawnError) {
    status = "error";
    errorType = run.spawnError.code === "ENOENT" ? "not_found" : "spawn_error";
  } else if (run.exitCode !== 0 || parsed.hasError) {
    status = "error";
    errorType = classifyError(parsed.errorMessages.join("\n") || parsed.summary || run.stderr);
  }

  const [changedFiles, diffStat] = await Promise.all([gitStatus(dir), gitDiffStat(dir)]);
  return {
    status,
    error_type: errorType,
    exit_code: run.exitCode,
    session_id: sessionId,
    changed_files: changedFiles,
    diff_stat: diffStat,
    summary: run.spawnError
      ? spawnFailureMessage
      : run.timedOut && !parsed.summary
        ? `Timed out after ${timeoutSec}s. Check ${logPath} for details.`
        : parsed.summary,
    log_path: logPath,
  };
}

export async function readLogTail(workdir, logFile, tailLines) {
  const logPath = path.join(path.resolve(workdir), logFile);
  try {
    const lines = (await fsp.readFile(logPath, "utf8")).split(/\r?\n/);
    return { content: [{ type: "text", text: lines.slice(-tailLines).join("\n") }] };
  } catch {
    return { content: [{ type: "text", text: `Log not found: ${logPath}` }], isError: true };
  }
}
