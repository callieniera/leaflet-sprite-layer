import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createRequire } from "node:module";
import { build } from "esbuild";

const require = createRequire(import.meta.url);
const { chromium, firefox, webkit } = require("playwright");
const BROWSER_MAP = { chromium, firefox, webkit };
const browserNames = (process.env.E2E_BROWSERS || "chromium,firefox").split(",").map((n) => n.trim()).filter(Boolean);

const workDir = fs.mkdtempSync(path.join(os.tmpdir(), `leaflet-sprite-layer-e2e-${process.pid}-`));
const entryPath = path.join(workDir, "e2e-entry.js");
const bundlePath = path.join(workDir, "e2e-bundle.js");
const distIndex = path.resolve("dist/index.js");
const leafletCssPath = path.resolve("node_modules/leaflet/dist/leaflet.css");
const leafletV1EntryPath = path.resolve("node_modules/leaflet-v1/dist/leaflet-src.esm.js");
const leafletV1CssPath = path.resolve("node_modules/leaflet-v1/dist/leaflet.css");
const bundleV1Path = path.join(workDir, "e2e-bundle-v1.js");

try {
  fs.writeFileSync(
    entryPath,
    `
    import * as L from "leaflet";
    import { createSpriteLayer, SpriteCanvasCache } from ${JSON.stringify(distIndex)};

    window.__TEST_ENV__ = { L, createSpriteLayer, SpriteCanvasCache };
    `,
    "utf8",
  );

  await build({
    entryPoints: [entryPath],
    bundle: true,
    format: "iife",
    platform: "browser",
    outfile: bundlePath,
    nodePaths: [path.resolve("node_modules")],
  });

  await build({
    entryPoints: [entryPath],
    bundle: true,
    format: "iife",
    platform: "browser",
    outfile: bundleV1Path,
    nodePaths: [path.resolve("node_modules")],
    plugins: [
      {
        name: "alias-leaflet-v1",
        setup(b) {
          b.onResolve({ filter: /^leaflet$/ }, () => ({ path: leafletV1EntryPath }));
        },
      },
    ],
  });

  const bundleJs = fs.readFileSync(bundlePath, "utf8");
  const leafletCss = fs.readFileSync(leafletCssPath, "utf8");
  const bundleV1Js = fs.readFileSync(bundleV1Path, "utf8");
  const leafletV1Css = fs.readFileSync(leafletV1CssPath, "utf8");

  const makeHtml = (css, js) => `<!DOCTYPE html>
<html>
<head>
  <meta charset="utf-8" />
  <style>${css}</style>
  <style>
    html, body, #map { margin: 0; padding: 0; width: 640px; height: 480px; }
  </style>
</head>
<body>
  <div id="map"></div>
  <script>${js}</script>
</body>
</html>`;

  const html = makeHtml(leafletCss, bundleJs);
  const htmlV1 = makeHtml(leafletV1Css, bundleV1Js);

  for (const browserName of browserNames) {
    const launcher = BROWSER_MAP[browserName];
    assert.ok(launcher, `Unknown browser in E2E_BROWSERS: ${browserName}`);
    console.log(`\n[test:e2e] Running 15 checks on ${browserName}...`);
    const browser = await launcher.launch({ headless: true });
    try {
    // 1. DPR 1, 2, 3 backing-store parity + Canvas vs DOM collision parity
    for (const dpr of [1, 2, 3]) {
      const context = await browser.newContext({
        viewport: { width: 640, height: 480 },
        deviceScaleFactor: dpr,
      });
      const page = await context.newPage();
      const errors = [];
      page.on("pageerror", (err) => errors.push(err.message));

      await page.setContent(html, { waitUntil: "domcontentloaded" });

      const result = await page.evaluate(() => {
        const { L, createSpriteLayer } = window.__TEST_ENV__;
        const map = new L.LeafletMap("map", { center: [0, 0], zoom: 3, zoomAnimation: false });

        const dotSpec = (key, color) => ({
          key,
          width: 24,
          height: 24,
          draw: (ctx) => {
            ctx.fillStyle = color;
            ctx.beginPath();
            ctx.arc(12, 12, 10, 0, Math.PI * 2);
            ctx.fill();
          },
        });

        const items = [
          { key: "winner", lat: 0, lng: 0, collide: true, rank: 1, hitRadius: 12, source: { kind: "spec", spec: dotSpec("red", "#e11d48") } },
          { key: "loser", lat: 0, lng: 0.2, collide: true, rank: 10, hitRadius: 12, source: { kind: "spec", spec: dotSpec("blue", "#2563eb") } },
          { key: "free", lat: 10, lng: 10, collide: false, hitRadius: 12, source: { kind: "spec", spec: dotSpec("green", "#16a34a") } },
        ];

        const canvasLayer = createSpriteLayer({ renderer: "canvas", maxDpr: 3 }).addTo(map);
        canvasLayer.setItems(items);

        const canvas = map.getPanes().overlayPane.querySelector("canvas.leaflet-sprite-layer-canvas");
        const canvasWidth = canvas.width;
        const canvasHeight = canvas.height;
        const cssWidth = parseFloat(canvas.style.width);
        const cssHeight = parseFloat(canvas.style.height);

        const winnerPt = map.latLngToContainerPoint([0, 0]);
        const freePt = map.latLngToContainerPoint([10, 10]);

        const ctx = canvas.getContext("2d");
        const dprUsed = window.devicePixelRatio;
        const size = map.getSize();
        const padX = Math.round(size.x * 0.15);
        const padY = Math.round(size.y * 0.15);
        const winnerPixel = Array.from(ctx.getImageData(Math.round((winnerPt.x + padX) * dprUsed), Math.round((winnerPt.y + padY) * dprUsed), 1, 1).data);
        const freePixel = Array.from(ctx.getImageData(Math.round((freePt.x + padX) * dprUsed), Math.round((freePt.y + padY) * dprUsed), 1, 1).data);
        const winnerPick = canvasLayer.pick(winnerPt);
        const freePick = canvasLayer.pick(freePt);

        canvasLayer.remove();

        const domLayer = createSpriteLayer({ renderer: "dom", maxDpr: 3 }).addTo(map);
        domLayer.setItems(items);
        const domMarkers = map.getPanes().overlayPane.querySelectorAll("img.leaflet-sprite-dom-icon").length;
        domLayer.remove();

        map.remove();

        return {
          canvasWidth,
          canvasHeight,
          cssWidth,
          cssHeight,
          winnerPixel,
          freePixel,
          winnerPickKey: winnerPick ? winnerPick.item.key : null,
          freePickKey: freePick ? freePick.item.key : null,
          domMarkers,
        };
      });

      assert.equal(errors.length, 0, `DPR ${dpr} pageerror: ${errors.join("; ")}`);
      assert.equal(result.canvasWidth, Math.round(result.cssWidth * dpr), `DPR ${dpr} width mismatch`);
      assert.equal(result.canvasHeight, Math.round(result.cssHeight * dpr), `DPR ${dpr} height mismatch`);
      assert.ok(result.winnerPixel[3] > 200, `DPR ${dpr} winner pixel alpha should be > 200`);
      assert.ok(result.winnerPixel[0] > 180, `DPR ${dpr} winner should be red (not culled loser)`);
      assert.ok(result.freePixel[3] > 200, `DPR ${dpr} free pixel alpha should be > 200`);
      assert.equal(result.winnerPickKey, "winner");
      assert.equal(result.freePickKey, "free");
      assert.equal(result.domMarkers, 2, `DPR ${dpr} DOM parity: loser should be culled, leaving 2 markers`);
      await context.close();
    }
    console.log("  [1/13] DPR 1/2/3 backing-store & Canvas-vs-DOM collision parity: PASS");

    // 2. Fractional zoom (zoomSnap: 0.25) + zoomanim CSS transform scaling
    {
      const context = await browser.newContext({ viewport: { width: 640, height: 480 } });
      const page = await context.newPage();
      const errors = [];
      page.on("pageerror", (err) => errors.push(err.message));
      await page.setContent(html, { waitUntil: "domcontentloaded" });

      const result = await page.evaluate(() => {
        const { L, createSpriteLayer } = window.__TEST_ENV__;
        const map = new L.LeafletMap("map", { center: [20, 10], zoom: 3.25, zoomSnap: 0.25, zoomAnimation: true });
        const layer = createSpriteLayer({ renderer: "canvas" }).addTo(map);
        layer.setItems([
          {
            key: "frac",
            lat: 20,
            lng: 10,
            hitRadius: 12,
            source: {
              kind: "spec",
              spec: {
                key: "frac-dot",
                width: 24,
                height: 24,
                draw: (ctx) => {
                  ctx.fillStyle = "#9333ea";
                  ctx.beginPath();
                  ctx.arc(12, 12, 10, 0, Math.PI * 2);
                  ctx.fill();
                },
              },
            },
          },
        ]);

        const canvas = map.getPanes().overlayPane.querySelector("canvas.leaflet-sprite-layer-canvas");
        const topLeftBefore = map.containerPointToLayerPoint([0, 0]);
        const size = map.getSize();
        const padX = Math.round(size.x * 0.15);
        const padY = Math.round(size.y * 0.15);
        const canvasTopLeftBefore = new L.Point(topLeftBefore.x - padX, topLeftBefore.y - padY);

        // Identity zoomanim: offset must match overscanned canvas topLeft (within ±1 px) and scale === 1
        map.fire("zoomanim", { center: map.getCenter(), zoom: map.getZoom(), noUpdate: false });
        const transformIdentity = canvas.style.transform;

        // Fractional zoomanim: zoom 3.25 -> 4.5
        const countBefore = layer.redrawCount;
        map.fire("zoomanim", { center: new L.LatLng(20, 10), zoom: 4.5, noUpdate: false });
        const transformDuringAnim = canvas.style.transform;
        const countDuringAnim = layer.redrawCount;
        const expectedScale = map.getZoomScale(4.5, 3.25);
        const viewHalf = new L.Point(size.x / 2 + padX, size.y / 2 + padY);
        const expectedOffset = viewHalf
          .multiplyBy(-expectedScale)
          .add(map.project(map.getCenter(), 4.5))
          .subtract(
            map
              .project(new L.LatLng(20, 10), 4.5)
              .subtract(size.divideBy(2))
              .subtract(topLeftBefore)
              .round(),
          );

        // Trigger redraw suppression check while animating
        layer.redraw();
        const countAfterSuppressedRedraw = layer.redrawCount;

        // End zoom animation
        map.setView([20, 10], 4.5, { animate: false });
        map.fire("zoomend");
        const countAfterZoomEnd = layer.redrawCount;
        const ptAfter = map.latLngToContainerPoint([20, 10]);
        const pickAfter = layer.pick(ptAfter);

        layer.remove();
        map.remove();
        return {
          topLeftBefore: { x: canvasTopLeftBefore.x, y: canvasTopLeftBefore.y },
          transformIdentity,
          expectedScale,
          expectedOffset: { x: expectedOffset.x, y: expectedOffset.y },
          countBefore,
          countDuringAnim,
          countAfterSuppressedRedraw,
          countAfterZoomEnd,
          transformDuringAnim,
          pickAfterKey: pickAfter ? pickAfter.item.key : null,
        };
      });

      const parseTransform = (t) => {
        const m = /translate3d\(([-\d.]+)px,\s*([-\d.]+)px,\s*0(?:px)?\)\s*scale\(([-\d.]+)\)/.exec(t);
        assert.ok(m, `Unexpected transform string: ${t}`);
        return { x: Number(m[1]), y: Number(m[2]), scale: Number(m[3]) };
      };

      assert.equal(errors.length, 0, `zoomanim pageerror: ${errors.join("; ")}`);
      const idT = parseTransform(result.transformIdentity);
      assert.ok(Math.abs(idT.x - result.topLeftBefore.x) <= 1, `Identity X mismatch: ${idT.x} vs ${result.topLeftBefore.x}`);
      assert.ok(Math.abs(idT.y - result.topLeftBefore.y) <= 1, `Identity Y mismatch: ${idT.y} vs ${result.topLeftBefore.y}`);
      assert.ok(Math.abs(idT.scale - 1) < 1e-6, `Identity scale mismatch: ${idT.scale}`);

      const animT = parseTransform(result.transformDuringAnim);
      assert.ok(Math.abs(animT.scale - result.expectedScale) < 1e-4, `Fractional scale mismatch: ${animT.scale} vs ${result.expectedScale}`);
      assert.ok(Math.abs(animT.x - result.expectedOffset.x) <= 1, `Fractional X mismatch: ${animT.x} vs ${result.expectedOffset.x}`);
      assert.ok(Math.abs(animT.y - result.expectedOffset.y) <= 1, `Fractional Y mismatch: ${animT.y} vs ${result.expectedOffset.y}`);

      assert.equal(result.countDuringAnim, result.countBefore, "0 redraws during zoomanim");
      assert.equal(result.countAfterSuppressedRedraw, result.countBefore, "redraw() suppressed during zoomanim");
      assert.ok(result.countAfterZoomEnd > result.countBefore, "redraw occurs on zoomend");
      assert.equal(result.pickAfterKey, "frac");
      await context.close();
    }
    console.log("  [2/13] Fractional zoom (0.25) + exact zoomanim CSS transform algebra: PASS");

    // 3. Multi-world ±360° rendering & pick() hit-testing
    {
      const context = await browser.newContext({ viewport: { width: 640, height: 480 } });
      const page = await context.newPage();
      const errors = [];
      page.on("pageerror", (err) => errors.push(err.message));
      await page.setContent(html, { waitUntil: "domcontentloaded" });

      const result = await page.evaluate(() => {
        const { L, createSpriteLayer } = window.__TEST_ENV__;
        const map = new L.LeafletMap("map", { center: [0, 180], zoom: 2, worldCopyJump: false, zoomAnimation: false });
        const layer = createSpriteLayer({ renderer: "canvas", worldCopies: true }).addTo(map);
        const items = [
          {
            key: "east",
            lat: 0,
            lng: 179.9,
            hitRadius: 12,
            source: {
              kind: "spec",
              spec: {
                key: "east-dot",
                width: 24,
                height: 24,
                draw: (ctx) => {
                  ctx.fillStyle = "#f97316";
                  ctx.fillRect(2, 2, 20, 20);
                },
              },
            },
          },
          {
            key: "west",
            lat: 10,
            lng: -179.9,
            hitRadius: 12,
            source: {
              kind: "spec",
              spec: {
                key: "west-dot",
                width: 24,
                height: 24,
                draw: (ctx) => {
                  ctx.fillStyle = "#0ea5e9";
                  ctx.fillRect(2, 2, 20, 20);
                },
              },
            },
          },
        ];
        layer.setItems(items);

        // At center [0, 180], east (179.9) is shift 0, west (-179.9) is visible at +180.1 (shift +1)
        const eastPt = map.latLngToContainerPoint([0, 179.9]);
        const westShiftedPt = map.latLngToContainerPoint([10, -179.9 + 360]);
        const eastPick = layer.pick(eastPt);
        const westPick = layer.pick(westShiftedPt);

        // Pan +360°
        map.setView([0, 540], 2, { animate: false });
        const eastPlus360 = layer.pick(map.latLngToContainerPoint([0, 179.9 + 360]));

        // Pan -360°
        map.setView([0, -180], 2, { animate: false });
        const westMinus360 = layer.pick(map.latLngToContainerPoint([10, -179.9]));

        layer.remove();
        map.remove();
        return {
          eastKey: eastPick?.item.key ?? null,
          eastShift: eastPick?.worldShift ?? null,
          westKey: westPick?.item.key ?? null,
          westShift: westPick?.worldShift ?? null,
          eastPlus360Key: eastPlus360?.item.key ?? null,
          eastPlus360Shift: eastPlus360?.worldShift ?? null,
          westMinus360Key: westMinus360?.item.key ?? null,
          westMinus360Shift: westMinus360?.worldShift ?? null,
          origEastLng: items[0].lng,
          origWestLng: items[1].lng,
        };
      });

      assert.equal(errors.length, 0, `multi-world pageerror: ${errors.join("; ")}`);
      assert.equal(result.eastKey, "east");
      assert.equal(result.westKey, "west");
      assert.equal(result.westShift, 1);
      assert.equal(result.eastPlus360Key, "east");
      assert.equal(result.eastPlus360Shift, 1);
      assert.equal(result.westMinus360Key, "west");
      assert.equal(result.origEastLng, 179.9);
      assert.equal(result.origWestLng, -179.9);
      await context.close();
    }
    console.log("  [3/13] Multi-world ±360° rendering & pick() hit-testing: PASS");

    // 4. Non-interactive shadowPane mode
    {
      const context = await browser.newContext({ viewport: { width: 640, height: 480 } });
      const page = await context.newPage();
      const errors = [];
      page.on("pageerror", (err) => errors.push(err.message));
      await page.setContent(html, { waitUntil: "domcontentloaded" });

      const result = await page.evaluate(() => {
        const { L, createSpriteLayer } = window.__TEST_ENV__;
        const map = new L.LeafletMap("map", { center: [0, 0], zoom: 3, zoomAnimation: false });
        const layer = createSpriteLayer({ pane: "shadowPane", interactive: false }).addTo(map);
        layer.setItems([
          {
            key: "ghost",
            lat: 0,
            lng: 0,
            hitRadius: 20,
            source: {
              kind: "spec",
              spec: {
                key: "ghost-dot",
                width: 24,
                height: 24,
                draw: (ctx) => {
                  ctx.fillStyle = "#64748b";
                  ctx.fillRect(0, 0, 24, 24);
                },
              },
            },
          },
        ]);
        const canvas = map.getPanes().shadowPane.querySelector("canvas.leaflet-sprite-layer-canvas");
        const pointerEvents = canvas ? canvas.style.pointerEvents : null;
        const pickResult = layer.pick(map.latLngToContainerPoint([0, 0]));
        layer.remove();
        map.remove();
        return { hasCanvas: Boolean(canvas), pointerEvents, pickResult };
      });

      assert.equal(errors.length, 0, `non-interactive pageerror: ${errors.join("; ")}`);
      assert.equal(result.hasCanvas, true);
      assert.equal(result.pointerEvents, "none");
      assert.equal(result.pickResult, null);
      await context.close();
    }
    console.log("  [4/13] Non-interactive shadowPane mode: PASS");

    // 5. Keyed rAF-chunked DOM fallback (N = 120)
    {
      const context = await browser.newContext({ viewport: { width: 640, height: 480 } });
      const page = await context.newPage();
      const errors = [];
      page.on("pageerror", (err) => errors.push(err.message));
      await page.setContent(html, { waitUntil: "domcontentloaded" });

      const result = await page.evaluate(async () => {
        const { L, createSpriteLayer } = window.__TEST_ENV__;
        const map = new L.LeafletMap("map", { center: [0, 0], zoom: 2, zoomAnimation: false });
        const layer = createSpriteLayer({ renderer: "dom", worldCopies: false }).addTo(map);
        const makeItems = (count) =>
          Array.from({ length: count }, (_, i) => ({
            key: `m-${i}`,
            lat: -20 + (i % 10) * 4,
            lng: -30 + Math.floor(i / 10) * 5,
            source: {
              kind: "spec",
              spec: {
                key: "dom-dot",
                width: 12,
                height: 12,
                draw: (ctx) => {
                  ctx.fillStyle = "#14b8a6";
                  ctx.fillRect(0, 0, 12, 12);
                },
              },
            },
          }));

        layer.setItems(makeItems(120));
        const immediateCount = map.getPanes().overlayPane.querySelectorAll("img.leaflet-sprite-dom-icon").length;

        const waitFrames = async (n) => {
          for (let i = 0; i < n; i += 1) {
            await new Promise((r) => requestAnimationFrame(r));
          }
        };

        await waitFrames(10);
        const fullMountedCount = map.getPanes().overlayPane.querySelectorAll("img.leaflet-sprite-dom-icon").length;

        // Rapid update to 80 items
        layer.setItems(makeItems(80));
        await waitFrames(10);
        const updatedCount = map.getPanes().overlayPane.querySelectorAll("img.leaflet-sprite-dom-icon").length;

        // Unmount all
        layer.clearItems();
        await waitFrames(10);
        const clearedCount = map.getPanes().overlayPane.querySelectorAll("img.leaflet-sprite-dom-icon").length;

        layer.remove();
        map.remove();
        return { immediateCount, fullMountedCount, updatedCount, clearedCount };
      });

      assert.equal(errors.length, 0, `DOM fallback pageerror: ${errors.join("; ")}`);
      assert.equal(result.immediateCount, 30, "Initial chunk should mount 30 items");
      assert.equal(result.fullMountedCount, 120, "All 120 items should mount after rAF drain");
      assert.equal(result.updatedCount, 80, "Updated set should leave 80 items");
      assert.equal(result.clearedCount, 0, "Cleared set should leave 0 markers");
      await context.close();
    }
    console.log("  [5/13] Keyed rAF-chunked DOM fallback (N=120): PASS");

    // 6. Clean remove() teardown mid-zoomanim + 10 add/remove cycles
    {
      const context = await browser.newContext({ viewport: { width: 640, height: 480 } });
      const page = await context.newPage();
      const errors = [];
      page.on("pageerror", (err) => errors.push(err.message));
      await page.setContent(html, { waitUntil: "domcontentloaded" });

      const result = await page.evaluate(async () => {
        const { L, createSpriteLayer } = window.__TEST_ENV__;
        const map = new L.LeafletMap("map", { center: [0, 0], zoom: 3, zoomAnimation: true });

        for (let i = 0; i < 10; i += 1) {
          const layer = createSpriteLayer({ renderer: i % 2 === 0 ? "canvas" : "dom" }).addTo(map);
          layer.setItems([
            {
              key: `cyc-${i}`,
              lat: 0,
              lng: 0,
              source: {
                kind: "spec",
                spec: {
                  key: "cyc-dot",
                  width: 16,
                  height: 16,
                  draw: (ctx) => {
                    ctx.fillStyle = "#ef4444";
                    ctx.fillRect(0, 0, 16, 16);
                  },
                },
              },
            },
          ]);
          if (i % 2 === 0) {
            map.fire("zoomanim", { center: new L.LatLng(0, 0), zoom: 4, noUpdate: false });
          }
          layer.remove();
        }

        await new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)));
        const leakedCanvases = map.getPanes().overlayPane.querySelectorAll("canvas.leaflet-sprite-layer-canvas").length;
        const leakedMarkers = map.getPanes().overlayPane.querySelectorAll("img.leaflet-sprite-dom-icon").length;
        map.remove();
        return { leakedCanvases, leakedMarkers };
      });

      assert.equal(errors.length, 0, `teardown pageerror: ${errors.join("; ")}`);
      assert.equal(result.leakedCanvases, 0);
      assert.equal(result.leakedMarkers, 0);
      await context.close();
    }
    console.log("  [6/13] Clean remove() mid-zoomanim + 10 add/remove cycles: PASS");

    // 7. Hover state & leaflet-interactive class cleared on removeItem / setItems / clearItems
    {
      const context = await browser.newContext({ viewport: { width: 640, height: 480 } });
      const page = await context.newPage();
      const errors = [];
      page.on("pageerror", (err) => errors.push(err.message));
      await page.setContent(html, { waitUntil: "domcontentloaded" });

      const result = await page.evaluate(async () => {
        const { L, createSpriteLayer } = window.__TEST_ENV__;
        const map = new L.LeafletMap("map", { center: [0, 0], zoom: 3, zoomAnimation: false });
        const container = map.getContainer();
        const layer = createSpriteLayer({ renderer: "canvas", interactive: true }).addTo(map);
        const makeItem = (key) => ({
          key,
          lat: 0,
          lng: 0,
          hitRadius: 20,
          source: {
            kind: "spec",
            spec: {
              key: "hover-dot",
              width: 24,
              height: 24,
              draw: (ctx) => {
                ctx.fillStyle = "#f43f5e";
                ctx.beginPath();
                ctx.arc(12, 12, 10, 0, Math.PI * 2);
                ctx.fill();
              },
            },
          },
        });

        const dispatchHover = async () => {
          const rect = container.getBoundingClientRect();
          const pt = map.latLngToContainerPoint([0, 0]);
          container.dispatchEvent(
            new MouseEvent("mousemove", {
              bubbles: true,
              clientX: rect.left + pt.x,
              clientY: rect.top + pt.y,
            }),
          );
          await new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)));
        };

        layer.setItems([makeItem("h1")]);
        await dispatchHover();
        const afterHover1 = container.classList.contains("leaflet-interactive");
        layer.removeItem("h1");
        const afterRemoveItem = container.classList.contains("leaflet-interactive");

        layer.setItems([makeItem("h2")]);
        await dispatchHover();
        const afterHover2 = container.classList.contains("leaflet-interactive");
        layer.clearItems();
        const afterClearItems = container.classList.contains("leaflet-interactive");

        layer.setItems([makeItem("h3")]);
        await dispatchHover();
        const afterHover3 = container.classList.contains("leaflet-interactive");
        layer.setItems([]);
        const afterSetItemsDrop = container.classList.contains("leaflet-interactive");

        layer.remove();
        map.remove();
        return {
          afterHover1,
          afterRemoveItem,
          afterHover2,
          afterClearItems,
          afterHover3,
          afterSetItemsDrop,
        };
      });

      assert.equal(errors.length, 0, `hover cleanup pageerror: ${errors.join("; ")}`);
      assert.equal(result.afterHover1, true);
      assert.equal(result.afterRemoveItem, false);
      assert.equal(result.afterHover2, true);
      assert.equal(result.afterClearItems, false);
      assert.equal(result.afterHover3, true);
      assert.equal(result.afterSetItemsDrop, false);
      await context.close();
    }
    console.log("  [7/13] Hover state & leaflet-interactive cleanup on removeItem/clearItems/setItems: PASS");

    // 8. Rotated + translucent + scaled + ±360° Canvas rendering & pick() parity + L.SimpleCRS
    {
      const context = await browser.newContext({ viewport: { width: 640, height: 480 } });
      const page = await context.newPage();
      const errors = [];
      page.on("pageerror", (err) => errors.push(err.message));
      await page.setContent(html, { waitUntil: "domcontentloaded" });

      const result = await page.evaluate(() => {
        const { L, createSpriteLayer } = window.__TEST_ENV__;
        // Part A: EPSG:3857 rotated + translucent + scaled + ±360° world copies
        const map = new L.LeafletMap("map", { center: [0, 170], zoom: 2, zoomAnimation: false });
        const layer = createSpriteLayer({ renderer: "canvas", worldCopies: true }).addTo(map);
        const rectSpec = {
          key: "rect-arrow",
          width: 24,
          height: 24,
          draw: (ctx) => {
            ctx.fillStyle = "#0ea5e9";
            ctx.fillRect(2, 2, 20, 20);
          },
        };
        layer.setItems([
          {
            key: "wrapped",
            lat: 0,
            lng: -175,
            scale: 1.5,
            opacity: 0.5,
            rotation: Math.PI / 4,
            hitRadius: 12,
            source: { kind: "spec", spec: rectSpec },
          },
        ]);

        const canvas = map.getPanes().overlayPane.querySelector("canvas.leaflet-sprite-layer-canvas");
        const ctx = canvas.getContext("2d");
        const mapSize = map.getSize();
        const padX = Math.round(mapSize.x * 0.15);
        const padY = Math.round(mapSize.y * 0.15);
        const wrappedPt = map.latLngToContainerPoint([0, 185]);
        const wrappedPixel = Array.from(
          ctx.getImageData(Math.round(wrappedPt.x + padX), Math.round(wrappedPt.y + padY), 1, 1).data,
        );
        const wrappedPick = layer.pick(wrappedPt);
        layer.remove();
        map.remove();

        // Part B: L.SimpleCRS fallback rendering and pick parity
        const simpleMap = new L.LeafletMap("map", { crs: L.SimpleCRS, center: [100, 100], zoom: 0, zoomAnimation: false });
        const simpleLayer = createSpriteLayer({ renderer: "canvas", worldCopies: false }).addTo(simpleMap);
        simpleLayer.setItems([
          {
            key: "simple-dot",
            lat: 120,
            lng: 140,
            hitRadius: 12,
            source: {
              kind: "spec",
              spec: {
                key: "simple-green",
                width: 24,
                height: 24,
                draw: (c) => {
                  c.fillStyle = "#22c55e";
                  c.fillRect(0, 0, 24, 24);
                },
              },
            },
          },
        ]);
        const simpleCanvas = simpleMap.getPanes().overlayPane.querySelector("canvas.leaflet-sprite-layer-canvas");
        const simpleCtx = simpleCanvas.getContext("2d");
        const simpleSize = simpleMap.getSize();
        const simplePadX = Math.round(simpleSize.x * 0.15);
        const simplePadY = Math.round(simpleSize.y * 0.15);
        const simplePt = simpleMap.latLngToContainerPoint([120, 140]);
        const simplePixel = Array.from(
          simpleCtx.getImageData(Math.round(simplePt.x + simplePadX), Math.round(simplePt.y + simplePadY), 1, 1).data,
        );
        const simplePick = simpleLayer.pick(simplePt);
        simpleLayer.remove();
        simpleMap.remove();

        return {
          wrappedPixel,
          wrappedPickKey: wrappedPick ? wrappedPick.item.key : null,
          wrappedPickShift: wrappedPick ? wrappedPick.worldShift : null,
          simplePixel,
          simplePickKey: simplePick ? simplePick.item.key : null,
        };
      });

      assert.equal(errors.length, 0, `rotated/CRS.Simple pageerror: ${errors.join("; ")}`);
      assert.ok(result.wrappedPixel[3] > 80 && result.wrappedPixel[3] < 180, `Expected translucent alpha ~128, got ${result.wrappedPixel[3]}`);
      assert.equal(result.wrappedPickKey, "wrapped");
      assert.equal(result.wrappedPickShift, 1);
      assert.ok(result.simplePixel[1] > 180 && result.simplePixel[3] > 200, `Expected green simple pixel, got ${JSON.stringify(result.simplePixel)}`);
      assert.equal(result.simplePickKey, "simple-dot");
      await context.close();
    }
    console.log("  [8/13] Rotated/translucent/scaled/±360° & L.SimpleCRS Canvas rendering & pick parity: PASS");

    // 9. Async PNG/URL sprite loading, 404 failure resilience, and in-flight load racing with remove()
    {
      const context = await browser.newContext({ viewport: { width: 640, height: 480 } });
      const page = await context.newPage();
      const errors = [];
      page.on("pageerror", (err) => errors.push(err.message));

      // Valid 1x1 red PNG
      const redPng = Buffer.from(
        "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==",
        "base64",
      );
      await page.route("https://sprites.test/ok.png", (route) =>
        route.fulfill({ status: 200, contentType: "image/png", headers: { "Access-Control-Allow-Origin": "*" }, body: redPng }),
      );
      await page.route("https://sprites.test/missing-404.png", (route) =>
        route.fulfill({ status: 404, body: "Not Found" }),
      );
      await page.route("https://sprites.test/slow.png", async (route) => {
        await new Promise((r) => setTimeout(r, 120));
        await route.fulfill({ status: 200, contentType: "image/png", headers: { "Access-Control-Allow-Origin": "*" }, body: redPng });
      });

      await page.setContent(html, { waitUntil: "domcontentloaded" });
      const res = await page.evaluate(async () => {
        const { L, createSpriteLayer } = window.__TEST_ENV__;
        const map = new L.LeafletMap("map", { zoomAnimation: false }).setView([0, 0], 4);
        const layer = createSpriteLayer({ renderer: "canvas", interactive: true }).addTo(map);
        layer.setItems([
          { key: "ok", lat: 0, lng: 0, source: { kind: "url", key: "ok", url: "https://sprites.test/ok.png", width: 20, height: 20, crossOrigin: "anonymous" } },
          { key: "bad404", lat: 0, lng: 10, source: { kind: "url", key: "bad404", url: "https://sprites.test/missing-404.png", width: 20, height: 20 } },
        ]);
        await new Promise((r) => setTimeout(r, 100));
        const canvas = map.getPanes().overlayPane.querySelector("canvas.leaflet-sprite-layer-canvas");
        const ctx = canvas.getContext("2d");
        const size = map.getSize();
        const padX = Math.round(size.x * 0.15);
        const padY = Math.round(size.y * 0.15);
        const pt = map.latLngToContainerPoint([0, 0]);
        const px = Array.from(ctx.getImageData(Math.round(pt.x + padX), Math.round(pt.y + padY), 1, 1).data);

        // Race slow in-flight load against remove()
        layer.setItems([
          { key: "slow", lat: 0, lng: 0, source: { kind: "url", key: "slow", url: "https://sprites.test/slow.png", width: 20, height: 20, crossOrigin: "anonymous" } },
        ]);
        layer.remove();
        await new Promise((r) => setTimeout(r, 200));
        map.remove();
        return { px };
      });
      assert.equal(errors.length, 0, `[${browserName}] async URL pageerror: ${errors.join("; ")}`);
      assert.ok(res.px[0] > 200 && res.px[3] >= 120, `[${browserName}] expected red PNG pixel, got ${JSON.stringify(res.px)}`);
      await context.close();
    }
    console.log("  [9/13] Async PNG/URL load, 404 failure resilience & in-flight remove() race: PASS");

    // 10. Container resize (map.invalidateSize())
    {
      const context = await browser.newContext({ viewport: { width: 900, height: 700 } });
      const page = await context.newPage();
      const errors = [];
      page.on("pageerror", (err) => errors.push(err.message));
      await page.setContent(html, { waitUntil: "domcontentloaded" });
      const res = await page.evaluate(() => {
        const { L, createSpriteLayer } = window.__TEST_ENV__;
        const mapEl = document.getElementById("map");
        const map = new L.LeafletMap("map", { zoomAnimation: false }).setView([0, 0], 4);
        const layer = createSpriteLayer({ renderer: "canvas", interactive: true }).addTo(map);
        layer.setItems([
          {
            key: "center",
            lat: 0,
            lng: 0,
            hitRadius: 12,
            source: { kind: "spec", spec: { key: "sq", width: 20, height: 20, draw: (c) => { c.fillStyle = "#2563eb"; c.fillRect(0, 0, 20, 20); } } },
          },
        ]);
        const canvas = map.getPanes().overlayPane.querySelector("canvas.leaflet-sprite-layer-canvas");
        const beforeW = canvas.width;
        mapEl.style.width = "820px";
        mapEl.style.height = "620px";
        map.invalidateSize();
        const afterW = canvas.width;
        const pt = map.latLngToContainerPoint([0, 0]);
        const hit = layer.pick(pt);
        layer.remove();
        map.remove();
        return { beforeW, afterW, hitKey: hit ? hit.item.key : null };
      });
      assert.equal(errors.length, 0, `[${browserName}] invalidateSize pageerror: ${errors.join("; ")}`);
      assert.ok(res.afterW > res.beforeW, `[${browserName}] expected canvas width to grow after invalidateSize (${res.beforeW} -> ${res.afterW})`);
      assert.equal(res.hitKey, "center");
      await context.close();
    }
    console.log("  [10/13] Container resize (map.invalidateSize()) backing-store & pick parity: PASS");

    // 11. Rapid setItems() churn, duplicate keys (last-write-wins), and NaN/Infinity coordinates
    {
      const context = await browser.newContext({ viewport: { width: 640, height: 480 } });
      const page = await context.newPage();
      const errors = [];
      page.on("pageerror", (err) => errors.push(err.message));
      await page.setContent(html, { waitUntil: "domcontentloaded" });
      const res = await page.evaluate(() => {
        const { L, createSpriteLayer } = window.__TEST_ENV__;
        const map = new L.LeafletMap("map", { zoomAnimation: false }).setView([0, 0], 4);
        const layer = createSpriteLayer({ renderer: "canvas", interactive: true }).addTo(map);
        const src = { kind: "spec", spec: { key: "dot", width: 16, height: 16, draw: (c) => { c.fillStyle = "#059669"; c.fillRect(0, 0, 16, 16); } } };
        for (let i = 0; i < 20; i += 1) {
          layer.setItems([{ key: `churn-${i}`, lat: 0, lng: i * 0.2, hitRadius: 10, source: src }]);
        }
        layer.setItems([
          { key: "dup", lat: 0, lng: -10, data: "first", hitRadius: 10, source: src },
          { key: "dup", lat: 0, lng: 10, data: "second", hitRadius: 10, source: src },
          { key: "nan", lat: Number.NaN, lng: 0, hitRadius: 10, source: src },
          { key: "inf", lat: 0, lng: Number.POSITIVE_INFINITY, hitRadius: 10, source: src },
        ]);
        const hitFirst = layer.pick(map.latLngToContainerPoint([0, -10]));
        const hitSecond = layer.pick(map.latLngToContainerPoint([0, 10]));
        layer.remove();
        map.remove();
        return {
          hitFirst: hitFirst ? hitFirst.item.data : null,
          hitSecond: hitSecond ? hitSecond.item.data : null,
        };
      });
      assert.equal(errors.length, 0, `[${browserName}] churn/dup/NaN pageerror: ${errors.join("; ")}`);
      assert.equal(res.hitFirst, null);
      assert.equal(res.hitSecond, "second");
      await context.close();
    }
    console.log("  [11/13] Rapid setItems() churn, duplicate keys & NaN/Infinity resilience: PASS");

    // 12. Interrupted chunked rAF DOM fallback cleanup
    {
      const context = await browser.newContext({ viewport: { width: 640, height: 480 } });
      const page = await context.newPage();
      const errors = [];
      page.on("pageerror", (err) => errors.push(err.message));
      await page.setContent(html, { waitUntil: "domcontentloaded" });
      const res = await page.evaluate(async () => {
        const { L, createSpriteLayer } = window.__TEST_ENV__;
        const map = new L.LeafletMap("map", { zoomAnimation: false }).setView([0, 0], 4);
        const layer = createSpriteLayer({ renderer: "dom", interactive: true }).addTo(map);
        const src = { kind: "spec", spec: { key: "dom-dot", width: 14, height: 14, draw: (c) => { c.fillStyle = "#dc2626"; c.fillRect(0, 0, 14, 14); } } };
        const items = Array.from({ length: 120 }, (_, i) => ({
          key: `dom-${i}`,
          lat: -5 + (i % 10),
          lng: -5 + Math.floor(i / 10),
          source: src,
        }));
        layer.setItems(items);
        // Immediately interrupt mid-chunk before rAF queue drains
        layer.clearItems();
        layer.setItems(items);
        layer.remove();
        await new Promise((r) => setTimeout(r, 120));
        const leakedNodes = document.querySelectorAll(".leaflet-sprite-dom-icon").length;
        map.remove();
        return { leakedNodes };
      });
      assert.equal(errors.length, 0, `[${browserName}] interrupted DOM fallback pageerror: ${errors.join("; ")}`);
      assert.equal(res.leakedNodes, 0, `[${browserName}] expected 0 leaked DOM nodes, got ${res.leakedNodes}`);
      await context.close();
    }
    console.log("  [12/13] Interrupted chunked rAF DOM fallback cleanup (0 leaked nodes): PASS");

    // 13. Mobile touch/tap picking & zoom transition resilience
    {
      const context = await browser.newContext({
        viewport: { width: 390, height: 640 },
        hasTouch: true,
      });
      const page = await context.newPage();
      const errors = [];
      page.on("pageerror", (err) => errors.push(err.message));
      await page.setContent(html, { waitUntil: "domcontentloaded" });
      const tapPoint = await page.evaluate(() => {
        const { L, createSpriteLayer } = window.__TEST_ENV__;
        const mapEl = document.getElementById("map");
        mapEl.style.width = "390px";
        mapEl.style.height = "640px";
        const map = new L.LeafletMap("map", { zoomAnimation: false, tap: false }).setView([0, 0], 4);
        const layer = createSpriteLayer({ renderer: "canvas", interactive: true }).addTo(map);
        window.__TOUCH_EVENTS__ = [];
        layer.on("spriteclick", (ev) => window.__TOUCH_EVENTS__.push(ev.item.key));
        layer.setItems([
          {
            key: "tap-target",
            lat: 0,
            lng: 0,
            hitRadius: 18,
            source: { kind: "spec", spec: { key: "tap", width: 28, height: 28, draw: (c) => { c.fillStyle = "#7c3aed"; c.fillRect(0, 0, 28, 28); } } },
          },
        ]);
        const pt = map.latLngToContainerPoint([0, 0]);
        window.__TOUCH_MAP__ = map;
        window.__TOUCH_LAYER__ = layer;
        return { x: pt.x, y: pt.y };
      });
      await page.touchscreen.tap(tapPoint.x, tapPoint.y);
      const touchRes = await page.evaluate(() => {
        window.__TOUCH_MAP__.setZoom(6);
        const events = window.__TOUCH_EVENTS__.slice();
        window.__TOUCH_LAYER__.remove();
        window.__TOUCH_MAP__.remove();
        return { events };
      });
      assert.equal(errors.length, 0, `[${browserName}] mobile touch pageerror: ${errors.join("; ")}`);
      assert.deepEqual(touchRes.events, ["tap-target"], `[${browserName}] expected tap spriteclick on tap-target`);
      await context.close();
    }
    console.log("  [13/13] Mobile touch/tap picking & zoom transition resilience: PASS");

    // 14. Interactive pointer-event matrix (Leaflet 2.0.0-beta.6 & Leaflet 1.8.0, Canvas & DOM)
    for (const variant of [
      { label: "leaflet@2.0.0-beta.6", pageHtml: html, isV2: true },
      { label: "leaflet@1.8.0", pageHtml: htmlV1, isV2: false },
    ]) {
      const context = await browser.newContext({ viewport: { width: 640, height: 480 } });
      const page = await context.newPage();
      const errors = [];
      page.on("pageerror", (err) => errors.push(err.message));
      await page.setContent(variant.pageHtml, { waitUntil: "domcontentloaded" });

      const waitRafs = () =>
        page.evaluate(() => new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r))));

      // Helper to set up a clean map scene with underlying Marker, SVG CircleMarker, Canvas CircleMarker
      const setupScene = async ({ renderer, stopPropagationOnHit }) => {
        return page.evaluate(
          ({ renderer: r, stopPropagationOnHit: stopProp, isV2 }) => {
            if (window.__MATRIX_MAP__) {
              window.__MATRIX_MAP__.remove();
              window.__MATRIX_MAP__ = null;
            }
            const mapEl = document.getElementById("map");
            mapEl.innerHTML = "";
            const { L, createSpriteLayer } = window.__TEST_ENV__;
            const MapCtor = L.LeafletMap || L.Map;
            const map = new MapCtor("map", { center: [0, 0], zoom: 4, zoomAnimation: false });
            window.__MATRIX_MAP__ = map;

            const log = {
              spriteClick: [],
              spriteHover: [],
              spriteOut: [],
              markerClick: 0,
              markerHover: 0,
              svgClick: 0,
              svgHover: 0,
              canvasClick: 0,
              canvasHover: 0,
              mapClick: 0,
              controlClick: 0,
            };
            window.__MATRIX_LOG__ = log;

            map.on("click", () => {
              log.mapClick += 1;
            });

            const hoverEv = isV2 ? "pointerover" : "mouseover";

            // Underlying Marker (DivIcon)
            const markerLatLng = [0, -12];
            const marker = new L.Marker(markerLatLng, {
              icon: new L.DivIcon({
                className: "test-underlying-marker",
                html: `<div style="width:28px;height:28px;background:#0ea5e9;border-radius:4px;"></div>`,
                iconSize: [28, 28],
                iconAnchor: [14, 14],
              }),
              bubblingMouseEvents: true,
              bubblingPointerEvents: true,
            }).addTo(map);
            marker.on("click", () => {
              log.markerClick += 1;
            });
            marker.on(hoverEv, () => {
              log.markerHover += 1;
            });

            // Underlying SVG CircleMarker
            const svgRenderer = new L.SVG();
            const svgLatLng = [0, 0];
            const svgCircle = new L.CircleMarker(svgLatLng, {
              renderer: svgRenderer,
              radius: 16,
              color: "#16a34a",
              fillColor: "#16a34a",
              fillOpacity: 0.8,
              bubblingMouseEvents: true,
              bubblingPointerEvents: true,
            }).addTo(map);
            svgCircle.on("click", () => {
              log.svgClick += 1;
            });
            svgCircle.on(hoverEv, () => {
              log.svgHover += 1;
            });

            // Underlying Canvas CircleMarker
            const canvasRenderer = new L.Canvas();
            const canvasLatLng = [0, 12];
            const canvasCircle = new L.CircleMarker(canvasLatLng, {
              renderer: canvasRenderer,
              radius: 16,
              color: "#f59e0b",
              fillColor: "#f59e0b",
              fillOpacity: 0.8,
              bubblingMouseEvents: true,
              bubblingPointerEvents: true,
            }).addTo(map);
            canvasCircle.on("click", () => {
              log.canvasClick += 1;
            });
            canvasCircle.on(hoverEv, () => {
              log.canvasHover += 1;
            });

            // SpriteLayer above underlying layers
            const layerOpts = { renderer: r, interactive: true, zIndex: 300 };
            if (stopProp !== undefined) {
              layerOpts.stopPropagationOnHit = stopProp;
            }
            const layer = createSpriteLayer(layerOpts).addTo(map);
            window.__MATRIX_LAYER__ = layer;

            layer.on("spriteclick", (ev) => log.spriteClick.push(ev.item.key));
            layer.on("spritehover", (ev) => log.spriteHover.push(ev.item.key));
            layer.on("spriteout", (ev) => log.spriteOut.push(ev.item.key));

            const dotSpec = (key, color) => ({
              key,
              width: 28,
              height: 28,
              draw: (ctx) => {
                ctx.fillStyle = color;
                ctx.beginPath();
                ctx.arc(14, 14, 12, 0, Math.PI * 2);
                ctx.fill();
              },
            });

            // Sprite placed at [10, 0] (isolated for control/popup/drag tests)
            // Sprites overlapping underlying layers only when requested later
            layer.setItems([
              { key: "isolated", lat: 10, lng: 0, hitRadius: 16, zIndex: 500, source: { kind: "spec", spec: dotSpec("iso", "#e11d48") } },
            ]);

            const canvasEl = map.getPanes().overlayPane.querySelector("canvas.leaflet-sprite-layer-canvas");
            const markerPt = map.latLngToContainerPoint(markerLatLng);
            const svgPt = map.latLngToContainerPoint(svgLatLng);
            const canvasPt = map.latLngToContainerPoint(canvasLatLng);
            const isolatedPt = map.latLngToContainerPoint([10, 0]);

            return {
              canvasPointerEvents: canvasEl ? canvasEl.style.pointerEvents : null,
              markerPt: { x: markerPt.x, y: markerPt.y },
              svgPt: { x: svgPt.x, y: svgPt.y },
              canvasPt: { x: canvasPt.x, y: canvasPt.y },
              isolatedPt: { x: isolatedPt.x, y: isolatedPt.y },
              markerLatLng,
              svgLatLng,
              canvasLatLng,
            };
          },
          { renderer, stopPropagationOnHit, isV2: variant.isV2 },
        );
      };

      const resetLog = () =>
        page.evaluate(() => {
          const l = window.__MATRIX_LOG__;
          l.spriteClick.length = 0;
          l.spriteHover.length = 0;
          l.spriteOut.length = 0;
          l.markerClick = 0;
          l.markerHover = 0;
          l.svgClick = 0;
          l.svgHover = 0;
          l.canvasClick = 0;
          l.canvasHover = 0;
          l.mapClick = 0;
          l.controlClick = 0;
        });
      const getLog = () => page.evaluate(() => JSON.parse(JSON.stringify(window.__MATRIX_LOG__)));

      // --- Canvas Case 1: pass-through over Marker, SVG, Canvas through empty sprite space ---
      const c1 = await setupScene({ renderer: "canvas", stopPropagationOnHit: undefined });
      assert.equal(c1.canvasPointerEvents, "none", `${variant.label} Canvas pointer-events must be none even when interactive`);
      await resetLog();
      await page.mouse.move(c1.markerPt.x, c1.markerPt.y);
      await waitRafs();
      await page.mouse.click(c1.markerPt.x, c1.markerPt.y);
      await page.mouse.move(c1.svgPt.x, c1.svgPt.y);
      await waitRafs();
      await page.mouse.click(c1.svgPt.x, c1.svgPt.y);
      await page.mouse.move(c1.canvasPt.x, c1.canvasPt.y);
      await waitRafs();
      await page.mouse.click(c1.canvasPt.x, c1.canvasPt.y);
      await waitRafs();
      const l1 = await getLog();
      assert.equal(l1.markerClick, 1, `${variant.label} Case 1: underlying Marker click must pass through`);
      assert.ok(l1.markerHover >= 1, `${variant.label} Case 1: underlying Marker hover must pass through`);
      assert.equal(l1.svgClick, 1, `${variant.label} Case 1: underlying SVG CircleMarker click must pass through`);
      assert.ok(l1.svgHover >= 1, `${variant.label} Case 1: underlying SVG CircleMarker hover must pass through`);
      assert.equal(l1.canvasClick, 1, `${variant.label} Case 1: underlying Canvas CircleMarker click must pass through`);
      assert.ok(l1.canvasHover >= 1, `${variant.label} Case 1: underlying Canvas CircleMarker hover must pass through`);
      assert.equal(l1.spriteClick.length, 0, `${variant.label} Case 1: empty space must not fire spriteclick`);

      // --- Canvas Case 2a: overlap with default stopPropagationOnHit: true ---
      await page.evaluate(() => {
        const layer = window.__MATRIX_LAYER__;
        const dotSpec = (key, color) => ({
          key,
          width: 28,
          height: 28,
          draw: (ctx) => {
            ctx.fillStyle = color;
            ctx.beginPath();
            ctx.arc(14, 14, 12, 0, Math.PI * 2);
            ctx.fill();
          },
        });
        layer.setItems([
          { key: "ov-marker", lat: 0, lng: -12, hitRadius: 16, source: { kind: "spec", spec: dotSpec("om", "#e11d48") } },
          { key: "ov-svg", lat: 0, lng: 0, hitRadius: 16, source: { kind: "spec", spec: dotSpec("os", "#e11d48") } },
          { key: "ov-canvas", lat: 0, lng: 12, hitRadius: 16, source: { kind: "spec", spec: dotSpec("oc", "#e11d48") } },
        ]);
      });
      await resetLog();
      await page.mouse.click(c1.markerPt.x, c1.markerPt.y);
      await page.mouse.click(c1.svgPt.x, c1.svgPt.y);
      await page.mouse.click(c1.canvasPt.x, c1.canvasPt.y);
      const l2a = await getLog();
      assert.deepEqual(l2a.spriteClick, ["ov-marker", "ov-svg", "ov-canvas"], `${variant.label} Case 2a: all 3 overlapping sprites fire`);
      assert.equal(l2a.markerClick, 0, `${variant.label} Case 2a: stopPropagationOnHit=true suppresses Marker`);
      assert.equal(l2a.svgClick, 0, `${variant.label} Case 2a: stopPropagationOnHit=true suppresses SVG`);
      assert.equal(l2a.canvasClick, 0, `${variant.label} Case 2a: stopPropagationOnHit=true suppresses Canvas`);
      assert.equal(l2a.mapClick, 0, `${variant.label} Case 2a: stopPropagationOnHit=true suppresses map:click`);

      // --- Canvas Case 2b: overlap with stopPropagationOnHit: false ---
      const c2b = await setupScene({ renderer: "canvas", stopPropagationOnHit: false });
      await page.evaluate(() => {
        const layer = window.__MATRIX_LAYER__;
        const dotSpec = (key, color) => ({
          key,
          width: 28,
          height: 28,
          draw: (ctx) => {
            ctx.fillStyle = color;
            ctx.beginPath();
            ctx.arc(14, 14, 12, 0, Math.PI * 2);
            ctx.fill();
          },
        });
        layer.setItems([
          { key: "ov-marker", lat: 0, lng: -12, hitRadius: 16, source: { kind: "spec", spec: dotSpec("om2", "#9333ea") } },
          { key: "ov-svg", lat: 0, lng: 0, hitRadius: 16, source: { kind: "spec", spec: dotSpec("os2", "#9333ea") } },
          { key: "ov-canvas", lat: 0, lng: 12, hitRadius: 16, source: { kind: "spec", spec: dotSpec("oc2", "#9333ea") } },
        ]);
      });
      await resetLog();
      await page.mouse.click(c2b.markerPt.x, c2b.markerPt.y);
      await page.mouse.click(c2b.svgPt.x, c2b.svgPt.y);
      await page.mouse.click(c2b.canvasPt.x, c2b.canvasPt.y);
      const l2b = await getLog();
      assert.deepEqual(l2b.spriteClick, ["ov-marker", "ov-svg", "ov-canvas"], `${variant.label} Case 2b: sprites fire`);
      assert.equal(l2b.markerClick, 1, `${variant.label} Case 2b: Marker click also fires when stopPropagationOnHit=false`);
      assert.equal(l2b.svgClick, 1, `${variant.label} Case 2b: SVG click also fires when stopPropagationOnHit=false`);
      assert.equal(l2b.canvasClick, 1, `${variant.label} Case 2b: Canvas click also fires when stopPropagationOnHit=false`);

      // --- Canvas Case 3: .leaflet-control button and open L.Popup above a sprite ---
      const c3 = await setupScene({ renderer: "canvas", stopPropagationOnHit: true });
      await page.mouse.move(c3.isolatedPt.x, c3.isolatedPt.y);
      await waitRafs();
      const hoverBeforeCtrl = await page.evaluate(() => ({
        hoverCount: window.__MATRIX_LOG__.spriteHover.length,
        hasInteractive: window.__MATRIX_MAP__.getContainer().classList.contains("leaflet-interactive"),
      }));
      assert.equal(hoverBeforeCtrl.hoverCount, 1, `${variant.label} Case 3: sprite hovered before control`);
      assert.equal(hoverBeforeCtrl.hasInteractive, true, `${variant.label} Case 3: container has leaflet-interactive`);

      // Place a .leaflet-control button directly over isolatedPt
      await page.evaluate(({ x, y }) => {
        const container = window.__MATRIX_MAP__.getContainer();
        const ctrlWrap = container.querySelector(".leaflet-top.leaflet-left") || container;
        const btn = document.createElement("button");
        btn.id = "test-overlay-ctrl";
        btn.className = "leaflet-control";
        btn.textContent = "CTRL";
        btn.style.cssText = `position:fixed;left:${x - 20}px;top:${y - 20}px;width:40px;height:40px;z-index:9999;pointer-events:auto;`;
        btn.addEventListener("click", () => {
          window.__MATRIX_LOG__.controlClick += 1;
        });
        ctrlWrap.appendChild(btn);
      }, c3.isolatedPt);
      await page.mouse.move(c3.isolatedPt.x + 1, c3.isolatedPt.y + 1);
      await waitRafs();
      await page.mouse.click(c3.isolatedPt.x, c3.isolatedPt.y);
      await waitRafs();
      const l3ctrl = await getLog();
      assert.equal(l3ctrl.controlClick, 1, `${variant.label} Case 3: control button click fires`);
      assert.equal(l3ctrl.spriteClick.length, 0, `${variant.label} Case 3: control button blocks spriteclick`);
      assert.ok(l3ctrl.spriteOut.includes("isolated"), `${variant.label} Case 3: moving onto control fires spriteout`);

      // Remove control, hover sprite again, then open an L.Popup directly above it
      await page.evaluate(() => {
        document.getElementById("test-overlay-ctrl")?.remove();
      });
      await resetLog();
      await page.mouse.move(c3.isolatedPt.x - 40, c3.isolatedPt.y - 40);
      await waitRafs();
      await page.mouse.move(c3.isolatedPt.x, c3.isolatedPt.y);
      await waitRafs();
      const popupPt = await page.evaluate(() => {
        const { L } = window.__TEST_ENV__;
        const map = window.__MATRIX_MAP__;
        const popup = new L.Popup({ closeButton: false, autoPan: false, offset: [0, 14] })
          .setLatLng([10, 0])
          .setContent(`<div id="test-popup-body" style="width:60px;height:36px;cursor:pointer;">POPUP</div>`)
          .openOn(map);
        void popup;
        const rect = document.getElementById("test-popup-body").getBoundingClientRect();
        return { x: rect.left + rect.width / 2, y: rect.top + rect.height / 2 };
      });
      await page.mouse.move(popupPt.x, popupPt.y);
      await waitRafs();
      await page.mouse.click(popupPt.x, popupPt.y);
      await waitRafs();
      const l3popup = await getLog();
      assert.equal(l3popup.spriteClick.length, 0, `${variant.label} Case 3: popup blocks spriteclick`);
      assert.ok(l3popup.spriteOut.includes("isolated"), `${variant.label} Case 3: moving onto popup fires spriteout`);

      // --- Canvas Case 4: drag-pan starting on top of a sprite ---
      const c4 = await setupScene({ renderer: "canvas", stopPropagationOnHit: true });
      await resetLog();
      const centerBefore = await page.evaluate(() => {
        const c = window.__MATRIX_MAP__.getCenter();
        return { lat: c.lat, lng: c.lng };
      });
      await page.mouse.move(c4.isolatedPt.x, c4.isolatedPt.y);
      await page.mouse.down();
      await page.mouse.move(c4.isolatedPt.x + 80, c4.isolatedPt.y + 40, { steps: 6 });
      await page.mouse.up();
      await waitRafs();
      const c4After = await page.evaluate(() => {
        const c = window.__MATRIX_MAP__.getCenter();
        return {
          lat: c.lat,
          lng: c.lng,
          spriteClick: window.__MATRIX_LOG__.spriteClick.slice(),
        };
      });
      assert.ok(
        Math.hypot(c4After.lat - centerBefore.lat, c4After.lng - centerBefore.lng) > 0.5,
        `${variant.label} Case 4: dragging from sprite must pan map`,
      );
      assert.equal(c4After.spriteClick.length, 0, `${variant.label} Case 4: drag-pan from sprite must not fire spriteclick`);

      // --- Cursor handoff check (Leaflet 2): sprite -> Canvas CircleMarker preserves leaflet-interactive ---
      if (variant.isV2) {
        const ch = await setupScene({ renderer: "canvas", stopPropagationOnHit: true });
        await page.evaluate(() => {
          const layer = window.__MATRIX_LAYER__;
          layer.setItems([
            {
              key: "adj-sprite",
              lat: 0,
              lng: 12 - 2.5,
              hitRadius: 12,
              source: {
                kind: "spec",
                spec: {
                  key: "adj",
                  width: 24,
                  height: 24,
                  draw: (ctx) => {
                    ctx.fillStyle = "#ec4899";
                    ctx.fillRect(0, 0, 24, 24);
                  },
                },
              },
            },
          ]);
        });
        const adjPt = await page.evaluate(() => {
          const p = window.__MATRIX_MAP__.latLngToContainerPoint([0, 12 - 2.5]);
          return { x: p.x, y: p.y };
        });
        await page.mouse.move(adjPt.x, adjPt.y);
        await waitRafs();
        const onSprite = await page.evaluate(() =>
          window.__MATRIX_MAP__.getContainer().classList.contains("leaflet-interactive"),
        );
        assert.equal(onSprite, true, `${variant.label} cursor handoff: interactive on sprite`);
        await page.mouse.move(ch.canvasPt.x + 6, ch.canvasPt.y);
        await waitRafs();
        const onCanvasAfter = await page.evaluate(() => ({
          hasInteractive: window.__MATRIX_MAP__.getContainer().classList.contains("leaflet-interactive"),
          hasHoveredCanvasLayer: Boolean(window.__MATRIX_MAP__._hoveredCanvasLayer),
        }));
        assert.equal(
          onCanvasAfter.hasInteractive,
          true,
          `${variant.label} cursor handoff: moving from sprite to L.Canvas CircleMarker preserves leaflet-interactive (hovered=${onCanvasAfter.hasHoveredCanvasLayer})`,
        );
      }

      // --- Case 5: Parity under renderer: "dom" ---
      const d1 = await setupScene({ renderer: "dom", stopPropagationOnHit: true });
      await resetLog();
      await page.mouse.click(d1.markerPt.x, d1.markerPt.y);
      await page.mouse.click(d1.svgPt.x, d1.svgPt.y);
      await page.mouse.click(d1.canvasPt.x, d1.canvasPt.y);
      const ld1 = await getLog();
      assert.equal(ld1.markerClick, 1, `${variant.label} DOM Case 1: Marker click passes through`);
      assert.equal(ld1.svgClick, 1, `${variant.label} DOM Case 1: SVG click passes through`);
      assert.equal(ld1.canvasClick, 1, `${variant.label} DOM Case 1: Canvas click passes through`);

      // DOM overlap stopPropagationOnHit: true
      await resetLog();
      await page.mouse.click(d1.isolatedPt.x, d1.isolatedPt.y);
      const ld2a = await getLog();
      assert.deepEqual(ld2a.spriteClick, ["isolated"], `${variant.label} DOM Case 2a: spriteclick fires`);
      assert.equal(ld2a.mapClick, 0, `${variant.label} DOM Case 2a: stopPropagationOnHit=true suppresses map:click`);

      // DOM overlap stopPropagationOnHit: false
      const d2b = await setupScene({ renderer: "dom", stopPropagationOnHit: false });
      await resetLog();
      await page.mouse.click(d2b.isolatedPt.x, d2b.isolatedPt.y);
      const ld2b = await getLog();
      assert.deepEqual(ld2b.spriteClick, ["isolated"], `${variant.label} DOM Case 2b: spriteclick fires`);
      assert.equal(ld2b.mapClick, 1, `${variant.label} DOM Case 2b: stopPropagationOnHit=false bubbles to map:click`);

      // DOM control & drag-pan
      const d3 = await setupScene({ renderer: "dom", stopPropagationOnHit: true });
      await resetLog();
      await page.evaluate(({ x, y }) => {
        const container = window.__MATRIX_MAP__.getContainer();
        const ctrlWrap = container.querySelector(".leaflet-top.leaflet-left") || container;
        const btn = document.createElement("button");
        btn.id = "test-dom-overlay-ctrl";
        btn.className = "leaflet-control";
        btn.textContent = "CTRL";
        btn.style.cssText = `position:fixed;left:${x - 20}px;top:${y - 20}px;width:40px;height:40px;z-index:9999;pointer-events:auto;`;
        btn.addEventListener("click", () => {
          window.__MATRIX_LOG__.controlClick += 1;
        });
        ctrlWrap.appendChild(btn);
      }, d3.isolatedPt);
      await page.mouse.click(d3.isolatedPt.x, d3.isolatedPt.y);
      const ld3 = await getLog();
      assert.equal(ld3.controlClick, 1, `${variant.label} DOM Case 3: control click fires`);
      assert.equal(ld3.spriteClick.length, 0, `${variant.label} DOM Case 3: control blocks spriteclick`);
      await page.evaluate(() => document.getElementById("test-dom-overlay-ctrl")?.remove());

      await resetLog();
      const dCenterBefore = await page.evaluate(() => {
        const c = window.__MATRIX_MAP__.getCenter();
        return { lat: c.lat, lng: c.lng };
      });
      await page.mouse.move(d3.isolatedPt.x, d3.isolatedPt.y);
      await page.mouse.down();
      await page.mouse.move(d3.isolatedPt.x + 80, d3.isolatedPt.y + 40, { steps: 6 });
      await page.mouse.up();
      await waitRafs();
      const d4After = await page.evaluate(() => {
        const c = window.__MATRIX_MAP__.getCenter();
        return { lat: c.lat, lng: c.lng, spriteClick: window.__MATRIX_LOG__.spriteClick.slice() };
      });
      assert.ok(
        Math.hypot(d4After.lat - dCenterBefore.lat, d4After.lng - dCenterBefore.lng) > 0.5,
        `${variant.label} DOM Case 4: dragging from DOM sprite pans map`,
      );
      assert.equal(d4After.spriteClick.length, 0, `${variant.label} DOM Case 4: drag-pan from DOM sprite fires zero spriteclick`);

      await page.evaluate(() => window.__MATRIX_MAP__?.remove());
      assert.equal(errors.length, 0, `[${browserName} / ${variant.label}] pointer-events matrix pageerror: ${errors.join("; ")}`);
      await context.close();
    }
    console.log("  [14/14] Interactive pointer-event matrix (Leaflet 2.0.0-beta.6 & 1.8.0, Canvas & DOM): PASS");

    // 15. Zoom-cancel _proxy race, continuous pinch-zoom GPU scaling, viewreset recovery & overscan padding (L2 & L1)
    for (const variant of [
      { label: "Leaflet 2.0.0-beta.6", pageHtml: html, isV2: true },
      { label: "Leaflet 1.8.0", pageHtml: htmlV1, isV2: false },
    ]) {
      const context = await browser.newContext({ viewport: { width: 640, height: 480 } });
      const page = await context.newPage();
      const errors = [];
      page.on("pageerror", (err) => errors.push(err.message));
      await page.setContent(variant.pageHtml, { waitUntil: "domcontentloaded" });

      const res = await page.evaluate(() => {
        const { L, createSpriteLayer } = window.__TEST_ENV__;
        const MapCtor = L.LeafletMap || L.Map;
        const map = new MapCtor("map", { center: [0, 0], zoom: 5, zoomAnimation: true, zoomSnap: 0.25 });
        const layer = createSpriteLayer({ renderer: "canvas", padding: 0.15 }).addTo(map);

        const dotSpec = (key, color) => ({
          key,
          width: 24,
          height: 24,
          draw: (ctx) => {
            ctx.fillStyle = color;
            ctx.beginPath();
            ctx.arc(12, 12, 10, 0, Math.PI * 2);
            ctx.fill();
          },
        });

        // Place one sprite at center and one sprite 24px outside right viewport edge (inside 15% = 96px overscan)
        const size = map.getSize();
        const padX = Math.round(size.x * 0.15);
        const padY = Math.round(size.y * 0.15);
        const overscanLatLng = map.containerPointToLatLng([size.x + 24, size.y / 2]);

        layer.setItems([
          { key: "center", lat: 0, lng: 0, hitRadius: 12, source: { kind: "spec", spec: dotSpec("z-red", "#dc2626") } },
          { key: "overscan", lat: overscanLatLng.lat, lng: overscanLatLng.lng, hitRadius: 12, source: { kind: "spec", spec: dotSpec("z-blue", "#2563eb") } },
        ]);

        const canvas = map.getPanes().overlayPane.querySelector("canvas.leaflet-sprite-layer-canvas");
        const ctx = canvas.getContext("2d");

        // D. Overscan padding check: canvas is sized (size + 2*pad) and off-screen sprite is rendered into margin
        const cssW = parseFloat(canvas.style.width);
        const cssH = parseFloat(canvas.style.height);
        const overscanPt = map.latLngToContainerPoint(overscanLatLng);
        const overscanPx = Array.from(
          ctx.getImageData(Math.round(overscanPt.x + padX), Math.round(overscanPt.y + padY), 1, 1).data,
        );

        // Small pan within overscan margin should NOT trigger redraw on `move`
        const countBeforeSmallPan = layer.redrawCount;
        map._rawPanBy(new L.Point(30, 0));
        map.fire("move");
        const countAfterSmallPanMove = layer.redrawCount;
        map._rawPanBy(new L.Point(-30, 0));
        map.fire("moveend");

        // A. Real zoom-cancel synchronous _proxy race:
        // Ensure _proxy is synced to current view (same as after load/moveend), then call _animateZoom
        // with unchanged center & zoom so _proxy synchronously calls _onZoomTransitionEnd() BEFORE SpriteLayer.#onZoomAnim.
        map._animMoveEnd();
        const countBeforeCancel = layer.redrawCount;
        if (typeof map._animateZoom === "function") {
          map._animateZoom(map.getCenter(), map.getZoom(), true, false);
        }
        // Layer must NOT be deadlocked: explicit redraw() and subsequent pan + moveend must succeed
        const countAfterCancel = layer.redrawCount;
        layer.redraw();
        const countAfterManualRedraw = layer.redrawCount;
        map.panBy([120, 0], { animate: false });
        const countAfterPan = layer.redrawCount;
        const centerPtAfterPan = map.latLngToContainerPoint([0, 0]);
        const centerPxAfterPan = Array.from(
          ctx.getImageData(Math.round(centerPtAfterPan.x + padX), Math.round(centerPtAfterPan.y + padY), 1, 1).data,
        );

        // B. Continuous pinch-zoom GPU scaling (0 redraws during fractional _move, smooth scale, crisp redraw on zoomend)
        const baseZoom = map.getZoom();
        const countBeforePinch = layer.redrawCount;
        map._move(map.getCenter(), baseZoom + 0.35, { pinch: true });
        map._move(map.getCenter(), baseZoom + 0.65, { pinch: true });
        const countDuringPinch = layer.redrawCount;
        const transformDuringPinch = canvas.style.transform;
        const expectedPinchScale = map.getZoomScale(baseZoom + 0.65, baseZoom);
        map.fire("zoomend");
        const countAfterPinchEnd = layer.redrawCount;
        const transformAfterPinchEnd = canvas.style.transform;

        // C. viewreset recovery from an active real _animateZoom
        map._animMoveEnd();
        map._animateZoom(map.getCenter(), map.getZoom() + 1, true, false);
        const countDuringViewResetAnim = layer.redrawCount;
        layer.redraw();
        const countSuppressedBeforeViewReset = layer.redrawCount;
        map.fire("viewreset");
        const countAfterViewReset = layer.redrawCount;

        layer.remove();
        map.remove();
        return {
          size: { x: size.x, y: size.y },
          padX,
          padY,
          cssW,
          cssH,
          overscanPx,
          countBeforeSmallPan,
          countAfterSmallPanMove,
          countBeforeCancel,
          countAfterCancel,
          countAfterManualRedraw,
          countAfterPan,
          centerPxAfterPan,
          countBeforePinch,
          countDuringPinch,
          transformDuringPinch,
          expectedPinchScale,
          countAfterPinchEnd,
          transformAfterPinchEnd,
          countDuringViewResetAnim,
          countSuppressedBeforeViewReset,
          countAfterViewReset,
        };
      });

      assert.equal(errors.length, 0, `[${browserName} / ${variant.label}] zoom-cancel/overscan pageerror: ${errors.join("; ")}`);
      // D. Overscan assertions
      assert.equal(res.cssW, res.size.x + res.padX * 2, `${variant.label}: canvas CSS width includes 2*padX`);
      assert.equal(res.cssH, res.size.y + res.padY * 2, `${variant.label}: canvas CSS height includes 2*padY`);
      assert.ok(res.overscanPx[2] > 180 && res.overscanPx[3] > 200, `${variant.label}: off-screen overscan sprite should be blue, got ${JSON.stringify(res.overscanPx)}`);
      assert.equal(res.countAfterSmallPanMove, res.countBeforeSmallPan, `${variant.label}: small pan inside overscan margin skips move redraw`);

      // A. Zoom-cancel assertions
      assert.ok(res.countAfterManualRedraw > res.countAfterCancel, `${variant.label}: redraw() must not be deadlocked after canceled zoomanim`);
      assert.ok(res.countAfterPan > res.countAfterManualRedraw, `${variant.label}: pan after canceled zoomanim must redraw`);
      assert.ok(res.centerPxAfterPan[0] > 180 && res.centerPxAfterPan[3] > 200, `${variant.label}: center sprite redrawn cleanly after pan, got ${JSON.stringify(res.centerPxAfterPan)}`);

      // B. Continuous pinch-zoom assertions
      assert.equal(res.countDuringPinch, res.countBeforePinch, `${variant.label}: 0 redraws during continuous pinch zoom`);
      const pinchScaleMatch = /scale\(([-\d.]+)\)/.exec(res.transformDuringPinch);
      assert.ok(pinchScaleMatch, `${variant.label}: expected scale() during pinch, got ${res.transformDuringPinch}`);
      assert.ok(
        Math.abs(Number(pinchScaleMatch[1]) - res.expectedPinchScale) < 1e-4,
        `${variant.label}: pinch scale ${pinchScaleMatch[1]} vs expected ${res.expectedPinchScale}`,
      );
      assert.ok(res.countAfterPinchEnd > res.countBeforePinch, `${variant.label}: crisp redraw occurs on zoomend after pinch`);
      assert.ok(!res.transformAfterPinchEnd.includes("scale("), `${variant.label}: identity transform restored after pinch zoomend, got ${res.transformAfterPinchEnd}`);

      // C. viewreset recovery assertions
      assert.equal(res.countSuppressedBeforeViewReset, res.countDuringViewResetAnim, `${variant.label}: redraw suppressed during zoomanim`);
      assert.ok(res.countAfterViewReset > res.countDuringViewResetAnim, `${variant.label}: viewreset clears zoomanim lock and redraws`);

      await context.close();
    }
    console.log("  [15/15] Zoom-cancel _proxy race, pinch-zoom GPU scaling, viewreset & overscan (L2 & L1): PASS");

    console.log(`test:e2e PASS (${browserName}) — all 15 checks passed with 0 errors`);
    } finally {
      await browser.close();
    }
  }
} finally {
  fs.rmSync(workDir, { recursive: true, force: true });
}
