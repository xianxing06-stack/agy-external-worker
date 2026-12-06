import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import {
  IGNORE_ENTRIES,
  expandHomePath,
  findDsh,
  findInPath,
  findMissingIgnoreEntries,
  findOpencode,
  fixDshProfile,
  fixGitignore,
  hasEnabledCredentials,
  installPlugin,
  runDoctor,
  updateDshCredentialsYaml,
} from "../scripts/setup.mjs";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const silentLog = { log() {}, error() {} };

test("hasEnabledCredentials handles indentation, comments, sibling plugins, and last-wins", () => {
  assert.equal(
    hasEnabledCredentials(`
- id: credentials
  name: "@deepseek-ai/dsh-credentials-local"
  disabled: false
`),
    true,
  );

  // Indented list where NEXT item has disabled: false must NOT leak into credentials
  assert.equal(
    hasEnabledCredentials(`
  - id: credentials
    name: "@deepseek-ai/dsh-credentials-local"
    disabled: true
  - id: other-plugin
    disabled: false
`),
    false,
  );

  // Commented out disabled: false must NOT count as enabled
  assert.equal(
    hasEnabledCredentials(`
- id: credentials
  name: "@deepseek-ai/dsh-credentials-local"
  # disabled: false
  disabled: true
`),
    false,
  );

  // Last-wins duplicate: earlier false overridden by later true -> false
  assert.equal(
    hasEnabledCredentials(`
- id: credentials
  disabled: false
- id: credentials
  disabled: true
`),
    false,
  );

  // UTF-8 BOM written by Windows PowerShell must still parse cleanly
  assert.equal(hasEnabledCredentials("\uFEFF- id: credentials\n  disabled: false\n"), true);

  // Non-array root YAML must return false
  assert.equal(hasEnabledCredentials("id: credentials\ndisabled: false\n"), false);
});

test("updateDshCredentialsYaml and fixDshProfile replace disabled:true without duplicating and reject non-list YAML", () => {
  const replaced = updateDshCredentialsYaml(`
- id: agent-default-model
  config:
    model: deepseek-flash
- id: credentials
  name: "@deepseek-ai/dsh-credentials-local"
  disabled: true
`);
  assert.equal(hasEnabledCredentials(replaced), true);
  assert.equal((replaced.match(/id:\s*credentials/g) || []).length, 1);
  assert.match(replaced, /agent-default-model/);

  // Non-list root must throw instead of corrupting file
  assert.throws(() => updateDshCredentialsYaml("foo: bar\nbaz: 1\n"), /YAML list/);

  const tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), "agy-setup-dsh-"));
  try {
    const patchPath = path.join(tmpHome, ".dsh", "profiles", "headless", "cordis.patch.yml");
    fs.mkdirSync(path.dirname(patchPath), { recursive: true });
    fs.writeFileSync(patchPath, "- id: credentials\n  disabled: true\n", "utf8");

    const res1 = fixDshProfile({ home: tmpHome, log: silentLog });
    assert.equal(res1.changed, true);
    assert.ok(fs.existsSync(`${patchPath}.bak`));
    assert.equal(hasEnabledCredentials(fs.readFileSync(patchPath, "utf8")), true);

    const res2 = fixDshProfile({ home: tmpHome, log: silentLog });
    assert.equal(res2.changed, false);
  } finally {
    fs.rmSync(tmpHome, { recursive: true, force: true });
  }
});

test("expandHomePath, findMissingIgnoreEntries, and fixGitignore handle ~\\ paths, comments, and missing parent dirs", () => {
  const fakeHome = path.join(os.tmpdir(), "fake-home");
  assert.equal(expandHomePath("~/a/b", fakeHome), path.join(fakeHome, "a/b"));
  assert.equal(expandHomePath("~\\a\\b", fakeHome), path.join(fakeHome, "a\\b"));
  assert.equal(expandHomePath("~", fakeHome), fakeHome);

  // Commented entry must still be reported as missing (consistent with doctor)
  const missing = findMissingIgnoreEntries("# .dsh-task*.md\n.dsh-worker.log*\n");
  assert.ok(missing.includes(".dsh-task*.md"));
  assert.ok(!missing.includes(".dsh-worker.log*"));

  const tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), "agy-setup-gi-"));
  try {
    const gitConfig = path.join(tmpHome, ".gitconfig");
    const env = { ...process.env, HOME: tmpHome, USERPROFILE: tmpHome, GIT_CONFIG_GLOBAL: gitConfig };
    // Point excludesfile to a nested non-existent directory with tilde prefix
    const setRes = spawnSync("git", ["config", "--global", "core.excludesfile", "~/.config/git/ignore"], {
      encoding: "utf8",
      shell: false,
      windowsHide: true,
      env,
    });
    assert.equal(setRes.status, 0, setRes.stderr);

    const fixRes = fixGitignore({ home: tmpHome, env, log: silentLog });
    assert.equal(fixRes.ok, true);
    assert.equal(fixRes.changed, true);
    const expectedPath = path.join(tmpHome, ".config", "git", "ignore");
    assert.ok(fs.existsSync(expectedPath));
    const content = fs.readFileSync(expectedPath, "utf8");
    assert.deepEqual(findMissingIgnoreEntries(content), []);

    // Verify runDoctor agrees (no gitignore warning!)
    const logs = [];
    runDoctor({ root: ROOT, home: tmpHome, env, log: { log: (m) => logs.push(m), error: (m) => logs.push(m) } });
    assert.ok(logs.some((l) => l.includes("[OK]   Global gitignore covers all worker files")));
    assert.equal(IGNORE_ENTRIES.every((e) => content.includes(e)), true);
  } finally {
    fs.rmSync(tmpHome, { recursive: true, force: true });
  }
});

test("findInPath, findDsh, and findOpencode ignore directories and detect Windows .cmd/.bat fallbacks", () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "agy-path-test-"));
  try {
    const binDir = path.join(tmpDir, "bin");
    fs.mkdirSync(binDir, { recursive: true });
    // Create a DIRECTORY named opencode.exe — must be ignored!
    fs.mkdirSync(path.join(binDir, "opencode.exe"));
    fs.writeFileSync(path.join(binDir, "opencode.cmd"), "@echo off\n", "utf8");
    fs.writeFileSync(path.join(binDir, "dsh.cmd"), "@echo off\n", "utf8");

    const env = { PATH: binDir, APPDATA: path.join(tmpDir, "empty-appdata") };
    assert.equal(findInPath(["opencode.exe"], env), null);
    assert.equal(findOpencode({ home: tmpDir, env, isWin: true }), path.join(binDir, "opencode.cmd"));
    assert.equal(findDsh({ root: tmpDir, home: tmpDir, env, isWin: true }), path.join(binDir, "dsh.cmd"));
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("installPlugin performs clean replacement and removes stale files from older installs", () => {
  const tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), "agy-install-test-"));
  try {
    const target = path.join(tmpHome, ".gemini", "config", "plugins", "agy-external-worker");
    fs.mkdirSync(path.join(target, "scripts"), { recursive: true });
    fs.writeFileSync(path.join(target, "obsolete-old-file.txt"), "stale", "utf8");
    fs.writeFileSync(path.join(target, "scripts", "build.mjs"), "stale-build", "utf8");

    installPlugin({ root: ROOT, home: tmpHome, log: silentLog });

    assert.equal(fs.existsSync(path.join(target, "obsolete-old-file.txt")), false);
    assert.equal(fs.existsSync(path.join(target, "scripts", "build.mjs")), false);
    assert.equal(fs.existsSync(path.join(target, "scripts", "setup.mjs")), true);
    assert.equal(fs.existsSync(path.join(target, "dist", "dsh-worker.mjs")), true);
    assert.equal(fs.existsSync(path.join(target, "dist", "opencode-worker.mjs")), true);
    assert.equal(fs.existsSync(path.join(target, "plugin.json")), true);
  } finally {
    fs.rmSync(tmpHome, { recursive: true, force: true });
  }
});
