import fs from "node:fs";
import path from "node:path";
import { build } from "esbuild";

/**
 * Emits CommonJS (.cjs + .d.cts) and direct browser <script> global IIFE builds
 * alongside the primary tsc ESM output in dist/.
 */

const distDir = path.resolve("dist");
const browserDir = path.join(distDir, "browser");
fs.mkdirSync(browserDir, { recursive: true });

// 1. CommonJS entrypoints (external leaflet)
await build({
  entryPoints: ["src/index.ts"],
  bundle: true,
  format: "cjs",
  platform: "neutral",
  target: "es2022",
  external: ["leaflet"],
  outfile: "dist/index.cjs",
});

await build({
  entryPoints: ["src/sprites/index.ts"],
  bundle: true,
  format: "cjs",
  platform: "neutral",
  target: "es2022",
  outfile: "dist/sprites/index.cjs",
});

// Emit CJS type declarations (.d.cts) mirroring the ESM .d.ts entrypoints
fs.writeFileSync(
  path.join(distDir, "index.d.cts"),
  `export * from "./index.js";\n`,
  "utf8",
);
fs.writeFileSync(
  path.join(distDir, "sprites", "index.d.cts"),
  `export * from "./index.js";\n`,
  "utf8",
);

// 2. Direct browser <script> global IIFE builds
// Maps `import L from "leaflet"` to global `window.L` (standard Leaflet CDN script usage).
const globalLeafletPlugin = {
  name: "global-leaflet",
  setup(b) {
    b.onResolve({ filter: /^leaflet$/ }, () => ({
      path: "leaflet",
      namespace: "global-leaflet",
    }));
    b.onLoad({ filter: /.*/, namespace: "global-leaflet" }, () => ({
      contents: `
        const L = globalThis.L;
        if (!L) {
          throw new Error("leaflet-sprite-layer: global L (Leaflet) must be loaded before leaflet-sprite-layer.global.js");
        }
        export default L;
      `,
      loader: "js",
    }));
  },
};

const browserBannerFooter = {
  js: `/* Attach L.SpriteLayer and L.spriteLayer onto global Leaflet when present */`,
};

const browserEntrySource = `
export * from "./src/index.ts";
import { SpriteLayer, createSpriteLayer } from "./src/index.ts";
if (typeof globalThis !== "undefined" && globalThis.L) {
  globalThis.L.SpriteLayer = SpriteLayer;
  globalThis.L.spriteLayer = createSpriteLayer;
}
`;

for (const minify of [false, true]) {
  const suffix = minify ? ".min.js" : ".js";
  await build({
    stdin: {
      contents: browserEntrySource,
      resolveDir: process.cwd(),
      loader: "ts",
    },
    bundle: true,
    format: "iife",
    globalName: "LeafletSpriteLayer",
    platform: "browser",
    target: "es2022",
    minify,
    plugins: [globalLeafletPlugin],
    banner: browserBannerFooter,
    outfile: `dist/browser/leaflet-sprite-layer.global${suffix}`,
  });

  await build({
    entryPoints: ["src/sprites/index.ts"],
    bundle: true,
    format: "iife",
    globalName: "LeafletSpriteLayerSprites",
    platform: "browser",
    target: "es2022",
    minify,
    outfile: `dist/browser/leaflet-sprite-layer-sprites.global${suffix}`,
  });
}

console.log("build-formats PASS — emitted CJS (.cjs/.d.cts) and browser global (.global.js/.global.min.js)");
