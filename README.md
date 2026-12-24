# leaflet-sprite-layer

High-performance Canvas2D sprite layer for [Leaflet 2](https://leafletjs.com/) (`^2.0.0`, with backward compatibility for Leaflet `^1.8.0`) with dual ESM + CommonJS exports, a direct browser `<script>` global bundle, a zero-Leaflet `./sprites` subpath, multi-world rendering, spatial-hash collision & hit-testing, and rAF-chunked DOM fallback.

## Requirements

- **Module formats:** ESM (`import`), CommonJS (`require`), and direct browser `<script>` global (`L.spriteLayer` / `window.LeafletSpriteLayer`)
- **Peer dependency:** `leaflet ^2.0.0-beta.0 || ^2.0.0 || ^1.8.0` (targets Leaflet 2 first, verified on Leaflet 2.0.0-beta.6 and backward-compatible with Leaflet 1.8.0+)
- **Runtime:** Modern Chromium, Firefox, or Safari (ES2022 + Canvas2D); Node.js `>=20` for tooling/SSR utilities

## Installation

This project is distributed directly via GitHub (not published to the npm registry).

### Install from GitHub

```bash
npm install github:callieniera/leaflet-sprite-layer leaflet
```

Or pin a specific release tag:

```bash
npm install github:callieniera/leaflet-sprite-layer#v0.1.0 leaflet
```

### Build Locally (for direct `<script>` use or vendoring)

```bash
git clone https://github.com/callieniera/leaflet-sprite-layer.git
cd leaflet-sprite-layer
npm install
npm run build
```

Built artifacts are written to `dist/`, including `dist/browser/leaflet-sprite-layer.global.min.js` and `dist/browser/leaflet-sprite-layer-sprites.global.min.js`.

## Quick Start

### 1. ESM (`import`)

```ts
import { LeafletMap } from "leaflet";
import { createSpriteLayer } from "leaflet-sprite-layer";

const map = new LeafletMap("map").setView([22.3, 114.17], 11);

const layer = createSpriteLayer({
  renderer: "auto",
  maxDpr: 3,
  worldCopies: true,
  interactive: true,
}).addTo(map);

layer.setItems([
  {
    key: "pin-1",
    lat: 22.3,
    lng: 114.17,
    source: {
      kind: "spec",
      spec: {
        key: "dot-red",
        width: 24,
        height: 24,
        draw: (ctx) => {
          ctx.fillStyle = "#e11d48";
          ctx.beginPath();
          ctx.arc(12, 12, 9, 0, Math.PI * 2);
          ctx.fill();
        },
      },
    },
    hitRadius: 12,
    collide: true,
    rank: 1,
    data: { name: "Kowloon" },
  },
]);

layer.on("spriteclick", (ev) => {
  console.log(ev.item.key, ev.item.data);
});
```

### 2. CommonJS (`require`)

```js
const L = require("leaflet");
const { createSpriteLayer } = require("leaflet-sprite-layer");
const { SpriteCanvasCache } = require("leaflet-sprite-layer/sprites");
```

### 3. Direct Browser `<script>` (No Bundler)

Load Leaflet first, then serve the built `dist/browser/leaflet-sprite-layer.global.min.js` from your project or static host. It exposes `window.LeafletSpriteLayer` and automatically attaches `L.spriteLayer` and `L.SpriteLayer`:

```html
<link rel="stylesheet" href="./leaflet.css" />
<script src="./leaflet-global.js"></script>
<script src="./dist/browser/leaflet-sprite-layer.global.min.js"></script>
<script>
  const map = new L.LeafletMap("map").setView([22.3, 114.17], 11);
  const layer = L.spriteLayer({ renderer: "auto", interactive: true }).addTo(map);
</script>
```

For zero-Leaflet browser usage, load `dist/browser/leaflet-sprite-layer-sprites.global.min.js`, which exposes `window.LeafletSpriteLayerSprites`.

### 4. Zero-Leaflet Sprite Utilities (`leaflet-sprite-layer/sprites`)

The `./sprites` subpath has **zero Leaflet imports** across ESM, CommonJS, and browser global builds (verified by `check:zero-leaflet`):

```ts
import { SpriteCanvasCache, escapeXml, svgDoc } from "leaflet-sprite-layer/sprites";

const cache = new SpriteCanvasCache({ maxEntries: 512, maxDpr: 3 });
const canvas = cache.getCanvas({
  key: "badge",
  width: 32,
  height: 32,
  svg: () => svgDoc(32, 32, `<circle cx="16" cy="16" r="12" fill="#2563eb"/>`),
});

// Release GPU/heap backing stores when done
cache.dispose();
```

## API Reference

### `createSpriteLayer(options?)` / `new SpriteLayer(options?)`

| Option | Type | Default | Description |
| --- | --- | --- | --- |
| `renderer` | `"auto" \| "canvas" \| "dom"` | `"auto"` | Canvas2D renderer with automatic fallback to keyed rAF-chunked DOM mode. |
| `interactive` | `boolean` | `true` | Enables pointer hover/click/tap hit-testing and `sprite*` events. |
| `stopPropagationOnHit` | `boolean` | `true` | Stops `click`, `dblclick`, and `contextmenu` propagation when a sprite is hit so underlying layers and the map do not also fire. |
| `maxDpr` | `number` | `3` | Upper clamp for device pixel ratio (`1..maxDpr`, snapped in `0.25` increments). |
| `worldCopies` | `boolean` | `true` | Renders and hit-tests wrapped `±360°` world copies when visible. |
| `padding` | `number` | `0.1` | Viewport overdraw padding fraction for pan hysteresis. |
| `spriteCache` | `SpriteCanvasCache` | internal | Optional shared cache instance; caller owns disposal when passed in. |
| `zIndex` | `number` | `undefined` | Optional CSS `z-index` applied to the canvas element. |

### `SpriteLayer` Methods & Events

- **`setItems(items)` / `upsertItem(item)` / `removeItem(key)` / `clearItems()`**: Replace, upsert, remove, or clear sprite items and clean up hover/hit state. Duplicate keys follow last-write-wins semantics; non-finite coordinates (`NaN`/`Infinity`) are skipped safely.
- **`pick(point)`**: Returns the topmost `SpritePickResult<TData>` at a container `L.Point`, or `null`.
- **`redraw()`**: Schedules or executes a layer redraw.
- **Events**: `spriteclick`, `spritedblclick`, `spritecontextmenu`, `spritemouseover`, `spritemouseout` (all receive `SpriteEvent<TData>`).

### `SpriteItem<TData>`

Required fields: `key`, `lat`, `lng`, `source` (`{ kind: "spec", spec }` | `{ kind: "canvas", ... }` | `{ kind: "url", url, width, height, crossOrigin? }`).  
Optional fields: `anchorX`, `anchorY`, `opacity`, `zIndex`, `rotation`, `scale`, `hitRadius`, `collide`, `rank` (ascending priority when `collide: true`), `collisionPadding`, `data`.

## Performance & Architecture Notes

- **Fast Canvas2D draw path:** Skips `ctx.save()` / `translate()` / `restore()` when `opacity === 1 && rotation === 0`, with exception-safe `drawImage` guards so broken/unready bitmaps never abort a frame.
- **Inline `EPSG:3857` projection with automatic fallback:** Uses a zero-allocation Spherical Mercator projection matching Leaflet's `EPSG:3857` CRS (Leaflet 2 `EPSG3857`, with fallback for Leaflet 1.8+ `L.CRS.EPSG3857`), and automatically falls back to `map.latLngToContainerPoint()` for custom CRSs such as `SimpleCRS`.
- **Lazy `SpatialHitGrid`:** The 128px integer-packed hit-testing grid (`<= 64` linear fast path) is built lazily on the first `pick()` or pointer/tap event after a redraw.
- **Smooth `zoomanim`:** Applies public-API CSS transform scaling during zoom animations with zero mid-animation redraws, followed by a crisp redraw on `zoomend`.

## Development & Verification

```bash
npm install
npx playwright install chromium firefox webkit
npm run verify
```

`npm run verify` runs `build` (ESM + CJS + browser global), `typecheck`, `test:unit` (22 tests), `check:zero-leaflet` (ESM + CJS + browser), `check:exports` (`publint --strict` + `attw --pack --profile node16`), `test:e2e` (13 checks per browser across Chromium/Firefox locally, plus WebKit in CI via `E2E_BROWSERS=chromium,firefox,webkit`), and `check:consumer` (local tarball install + `tsc` + ESM + CommonJS `require()` + direct `<script>` global in Playwright).

## Contributing

1. **Fork** this repository on GitHub and clone your fork locally.
2. **Create a branch** and make your changes, keeping `./sprites` free of Leaflet imports and maintaining strict TypeScript compliance.
3. **Verify locally** with `npm run verify` (after `npm install` and `npx playwright install chromium firefox`).
4. **Open a Pull Request** from your fork against `main` on the origin repository with a clear summary of your changes and test coverage.

## License

[MIT + No Capture License (MITNC-1.1)](./LICENSE) (`LicenseRef-MITNC-1.1`) © 2026 callieniera
