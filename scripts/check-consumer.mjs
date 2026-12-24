import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createRequire } from "node:module";
import { build } from "esbuild";

const require = createRequire(import.meta.url);
const { chromium } = require("playwright");

const repoRoot = process.cwd();
const workDir = fs.mkdtempSync(path.join(os.tmpdir(), `leaflet-sprite-layer-consumer-${process.pid}-`));
let tgzPath = null;

try {
  // 1. Pack tarball into workDir
  const packOut = execFileSync("npm", ["pack", "--pack-destination", workDir], {
    cwd: repoRoot,
    encoding: "utf8",
  }).trim();
  const tgzName = packOut.split("\n").pop()?.trim();
  assert.ok(tgzName && tgzName.endsWith(".tgz"), `Unexpected npm pack output: ${packOut}`);
  tgzPath = path.join(workDir, tgzName);

  // 2. Install tarball + leaflet into clean consumer dir
  const consumerDir = path.join(workDir, "consumer");
  fs.mkdirSync(consumerDir, { recursive: true });
  fs.writeFileSync(
    path.join(consumerDir, "package.json"),
    JSON.stringify(
      {
        name: "consumer-check",
        private: true,
        type: "module",
      },
      null,
      2,
    ),
    "utf8",
  );

  // Copy local leaflet + @types/leaflet + typescript so no network access is needed
  const nodeModules = path.join(consumerDir, "node_modules");
  fs.mkdirSync(nodeModules, { recursive: true });
  for (const pkg of ["leaflet"]) {
    const src = path.join(repoRoot, "node_modules", pkg);
    const dst = path.join(nodeModules, pkg);
    fs.mkdirSync(path.dirname(dst), { recursive: true });
    fs.cpSync(src, dst, { recursive: true });
  }

  // Extract packed tarball into consumer/node_modules/leaflet-sprite-layer
  const pkgDst = path.join(nodeModules, "leaflet-sprite-layer");
  fs.mkdirSync(pkgDst, { recursive: true });
  execFileSync("tar", ["-xzf", tgzPath, "-C", pkgDst, "--strip-components=1"], {
    encoding: "utf8",
  });

  // 3. Write consumer TS entrypoint using both "." and "./sprites"
  const srcDir = path.join(consumerDir, "src");
  fs.mkdirSync(srcDir, { recursive: true });
  fs.writeFileSync(
    path.join(srcDir, "index.ts"),
    `import { LeafletMap } from "leaflet";
import { createSpriteLayer, SpriteLayer } from "leaflet-sprite-layer";
import { SpriteCanvasCache, escapeXml, svgDoc } from "leaflet-sprite-layer/sprites";

export function runConsumerDemo(container: HTMLElement): { ok: boolean; svg: string } {
  const cache = new SpriteCanvasCache({ maxEntries: 16, maxDpr: 2 });
  const map = new LeafletMap(container, { center: [0, 0], zoom: 2, zoomAnimation: false });
  const layer: SpriteLayer<{ label: string }> = createSpriteLayer({ spriteCache: cache });
  layer.addTo(map);
  layer.setItems([
    {
      key: "c1",
      lat: 0,
      lng: 0,
      hitRadius: 12,
      source: {
        kind: "spec",
        spec: {
          key: "c-dot",
          width: 24,
          height: 24,
          draw: (ctx) => {
            ctx.fillStyle = "#2563eb";
            ctx.beginPath();
            ctx.arc(12, 12, 10, 0, Math.PI * 2);
            ctx.fill();
          },
        },
      },
      data: { label: escapeXml("ok") },
    },
  ]);
  const pt = map.latLngToContainerPoint([0, 0]);
  const picked = layer.pick(pt);
  const svg = svgDoc(16, 16, "<circle cx='8' cy='8' r='6'/>");
  layer.remove();
  cache.dispose();
  map.remove();
  return { ok: picked?.item.key === "c1", svg };
}
`,
    "utf8",
  );

  // 4. Typecheck with both moduleResolution: "bundler" and "node16"
  const tscBin = path.join(repoRoot, "node_modules", "typescript", "bin", "tsc");
  for (const modRes of ["bundler", "node16"]) {
    const tsconfigName = `tsconfig.${modRes}.json`;
    fs.writeFileSync(
      path.join(consumerDir, tsconfigName),
      JSON.stringify(
        {
          compilerOptions: {
            target: "ES2022",
            module: modRes === "node16" ? "Node16" : "ESNext",
            moduleResolution: modRes === "node16" ? "Node16" : "Bundler",
            strict: true,
            noEmit: true,
            skipLibCheck: true,
            lib: ["ES2022", "DOM"],
          },
          include: ["src/**/*.ts"],
        },
        null,
        2,
      ),
      "utf8",
    );
    execFileSync(process.execPath, [tscBin, "-p", tsconfigName], {
      cwd: consumerDir,
      stdio: "pipe",
    });
  }

  // 5. Bundle with esbuild and run in Playwright Chromium
  const bundleOut = path.join(consumerDir, "bundle.js");
  await build({
    entryPoints: [path.join(srcDir, "index.ts")],
    bundle: true,
    format: "iife",
    globalName: "ConsumerDemo",
    platform: "browser",
    outfile: bundleOut,
  });

  const bundleJs = fs.readFileSync(bundleOut, "utf8");
  const leafletCss = fs.readFileSync(path.join(nodeModules, "leaflet/dist/leaflet.css"), "utf8");

  const browser = await chromium.launch({ headless: true });
  try {
    const page = await browser.newPage({ viewport: { width: 400, height: 300 } });
    const errors = [];
    page.on("pageerror", (err) => errors.push(err.message));
    await page.setContent(
      `<!DOCTYPE html><html><head><style>${leafletCss}</style><style>#m{width:400px;height:300px;}</style></head><body><div id="m"></div><script>${bundleJs}</script></body></html>`,
      { waitUntil: "domcontentloaded" },
    );
    const res = await page.evaluate(() => window.ConsumerDemo.runConsumerDemo(document.getElementById("m")));
    assert.equal(errors.length, 0, `Consumer pageerror: ${errors.join("; ")}`);
    assert.equal(res.ok, true);
    assert.ok(res.svg.includes("<svg"));
    // 5b. Verify CommonJS require() for both "." and "./sprites"
    const cjsScript = path.join(consumerDir, "verify-cjs.cjs");
    fs.writeFileSync(
      cjsScript,
      `
      const assert = require("node:assert/strict");
      const sprites = require("leaflet-sprite-layer/sprites");
      assert.equal(typeof sprites.SpriteCanvasCache, "function");
      assert.ok(sprites.svgDoc(16, 16, "<circle/>").includes("<svg"));

      globalThis.window = { devicePixelRatio: 1, screen: {} };
      globalThis.document = {
        documentElement: { style: {} },
        createElement: () => ({ style: {}, className: "", width: 0, height: 0, getContext: () => null, appendChild() {}, remove() {}, addEventListener() {}, removeEventListener() {} }),
        createEvent: () => ({}),
      };
      const main = require("leaflet-sprite-layer");
      assert.equal(typeof main.createSpriteLayer, "function");
      assert.equal(typeof main.SpriteLayer, "function");
      console.log("CJS require() PASS");
      `,
      "utf8",
    );
    execFileSync(process.execPath, [cjsScript], { cwd: consumerDir, stdio: "pipe" });

    // 5c. Verify direct browser <script> global build (no bundler!) in Playwright
    const leafletJs = fs.readFileSync(path.join(nodeModules, "leaflet/dist/leaflet-global.js"), "utf8");
    const globalMainJs = fs.readFileSync(
      path.join(nodeModules, "leaflet-sprite-layer/dist/browser/leaflet-sprite-layer.global.min.js"),
      "utf8",
    );
    const globalSpritesJs = fs.readFileSync(
      path.join(nodeModules, "leaflet-sprite-layer/dist/browser/leaflet-sprite-layer-sprites.global.min.js"),
      "utf8",
    );
    const globalPage = await browser.newPage({ viewport: { width: 400, height: 300 } });
    const globalErrors = [];
    globalPage.on("pageerror", (err) => globalErrors.push(err.message));
    await globalPage.setContent(
      `<!DOCTYPE html><html><head><style>${leafletCss}</style><style>#m{width:400px;height:300px;}</style></head><body><div id="m"></div><script>${leafletJs}</script><script>${globalMainJs}</script><script>${globalSpritesJs}</script></body></html>`,
      { waitUntil: "domcontentloaded" },
    );
    const globalRes = await globalPage.evaluate(() => {
      const hasGlobals =
        typeof window.L.spriteLayer === "function" &&
        typeof window.L.SpriteLayer === "function" &&
        typeof window.LeafletSpriteLayer.createSpriteLayer === "function" &&
        typeof window.LeafletSpriteLayerSprites.SpriteCanvasCache === "function";
      const map = new window.L.LeafletMap("m", { zoomAnimation: false }).setView([0, 0], 4);
      const layer = window.L.spriteLayer({ renderer: "canvas", interactive: true }).addTo(map);
      layer.setItems([
        {
          key: "global-pin",
          lat: 0,
          lng: 0,
          hitRadius: 12,
          source: { kind: "spec", spec: { key: "g", width: 16, height: 16, draw: (c) => { c.fillStyle = "#2563eb"; c.fillRect(0, 0, 16, 16); } } },
        },
      ]);
      const hit = layer.pick(map.latLngToContainerPoint([0, 0]));
      layer.remove();
      map.remove();
      return { hasGlobals, hitKey: hit ? hit.item.key : null };
    });
    assert.equal(globalErrors.length, 0, `Direct <script> global pageerror: ${globalErrors.join("; ")}`);
    assert.equal(globalRes.hasGlobals, true, "Expected L.spriteLayer and window.LeafletSpriteLayer* globals");
    assert.equal(globalRes.hitKey, "global-pin");
    await globalPage.close();
  } finally {
    await browser.close();
  }

  console.log(
    `check:consumer PASS — packed ${tgzName}, tsc (bundler + node16) clean, ESM + CJS require() + direct <script> global verified`,
  );
} finally {
  fs.rmSync(workDir, { recursive: true, force: true });
}
