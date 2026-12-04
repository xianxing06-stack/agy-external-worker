import { build } from "esbuild";
import fsp from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const distDir = path.join(root, "dist");
await fsp.mkdir(distDir, { recursive: true });

const banner = {
  js: 'import { createRequire as __createRequire } from "node:module"; const require = __createRequire(import.meta.url);',
};

for (const name of ["dsh-worker", "opencode-worker"]) {
  const outfile = path.join(distDir, `${name}.mjs`);
  await build({
    entryPoints: [path.join(root, "src", `${name}.js`)],
    outfile,
    bundle: true,
    platform: "node",
    format: "esm",
    target: "node20",
    banner,
    logLevel: "info",
  });
}
