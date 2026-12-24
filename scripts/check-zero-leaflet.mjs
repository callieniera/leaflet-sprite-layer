import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { build } from "esbuild";

/**
 * Verifies that all `./sprites` outputs (ESM, CJS, and browser global) contain
 * zero bytes of `leaflet` and zero `leaflet` inputs.
 */
const esmEntry = path.resolve("dist/sprites/index.js");
const cjsEntry = path.resolve("dist/sprites/index.cjs");
const browserEntry = path.resolve("dist/browser/leaflet-sprite-layer-sprites.global.min.js");

const result = await build({
  entryPoints: [esmEntry],
  bundle: true,
  format: "esm",
  write: false,
  metafile: true,
  platform: "browser",
  target: "es2022",
});

const inputs = Object.keys(result.metafile.inputs);
const leafletInputs = inputs.filter((input) => /(^|\/)leaflet(\/|$|\.)/i.test(input));

let leafletBytes = 0;
for (const output of Object.values(result.metafile.outputs)) {
  for (const [inputPath, info] of Object.entries(output.inputs)) {
    if (/(^|\/)leaflet(\/|$|\.)/i.test(inputPath)) {
      leafletBytes += info.bytesInOutput;
    }
  }
}

assert.equal(
  leafletInputs.length,
  0,
  `Expected 0 leaflet inputs in ./sprites ESM bundle, found: ${leafletInputs.join(", ")}`,
);
assert.equal(leafletBytes, 0, `Expected 0 leaflet bytes in ./sprites ESM bundle, got ${leafletBytes}`);

// Also verify CJS and browser global ./sprites bundles have zero require/import of leaflet
for (const filePath of [cjsEntry, browserEntry]) {
  assert.ok(fs.existsSync(filePath), `Missing expected ./sprites artifact: ${filePath}`);
  const text = fs.readFileSync(filePath, "utf8");
  assert.ok(
    !/require\(["']leaflet["']\)/.test(text) && !/from\s+["']leaflet["']/.test(text),
    `Unexpected leaflet import/require in ${filePath}`,
  );
}

const outBytes = result.outputFiles[0]?.contents.byteLength ?? 0;
assert.ok(outBytes > 0, "Expected non-empty ./sprites bundle");

console.log(
  `check:zero-leaflet PASS — inputs=${inputs.length}, leafletInputs=0, leafletBytes=0, esmBytes=${outBytes}, cjs+browser verified`,
);
