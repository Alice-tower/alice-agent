import { build } from "esbuild";
import { mkdir, copyFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { resolve } from "node:path";

const root = fileURLToPath(new URL("../", import.meta.url));
const outdir = resolve(root, "dist/desktop");
await mkdir(outdir, { recursive: true });
await Promise.all([
  build({ entryPoints: [resolve(root, "src/desktop/main.ts")], outfile: resolve(outdir, "main.cjs"), bundle: true, platform: "node", format: "cjs", target: "node22", external: ["electron"] }),
  build({ entryPoints: [resolve(root, "src/desktop/preload.ts")], outfile: resolve(outdir, "preload.cjs"), bundle: true, platform: "node", format: "cjs", target: "node22", external: ["electron"] }),
  build({ entryPoints: [resolve(root, "src/desktop/renderer.ts")], outfile: resolve(outdir, "renderer.js"), bundle: true, platform: "browser", target: "chrome140" }),
  build({ entryPoints: [resolve(root, "src/desktop/style.css")], outfile: resolve(outdir, "style.css"), bundle: true, target: "chrome140" }),
  copyFile(resolve(root, "src/desktop/index.html"), resolve(outdir, "index.html")),
]);
console.log("Electron desktop built.");
