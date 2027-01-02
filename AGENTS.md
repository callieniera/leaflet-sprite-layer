# AGENTS.md

Run `npm run verify` before finishing.

## Non-mechanical invariants

- **Distribution & license:** Distribute via GitHub Releases / local builds only (**never publish to npm**). Keep license verbatim `MITNC-1.1` (`LicenseRef-MITNC-1.1`) and keep `package-lock.json` tracked for `npm ci`.
- **Pointer-event overlay filter:** Canvas keeps `pointerEvents = "none"` so empty space never blocks underlying layers. Never filter on `_leaflet_disable_events` (Leaflet 1.8.0 sets it on its own `L.Canvas`).
- **Leaflet `_proxy` zoom-cancel race:** Leaflet's `_proxy` `zoomanim` listener runs before layer listeners and can synchronously cancel a no-op zoom (`map._animatingZoom === false` without `.leaflet-zoom-anim`). Guard `#onZoomAnim`, `#onMove`, `#onMoveEnd`, and `#onResize` with `#isMapZoomAnimSettled(map)`.
