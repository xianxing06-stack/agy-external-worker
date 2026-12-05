#!/usr/bin/env node
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const IS_WIN = process.platform === "win32";
const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const HOME = os.homedir();
const IGNORE_ENTRIES = [
  ".dsh-task.md",
  ".dsh-worker.log",
  ".dsh-model-patch.yml",
  ".opencode-task.md",
  ".opencode-worker.log",
];

const VALID_FLAGS = new Set(["-h", "--help", "--doctor", "--fix-dsh-profile", "--fix-gitignore", "--install-plugin"]);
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
  --fix-gitignore    Add worker temp/log files to global gitignore
  --install-plugin   Install this plugin into ~/.gemini/config/plugins/agy-external-worker
  -h, --help         Show this help
`);
  process.exit(0);
}

function findInPath(names) {
  for (const dir of (process.env.PATH || "").split(path.delimiter).filter(Boolean)) {
    for (const name of names) {
      const full = path.join(dir, name);
      if (fs.existsSync(full)) return full;
    }
  }
  return null;
}

function findDsh() {
  if (process.env.DSH_BIN && fs.existsSync(process.env.DSH_BIN)) return process.env.DSH_BIN;
  const relJs = path.join("node_modules", "@deepseek-ai", "dsh", "lib", "bin.js");
  const dshCmd = IS_WIN ? findInPath(["dsh.cmd"]) : null;
  const candidates = [
    path.join(ROOT, relJs),
    path.join(HOME, ".gemini", "antigravity", "mcp-servers", "dsh-worker", relJs),
    ...(dshCmd ? [path.join(path.dirname(dshCmd), relJs)] : []),
    ...(IS_WIN
      ? [
          ...(process.env.APPDATA ? [path.join(process.env.APPDATA, "npm", relJs)] : []),
          path.join(path.dirname(process.execPath), relJs),
        ]
      : [
          path.resolve(path.dirname(process.execPath), "..", "lib", relJs),
          path.join("/usr/local/lib", relJs),
          path.join(HOME, ".npm-global", "lib", relJs),
        ]),
  ];
  return candidates.find((p) => fs.existsSync(p)) || (!IS_WIN ? findInPath(["dsh"]) : null);
}

function findOpencode() {
  if (process.env.OPENCODE_BIN && fs.existsSync(process.env.OPENCODE_BIN)) return process.env.OPENCODE_BIN;
  const local = IS_WIN
    ? [path.join(HOME, ".local", "bin", "opencode.exe"), path.join(HOME, ".opencode", "bin", "opencode.exe")]
    : [path.join(HOME, ".local", "bin", "opencode"), path.join(HOME, ".opencode", "bin", "opencode")];
  const direct = local.find((p) => fs.existsSync(p)) || findInPath(IS_WIN ? ["opencode.exe"] : ["opencode"]);
  if (direct || !IS_WIN) return direct;

  const relExe = path.join("node_modules", "opencode-ai", "bin", "opencode.exe");
  const ocCmd = findInPath(["opencode.cmd"]);
  const npmCandidates = [
    ...(ocCmd ? [path.join(path.dirname(ocCmd), relExe)] : []),
    ...(process.env.APPDATA ? [path.join(process.env.APPDATA, "npm", relExe)] : []),
    path.join(path.dirname(process.execPath), relExe),
  ];
  return npmCandidates.find((p) => fs.existsSync(p)) || null;
}

const hasEnabledCredentials = (yaml) =>
  /-\s+id:\s*credentials\b[\s\S]*?(?=\n-\s+id:|$)/.test(yaml) &&
  /-\s+id:\s*credentials\b[\s\S]*?disabled:\s*false\b/.test(
    (yaml.match(/-\s+id:\s*credentials\b[\s\S]*?(?=\n-\s+id:|$)/) || [""])[0],
  );

function fixDshProfile() {
  const patchPath = path.join(HOME, ".dsh", "profiles", "headless", "cordis.patch.yml");
  fs.mkdirSync(path.dirname(patchPath), { recursive: true });
  const existing = fs.existsSync(patchPath) ? fs.readFileSync(patchPath, "utf8") : "";
  if (hasEnabledCredentials(existing)) {
    console.log(`[OK] DSH headless credentials already enabled: ${patchPath}`);
    return;
  }
  const credEntry = [
    "- id: credentials",
    '  name: "@deepseek-ai/dsh-credentials-local"',
    "  disabled: false",
  ].join("\n");
  if (existing && !/^\s*\[\s*\]\s*$/m.test(existing.replace(/^#.*$/gm, "").trim())) {
    fs.copyFileSync(patchPath, `${patchPath}.bak`);
    fs.writeFileSync(patchPath, `${credEntry}\n${existing}`, "utf8");
  } else {
    fs.writeFileSync(patchPath, `# Enabled by agy-external-worker setup\n${credEntry}\n`, "utf8");
  }
  console.log(`[UPDATED] Enabled credentials in ${patchPath}`);
}

function fixGitignore() {
  const res = spawnSync("git", ["config", "--global", "core.excludesfile"], { encoding: "utf8", shell: false, windowsHide: true });
  let ignorePath = (res.stdout || "").trim();
  if (!ignorePath) {
    ignorePath = path.join(HOME, ".gitignore_global");
    const setRes = spawnSync("git", ["config", "--global", "core.excludesfile", ignorePath], { encoding: "utf8", shell: false, windowsHide: true });
    if (setRes.status !== 0) {
      console.error(`[FAIL] Could not set git core.excludesfile: ${setRes.stderr}`);
      return;
    }
  } else if (ignorePath.startsWith("~/")) {
    ignorePath = path.join(HOME, ignorePath.slice(2));
  }
  const current = fs.existsSync(ignorePath) ? fs.readFileSync(ignorePath, "utf8") : "";
  const lines = new Set(current.split(/\r?\n/).map((l) => l.trim()));
  const missing = IGNORE_ENTRIES.filter((e) => !lines.has(e));
  if (missing.length === 0) {
    console.log(`[OK] Global gitignore already contains all worker entries: ${ignorePath}`);
    return;
  }
  const prefix = current && !current.endsWith("\n") ? "\n" : "";
  fs.appendFileSync(ignorePath, `${prefix}# agy-external-worker\n${missing.join("\n")}\n`, "utf8");
  console.log(`[UPDATED] Added ${missing.join(", ")} to ${ignorePath}`);
}

function installPlugin() {
  const target = path.join(HOME, ".gemini", "config", "plugins", "agy-external-worker");
  for (const rel of ["dist/dsh-worker.mjs", "dist/opencode-worker.mjs"]) {
    if (!fs.existsSync(path.join(ROOT, rel))) {
      console.error(`[FAIL] Missing ${rel}. Run "npm install && npm run build" first.`);
      process.exit(1);
    }
  }
  fs.mkdirSync(path.join(target, "scripts"), { recursive: true });
  for (const item of ["plugin.json", "mcp_config.json", "README.md", "LICENSE", "dist", "skills"]) {
    const src = path.join(ROOT, item);
    if (fs.existsSync(src)) fs.cpSync(src, path.join(target, item), { recursive: true, force: true });
  }
  fs.copyFileSync(path.join(ROOT, "scripts", "setup.mjs"), path.join(target, "scripts", "setup.mjs"));
  console.log(`[INSTALLED] Plugin copied to ${target}`);
  console.log("Restart Antigravity (or reload MCP servers) to activate.");
}

function runDoctor() {
  console.log("=== agy-external-worker doctor ===");
  let warnings = 0;
  let failures = 0;
  const ok = (m) => console.log(`[OK]   ${m}`);
  const warn = (m) => { warnings++; console.log(`[WARN] ${m}`); };
  const fail = (m) => { failures++; console.log(`[FAIL] ${m}`); };

  const [maj, min] = process.versions.node.split(".").map(Number);
  if (maj > 24 || (maj === 24 && min >= 9)) ok(`Node.js v${process.versions.node} (DSH & OpenCode ready)`);
  else if (maj >= 20) warn(`Node.js v${process.versions.node} (OpenCode ready, DSH requires >= 24.9.0)`);
  else fail(`Node.js v${process.versions.node} (requires >= 20.0.0)`);

  const gitRes = spawnSync("git", ["--version"], { encoding: "utf8", shell: false, windowsHide: true });
  if (gitRes.status === 0) ok(`Git: ${(gitRes.stdout || "").trim()}`);
  else warn("Git not found on PATH (changed_files will be empty)");

  for (const file of ["dist/dsh-worker.mjs", "dist/opencode-worker.mjs"]) {
    if (fs.existsSync(path.join(ROOT, file))) ok(`Bundle present: ${file}`);
    else fail(`Missing bundle: ${file} -> run "npm install && npm run build"`);
  }

  const dsh = findDsh();
  if (dsh) {
    ok(`DSH CLI found: ${dsh}`);
    const credFile = path.join(HOME, ".dsh", ".credentials.yaml");
    if (fs.existsSync(credFile)) ok(`DSH credentials store present: ${credFile}`);
    else warn("~/.dsh/.credentials.yaml not found (configure via DeepSeek Harness Desktop/Web or env vars)");

    const patchPath = path.join(HOME, ".dsh", "profiles", "headless", "cordis.patch.yml");
    const patchText = fs.existsSync(patchPath) ? fs.readFileSync(patchPath, "utf8") : "";
    if (hasEnabledCredentials(patchText)) {
      ok("DSH headless profile enables local credentials");
    } else {
      warn('DSH headless credentials disabled by default -> run "node scripts/setup.mjs --fix-dsh-profile"');
    }
  } else {
    warn('DSH CLI not found -> install with "npm install -g @deepseek-ai/dsh" (or use OpenCode only)');
  }

  const oc = findOpencode();
  if (oc) ok(`OpenCode CLI found: ${oc}`);
  else warn("OpenCode CLI not found -> install from https://opencode.ai (optional if DSH is primary)");

  const gi = spawnSync("git", ["config", "--global", "core.excludesfile"], { encoding: "utf8", shell: false, windowsHide: true });
  const giPath = (gi.stdout || "").trim().replace(/^~\//, `${HOME}${path.sep}`);
  const giText = giPath && fs.existsSync(giPath) ? fs.readFileSync(giPath, "utf8") : "";
  const missingIg = IGNORE_ENTRIES.filter((e) => !giText.includes(e));
  if (giPath && missingIg.length === 0) ok(`Global gitignore covers all worker files: ${giPath}`);
  else warn(`Global gitignore missing ${missingIg.join(", ")} -> run "node scripts/setup.mjs --fix-gitignore"`);

  const installedPlugin = path.join(HOME, ".gemini", "config", "plugins", "agy-external-worker", "plugin.json");
  if (fs.existsSync(installedPlugin)) ok(`Installed in Antigravity plugins: ${path.dirname(installedPlugin)}`);
  else warn('Not yet installed in ~/.gemini/config/plugins -> run "node scripts/setup.mjs --install-plugin"');

  console.log(`\nSummary: ${failures} failure(s), ${warnings} warning(s)`);
  if (failures > 0) process.exitCode = 1;
}

if (args.has("--fix-dsh-profile")) fixDshProfile();
if (args.has("--fix-gitignore")) fixGitignore();
if (args.has("--install-plugin")) installPlugin();
runDoctor();
