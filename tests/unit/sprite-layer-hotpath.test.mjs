import assert from "node:assert/strict";
import { describe, it } from "node:test";

// Minimal DOM bootstrap so Leaflet 1.9.4 can initialize in Node unit tests
globalThis.window ??= { devicePixelRatio: 1, screen: {} };
globalThis.document ??= {
  documentElement: { style: {} },
  createElement: () => ({
    style: {},
    className: "",
    width: 0,
    height: 0,
    getContext: () => null,
    appendChild() {},
    remove() {},
    addEventListener() {},
    removeEventListener() {},
  }),
  createEvent: () => ({}),
};

const L = await import("leaflet");
const { SpatialHitGrid } = await import("../../dist/layer/spatial-grid.js");
const { SpriteLayer } = await import("../../dist/layer/sprite-layer.js");
const { SpriteCanvasCache } = await import("../../dist/sprites/cache.js");

function createRecordingCtx() {
  const ops = [];
  let globalAlpha = 1;
  return {
    ops,
    get globalAlpha() {
      return globalAlpha;
    },
    set globalAlpha(value) {
      globalAlpha = value;
      ops.push({ op: "globalAlpha", value });
    },
    setTransform() {},
    clearRect() {},
    save() {
      ops.push({ op: "save" });
    },
    restore() {
      ops.push({ op: "restore" });
    },
    translate(x, y) {
      ops.push({ op: "translate", x, y });
    },
    rotate(rad) {
      ops.push({ op: "rotate", rad });
    },
    drawImage(img, x, y, w, h) {
      ops.push({ op: "drawImage", x, y, w, h, alpha: globalAlpha });
    },
  };
}

function createFakeCanvas(ctx) {
  return {
    style: {},
    className: "",
    width: 0,
    height: 0,
    getContext: () => ctx,
    appendChild() {},
    remove() {},
    addEventListener() {},
    removeEventListener() {},
    _leaflet_pos: null,
  };
}

function createMockMap({
  crs = L.EPSG3857,
  center = [0, 0],
  zoom = 2,
  size = [640, 480],
  topLeft = [0, 0],
} = {}) {
  const mapSize = new L.Point(size[0], size[1]);
  const centerLatLng = new L.LatLng(center[0], center[1]);
  const centerProjected = crs.latLngToPoint(centerLatLng, zoom);
  const pixelOrigin = centerProjected.subtract(mapSize.divideBy(2)).round();
  const topLeftPt = new L.Point(topLeft[0], topLeft[1]);
  const container = {
    className: "",
    classList: new Set(),
    addEventListener() {},
    removeEventListener() {},
    contains() {
      return false;
    },
  };
  const pane = { appendChild() {} };
  let latLngToContainerPointCalls = 0;

  return {
    options: { crs },
    get latLngToContainerPointCalls() {
      return latLngToContainerPointCalls;
    },
    getPane() {
      return pane;
    },
    getPanes() {
      return { overlayPane: pane };
    },
    getContainer() {
      return container;
    },
    getSize() {
      return mapSize;
    },
    getZoom() {
      return zoom;
    },
    getCenter() {
      return centerLatLng;
    },
    getPixelOrigin() {
      return pixelOrigin;
    },
    containerPointToLayerPoint() {
      return topLeftPt;
    },
    latLngToContainerPoint(latlng) {
      latLngToContainerPointCalls += 1;
      const projected = crs.latLngToPoint(Array.isArray(latlng) ? new L.LatLng(latlng[0], latlng[1]) : new L.LatLng(latlng.lat, latlng.lng), zoom).round();
      return projected.subtract(pixelOrigin).subtract(topLeftPt);
    },
    getBounds() {
      const nw = crs.pointToLatLng(pixelOrigin.add(topLeftPt), zoom);
      const se = crs.pointToLatLng(pixelOrigin.add(topLeftPt).add(mapSize), zoom);
      return new L.LatLngBounds(nw, se);
    },
    on() {},
    off() {},
    project(latlng, z) {
      return crs.latLngToPoint(Array.isArray(latlng) ? new L.LatLng(latlng[0], latlng[1]) : new L.LatLng(latlng.lat, latlng.lng), z ?? zoom);
    },
    getZoomScale(toZoom, fromZoom) {
      return crs.scale(toZoom) / crs.scale(fromZoom);
    },
    pointerEventToContainerPoint(ev) {
      return new L.Point(ev.clientX ?? 0, ev.clientY ?? 0);
    },
  };
}

function withFakeDocument(ctx, fn) {
  const origDoc = globalThis.document;
  globalThis.document = {
    documentElement: { style: {} },
    createElement(tag) {
      assert.equal(tag, "canvas");
      return createFakeCanvas(ctx);
    },
    createEvent: () => ({}),
  };
  try {
    return fn();
  } finally {
    globalThis.document = origDoc;
  }
}

describe("SpriteLayer hot-path optimizations", () => {
  it("inline EPSG:3857 projection matches Leaflet latLngToContainerPoint (including ±360° and clamped poles)", () => {
    const ctx = createRecordingCtx();
    withFakeDocument(ctx, () => {
      const map = createMockMap({ crs: L.EPSG3857, center: [10, 170], zoom: 2, size: [1200, 600], topLeft: [13, -7] });
      const layer = new SpriteLayer({ renderer: "canvas", worldCopies: true });
      layer.onAdd(map);

      const testCoords = [
        { key: "eq", lat: 0, lng: 0 },
        { key: "antimeridian", lat: 20, lng: 175 },
      ];
      const spriteCanvas = createFakeCanvas(createRecordingCtx());
      layer.setItems(
        testCoords.map((c) => ({
          ...c,
          hitRadius: 12,
          source: { kind: "canvas", key: "c", width: 20, height: 20, canvas: spriteCanvas },
        })),
      );

      // Inline path must NOT call map.latLngToContainerPoint for EPSG:3857
      assert.equal(map.latLngToContainerPointCalls, 0);

      // Verify every drawn sprite coordinate matches Leaflet's exact latLngToContainerPoint
      const drawOps = ctx.ops.filter((o) => o.op === "drawImage");
      assert.ok(drawOps.length >= testCoords.length, `Expected visible items to be drawn, got ${drawOps.length}`);

      for (const c of testCoords) {
        const expected = map.latLngToContainerPoint([c.lat, c.lng]);
        const matched = drawOps.some(
          (d) => Math.abs(d.x - (expected.x - 10)) <= 1e-6 && Math.abs(d.y - (expected.y - 10)) <= 1e-6,
        );
        assert.equal(matched, true, `Expected inline draw for ${c.key} at (${expected.x - 10}, ${expected.y - 10})`);
      }

      // Verify ±360° wrapped copy of eq (lng=360) matches Leaflet exactly
      const wrappedExpected = map.latLngToContainerPoint([0, 360]);
      assert.equal(
        drawOps.some(
          (d) => Math.abs(d.x - (wrappedExpected.x - 10)) <= 1e-6 && Math.abs(d.y - (wrappedExpected.y - 10)) <= 1e-6,
        ),
        true,
        "Expected ±360° wrapped copy of eq to match Leaflet projection",
      );

      layer.onRemove(map);

      // Also verify clamped poles at zoom 0 where the entire globe fits vertically
      const poleCtx = createRecordingCtx();
      withFakeDocument(poleCtx, () => {
        const z0Map = createMockMap({ crs: L.EPSG3857, center: [0, 0], zoom: 0, size: [640, 480] });
        const poleLayer = new SpriteLayer({ renderer: "canvas", worldCopies: false });
        poleLayer.onAdd(z0Map);
        const poles = [
          { key: "northPole", lat: 89, lng: -120 },
          { key: "southPole", lat: -89, lng: 120 },
        ];
        poleLayer.setItems(
          poles.map((c) => ({
            ...c,
            source: { kind: "canvas", key: "c", width: 20, height: 20, canvas: spriteCanvas },
          })),
        );
        assert.equal(z0Map.latLngToContainerPointCalls, 0);
        const poleDraws = poleCtx.ops.filter((o) => o.op === "drawImage");
        assert.equal(poleDraws.length, 2);
        for (const p of poles) {
          const exp = z0Map.latLngToContainerPoint([p.lat, p.lng]);
          assert.equal(
            poleDraws.some((d) => Math.abs(d.x - (exp.x - 10)) <= 1e-6 && Math.abs(d.y - (exp.y - 10)) <= 1e-6),
            true,
            `Expected clamped pole ${p.key} at (${exp.x - 10}, ${exp.y - 10})`,
          );
        }
        poleLayer.onRemove(z0Map);
      });
    });
  });

  it("falls back to map.latLngToContainerPoint for custom CRS (L.SimpleCRS)", () => {
    const ctx = createRecordingCtx();
    withFakeDocument(ctx, () => {
      const map = createMockMap({ crs: L.SimpleCRS, center: [100, 200], zoom: 0, size: [640, 480] });
      const layer = new SpriteLayer({ renderer: "canvas", worldCopies: false });
      layer.onAdd(map);

      const spriteCanvas = createFakeCanvas(createRecordingCtx());
      layer.setItems([
        {
          key: "simple-pin",
          lat: 120,
          lng: 240,
          hitRadius: 15,
          source: { kind: "canvas", key: "pin", width: 20, height: 20, canvas: spriteCanvas },
        },
      ]);

      assert.equal(map.latLngToContainerPointCalls, 1);

      const expectedPt = map.latLngToContainerPoint([120, 240]);
      const drawOps = ctx.ops.filter((o) => o.op === "drawImage");
      assert.equal(drawOps.length, 1);
      assert.equal(drawOps[0].x, expectedPt.x - 10);
      assert.equal(drawOps[0].y, expectedPt.y - 10);

      const pick = layer.pick(expectedPt);
      assert.equal(pick?.item.key, "simple-pin");
      assert.equal(pick?.worldShift, 0);

      layer.onRemove(map);
    });
  });

  it("uses fast drawImage path for opacity===1 && rotation===0 and save/translate/rotate/restore otherwise", () => {
    const ctx = createRecordingCtx();
    withFakeDocument(ctx, () => {
      const map = createMockMap({ crs: L.EPSG3857, center: [0, 0], zoom: 3, size: [640, 480] });
      const layer = new SpriteLayer({ renderer: "canvas" });
      layer.onAdd(map);

      const spriteCanvas = createFakeCanvas(createRecordingCtx());
      layer.setItems([
        {
          key: "fast",
          lat: 0,
          lng: 0,
          opacity: 1,
          rotation: 0,
          source: { kind: "canvas", key: "c", width: 20, height: 20, canvas: spriteCanvas },
        },
      ]);

      assert.deepEqual(
        ctx.ops.map((o) => o.op),
        ["drawImage"],
      );

      ctx.ops.length = 0;
      layer.setItems([
        {
          key: "rotated-translucent",
          lat: 0,
          lng: 0,
          opacity: 0.5,
          rotation: Math.PI / 4,
          source: { kind: "canvas", key: "c", width: 20, height: 20, canvas: spriteCanvas },
        },
      ]);

      assert.deepEqual(
        ctx.ops.map((o) => o.op),
        ["save", "globalAlpha", "translate", "rotate", "translate", "drawImage", "restore"],
      );

      layer.onRemove(map);
    });
  });

  it("builds SpatialHitGrid lazily on pick() and clears cleanly on clearItems() and onRemove()", () => {
    const ctx = createRecordingCtx();
    const origBuild = SpatialHitGrid.prototype.build;
    const origClear = SpatialHitGrid.prototype.clear;
    let buildCalls = 0;
    let clearCalls = 0;
    SpatialHitGrid.prototype.build = function (...args) {
      buildCalls += 1;
      return origBuild.apply(this, args);
    };
    SpatialHitGrid.prototype.clear = function (...args) {
      clearCalls += 1;
      return origClear.apply(this, args);
    };

    try {
      withFakeDocument(ctx, () => {
        const map = createMockMap({ crs: L.EPSG3857, center: [0, 0], zoom: 3, size: [640, 480] });
        const layer = new SpriteLayer({ renderer: "canvas", interactive: true });
        layer.onAdd(map);

        const spriteCanvas = createFakeCanvas(createRecordingCtx());
        layer.setItems([
          {
            key: "a",
            lat: 0,
            lng: 0,
            hitRadius: 12,
            source: { kind: "canvas", key: "c", width: 20, height: 20, canvas: spriteCanvas },
          },
        ]);
        // Redraw must NOT eagerly build the hit grid
        assert.equal(buildCalls, 0);

        const pt = map.latLngToContainerPoint([0, 0]);
        assert.equal(layer.pick(pt)?.item.key, "a");
        assert.equal(buildCalls, 1);

        // Second pick without redraw reuses built hit grid
        assert.equal(layer.pick(pt)?.item.key, "a");
        assert.equal(buildCalls, 1);

        // clearItems() clears hit state
        const clearsBefore = clearCalls;
        layer.clearItems();
        assert.ok(clearCalls > clearsBefore);
        assert.equal(layer.pick(pt), null);

        // Re-populate and verify onRemove() clears hit state
        layer.setItems([
          {
            key: "b",
            lat: 0,
            lng: 0,
            hitRadius: 12,
            source: { kind: "canvas", key: "c", width: 20, height: 20, canvas: spriteCanvas },
          },
        ]);
        assert.equal(layer.pick(pt)?.item.key, "b");
        layer.onRemove(map);
        assert.equal(layer.pick(pt), null);
      });
    } finally {
      SpatialHitGrid.prototype.build = origBuild;
      SpatialHitGrid.prototype.clear = origClear;
    }
  });

  it("deduplicates cache.getCanvas() per unique spec.key per frame and handles mixed zIndex/collision/scale", () => {
    const ctx = createRecordingCtx();
    withFakeDocument(ctx, () => {
      const cache = new SpriteCanvasCache({ maxDpr: 2 });
      const origGetCanvas = cache.getCanvas.bind(cache);
      let getCanvasCalls = 0;
      cache.getCanvas = (spec, dpr, onLoad) => {
        getCanvasCalls += 1;
        return origGetCanvas(spec, dpr, onLoad);
      };

      const map = createMockMap({ crs: L.EPSG3857, center: [0, 0], zoom: 2, size: [1200, 600] });
      const layer = new SpriteLayer({ renderer: "canvas", spriteCache: cache, worldCopies: true });
      layer.onAdd(map);

      const sharedSpec = { key: "shared", width: 20, height: 20, draw: () => {} };
      const otherSpec = { key: "other", width: 16, height: 16, draw: () => {} };

      layer.setItems([
        { key: "back", lat: 0, lng: 0, zIndex: 1, scale: 1.5, hitRadius: 12, source: { kind: "spec", spec: sharedSpec } },
        { key: "front", lat: 0, lng: 0, zIndex: 10, opacity: 0.6, rotation: 0.5, hitRadius: 12, source: { kind: "spec", spec: sharedSpec } },
        { key: "win", lat: 10, lng: 10, collide: true, rank: 1, source: { kind: "spec", spec: sharedSpec } },
        { key: "lose", lat: 10, lng: 10.1, collide: true, rank: 5, source: { kind: "spec", spec: otherSpec } },
      ]);

      // 'lose' (otherSpec) is culled by collision; only 1 unique drawn spec ('shared') calls getCanvas()
      assert.equal(getCanvasCalls, 1);

      // Highest zIndex ('front') wins pick at [0, 0]
      const pt = map.latLngToContainerPoint([0, 0]);
      assert.equal(layer.pick(pt)?.item.key, "front");

      // Collision loser is culled; winner is pickable
      const winPt = map.latLngToContainerPoint([10, 10]);
      assert.equal(layer.pick(winPt)?.item.key, "win");

      layer.onRemove(map);
      cache.dispose();
    });
  });
});
