import assert from "node:assert/strict";
import { execSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const IS_WIN = process.platform === "win32";

function makeGitWorkdir(prefix) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  execSync("git init -q", { cwd: dir });
  execSync('git config user.email "test@example.com"', { cwd: dir });
  execSync('git config user.name "Test"', { cwd: dir });
  fs.writeFileSync(path.join(dir, "app.txt"), "initial\n", "utf8");
  execSync("git add app.txt", { cwd: dir });
  execSync('git commit -q -m "init"', { cwd: dir });
  return dir;
}

function createMockBin(tmpDir, name, jsBody) {
  const jsPath = path.join(tmpDir, `${name}.mjs`);
  fs.writeFileSync(jsPath, jsBody, "utf8");
  if (IS_WIN) {
    const cmdPath = path.join(tmpDir, `${name}.cmd`);
    fs.writeFileSync(cmdPath, `@echo off\r\n"${process.execPath}" "${jsPath}" %*\r\n`, "utf8");
    return { jsPath, binPath: cmdPath };
  }
  const shPath = path.join(tmpDir, name);
  fs.writeFileSync(shPath, `#!/bin/sh\nexec "${process.execPath}" "${jsPath}" "$@"\n`, "utf8");
  fs.chmodSync(shPath, 0o755);
  return { jsPath, binPath: shPath };
}

async function withBundleClient(bundleFile, envOverrides, fn) {
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: [path.join(ROOT, "dist", bundleFile)],
    env: { ...process.env, ...envOverrides },
  });
  const client = new Client({ name: "worker-e2e-test", version: "1.1.0" });
  await client.connect(transport);
  try {
    await fn(client);
  } finally {
    await client.close();
  }
}

const MOCK_DSH_JS = `
import fs from "node:fs";
import path from "node:path";

const args = process.argv.slice(2);
const cwd = process.cwd();
const prompt = args[args.length - 1] || "";
const taskMatch = prompt.match(/(\\.dsh-task-[a-f0-9]+\\.md)/);
const taskText = taskMatch && fs.existsSync(path.join(cwd, taskMatch[1]))
  ? fs.readFileSync(path.join(cwd, taskMatch[1]), "utf8")
  : "";

const patchIdx = args.indexOf("--patch");
const patchText = patchIdx >= 0 && fs.existsSync(args[patchIdx + 1])
  ? fs.readFileSync(args[patchIdx + 1], "utf8")
  : "";

const sidIdx = args.indexOf("--session-id");
const sid = sidIdx >= 0 ? args[sidIdx + 1] : "session-mock-001";

if (taskText.includes("MODE:SLEEP")) {
  setTimeout(() => process.exit(0), 30000);
} else if (taskText.includes("MODE:RATE_LIMIT_EXIT0")) {
  console.log(JSON.stringify({ type: "session", sessionId: sid }));
  console.log(JSON.stringify({
    type: "final",
    sessionId: sid,
    reason: { kind: "error", error: { message: "429 Rate Limit Exceeded" } },
    text: "",
  }));
  process.exit(0);
} else if (taskText.includes("MODE:FLOOD")) {
  console.log(JSON.stringify({ type: "session", sessionId: sid }));
  console.log(JSON.stringify({ type: "text", text: "X".repeat(6000) }));
  console.log(JSON.stringify({ type: "final", sessionId: sid, reason: { kind: "completed" }, text: "FLOOD_DONE" }));
  process.exit(0);
} else {
  if (taskText.includes("MODE:EDIT")) {
    fs.writeFileSync(path.join(cwd, "app.txt"), "initial\\nupdated-by-dsh\\n", "utf8");
  }
  console.log(JSON.stringify({ type: "session", sessionId: sid }));
  console.log(JSON.stringify({
    type: "final",
    sessionId: sid,
    reason: { kind: "completed" },
    text: JSON.stringify({
      args,
      hasTaskFile: Boolean(taskMatch),
      patchText: patchText.trim(),
    }),
  }));
  process.exit(0);
}
`;

const MOCK_OPENCODE_JS = `
import fs from "node:fs";
import path from "node:path";

const args = process.argv.slice(2);
const cwd = process.cwd();
const prompt = args[args.length - 1] || "";
const taskMatch = prompt.match(/(\\.opencode-task-[a-f0-9]+\\.md)/);
const taskText = taskMatch && fs.existsSync(path.join(cwd, taskMatch[1]))
  ? fs.readFileSync(path.join(cwd, taskMatch[1]), "utf8")
  : "";

const sidIdx = args.indexOf("-s");
const sid = sidIdx >= 0 ? args[sidIdx + 1] : "ses_mock_001";

if (taskText.includes("MODE:SLEEP")) {
  setTimeout(() => process.exit(0), 30000);
} else if (taskText.includes("MODE:ERROR_EXIT0")) {
  console.log(JSON.stringify({ type: "step_start", sessionID: sid }));
  console.log(JSON.stringify({ type: "error", sessionID: sid, error: { message: "429 Too Many Requests" } }));
  process.exit(0);
} else {
  if (taskText.includes("MODE:EDIT")) {
    fs.writeFileSync(path.join(cwd, "app.txt"), "initial\\nupdated-by-opencode\\n", "utf8");
  }
  console.log(JSON.stringify({ type: "step_start", sessionID: sid }));
  console.log(JSON.stringify({
    type: "text",
    sessionID: sid,
    part: {
      text: JSON.stringify({
        args,
        hasTaskFile: Boolean(taskMatch),
      }),
    },
  }));
  process.exit(0);
}
`;

test("bundled dist/dsh-worker.mjs handles dispatch, DSH_MODEL, permissions, rework cache, diff_stat, progress, errors, busy lock, timeout, and log rotation", async () => {
  const mockDir = fs.mkdtempSync(path.join(os.tmpdir(), "agy-mock-dsh-"));
  const workdir = makeGitWorkdir("agy-wd-dsh-");
  try {
    const { jsPath } = createMockBin(mockDir, "mock-dsh", MOCK_DSH_JS);
    await withBundleClient(
      "dsh-worker.mjs",
      { DSH_BIN: jsPath, DSH_MODEL: "opencode-go/default-model", WORKER_LOG_MAX_BYTES: "2048" },
      async (client) => {
        const { tools } = await client.listTools();
        assert.deepEqual(
          tools.map((t) => t.name),
          ["dsh_dispatch", "dsh_rework", "dsh_read_log"],
        );

        // 1. Blank workdir rejected & invalid workdir structured error
        const blank = await client.callTool({ name: "dsh_dispatch", arguments: { workdir: "  ", instructions: "x" } });
        assert.equal(blank.isError, true);
        const missing = JSON.parse(
          (await client.callTool({ name: "dsh_dispatch", arguments: { workdir: path.join(mockDir, "nope"), instructions: "x" } }))
            .content[0].text,
        );
        assert.equal(missing.status, "error");
        assert.equal(missing.error_type, "not_found");

        // 2. Normal dispatch with DSH_MODEL + progress notifications + diff_stat
        const progressEvents = [];
        const dispRes = await client.callTool(
          {
            name: "dsh_dispatch",
            arguments: {
              workdir,
              instructions: "MODE:EDIT please update app.txt",
              permission_mode: "read-only",
              approval_policy: "ask",
            },
          },
          undefined,
          { onprogress: (p) => progressEvents.push(p) },
        );
        const disp = JSON.parse(dispRes.content[0].text);
        assert.equal(disp.status, "success");
        assert.equal(disp.error_type, null);
        assert.equal(disp.session_id, "session-mock-001");
        assert.ok(disp.changed_files.some((l) => l.includes("app.txt")));
        assert.match(disp.diff_stat, /app\.txt/);
        assert.ok(progressEvents.length >= 2, "expected start and finish progress notifications");

        const payload = JSON.parse(disp.summary);
        assert.equal(payload.hasTaskFile, true);
        assert.ok(payload.args.includes("read-only"));
        assert.ok(payload.args.includes("ask"));
        assert.match(payload.patchText, /provider: "opencode-go"/);
        assert.match(payload.patchText, /model: "default-model"/);

        // Temp task & patch files must be cleaned up
        const leftover = fs.readdirSync(workdir).filter((f) => f.startsWith(".dsh-task-") || f.startsWith(".dsh-model-patch-"));
        assert.deepEqual(leftover, []);

        // 3. Rework omitting session_id resumes cached session (even with different case on Windows)
        const rw = JSON.parse(
          (
            await client.callTool({
              name: "dsh_rework",
              arguments: { workdir: IS_WIN ? workdir.toLowerCase() : workdir, feedback: "tweak" },
            })
          ).content[0].text,
        );
        assert.equal(rw.status, "success");
        assert.equal(rw.session_id, "session-mock-001");
        assert.ok(JSON.parse(rw.summary).args.includes("--session-id"));

        // 4. Exit code 0 with JSON stream error is classified as error (rate_limit)
        const rl = JSON.parse(
          (await client.callTool({ name: "dsh_dispatch", arguments: { workdir, instructions: "MODE:RATE_LIMIT_EXIT0" } }))
            .content[0].text,
        );
        assert.equal(rl.status, "error");
        assert.equal(rl.exit_code, 0);
        assert.equal(rl.error_type, "rate_limit");

        // 5. Log size cap & rotation
        await client.callTool({ name: "dsh_dispatch", arguments: { workdir, instructions: "MODE:FLOOD" } });
        await client.callTool({ name: "dsh_dispatch", arguments: { workdir, instructions: "MODE:FLOOD" } });
        assert.ok(fs.existsSync(path.join(workdir, ".dsh-worker.log.1")), "expected rotated .dsh-worker.log.1");
        const logTail = await client.callTool({ name: "dsh_read_log", arguments: { workdir, tail_lines: 10 } });
        assert.equal(logTail.isError, undefined);
        assert.match(logTail.content[0].text, /log truncated/);

        // 6. Concurrent dispatch lock (busy) + timeout termination
        const pSlow = client.callTool({
          name: "dsh_dispatch",
          arguments: { workdir, instructions: "MODE:SLEEP", timeout_sec: 2 },
        });
        await new Promise((r) => setTimeout(r, 200));
        const pBusy = client.callTool({
          name: "dsh_dispatch",
          arguments: { workdir, instructions: "concurrent" },
        });
        const [slowRes, busyRes] = await Promise.all([pSlow, pBusy]);
        const slow = JSON.parse(slowRes.content[0].text);
        const busy = JSON.parse(busyRes.content[0].text);
        assert.equal(slow.status, "timeout");
        assert.equal(slow.error_type, "timeout");
        assert.equal(busy.status, "error");
        assert.equal(busy.error_type, "busy");
      },
    );
  } finally {
    fs.rmSync(mockDir, { recursive: true, force: true });
    fs.rmSync(workdir, { recursive: true, force: true });
  }
});

test("bundled dist/opencode-worker.mjs handles OPENCODE_MODEL, agent/auto_approve, rework model+session cache, stream errors, read_log, busy lock, and timeout", async () => {
  const mockDir = fs.mkdtempSync(path.join(os.tmpdir(), "agy mock oc "));
  const workdir = makeGitWorkdir("agy-wd-oc-");
  try {
    const { binPath } = createMockBin(mockDir, "mock-opencode", MOCK_OPENCODE_JS);
    await withBundleClient(
      "opencode-worker.mjs",
      { OPENCODE_BIN: binPath, OPENCODE_MODEL: "opencode/free-default" },
      async (client) => {
        const { tools } = await client.listTools();
        assert.deepEqual(
          tools.map((t) => t.name),
          ["opencode_dispatch", "opencode_rework", "opencode_read_log"],
        );

        // 1. Dispatch with agent="plan", auto_approve=false, and OPENCODE_MODEL default
        const disp = JSON.parse(
          (
            await client.callTool({
              name: "opencode_dispatch",
              arguments: {
                workdir,
                instructions: "MODE:EDIT update file",
                agent: "plan",
                auto_approve: false,
              },
            })
          ).content[0].text,
        );
        assert.equal(disp.status, "success");
        assert.equal(disp.error_type, null);
        assert.equal(disp.session_id, "ses_mock_001");
        assert.match(disp.diff_stat, /app\.txt/);
        const payload = JSON.parse(disp.summary);
        assert.equal(payload.hasTaskFile, true);
        assert.equal(payload.args.includes("--auto"), false);
        assert.ok(payload.args.includes("plan"));
        assert.ok(payload.args.includes("opencode/free-default"));

        // 2. Rework with explicit model AND omitted session_id -> uses cached -s (not -c!)
        const rw = JSON.parse(
          (
            await client.callTool({
              name: "opencode_rework",
              arguments: { workdir, feedback: "fix", model: "opencode/custom-rework" },
            })
          ).content[0].text,
        );
        assert.equal(rw.status, "success");
        assert.equal(rw.session_id, "ses_mock_001");
        const rwPayload = JSON.parse(rw.summary);
        assert.ok(rwPayload.args.includes("-s"));
        assert.ok(rwPayload.args.includes("ses_mock_001"));
        assert.equal(rwPayload.args.includes("-c"), false);
        assert.ok(rwPayload.args.includes("opencode/custom-rework"));

        // 3. opencode_read_log works
        const logRes = await client.callTool({ name: "opencode_read_log", arguments: { workdir, tail_lines: 10 } });
        assert.equal(logRes.isError, undefined);
        assert.match(logRes.content[0].text, /ses_mock_001/);

        // 4. Exit code 0 + JSON stream error -> error + rate_limit
        const errRes = JSON.parse(
          (await client.callTool({ name: "opencode_dispatch", arguments: { workdir, instructions: "MODE:ERROR_EXIT0" } }))
            .content[0].text,
        );
        assert.equal(errRes.status, "error");
        assert.equal(errRes.exit_code, 0);
        assert.equal(errRes.error_type, "rate_limit");

        // 5. Concurrent busy lock + timeout
        const pSlow = client.callTool({
          name: "opencode_dispatch",
          arguments: { workdir, instructions: "MODE:SLEEP", timeout_sec: 2 },
        });
        await new Promise((r) => setTimeout(r, 200));
        const pBusy = client.callTool({
          name: "opencode_dispatch",
          arguments: { workdir, instructions: "concurrent" },
        });
        const [slowRes, busyRes] = await Promise.all([pSlow, pBusy]);
        assert.equal(JSON.parse(slowRes.content[0].text).status, "timeout");
        assert.equal(JSON.parse(busyRes.content[0].text).error_type, "busy");
      },
    );
  } finally {
    fs.rmSync(mockDir, { recursive: true, force: true });
    fs.rmSync(workdir, { recursive: true, force: true });
  }
});
