#!/usr/bin/env node
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const IS_WIN = process.platform === "win32";
const DEFAULT_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
export const IGNORE_ENTRIES = [
  ".dsh-task*.md",
  ".dsh-worker.log*",
  ".dsh-model-patch*.yml",
  ".opencode-task*.md",
  ".opencode-worker.log*",
];
const VALID_FLAGS = new Set(["-h", "--help", "--doctor", "--fix-dsh-profile", "--fix-gitignore", "--install-plugin"]);

export function isRegularFile(filePath) {
  try {
    return fs.statSync(filePath).isFile();
  } catch {
    return false;
  }
}

export function expandHomePath(inputPath, home = os.homedir()) {
  const trimmed = String(inputPath || "").trim();
  if (trimmed === "~") return home;
  if (trimmed.startsWith("~/") || trimmed.startsWith("~\\")) {
    return path.join(home, trimmed.slice(2));
  }
  return trimmed;
}

export function findInPath(names, env = process.env) {
  for (const dir of (env.PATH || "").split(path.delimiter).filter(Boolean)) {
    for (const name of names) {
      const full = path.join(dir, name);
      if (isRegularFile(full)) return full;
    }
  }
  return null;
}

export function findDsh({ root = DEFAULT_ROOT, home = os.homedir(), env = process.env, isWin = IS_WIN } = {}) {
  if (env.DSH_BIN && isRegularFile(env.DSH_BIN)) return env.DSH_BIN;
  const relJs = path.join("node_modules", "@deepseek-ai", "dsh", "lib", "bin.js");
  const dshCmd = isWin ? findInPath(["dsh.cmd"], env) : null;
  const candidates = [
    path.join(root, relJs),
    path.join(home, ".gemini", "antigravity", "mcp-servers", "dsh-worker", relJs),
    ...(dshCmd ? [path.join(path.dirname(dshCmd), relJs)] : []),
    ...(isWin
      ? [
          ...(env.APPDATA ? [path.join(env.APPDATA, "npm", relJs)] : []),
          path.join(path.dirname(process.execPath), relJs),
        ]
      : [
          path.resolve(path.dirname(process.execPath), "..", "lib", relJs),
          path.join("/usr/local/lib", relJs),
          path.join(home, ".npm-global", "lib", relJs),
        ]),
  ];
  return (
    candidates.find((p) => isRegularFile(p)) ||
    findInPath(isWin ? ["dsh.exe", "dsh.cmd", "dsh.bat"] : ["dsh"], env)
  );
}

export function findOpencode({ home = os.homedir(), env = process.env, isWin = IS_WIN } = {}) {
  if (env.OPENCODE_BIN && isRegularFile(env.OPENCODE_BIN)) return env.OPENCODE_BIN;
  const local = isWin
    ? [
        path.join(home, ".local", "bin", "opencode.exe"),
        path.join(home, ".opencode", "bin", "opencode.exe"),
        path.join(home, ".local", "bin", "opencode.cmd"),
      ]
    : [path.join(home, ".local", "bin", "opencode"), path.join(home, ".opencode", "bin", "opencode")];
  return (
    local.find((p) => isRegularFile(p)) ||
    findInPath(isWin ? ["opencode.exe", "opencode.cmd", "opencode.bat"] : ["opencode"], env)
  );
}

function stripYamlComment(line) {
  let quote = null;
  for (let i = 0; i < line.length; i++) {
    const ch = line[i];
    if (quote) {
      if (ch === "\\" && quote === '"') {
        i++;
      } else if (ch === quote) {
        quote = null;
      }
    } else if (ch === '"' || ch === "'") {
      quote = ch;
    } else if (ch === "#" && (i === 0 || /\s/.test(line[i - 1]))) {
      return line.slice(0, i);
    }
  }
  return line;
}

function unquoteYamlScalar(raw) {
  const s = raw.trim();
  if ((s.startsWith('"') && s.endsWith('"')) || (s.startsWith("'") && s.endsWith("'"))) {
    return s.slice(1, -1);
  }
  return s;
}

export function parseRootYamlList(yaml) {
  const lines = String(yaml || "").replace(/^\uFEFF/, "").split(/\r?\n/);
  const active = [];
  for (let i = 0; i < lines.length; i++) {
    const clean = stripYamlComment(lines[i]);
    if (clean.trim()) active.push({ idx: i, clean });
  }

  if (active.length === 0) return { kind: "empty", rootIndent: "", items: [], lines };
  if (active.length === 1 && /^\[\s*\]$/.test(active[0].clean.trim())) {
    return { kind: "empty", rootIndent: "", items: [], lines };
  }

  const firstMatch = active[0].clean.match(/^(\s*)-(?:\s+(.*))?$/);
  if (!firstMatch) return { kind: "invalid", rootIndent: "", items: [], lines };

  const rootIndent = firstMatch[1];
  const itemStarts = [];
  for (const row of active) {
    const m = row.clean.match(/^(\s*)-(?:\s+(.*))?$/);
    if (m && m[1].length === rootIndent.length) {
      itemStarts.push({ lineIdx: row.idx, rest: m[2] || "" });
    } else if (row.clean.match(/^(\s*)/)[1].length <= rootIndent.length && !m) {
      return { kind: "invalid", rootIndent, items: [], lines };
    }
  }

  const items = itemStarts.map((start, pos) => {
    const endIdx = pos + 1 < itemStarts.length ? itemStarts[pos + 1].lineIdx - 1 : lines.length - 1;
    let id = null;
    let disabled = undefined;

    const inspectKv = (kvText) => {
      const kv = kvText.match(/^([A-Za-z0-9_-]+)\s*:\s*(.*)$/);
      if (!kv) return;
      const key = kv[1];
      const val = unquoteYamlScalar(kv[2]);
      if (key === "id") id = val;
      else if (key === "disabled") {
        if (val === "true") disabled = true;
        else if (val === "false") disabled = false;
      }
    };

    if (start.rest) inspectKv(start.rest);
    const propMinIndent = rootIndent.length + 1;
    let propIndent = null;
    for (let li = start.lineIdx + 1; li <= endIdx; li++) {
      const clean = stripYamlComment(lines[li]);
      if (!clean.trim()) continue;
      const indent = clean.match(/^(\s*)/)[1].length;
      if (indent < propMinIndent) continue;
      if (propIndent === null) propIndent = indent;
      if (indent === propIndent) inspectKv(clean.trim());
    }

    return { startIdx: start.lineIdx, endIdx, id, disabled };
  });

  return { kind: "list", rootIndent, items, lines };
}

export function hasEnabledCredentials(yaml) {
  const parsed = parseRootYamlList(yaml);
  if (parsed.kind !== "list") return false;
  const credItems = parsed.items.filter((it) => it.id === "credentials");
  if (credItems.length === 0) return false;
  return credItems[credItems.length - 1].disabled === false;
}

export function updateDshCredentialsYaml(yaml) {
  const parsed = parseRootYamlList(yaml);
  if (parsed.kind === "invalid") {
    throw new Error("cordis.patch.yml root must be a YAML list (array). Refusing to overwrite non-list YAML.");
  }

  const indent = parsed.rootIndent;
  const credLines = [
    `${indent}- id: credentials`,
    `${indent}  name: "@deepseek-ai/dsh-credentials-local"`,
    `${indent}  disabled: false`,
  ];

  if (parsed.kind === "empty") {
    return `# Enabled by agy-external-worker setup\n${credLines.join("\n")}\n`;
  }

  const credItems = parsed.items.filter((it) => it.id === "credentials");
  if (credItems.length === 0) {
    const out = [...credLines, ...parsed.lines];
    return `${out.join("\n").replace(/\n+$/, "")}\n`;
  }

  // Replace last credentials block in-place and drop earlier duplicates so last-wins is deterministic.
  const keepIdx = credItems.length - 1;
  const out = [];
  let cursor = 0;
  for (let i = 0; i < credItems.length; i++) {
    const item = credItems[i];
    out.push(...parsed.lines.slice(cursor, item.startIdx));
    if (i === keepIdx) out.push(...credLines);
    cursor = item.endIdx + 1;
  }
  out.push(...parsed.lines.slice(cursor));
  return `${out.join("\n").replace(/\n+$/, "")}\n`;
}

export function findMissingIgnoreEntries(content) {
  const lines = new Set(
    String(content || "")
      .split(/\r?\n/)
      .map((l) => l.trim())
      .filter((l) => l && !l.startsWith("#")),
  );
  return IGNORE_ENTRIES.filter((entry) => !lines.has(entry));
}

export function fixDshProfile({ home = os.homedir(), log = console } = {}) {
  const patchPath = path.join(home, ".dsh", "profiles", "headless", "cordis.patch.yml");
  fs.mkdirSync(path.dirname(patchPath), { recursive: true });
  const existing = fs.existsSync(patchPath) ? fs.readFileSync(patchPath, "utf8") : "";
  if (hasEnabledCredentials(existing)) {
    log.log(`[OK] DSH headless credentials already enabled: ${patchPath}`);
    return { changed: false, path: patchPath };
  }
  const updated = updateDshCredentialsYaml(existing);
  if (existing.trim()) fs.copyFileSync(patchPath, `${patchPath}.bak`);
  fs.writeFileSync(patchPath, updated, "utf8");
  log.log(`[UPDATED] Enabled credentials in ${patchPath}`);
  return { changed: true, path: patchPath };
}

function getGlobalExcludesFile(env = process.env) {
  const res = spawnSync("git", ["config", "--global", "core.excludesfile"], {
    encoding: "utf8",
    shell: false,
    windowsHide: true,
    env,
  });
  return { ok: res.status === 0, value: (res.stdout || "").trim() };
}

export function fixGitignore({ home = os.homedir(), env = process.env, log = console } = {}) {
  let ignorePath = getGlobalExcludesFile(env).value;
  if (!ignorePath) {
    ignorePath = path.join(home, ".gitignore_global");
    const setRes = spawnSync("git", ["config", "--global", "core.excludesfile", ignorePath], {
      encoding: "utf8",
      shell: false,
      windowsHide: true,
      env,
    });
    if (setRes.status !== 0) {
      log.error(`[FAIL] Could not set git core.excludesfile: ${setRes.stderr}`);
      return { ok: false, path: ignorePath };
    }
  } else {
    ignorePath = expandHomePath(ignorePath, home);
  }

  fs.mkdirSync(path.dirname(ignorePath), { recursive: true });
  const current = fs.existsSync(ignorePath) ? fs.readFileSync(ignorePath, "utf8") : "";
  const missing = findMissingIgnoreEntries(current);
  if (missing.length === 0) {
    log.log(`[OK] Global gitignore already contains all worker entries: ${ignorePath}`);
    return { ok: true, changed: false, path: ignorePath };
  }
  const prefix = current && !current.endsWith("\n") ? "\n" : "";
  fs.appendFileSync(ignorePath, `${prefix}# agy-external-worker\n${missing.join("\n")}\n`, "utf8");
  log.log(`[UPDATED] Added ${missing.join(", ")} to ${ignorePath}`);
  return { ok: true, changed: true, path: ignorePath };
}

function syncDirectoryInPlace(srcDir, dstDir) {
  fs.mkdirSync(dstDir, { recursive: true });
  const expected = new Set(fs.readdirSync(srcDir));
  for (const name of fs.readdirSync(dstDir)) {
    if (!expected.has(name)) {
      fs.rmSync(path.join(dstDir, name), { recursive: true, force: true });
    }
  }
  for (const name of expected) {
    const srcPath = path.join(srcDir, name);
    const dstPath = path.join(dstDir, name);
    if (fs.statSync(srcPath).isDirectory()) {
      if (fs.existsSync(dstPath) && !fs.statSync(dstPath).isDirectory()) fs.rmSync(dstPath, { force: true });
      syncDirectoryInPlace(srcPath, dstPath);
    } else {
      if (fs.existsSync(dstPath) && fs.statSync(dstPath).isDirectory()) fs.rmSync(dstPath, { recursive: true, force: true });
      fs.copyFileSync(srcPath, dstPath);
    }
  }
}

export function installPlugin({ root = DEFAULT_ROOT, home = os.homedir(), log = console } = {}) {
  const pluginsDir = path.join(home, ".gemini", "config", "plugins");
  const target = path.join(pluginsDir, "agy-external-worker");
  for (const rel of ["dist/dsh-worker.mjs", "dist/opencode-worker.mjs"]) {
    if (!isRegularFile(path.join(root, rel))) {
      throw new Error(`Missing ${rel}. Run "npm install && npm run build" first.`);
    }
  }

  fs.mkdirSync(pluginsDir, { recursive: true });
  const staging = path.join(pluginsDir, `.agy-external-worker.staging-${process.pid}-${Date.now()}`);
  try {
    fs.mkdirSync(path.join(staging, "scripts"), { recursive: true });
    for (const item of ["plugin.json", "mcp_config.json", "README.md", "LICENSE", "dist", "skills"]) {
      const src = path.join(root, item);
      if (fs.existsSync(src)) fs.cpSync(src, path.join(staging, item), { recursive: true, force: true });
    }
    fs.copyFileSync(path.join(root, "scripts", "setup.mjs"), path.join(staging, "scripts", "setup.mjs"));

    let swapped = false;
    try {
      if (fs.existsSync(target)) fs.rmSync(target, { recursive: true, force: true });
      fs.renameSync(staging, target);
      swapped = true;
    } catch (err) {
      if (err?.code !== "EPERM" && err?.code !== "EBUSY") throw err;
    }
    if (!swapped) {
      syncDirectoryInPlace(staging, target);
      fs.rmSync(staging, { recursive: true, force: true });
    }
  } catch (err) {
    fs.rmSync(staging, { recursive: true, force: true });
    throw err;
  }

  log.log(`[INSTALLED] Clean plugin installed to ${target}`);
  log.log("Restart Antigravity (or reload MCP servers) to activate.");
  return { target };
}

export function runDoctor({ root = DEFAULT_ROOT, home = os.homedir(), env = process.env, isWin = IS_WIN, log = console } = {}) {
  log.log("=== agy-external-worker doctor ===");
  let warnings = 0;
  let failures = 0;
  const ok = (m) => log.log(`[OK]   ${m}`);
  const warn = (m) => { warnings++; log.log(`[WARN] ${m}`); };
  const fail = (m) => { failures++; log.log(`[FAIL] ${m}`); };

  const [maj, min] = process.versions.node.split(".").map(Number);
  const dshNodeReady = maj > 24 || (maj === 24 && min >= 9);
  if (dshNodeReady) ok(`Node.js v${process.versions.node} (plugin >=20 & DSH >=24.9 ready)`);
  else if (maj >= 20) ok(`Node.js v${process.versions.node} (plugin & OpenCode ready; DSH CLI requires >=24.9.0)`);
  else fail(`Node.js v${process.versions.node} (requires >=20.0.0)`);

  const gitRes = spawnSync("git", ["--version"], { encoding: "utf8", shell: false, windowsHide: true, env });
  if (gitRes.status === 0) ok(`Git: ${(gitRes.stdout || "").trim()}`);
  else warn("Git not found on PATH (changed_files and diff_stat will be empty)");

  for (const file of ["dist/dsh-worker.mjs", "dist/opencode-worker.mjs"]) {
    if (isRegularFile(path.join(root, file))) ok(`Bundle present: ${file}`);
    else fail(`Missing bundle: ${file} -> run "npm install && npm run build"`);
  }

  const dsh = findDsh({ root, home, env, isWin });
  if (dsh) {
    ok(`DSH CLI found: ${dsh}`);
    if (!dshNodeReady) warn(`DSH CLI requires Node.js >=24.9.0 (current: v${process.versions.node})`);
    const credFile = path.join(home, ".dsh", ".credentials.yaml");
    if (isRegularFile(credFile)) ok(`DSH credentials store present: ${credFile}`);
    else warn("~/.dsh/.credentials.yaml not found (configure via DeepSeek Harness Desktop/Web or env vars)");

    const patchPath = path.join(home, ".dsh", "profiles", "headless", "cordis.patch.yml");
    const patchText = isRegularFile(patchPath) ? fs.readFileSync(patchPath, "utf8") : "";
    if (hasEnabledCredentials(patchText)) {
      ok("DSH headless profile enables local credentials");
    } else {
      warn('DSH headless credentials disabled by default -> run "node scripts/setup.mjs --fix-dsh-profile"');
    }
  } else {
    warn('DSH CLI not found -> install with "npm install -g @deepseek-ai/dsh" (or use OpenCode only)');
  }

  const oc = findOpencode({ home, env, isWin });
  if (oc) ok(`OpenCode CLI found: ${oc}`);
  else warn("OpenCode CLI not found -> install from https://opencode.ai (optional if DSH is primary)");

  const rawGi = getGlobalExcludesFile(env).value;
  const giPath = rawGi ? expandHomePath(rawGi, home) : "";
  const giText = giPath && isRegularFile(giPath) ? fs.readFileSync(giPath, "utf8") : "";
  const missingIg = findMissingIgnoreEntries(giText);
  if (giPath && missingIg.length === 0) ok(`Global gitignore covers all worker files: ${giPath}`);
  else warn(`Global gitignore missing ${missingIg.join(", ")} -> run "node scripts/setup.mjs --fix-gitignore"`);

  const installedPlugin = path.join(home, ".gemini", "config", "plugins", "agy-external-worker", "plugin.json");
  if (isRegularFile(installedPlugin)) ok(`Installed in Antigravity plugins: ${path.dirname(installedPlugin)}`);
  else warn('Not yet installed in ~/.gemini/config/plugins -> run "node scripts/setup.mjs --install-plugin"');

  log.log(`\nSummary: ${failures} failure(s), ${warnings} warning(s)`);
  return { failures, warnings };
}

function isMain() {
  if (!process.argv[1]) return false;
  const norm = (p) => (IS_WIN ? p.toLowerCase() : p);
  try {
    return norm(fs.realpathSync(process.argv[1])) === norm(fs.realpathSync(fileURLToPath(import.meta.url)));
  } catch {
    return norm(path.resolve(process.argv[1])) === norm(fileURLToPath(import.meta.url));
  }
}

if (isMain()) {
  const rawArgs = process.argv.slice(2);
  const unknown = rawArgs.filter((a) => !VALID_FLAGS.has(a));
  if (unknown.length > 0) {
    console.error(`[FAIL] Unknown option(s): ${unknown.join(", ")}. Run "node scripts/setup.mjs --help" for valid options.`);
    process.exit(1);
  }
  const args = new Set(rawArgs);
  if (args.has("-h") || args.has("--help")) {
    console.log(`agy-external-worker setup & diagnostics

Usage:
  node scripts/setup.mjs [options]

Options:
  --doctor           Run read-only environment health checks (default)
  --fix-dsh-profile  Enable local credentials in ~/.dsh/profiles/headless/cordis.patch.yml
  --fix-gitignore    Add worker temp/log patterns to global gitignore
  --install-plugin   Clean-install this plugin into ~/.gemini/config/plugins/agy-external-worker
  -h, --help         Show this help
`);
    process.exit(0);
  }

  try {
    if (args.has("--fix-dsh-profile")) fixDshProfile();
    if (args.has("--fix-gitignore")) fixGitignore();
    if (args.has("--install-plugin")) installPlugin();
  } catch (err) {
    console.error(`[FAIL] ${err.message}`);
    process.exit(1);
  }

  const { failures } = runDoctor();
  if (failures > 0) process.exit(1);
}
