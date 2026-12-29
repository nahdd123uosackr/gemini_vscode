import { cpSync, existsSync, mkdirSync, rmSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { build } from "esbuild";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const out = join(root, "dist");
const publicDir = join(root, "public");

if (existsSync(out)) rmSync(out, { recursive: true });
mkdirSync(out, { recursive: true });

for (const entry of ["background", "content", "popup"]) {
  await build({
    entryPoints: [join(root, "src", `${entry}.ts`)],
    bundle: true,
    platform: "browser",
    format: "iife",
    target: "es2022",
    outfile: join(out, `${entry}.js`),
  });
}

// manifest.json, popup.html/css, _locales/ and icons/ ship as-is.
cpSync(publicDir, out, { recursive: true });
console.log(`browser extension built -> ${out}`);
