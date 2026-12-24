import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  MAX_GRID_COORD,
  SpatialCollisionGrid,
  SpatialHitGrid,
  packCellKey,
} from "../../dist/layer/spatial-grid.js";
import {
  SpriteCanvasCache,
  escapeXml,
  measureTextWidth,
  svgDoc,
} from "../../dist/sprites/index.js";

describe("escapeXml & svgDoc", () => {
  it("escapes all XML special characters", () => {
    assert.equal(
      escapeXml(`<tag attr="a'b">&c</tag>`),
      "&lt;tag attr=&quot;a&apos;b&quot;&gt;&amp;c&lt;/tag&gt;",
    );
  });

  it("wraps body inside SVG document with viewBox", () => {
    const out = svgDoc(32, 24, `<circle cx="16" cy="12" r="8"/>`);
    assert.equal(
      out,
      `<svg xmlns="http://www.w3.org/2000/svg" width="32" height="24" viewBox="0 0 32 24"><circle cx="16" cy="12" r="8"/></svg>`,
    );
  });

  it("falls back to monospace estimate in non-DOM SSR for measureTextWidth", () => {
    const width = measureTextWidth("hello", "12px sans-serif");
    assert.ok(width > 0 && Number.isFinite(width));
  });
});

describe("SpriteCanvasCache.resolveDpr & LRU eviction", () => {
  it("clamps and snaps DPR values to 0.25 increments within [1, maxDpr]", () => {
    const cache = new SpriteCanvasCache({ maxDpr: 3 });
    assert.equal(cache.resolveDpr(0.5), 1);
    assert.equal(cache.resolveDpr(1), 1);
    assert.equal(cache.resolveDpr(1.25), 1.25);
    assert.equal(cache.resolveDpr(1.5), 1.5);
    assert.equal(cache.resolveDpr(2.1), 2);
    assert.equal(cache.resolveDpr(2.5), 2.5);
    assert.equal(cache.resolveDpr(3), 3);
    assert.equal(cache.resolveDpr(4.5), 3);
    assert.equal(cache.resolveDpr(Number.NaN), 1);
  });

  it("evicts least-recently-used canvases and zeroes backing stores", () => {
    const origDocument = globalThis.document;
    const created = [];

    globalThis.document = {
      createElement(tag) {
        assert.equal(tag, "canvas");
        const c = {
          width: 0,
          height: 0,
          getContext() {
            return {
              setTransform() {},
              clearRect() {},
              drawImage() {},
            };
          },
          toDataURL() {
            return "data:image/png;base64,stub";
          },
        };
        created.push(c);
        return c;
      },
    };

    try {
      const cache = new SpriteCanvasCache({ maxEntries: 2, maxDpr: 3 });
      const c1 = cache.getCanvas({ key: "a", width: 10, height: 10, draw: () => {} }, 2);
      const c2 = cache.getCanvas({ key: "b", width: 10, height: 10, draw: () => {} }, 2);
      assert.equal(cache.size, 2);

      // Touch 'a' so 'b' becomes LRU
      const c1Again = cache.getCanvas({ key: "a", width: 10, height: 10, draw: () => {} }, 2);
      assert.equal(c1Again, c1);

      // Adding 'c' should evict 'b' and zero its backing store
      const c3 = cache.getCanvas({ key: "c", width: 10, height: 10, draw: () => {} }, 2);
      assert.equal(cache.size, 2);
      assert.equal(c2.width, 0);
      assert.equal(c2.height, 0);
      assert.ok(c1.width === 20 && c1.height === 20);
      assert.ok(c3.width === 20 && c3.height === 20);

      // Dispose zeroes remaining canvases
      cache.dispose();
      assert.equal(cache.size, 0);
      assert.equal(c1.width, 0);
      assert.equal(c1.height, 0);
      assert.equal(c3.width, 0);
      assert.equal(c3.height, 0);
      assert.equal(created.length, 3);
    } finally {
      globalThis.document = origDocument;
    }
  });
});

describe("SpatialHitGrid", () => {
  function linearPick(entries, px, py) {
    for (let i = entries.length - 1; i >= 0; i -= 1) {
      const c = entries[i];
      if (c.hitRadius > 0) {
        const dx = px - c.x;
        const dy = py - c.y;
        if (dx * dx + dy * dy <= c.hitRadius * c.hitRadius) return c;
      } else {
        const minX = c.x - c.anchorX;
        const minY = c.y - c.anchorY;
        if (px >= minX && px <= minX + c.width && py >= minY && py <= minY + c.height) return c;
      }
    }
    return null;
  }

  it("skips grid allocation for <= 64 items and matches linear scan", () => {
    const grid = new SpatialHitGrid();
    const entries = Array.from({ length: 64 }, (_, i) => ({
      item: `item-${i}`,
      x: (i % 8) * 30,
      y: Math.floor(i / 8) * 30,
      width: 20,
      height: 20,
      anchorX: 10,
      anchorY: 10,
      hitRadius: i % 2 === 0 ? 12 : 0,
      drawIndex: i,
    }));
    grid.build(entries);
    assert.equal(grid.usesGrid, false);

    for (let x = -20; x <= 260; x += 7) {
      for (let y = -20; y <= 260; y += 7) {
        const expected = linearPick(entries, x, y);
        const actual = grid.pick(x, y);
        assert.equal(actual?.item ?? null, expected?.item ?? null, `Mismatch at (${x}, ${y})`);
      }
    }
  });

  it("uses grid for > 64 items with 0 mismatches vs linear scan", () => {
    const grid = new SpatialHitGrid();
    const entries = [];
    let seed = 42;
    const rand = () => {
      seed = (seed * 1664525 + 1013904223) >>> 0;
      return seed / 0x100000000;
    };

    for (let i = 0; i < 200; i += 1) {
      entries.push({
        item: `sprite-${i}`,
        x: Math.floor(rand() * 600) - 50,
        y: Math.floor(rand() * 600) - 50,
        width: 24 + Math.floor(rand() * 24),
        height: 20 + Math.floor(rand() * 20),
        anchorX: 12,
        anchorY: 10,
        hitRadius: i % 3 === 0 ? 14 : 0,
        drawIndex: i,
      });
    }

    grid.build(entries);
    assert.equal(grid.usesGrid, true);

    for (let i = 0; i < 500; i += 1) {
      const x = Math.floor(rand() * 700) - 100;
      const y = Math.floor(rand() * 700) - 100;
      const expected = linearPick(entries, x, y);
      const actual = grid.pick(x, y);
      assert.equal(actual?.item ?? null, expected?.item ?? null, `Mismatch at (${x}, ${y})`);
    }
  });

  it("packs positive and negative cell coordinates into distinct 32-bit integers", () => {
    const keys = new Set([
      packCellKey(0, 0),
      packCellKey(1, 0),
      packCellKey(0, 1),
      packCellKey(-1, 0),
      packCellKey(0, -1),
      packCellKey(-1, -1),
    ]);
    assert.equal(keys.size, 6);
  });
});

describe("SpatialCollisionGrid", () => {
  it("detects AABB overlap and preserves non-overlapping boxes", () => {
    const grid = new SpatialCollisionGrid();
    assert.equal(grid.tryInsert(0, 0, 50, 20), true);
    assert.equal(grid.tryInsert(40, 10, 90, 30), false); // overlaps
    assert.equal(grid.tryInsert(50, 0, 100, 20), true); // touching edge, no overlap
    assert.equal(grid.tryInsert(100, 100, 150, 120), true); // separate cell
  });

  it("rejects non-finite and extreme coordinates immediately", () => {
    const grid = new SpatialCollisionGrid();
    assert.equal(grid.collides(Number.NaN, 0, 10, 10), true);
    assert.equal(grid.collides(0, Number.POSITIVE_INFINITY, 10, 10), true);
    assert.equal(grid.collides(Number.NEGATIVE_INFINITY, 0, 10, 10), true);
    assert.equal(grid.collides(MAX_GRID_COORD + 1, 0, MAX_GRID_COORD + 10, 10), true);
    assert.equal(grid.tryInsert(-(MAX_GRID_COORD + 1), 0, -MAX_GRID_COORD, 10), false);
    assert.equal(grid.tryInsert(10, 10, 5, 5), false); // inverted AABB
  });
});
