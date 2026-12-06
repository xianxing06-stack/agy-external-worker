import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { buildModelPatchYaml, parseDshOutput } from "../src/dsh-worker.js";
import { parseOpencodeOutput } from "../src/opencode-worker.js";
import { classifyError, isInternalWorkerFile } from "../src/shared.js";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

test("plugin.json, package.json, and mcp_config.json are valid, synchronized, and cross-platform", () => {
  const pkg = JSON.parse(fs.readFileSync(path.join(ROOT, "package.json"), "utf8"));
  const plugin = JSON.parse(fs.readFileSync(path.join(ROOT, "plugin.json"), "utf8"));
  assert.equal(plugin.name, "agy-external-worker");
  assert.equal(plugin.version, pkg.version);
  assert.equal(plugin.suggestedPrompts.length, 3);

  const mcp = JSON.parse(fs.readFileSync(path.join(ROOT, "mcp_config.json"), "utf8"));
  assert.deepEqual(Object.keys(mcp.mcpServers), ["dsh", "opencode"]);
  for (const srv of Object.values(mcp.mcpServers)) {
    assert.equal(srv.command, "node");
    assert.ok(srv.args[0].startsWith("${PLUGIN_ROOT}/dist/"));
    assert.ok(!srv.args[0].includes("Users\\"));
  }
});

test("scripts/build.mjs produces valid dist bundles", () => {
  const res = spawnSync(process.execPath, [path.join(ROOT, "scripts", "build.mjs")], {
    cwd: ROOT,
    encoding: "utf8",
    shell: false,
    windowsHide: true,
  });
  assert.equal(res.status, 0, res.stdout + res.stderr);
  assert.ok(fs.statSync(path.join(ROOT, "dist", "dsh-worker.mjs")).size > 10_000);
  assert.ok(fs.statSync(path.join(ROOT, "dist", "opencode-worker.mjs")).size > 10_000);
});

test("buildModelPatchYaml handles provider/model, bare model, and trailing slash", () => {
  const full = buildModelPatchYaml("opencode-go/gpt-5.6-luna");
  assert.match(full, /provider: "opencode-go"/);
  assert.match(full, /model: "gpt-5\.6-luna"/);

  const trailing = buildModelPatchYaml("opencode-go/");
  assert.doesNotMatch(trailing, /provider:/);
  assert.match(trailing, /model: "opencode-go"/);
});

test("NDJSON parsers extract session IDs, detect stream errors, and cap summary at 1500 chars", () => {
  const longText = "あ".repeat(2000);
  const dshOk = parseDshOutput(
    [
      JSON.stringify({ type: "session", sessionId: "session-abc" }),
      JSON.stringify({ type: "final", sessionId: "session-abc", reason: { kind: "completed" }, text: longText }),
    ].join("\n"),
  );
  assert.equal(dshOk.sessionId, "session-abc");
  assert.equal(dshOk.summary.length, 1500);
  assert.equal(dshOk.hasError, false);

  const dshErr = parseDshOutput(
    JSON.stringify({ type: "final", sessionId: "session-err", reason: { kind: "error", error: { message: "429 Too Many Requests" } }, text: "" }),
  );
  assert.equal(dshErr.hasError, true);
  assert.equal(classifyError(dshErr.errorMessages.join("\n")), "rate_limit");

  const ocOk = parseOpencodeOutput(
    [
      JSON.stringify({ type: "step_start", sessionID: "ses_123" }),
      JSON.stringify({ type: "text", sessionID: "ses_123", part: { text: "OK_日本語" } }),
    ].join("\n"),
  );
  assert.equal(ocOk.sessionId, "ses_123");
  assert.equal(ocOk.summary, "OK_日本語");
  assert.equal(ocOk.hasError, false);

  const ocErr = parseOpencodeOutput(
    JSON.stringify({ type: "error", sessionID: "ses_err", error: { message: "Insufficient Balance (402)" } }),
  );
  assert.equal(ocErr.hasError, true);
  assert.equal(classifyError(ocErr.errorMessages.join("\n")), "quota");
});

test("classifyError categorizes rate_limit, quota, auth, region, not_found, and cli_error", () => {
  assert.equal(classifyError("HTTP 429 rate limit exceeded"), "rate_limit");
  assert.equal(classifyError("Insufficient Balance / quota exhausted"), "quota");
  assert.equal(classifyError("MISSING_CREDENTIAL: unauthorized 401"), "auth");
  assert.equal(classifyError("hosted outside Europe and the United States. Select Global"), "region");
  assert.equal(classifyError("ENOENT: command not found"), "not_found");
  assert.equal(classifyError("syntax error"), "cli_error");
});

test("isInternalWorkerFile filters fixed, task-id, and rotated worker files only", () => {
  assert.equal(isInternalWorkerFile(".dsh-task.md"), true);
  assert.equal(isInternalWorkerFile(".dsh-task-a1b2c3d4.md"), true);
  assert.equal(isInternalWorkerFile(".dsh-model-patch-deadbeef.yml"), true);
  assert.equal(isInternalWorkerFile(".dsh-worker.log"), true);
  assert.equal(isInternalWorkerFile(".dsh-worker.log.1"), true);
  assert.equal(isInternalWorkerFile(".opencode-task-1234abcd.md"), true);
  assert.equal(isInternalWorkerFile(".opencode-worker.log.1"), true);
  assert.equal(isInternalWorkerFile("src/app.js"), false);
  assert.equal(isInternalWorkerFile("README.md"), false);
});

test("setup.mjs --doctor passes with exit code 0 in a clean isolated environment (no CLIs installed)", () => {
  const tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), "agy-clean-home-"));
  try {
    const res = spawnSync(process.execPath, [path.join(ROOT, "scripts", "setup.mjs"), "--doctor"], {
      encoding: "utf8",
      shell: false,
      windowsHide: true,
      env: {
        ...process.env,
        HOME: tmpHome,
        USERPROFILE: tmpHome,
        GIT_CONFIG_GLOBAL: path.join(tmpHome, ".gitconfig"),
        PATH: "",
        DSH_BIN: "",
        OPENCODE_BIN: "",
      },
    });
    assert.equal(res.status, 0, res.stdout + res.stderr);
    assert.match(res.stdout, /Bundle present: dist\/dsh-worker\.mjs/);
    assert.match(res.stdout, /Bundle present: dist\/opencode-worker\.mjs/);
    assert.match(res.stdout, /Summary: 0 failure\(s\)/);

    const bad = spawnSync(process.execPath, [path.join(ROOT, "scripts", "setup.mjs"), "--typo-flag"], {
      encoding: "utf8",
      shell: false,
      windowsHide: true,
    });
    assert.equal(bad.status, 1);
    assert.match(bad.stderr, /Unknown option/);
  } finally {
    fs.rmSync(tmpHome, { recursive: true, force: true });
  }
});
