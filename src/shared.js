import { spawn } from "node:child_process";
import fs from "node:fs";
import fsp from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { z } from "zod";

export const IS_WIN = process.platform === "win32";
export const SUMMARY_MAX = 1500;
export const dirKey = (dir) => (IS_WIN ? dir.toLowerCase() : dir);
export function isEntrypoint(metaUrl) {
  if (!process.argv[1]) return false;
  try {
    return dirKey(fs.realpathSync(process.argv[1])) === dirKey(fs.realpathSync(fileURLToPath(metaUrl)));
  } catch {
    return dirKey(path.resolve(process.argv[1])) === dirKey(fileURLToPath(metaUrl));
  }
}
export const asText = (obj) => ({ content: [{ type: "text", text: JSON.stringify(obj, null, 2) }] });
export const nonEmpty = (desc) => z.string().trim().min(1).describe(desc);
export const optionalNonEmpty = (desc) => z.string().trim().min(1).optional().describe(desc);
export const timeoutSchema = z.number().int().positive().max(3600).default(300).describe("Timeout in seconds (default 300)");

export const makeErrorResult = (logPath, summary) => ({
  status: "error",
  exit_code: null,
  session_id: null,
  changed_files: [],
  summary,
  log_path: logPath,
});

export function resolveFromPath(candidates, pathEnv = process.env.PATH) {
  const dirs = (pathEnv || "").split(path.delimiter).filter(Boolean);
  for (const dir of dirs) {
    for (const name of candidates) {
      const full = path.join(dir, name);
      if (fs.existsSync(full)) return full;
    }
  }
  return null;
}

export function killTree(child) {
  if (IS_WIN && child.pid) {
    spawn("taskkill", ["/PID", String(child.pid), "/T", "/F"], {
      shell: false,
      windowsHide: true,
      stdio: "ignore",
    }).on("error", () => child.kill("SIGKILL"));
    return;
  }
  child.kill("SIGTERM");
  setTimeout(() => child.kill("SIGKILL"), 2000).unref();
}

export function gitStatus(cwd, ignoreSet) {
  return new Promise((resolve) => {
    let out = "";
    const p = spawn("git", ["-c", "core.quotepath=false", "status", "--short"], {
      cwd,
      shell: false,
      windowsHide: true,
      stdio: ["ignore", "pipe", "ignore"],
    });
    p.stdout.setEncoding("utf8");
    p.stdout.on("data", (d) => (out += d));
    p.on("error", () => resolve([]));
    p.on("close", (code) =>
      resolve(code === 0 ? out.split(/\r?\n/).filter((l) => l.trim() && !ignoreSet.has(l.slice(3).trim())) : []),
    );
  });
}

export async function spawnLogged({ bin, args, cwd, logPath, header, timeoutSec }) {
  let stdout = "";
  let stderr = "";
  let timedOut = false;
  let spawnError = null;
  let exitCode = null;
  const logStream = fs.createWriteStream(logPath, { encoding: "utf8" });

  try {
    logStream.write(`${header}\n`);
    exitCode = await new Promise((resolve) => {
      const child = spawn(bin, args, {
        cwd,
        shell: false,
        windowsHide: true,
        stdio: ["ignore", "pipe", "pipe"],
        env: { ...process.env, LANG: "en_US.UTF-8", LC_ALL: "en_US.UTF-8", PYTHONIOENCODING: "utf-8", NO_COLOR: "1" },
      });
      const timer = setTimeout(() => {
        timedOut = true;
        killTree(child);
      }, timeoutSec * 1000);
      child.stdout.setEncoding("utf8");
      child.stderr.setEncoding("utf8");
      child.stdout.on("data", (t) => { stdout += t; logStream.write(t); });
      child.stderr.on("data", (t) => { stderr += t; logStream.write(t); });
      child.on("error", (e) => { spawnError = e; clearTimeout(timer); resolve(null); });
      child.on("close", (code) => { clearTimeout(timer); resolve(code); });
    });
  } finally {
    await new Promise((r) => logStream.end(r));
  }

  return { stdout, stderr, timedOut, spawnError, exitCode };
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
