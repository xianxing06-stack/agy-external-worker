import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { buildModelPatchYaml, parseDshOutput } from "../src/dsh-worker.js";
import { parseOpencodeOutput, resolveOpencodeBin } from "../src/opencode-worker.js";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

test("plugin.json and mcp_config.json are valid and cross-platform", () => {
  const plugin = JSON.parse(fs.readFileSync(path.join(ROOT, "plugin.json"), "utf8"));
  assert.equal(plugin.name, "agy-external-worker");
  assert.equal(plugin.suggestedPrompts.length, 3);

  const mcp = JSON.parse(fs.readFileSync(path.join(ROOT, "mcp_config.json"), "utf8"));
  assert.deepEqual(Object.keys(mcp.mcpServers), ["dsh", "opencode"]);
  for (const srv of Object.values(mcp.mcpServers)) {
    assert.equal(srv.command, "node");
    assert.ok(srv.args[0].startsWith("${PLUGIN_ROOT}/dist/"));
    assert.ok(!srv.args[0].includes("Users\\"));
  }
});

test("buildModelPatchYaml handles provider/model and trailing slash edge cases", () => {
  const full = buildModelPatchYaml("opencode-go/gpt-5.6-luna");
  assert.match(full, /provider: "opencode-go"/);
  assert.match(full, /model: "gpt-5\.6-luna"/);

  const trailing = buildModelPatchYaml("opencode-go/");
  assert.doesNotMatch(trailing, /provider:/);
  assert.match(trailing, /model: "opencode-go"/);
});

test("NDJSON parsers extract session IDs and truncate summaries to 1500 chars", () => {
  const longText = "あ".repeat(2000);
  const dshNdjson = [
    JSON.stringify({ type: "session", sessionId: "session-abc" }),
    JSON.stringify({ type: "final", sessionId: "session-abc", text: longText }),
  ].join("\n");
  const dshParsed = parseDshOutput(dshNdjson);
  assert.equal(dshParsed.sessionId, "session-abc");
  assert.equal(dshParsed.summary.length, 1500);

  const ocNdjson = [
    JSON.stringify({ type: "step_start", sessionID: "ses_123" }),
    JSON.stringify({ type: "text", sessionID: "ses_123", part: { text: "OK_日本語" } }),
  ].join("\n");
  const ocParsed = parseOpencodeOutput(ocNdjson);
  assert.equal(ocParsed.sessionId, "ses_123");
  assert.equal(ocParsed.summary, "OK_日本語");
});

test("resolveOpencodeBin resolves Windows npm global opencode-ai binary and OPENCODE_BIN", () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "agy-ext-oc-bin-"));
  try {
    const emptyHome = path.join(tmp, "home");
    const npmDir = path.join(tmp, "npm");
    const appDataDir = path.join(tmp, "appdata");
    const npmExe = path.join(npmDir, "node_modules", "opencode-ai", "bin", "opencode.exe");
    const appDataExe = path.join(appDataDir, "npm", "node_modules", "opencode-ai", "bin", "opencode.exe");

    fs.mkdirSync(emptyHome, { recursive: true });
    fs.mkdirSync(path.dirname(npmExe), { recursive: true });
    fs.writeFileSync(path.join(npmDir, "opencode.cmd"), "@echo off\n", "utf8");
    fs.writeFileSync(npmExe, "", "utf8");

    assert.equal(
      resolveOpencodeBin({ env: { OPENCODE_BIN: "/custom/opencode" }, home: emptyHome, isWin: true }),
      "/custom/opencode",
    );

    assert.equal(
      resolveOpencodeBin({
        env: { PATH: npmDir },
        home: emptyHome,
        execPath: path.join(tmp, "node.exe"),
        isWin: true,
      }),
      npmExe,
    );

    fs.mkdirSync(path.dirname(appDataExe), { recursive: true });
    fs.writeFileSync(appDataExe, "", "utf8");
    assert.equal(
      resolveOpencodeBin({
        env: { PATH: "", APPDATA: appDataDir },
        home: emptyHome,
        execPath: path.join(tmp, "node.exe"),
        isWin: true,
      }),
      appDataExe,
    );

    assert.equal(
      resolveOpencodeBin({
        env: { PATH: "" },
        home: emptyHome,
        execPath: path.join(tmp, "node.exe"),
        isWin: true,
      }),
      "opencode",
    );
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

async function withBundleClient(bundleFile, fn) {
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: [path.join(ROOT, "dist", bundleFile)],
  });
  const client = new Client({ name: "smoke-test", version: "1.0.0" });
  await client.connect(transport);
  try {
    await fn(client);
  } finally {
    await client.close();
  }
}

test("bundled dist/dsh-worker.mjs serves MCP tools and validates inputs", async () => {
  await withBundleClient("dsh-worker.mjs", async (client) => {
    const { tools } = await client.listTools();
    assert.deepEqual(
      tools.map((t) => t.name),
      ["dsh_dispatch", "dsh_rework", "dsh_read_log"],
    );

    // Blank workdir must be rejected
    const blank = await client.callTool({ name: "dsh_dispatch", arguments: { workdir: "   ", instructions: "hi" } });
    assert.equal(blank.isError, true);

    // Missing workdir returns structured JSON error
    const missing = JSON.parse(
      (await client.callTool({ name: "dsh_dispatch", arguments: { workdir: path.join(os.tmpdir(), "no-such-dsh-dir-xyz"), instructions: "hi" } }))
        .content[0].text,
    );
    assert.equal(missing.status, "error");
    assert.match(missing.summary, /Invalid workdir/);

    // Missing log returns isError
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "agy-ext-dsh-"));
    try {
      const logRes = await client.callTool({ name: "dsh_read_log", arguments: { workdir: tmp, tail_lines: 10 } });
      assert.equal(logRes.isError, true);
      const reworkRes = JSON.parse(
        (await client.callTool({ name: "dsh_rework", arguments: { workdir: tmp, feedback: "fix" } })).content[0].text,
      );
      assert.equal(reworkRes.status, "error");
      assert.match(reworkRes.summary, /No previous DSH session/);
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });
});

test("bundled dist/opencode-worker.mjs serves MCP tools and validates inputs", async () => {
  await withBundleClient("opencode-worker.mjs", async (client) => {
    const { tools } = await client.listTools();
    assert.deepEqual(
      tools.map((t) => t.name),
      ["opencode_dispatch", "opencode_rework", "opencode_read_log"],
    );

    const blank = await client.callTool({ name: "opencode_dispatch", arguments: { workdir: "  ", instructions: "hi" } });
    assert.equal(blank.isError, true);

    const missing = JSON.parse(
      (await client.callTool({ name: "opencode_dispatch", arguments: { workdir: path.join(os.tmpdir(), "no-such-oc-dir-xyz"), instructions: "hi" } }))
        .content[0].text,
    );
    assert.equal(missing.status, "error");
    assert.match(missing.summary, /Invalid workdir/);
  });
});

test("setup.mjs --doctor runs cleanly and rejects unknown flags", () => {
  const res = spawnSync(process.execPath, [path.join(ROOT, "scripts", "setup.mjs"), "--doctor"], {
    encoding: "utf8",
    shell: false,
    windowsHide: true,
  });
  assert.equal(res.status, 0, res.stdout + res.stderr);
  assert.match(res.stdout, /Bundle present: dist\/dsh-worker\.mjs/);
  assert.match(res.stdout, /Bundle present: dist\/opencode-worker\.mjs/);

  const bad = spawnSync(process.execPath, [path.join(ROOT, "scripts", "setup.mjs"), "--typo-flag"], {
    encoding: "utf8",
    shell: false,
    windowsHide: true,
  });
  assert.equal(bad.status, 1);
  assert.match(bad.stderr, /Unknown option/);

  if (process.platform === "win32") {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "agy-ext-doc-"));
    try {
      const npmDir = path.join(tmp, "npm");
      const exePath = path.join(npmDir, "node_modules", "opencode-ai", "bin", "opencode.exe");
      fs.mkdirSync(path.dirname(exePath), { recursive: true });
      fs.writeFileSync(path.join(npmDir, "opencode.cmd"), "@echo off\n", "utf8");
      fs.writeFileSync(exePath, "", "utf8");

      const winDoc = spawnSync(process.execPath, [path.join(ROOT, "scripts", "setup.mjs"), "--doctor"], {
        encoding: "utf8",
        shell: false,
        windowsHide: true,
        env: { ...process.env, OPENCODE_BIN: "", PATH: npmDir, APPDATA: tmp },
      });
      assert.equal(winDoc.status, 0, winDoc.stdout + winDoc.stderr);
      assert.ok(winDoc.stdout.includes(`OpenCode CLI found: ${exePath}`), winDoc.stdout);
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  }
});
