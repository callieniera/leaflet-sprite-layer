import assert from "node:assert/strict";
import { describe, it } from "node:test";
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

const { SpriteCanvasCache } = await import("../../dist/sprites/index.js");
const { DomFallbackRenderer, SpriteLayer } = await import("../../dist/index.js");

/**
 * Helper: installs a minimal controllable FakeImage on globalThis for async URL tests.
 */
function withFakeImage(fn) {
  const prevImage = globalThis.Image;
  const created = [];

  class FakeImage {
    constructor() {
      this.onload = null;
      this.onerror = null;
      this.complete = false;
      this.naturalWidth = 0;
      this.naturalHeight = 0;
      this.crossOrigin = null;
      this._src = "";
      created.push(this);
    }
    set src(val) {
      this._src = val;
    }
    get src() {
      return this._src;
    }
    triggerLoad(w = 24, h = 24) {
      this.complete = true;
      this.naturalWidth = w;
      this.naturalHeight = h;
      if (typeof this.onload === "function") this.onload();
    }
    triggerError() {
      this.complete = true;
      this.naturalWidth = 0;
      this.naturalHeight = 0;
      if (typeof this.onerror === "function") this.onerror();
    }
  }

  globalThis.Image = FakeImage;
  try {
    return fn(created);
  } finally {
    if (prevImage === undefined) {
      delete globalThis.Image;
    } else {
      globalThis.Image = prevImage;
    }
  }
}

describe("Async URL sprite failure modes & CORS handling", () => {
  it("handles 404 image errors without crashing, drains callbacks, and does not re-fetch endlessly", () => {
    withFakeImage((created) => {
      const cache = new SpriteCanvasCache({ maxEntries: 16 });
      let loadCalls = 0;

      const img1 = cache.getImage("https://example.test/missing-404.png", () => {
        loadCalls += 1;
      });
      assert.equal(created.length, 1);
      assert.ok(img1 !== null);

      // Second caller while in-flight shares the same Image instance
      const img2 = cache.getImage("https://example.test/missing-404.png", () => {
        loadCalls += 1;
      });
      assert.equal(created.length, 1);
      assert.equal(img2, img1);

      // Simulate 404 failure
      created[0].triggerError();
      assert.equal(loadCalls, 0);

      // Subsequent lookup hits failed cache entry without spawning new Image requests
      const img3 = cache.getImage("https://example.test/missing-404.png", () => {
        loadCalls += 1;
      });
      assert.equal(created.length, 1);
      assert.equal(img3, img1);
      assert.equal(loadCalls, 0);

      cache.dispose();
    });
  });

  it("ignores late onload callbacks when cache.dispose() races with an in-flight image", () => {
    withFakeImage((created) => {
      const cache = new SpriteCanvasCache({ maxEntries: 16 });
      let loadCalls = 0;

      cache.getImage("https://example.test/slow.png", () => {
        loadCalls += 1;
      });
      assert.equal(created.length, 1);
      const pending = created[0];

      // Dispose before the slow network response arrives
      cache.dispose();
      assert.equal(pending.onload, null);
      assert.equal(pending.onerror, null);

      // Even if something invokes triggerLoad later, no callback fires
      pending.triggerLoad();
      assert.equal(loadCalls, 0);

      // Post-dispose lookups return null
      assert.equal(cache.getImage("https://example.test/another.png"), null);
    });
  });

  it("propagates crossOrigin attribute and keeps CORS vs non-CORS cache entries distinct", () => {
    withFakeImage((created) => {
      const cache = new SpriteCanvasCache({ maxEntries: 16 });

      const plain = cache.getImage("https://cdn.example.test/icon.png");
      const anon = cache.getImage("https://cdn.example.test/icon.png", undefined, "anonymous");

      assert.equal(created.length, 2);
      assert.equal(plain.crossOrigin, null);
      assert.equal(anon.crossOrigin, "anonymous");

      cache.dispose();
    });
  });

  it("falls back cleanly to SVG URL when canvas.toDataURL throws a CORS SecurityError", () => {
    const prevDoc = globalThis.document;
    globalThis.document = {
      createElement(tag) {
        if (tag !== "canvas") return {};
        return {
          width: 0,
          height: 0,
          getContext() {
            return {
              setTransform() {},
              clearRect() {},
              fillRect() {},
            };
          },
          toDataURL() {
            const err = new Error("Tainted canvases may not be exported.");
            err.name = "SecurityError";
            throw err;
          },
        };
      },
    };
    try {
      const cache = new SpriteCanvasCache({ maxEntries: 16 });
      const url = cache.getBitmapUrl({
        key: "tainted-test",
        width: 16,
        height: 16,
        draw: (ctx) => ctx.fillRect(0, 0, 16, 16),
        svg: () => `<svg xmlns="http://www.w3.org/2000/svg" width="16" height="16"></svg>`,
      });
      assert.ok(url !== null && url.startsWith("data:image/svg+xml"), `Expected SVG fallback, got: ${url}`);
      cache.dispose();
    } finally {
      if (prevDoc === undefined) delete globalThis.document;
      else globalThis.document = prevDoc;
    }
  });
});

describe("SpriteLayer lifecycle, churn, invalid coords, and drawImage resilience", () => {
  function createMockCanvasEnv({ throwOnSecondDraw = false } = {}) {
    const ops = [];
    let drawCount = 0;
    const ctx = {
      globalAlpha: 1,
      setTransform() {},
      clearRect() {},
      save() { ops.push("save"); },
      restore() { ops.push("restore"); },
      translate() {},
      rotate() {},
      drawImage() {
        drawCount += 1;
        ops.push(`draw#${drawCount}`);
        if (throwOnSecondDraw && drawCount === 2) {
          throw new Error("InvalidStateError: broken image");
        }
      },
    };
    const canvasEl = {
      width: 0,
      height: 0,
      className: "",
      style: {},
      getContext: () => ctx,
      remove() {},
    };
    const containerEl = {
      classList: { add() {}, remove() {} },
      addEventListener() {},
      removeEventListener() {},
      getBoundingClientRect: () => ({ left: 0, top: 0, width: 400, height: 300 }),
    };
    const paneEl = {
      appendChild() {},
    };
    const listeners = new Map();
    let mapSize = { x: 400, y: 300 };

    const map = {
      options: { crs: { code: "custom" } },
      getSize: () => mapSize,
      setMockSize(w, h) { mapSize = { x: w, y: h }; },
      getZoom: () => 5,
      getPixelOrigin: () => ({ x: 0, y: 0 }),
      getBounds: () => ({ getWest: () => -180, getEast: () => 180 }),
      getCenter: () => ({ lat: 0, lng: 0 }),
      containerPointToLayerPoint: (pt) => ({ x: pt[0], y: pt[1] }),
      latLngToContainerPoint: (ll) => {
        const lat = Array.isArray(ll) ? ll[0] : ll.lat;
        const lng = Array.isArray(ll) ? ll[1] : ll.lng;
        return { x: 200 + lng, y: 150 - lat };
      },
      getPane: () => paneEl,
      getContainer: () => containerEl,
      on(ev, fn, ctxObj) {
        listeners.set(ev, { fn, ctxObj });
      },
      off(ev) {
        listeners.delete(ev);
      },
      fire(ev) {
        const entry = listeners.get(ev);
        if (entry) entry.fn.call(entry.ctxObj);
      },
    };

    const prevDoc = globalThis.document;
    const prevWin = globalThis.window;
    globalThis.document = {
      createElement: () => canvasEl,
    };
    globalThis.window = { devicePixelRatio: 1 };

    return {
      map,
      ops,
      canvasEl,
      getDrawCount: () => drawCount,
      restore() {
        if (prevDoc === undefined) delete globalThis.document;
        else globalThis.document = prevDoc;
        if (prevWin === undefined) delete globalThis.window;
        else globalThis.window = prevWin;
      },
    };
  }

  it("survives broken drawImage throws mid-frame and restores canvas state for subsequent items", () => {
    const env = createMockCanvasEnv({ throwOnSecondDraw: true });
    try {
      const dummyCanvas = { width: 16, height: 16 };
      const layer = new SpriteLayer({ renderer: "canvas", interactive: true });
      layer.onAdd(env.map);
      layer.setItems([
        { key: "a", lat: 0, lng: 0, source: { kind: "canvas", key: "c", canvas: dummyCanvas, width: 16, height: 16 } },
        { key: "b", lat: 5, lng: 5, opacity: 0.5, rotation: 0.4, source: { kind: "canvas", key: "c", canvas: dummyCanvas, width: 16, height: 16 } },
        { key: "c", lat: 10, lng: 10, source: { kind: "canvas", key: "c", canvas: dummyCanvas, width: 16, height: 16 } },
      ]);

      // All 3 items attempted; item #2 threw inside save/try/finally and still called restore()
      assert.equal(env.getDrawCount(), 3);
      assert.deepEqual(env.ops, ["draw#1", "save", "draw#2", "restore", "draw#3"]);
      layer.onRemove(env.map);
    } finally {
      env.restore();
    }
  });

  it("handles rapid setItems churn, duplicate keys (last-write-wins), NaN/Infinity coords, and resize", () => {
    const env = createMockCanvasEnv();
    try {
      const dummyCanvas = { width: 16, height: 16 };
      const layer = new SpriteLayer({ renderer: "canvas", interactive: true });
      layer.onAdd(env.map);

      // 25 rapid setItems() churn rounds
      for (let r = 0; r < 25; r += 1) {
        layer.setItems([
          { key: `k-${r}`, lat: 0, lng: r, source: { kind: "canvas", key: "c", canvas: dummyCanvas, width: 16, height: 16 } },
        ]);
      }

      // Duplicate keys + NaN / Infinity coords
      layer.setItems([
        { key: "dup", lat: 0, lng: 0, data: "first", source: { kind: "canvas", key: "c", canvas: dummyCanvas, width: 16, height: 16 } },
        { key: "dup", lat: 10, lng: 20, data: "second", source: { kind: "canvas", key: "c", canvas: dummyCanvas, width: 16, height: 16 } },
        { key: "nan-lat", lat: Number.NaN, lng: 0, source: { kind: "canvas", key: "c", canvas: dummyCanvas, width: 16, height: 16 } },
        { key: "inf-lng", lat: 0, lng: Number.POSITIVE_INFINITY, source: { kind: "canvas", key: "c", canvas: dummyCanvas, width: 16, height: 16 } },
      ]);

      // Pick at the second ("last-write-wins") position (x=220, y=140)
      const hitSecond = layer.pick({ x: 220, y: 140 });
      assert.equal(hitSecond?.item.data, "second");
      // First position (x=200, y=150) should not match
      assert.equal(layer.pick({ x: 200, y: 150 }), null);

      // Simulate map.invalidateSize() -> resize event
      env.map.setMockSize(800, 600);
      env.map.fire("resize");
      assert.ok(env.canvasEl.width >= 800, `Expected resized canvas width >= 800, got ${env.canvasEl.width}`);
      assert.ok(env.canvasEl.height >= 600, `Expected resized canvas height >= 600, got ${env.canvasEl.height}`);

      layer.onRemove(env.map);
    } finally {
      env.restore();
    }
  });
});

describe("DomFallbackRenderer interrupted chunked rAF mount cleanup", () => {
  it("cancels pending rAF and leaves 0 mounted markers when interrupted mid-chunk by clear/dispose", () => {
    const prevRaf = globalThis.requestAnimationFrame;
    const prevCancelRaf = globalThis.cancelAnimationFrame;

    let nextId = 1;
    const pendingRafs = new Map();
    globalThis.requestAnimationFrame = (cb) => {
      const id = nextId++;
      pendingRafs.set(id, cb);
      return id;
    };
    globalThis.cancelAnimationFrame = (id) => {
      pendingRafs.delete(id);
    };

    try {
      const mapLayers = new Set();
      const fakeMap = {
        hasLayer: (l) => mapLayers.has(l),
        addLayer(l) { mapLayers.add(l); l._map = fakeMap; },
        removeLayer(l) { mapLayers.delete(l); },
      };

      const renderer = new DomFallbackRenderer(fakeMap, "markerPane", false, {});

      // Render 150 items (> DOM_MOUNT_CHUNK_THRESHOLD=40) so chunked rAF mounting starts
      const entries = Array.from({ length: 150 }, (_, i) => ({
        renderKey: `m-${i}|0`,
        item: { key: `m-${i}`, lat: 0, lng: i * 0.01, source: { kind: "url", key: "u", url: "data:image/png;base64,", width: 16, height: 16 } },
        worldShift: 0,
        lat: 0,
        lng: i * 0.01,
        width: 16,
        height: 16,
        anchorX: 8,
        anchorY: 8,
        opacity: 1,
        zIndexOffset: 0,
        iconKey: "u",
        iconUrl: "data:image/png;base64,",
      }));

      renderer.render(entries);
      // Chunked mount scheduled a rAF and hasn't mounted all 150 yet
      assert.ok(pendingRafs.size > 0, "Expected pending rAF for chunked DOM mount");
      assert.ok(renderer.mountedCount < 150, `Expected partial mount before rAF completes, got ${renderer.mountedCount}`);

      // Interrupt mid-chunk with dispose()
      renderer.dispose();
      assert.equal(pendingRafs.size, 0, "Expected all pending rAF handles to be cancelled on dispose()");
      assert.equal(renderer.mountedCount, 0, "Expected 0 mounted DOM markers after mid-chunk dispose()");
      assert.equal(mapLayers.size, 0, "Expected layer group removed from map on dispose()");
    } finally {
      if (prevRaf === undefined) delete globalThis.requestAnimationFrame;
      else globalThis.requestAnimationFrame = prevRaf;
      if (prevCancelRaf === undefined) delete globalThis.cancelAnimationFrame;
      else globalThis.cancelAnimationFrame = prevCancelRaf;
    }
  });
});
