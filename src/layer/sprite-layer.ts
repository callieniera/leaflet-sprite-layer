import type * as L from "leaflet";
import { LEAFLET_EPSG3857, LeafletDomUtil, LeafletLayer, LeafletPoint, LeafletUtil, eventToContainerPoint, toLeafletPoint } from "./leaflet-compat.js";
import { SpriteCanvasCache } from "../sprites/cache.js";
import type { SpriteSource } from "../sprites/types.js";
import { DomFallbackRenderer, type DomRenderEntry } from "./dom-fallback.js";
import { SpatialCollisionGrid, SpatialHitGrid, type HitCandidate } from "./spatial-grid.js";
import type {
  ResolvedSpriteMode,
  SpriteEvent,
  SpriteItem,
  SpriteLayerOptions,
  SpritePickResult,
} from "./types.js";

const DEFAULT_PADDING = 0.15;
const DEFAULT_MAX_DPR = 3;
const INITIAL_BUFFER_CAPACITY = 64;

// Leaflet 1.9.4 SphericalMercator / EPSG:3857 constants for zero-allocation inline projection
const DEG_TO_RAD = Math.PI / 180;
const EPSG3857_MAX_LAT = 85.0511287798;
const EPSG3857_R = 6378137;
const EPSG3857_SCALE = 0.5 / (Math.PI * EPSG3857_R);

interface SpriteDimensions {
  readonly width: number;
  readonly height: number;
  readonly key: string;
}

function getSourceDimensions(source: SpriteSource): SpriteDimensions {
  switch (source.kind) {
    case "spec":
      return { width: source.spec.width, height: source.spec.height, key: source.spec.key };
    case "canvas":
      return { width: source.width, height: source.height, key: source.key };
    case "url":
      return { width: source.width, height: source.height, key: source.key };
    default: {
      const _exhaustive: never = source;
      return _exhaustive;
    }
  }
}

function growFloat64(arr: Float64Array<ArrayBuffer>, newCap: number): Float64Array<ArrayBuffer> {
  const next = new Float64Array(newCap);
  next.set(arr);
  return next;
}

function growFloat32(arr: Float32Array<ArrayBuffer>, newCap: number): Float32Array<ArrayBuffer> {
  const next = new Float32Array(newCap);
  next.set(arr);
  return next;
}

function growInt32(arr: Int32Array<ArrayBuffer>, newCap: number): Int32Array<ArrayBuffer> {
  const next = new Int32Array(newCap);
  next.set(arr);
  return next;
}

interface PickPayload<TData> {
  readonly item: SpriteItem<TData>;
  readonly worldShift: number;
}

function detectCanvasSupport(): boolean {
  if (typeof document === "undefined") return false;
  try {
    const c = document.createElement("canvas");
    return c.getContext("2d") !== null;
  } catch {
    return false;
  }
}

/**
 * High-performance Canvas2D sprite layer for Leaflet (`^1.9.0`) with
 * pre-mount spatial-hash collision, multi-world `±360°` rendering & hit-testing,
 * native DPR scaling, public-API `zoomanim` CSS transform scaling, and
 * keyed rAF-chunked DOM fallback.
 */
export class SpriteLayer<TData = unknown> extends LeafletLayer {
  declare options: L.Layer["options"] & SpriteLayerOptions;

  readonly #items = new Map<string, SpriteItem<TData>>();
  readonly #hitGrid = new SpatialHitGrid<PickPayload<TData>>();
  readonly #collisionGrid = new SpatialCollisionGrid();
  #cache: SpriteCanvasCache | null = null;
  #ownsCache = false;
  #mode: ResolvedSpriteMode = "canvas";
  #canvas: HTMLCanvasElement | null = null;
  #ctx: CanvasRenderingContext2D | null = null;
  #domFallback: DomFallbackRenderer<TData> | null = null;
  #mapRef: L.Map | null = null;
  #animatingZoom = false;
  #lastRedrawOrigin: L.Point | null = null;
  #lastRedrawSize: L.Point | null = null;
  #lastRedrawZoom: number | null = null;
  #lastRedrawPadX = 0;
  #lastRedrawPadY = 0;
  #renderedCenter: L.LatLng | null = null;
  #renderedZoom: number | null = null;
  #hoveredKey: string | null = null;
  #hoveredShift = 0;
  #clickCapture = true;
  #pointerDownPos: { readonly x: number; readonly y: number } | null = null;
  #dragMoved = false;
  #moveRafId: number | null = null;
  #redrawRafId: number | null = null;
  #pendingMouseEvent: MouseEvent | null = null;
  #redrawCount = 0;

  // Reusable flat scratch buffers for placed items (zero per-frame object allocation)
  readonly #placedItems: SpriteItem<TData>[] = [];
  #placedShift = new Int32Array(INITIAL_BUFFER_CAPACITY);
  #placedX = new Float64Array(INITIAL_BUFFER_CAPACITY);
  #placedY = new Float64Array(INITIAL_BUFFER_CAPACITY);
  #placedW = new Float32Array(INITIAL_BUFFER_CAPACITY);
  #placedH = new Float32Array(INITIAL_BUFFER_CAPACITY);
  #placedAx = new Float32Array(INITIAL_BUFFER_CAPACITY);
  #placedAy = new Float32Array(INITIAL_BUFFER_CAPACITY);
  #placedOpacity = new Float32Array(INITIAL_BUFFER_CAPACITY);
  #placedZ = new Int32Array(INITIAL_BUFFER_CAPACITY);
  #placedRank = new Float64Array(INITIAL_BUFFER_CAPACITY);
  #placedCulled = new Uint8Array(INITIAL_BUFFER_CAPACITY);
  #placedCount = 0;
  readonly #collidingIndices: number[] = [];
  readonly #visibleIndices: number[] = [];

  // Reusable flat scratch buffers for lazy SpatialHitGrid building
  readonly #lazyHitItems: SpriteItem<TData>[] = [];
  #lazyHitShift = new Int32Array(INITIAL_BUFFER_CAPACITY);
  #lazyHitX = new Float64Array(INITIAL_BUFFER_CAPACITY);
  #lazyHitY = new Float64Array(INITIAL_BUFFER_CAPACITY);
  #lazyHitW = new Float32Array(INITIAL_BUFFER_CAPACITY);
  #lazyHitH = new Float32Array(INITIAL_BUFFER_CAPACITY);
  #lazyHitAx = new Float32Array(INITIAL_BUFFER_CAPACITY);
  #lazyHitAy = new Float32Array(INITIAL_BUFFER_CAPACITY);
  #lazyHitHr = new Float32Array(INITIAL_BUFFER_CAPACITY);
  #lazyHitCount = 0;
  #hitGridDirty = false;

  readonly #onAsyncAssetLoad = (): void => {
    this.#scheduleRedraw();
  };

  constructor(options: SpriteLayerOptions = {}) {
    super();
    LeafletUtil.setOptions(this, {
      pane: "overlayPane",
      padding: DEFAULT_PADDING,
      interactive: true,
      stopPropagationOnHit: true,
      renderer: "auto",
      maxDpr: DEFAULT_MAX_DPR,
      worldCopies: true,
      ...options,
    });
  }

  getMode(): ResolvedSpriteMode {
    return this.#mode;
  }

  /** @internal exposed for diagnostics/tests */
  get redrawCount(): number {
    return this.#redrawCount;
  }

  override onAdd(map: L.Map): this {
    this.#mapRef = map;
    this.#animatingZoom = false;
    this.#lastRedrawOrigin = null;
    this.#lastRedrawSize = null;
    this.#lastRedrawZoom = null;
    this.#lastRedrawPadX = 0;
    this.#lastRedrawPadY = 0;
    this.#lastRedrawPadX = 0;
    this.#lastRedrawPadY = 0;

    if (this.options.spriteCache !== undefined) {
      this.#cache = this.options.spriteCache;
      this.#ownsCache = false;
    } else {
      this.#cache = new SpriteCanvasCache({
        maxDpr: this.options.maxDpr ?? DEFAULT_MAX_DPR,
      });
      this.#ownsCache = true;
    }

    const requested = this.options.renderer ?? "auto";
    this.#mode =
      requested === "dom"
        ? "dom"
        : requested === "canvas"
          ? "canvas"
          : detectCanvasSupport()
            ? "canvas"
            : "dom";

    const paneName = this.options.pane ?? "overlayPane";
    const interactive = this.options.interactive !== false;
    const stopPropagationOnHit = this.options.stopPropagationOnHit !== false;

    if (this.#mode === "canvas") {
      const paneEl = map.getPane(paneName) ?? map.getPanes().overlayPane;
      const canvas = document.createElement("canvas");
      canvas.className = "leaflet-sprite-layer-canvas leaflet-zoom-animated";
      canvas.style.position = "absolute";
      canvas.style.top = "0";
      canvas.style.left = "0";
      canvas.style.transformOrigin = "0 0";
      canvas.style.pointerEvents = "none";
      if (this.options.zIndex !== undefined) {
        canvas.style.zIndex = String(this.options.zIndex);
      }
      paneEl.appendChild(canvas);
      this.#canvas = canvas;
      this.#ctx = canvas.getContext("2d");

      map.on("move", this.#onMove, this);
      map.on("moveend", this.#onMoveEnd, this);
      map.on("resize", this.#onResize, this);
      map.on("zoom", this.#onZoom, this);
      map.on("zoomanim", this.#onZoomAnim, this);
      map.on("zoomend", this.#onZoomEnd, this);
      map.on("viewreset", this.#onViewReset, this);

      if (interactive) {
        this.#clickCapture = stopPropagationOnHit;
        const container = map.getContainer();
        container.addEventListener("pointerdown", this.#onPointerDown, true);
        container.addEventListener("mousemove", this.#onPointerMove);
        container.addEventListener("click", this.#onPointerClick, this.#clickCapture);
        container.addEventListener("dblclick", this.#onPointerDblClick, this.#clickCapture);
        container.addEventListener("contextmenu", this.#onPointerContextMenu, this.#clickCapture);
        container.addEventListener("mouseout", this.#onPointerOut);
      }
    } else {
      this.#domFallback = new DomFallbackRenderer<TData>(
        map,
        paneName,
        interactive,
        {
          onClick: (item, worldShift, ev) => {
            this.#emitSpriteEvent("spriteclick", item, worldShift, ev.containerPoint, ev.originalEvent);
          },
          onDblClick: (item, worldShift, ev) => {
            this.#emitSpriteEvent("spritedblclick", item, worldShift, ev.containerPoint, ev.originalEvent);
          },
          onContextMenu: (item, worldShift, ev) => {
            this.#emitSpriteEvent("spritecontextmenu", item, worldShift, ev.containerPoint, ev.originalEvent);
          },
          onMouseOver: (item, worldShift, ev) => {
            this.#emitSpriteEvent("spritehover", item, worldShift, ev.containerPoint, ev.originalEvent);
          },
          onMouseOut: (item, worldShift, ev) => {
            this.#emitSpriteEvent("spriteout", item, worldShift, ev.containerPoint, ev.originalEvent);
          },
        },
        stopPropagationOnHit,
      );
      map.on("moveend", this.#onMoveEnd, this);
      map.on("zoomend", this.#onZoomEnd, this);
      map.on("viewreset", this.#onViewReset, this);
    }

    this.redraw();
    return this;
  }

  override onRemove(map: L.Map): this {
    this.#animatingZoom = false;

    if (this.#moveRafId !== null) {
      cancelAnimationFrame(this.#moveRafId);
      this.#moveRafId = null;
    }
    if (this.#redrawRafId !== null) {
      cancelAnimationFrame(this.#redrawRafId);
      this.#redrawRafId = null;
    }
    this.#pendingMouseEvent = null;

    map.off("move", this.#onMove, this);
    map.off("moveend", this.#onMoveEnd, this);
    map.off("resize", this.#onResize, this);
    map.off("zoom", this.#onZoom, this);
    map.off("zoomanim", this.#onZoomAnim, this);
    map.off("zoomend", this.#onZoomEnd, this);
    map.off("viewreset", this.#onViewReset, this);

    const container = map.getContainer();
    container.removeEventListener("pointerdown", this.#onPointerDown, true);
    container.removeEventListener("mousemove", this.#onPointerMove);
    container.removeEventListener("click", this.#onPointerClick, this.#clickCapture);
    container.removeEventListener("dblclick", this.#onPointerDblClick, this.#clickCapture);
    container.removeEventListener("contextmenu", this.#onPointerContextMenu, this.#clickCapture);
    container.removeEventListener("mouseout", this.#onPointerOut);

    this.#pointerDownPos = null;
    this.#dragMoved = false;

    if (this.#hoveredKey !== null) {
      this.#removeInteractiveClass(map, container);
      this.#hoveredKey = null;
      this.#hoveredShift = 0;
    }

    if (this.#domFallback !== null) {
      this.#domFallback.dispose();
      this.#domFallback = null;
    }

    if (this.#canvas !== null) {
      this.#canvas.width = 0;
      this.#canvas.height = 0;
      this.#canvas.remove();
      this.#canvas = null;
      this.#ctx = null;
    }

    this.#clearLazyHitState();
    this.#placedItems.length = 0;
    this.#placedCount = 0;
    this.#collidingIndices.length = 0;
    this.#visibleIndices.length = 0;
    this.#collisionGrid.clear();

    if (this.#ownsCache && this.#cache !== null) {
      this.#cache.dispose();
    }
    this.#cache = null;
    this.#ownsCache = false;
    this.#mapRef = null;
    this.#lastRedrawOrigin = null;
    this.#lastRedrawSize = null;
    this.#lastRedrawZoom = null;
    this.#renderedCenter = null;
    this.#renderedZoom = null;

    return this;
  }

  setItems(items: readonly SpriteItem<TData>[]): this {
    this.#items.clear();
    for (let i = 0; i < items.length; i += 1) {
      const item = items[i];
      if (item !== undefined) {
        this.#items.set(item.key, item);
      }
    }
    if (this.#hoveredKey !== null && !this.#items.has(this.#hoveredKey)) {
      this.#clearHoverState();
    }
    if (this.#mapRef !== null) {
      this.redraw();
    }
    return this;
  }

  upsertItem(item: SpriteItem<TData>): this {
    this.#items.set(item.key, item);
    if (this.#mapRef !== null) {
      this.redraw();
    }
    return this;
  }

  removeItem(key: string): this {
    if (this.#items.delete(key)) {
      if (this.#hoveredKey === key) {
        this.#clearHoverState();
      }
      if (this.#mapRef !== null) {
        this.redraw();
      }
    }
    return this;
  }

  clearItems(): this {
    this.#items.clear();
    this.#clearLazyHitState();
    this.#clearHoverState();
    if (this.#mapRef !== null) {
      this.redraw();
    }
    return this;
  }

  setItemOpacity(key: string, opacity: number): this {
    const existing = this.#items.get(key);
    if (existing === undefined) return this;
    const clamped = Math.max(0, Math.min(1, opacity));
    this.#items.set(key, { ...existing, opacity: clamped });
    if (this.#mode === "dom" && this.#domFallback !== null) {
      this.#domFallback.setItemOpacity(key, clamped);
    } else if (this.#mapRef !== null) {
      this.redraw();
    }
    return this;
  }

  getItem(key: string): SpriteItem<TData> | undefined {
    return this.#items.get(key);
  }

  pick(containerPoint: L.PointExpression): SpritePickResult<TData> | null {
    if (this.#mapRef === null || this.options.interactive === false) return null;
    this.#ensureHitGridBuilt();
    const pt = toLeafletPoint(containerPoint);
    const hit = this.#hitGrid.pick(pt.x, pt.y);
    if (hit === null) return null;
    return {
      item: hit.item.item,
      worldShift: hit.item.worldShift,
      containerPoint: pt,
      screenX: hit.x,
      screenY: hit.y,
    };
  }

  #ensurePlacedCapacity(needed: number): void {
    const cap = this.#placedX.length;
    if (needed <= cap) return;
    const nextCap = Math.max(cap * 2, needed);
    this.#placedShift = growInt32(this.#placedShift, nextCap);
    this.#placedX = growFloat64(this.#placedX, nextCap);
    this.#placedY = growFloat64(this.#placedY, nextCap);
    this.#placedW = growFloat32(this.#placedW, nextCap);
    this.#placedH = growFloat32(this.#placedH, nextCap);
    this.#placedAx = growFloat32(this.#placedAx, nextCap);
    this.#placedAy = growFloat32(this.#placedAy, nextCap);
    this.#placedOpacity = growFloat32(this.#placedOpacity, nextCap);
    this.#placedZ = growInt32(this.#placedZ, nextCap);
    this.#placedRank = growFloat64(this.#placedRank, nextCap);
    const nextCulled = new Uint8Array(nextCap);
    nextCulled.set(this.#placedCulled);
    this.#placedCulled = nextCulled;
  }

  #ensureLazyHitCapacity(needed: number): void {
    const cap = this.#lazyHitX.length;
    if (needed <= cap) return;
    const nextCap = Math.max(cap * 2, needed);
    this.#lazyHitShift = growInt32(this.#lazyHitShift, nextCap);
    this.#lazyHitX = growFloat64(this.#lazyHitX, nextCap);
    this.#lazyHitY = growFloat64(this.#lazyHitY, nextCap);
    this.#lazyHitW = growFloat32(this.#lazyHitW, nextCap);
    this.#lazyHitH = growFloat32(this.#lazyHitH, nextCap);
    this.#lazyHitAx = growFloat32(this.#lazyHitAx, nextCap);
    this.#lazyHitAy = growFloat32(this.#lazyHitAy, nextCap);
    this.#lazyHitHr = growFloat32(this.#lazyHitHr, nextCap);
  }

  #clearLazyHitState(): void {
    this.#hitGridDirty = false;
    this.#lazyHitCount = 0;
    this.#lazyHitItems.length = 0;
    this.#hitGrid.clear();
  }

  #ensureHitGridBuilt(): void {
    if (!this.#hitGridDirty) return;
    this.#hitGridDirty = false;

    const count = this.#lazyHitCount;
    const candidates: HitCandidate<PickPayload<TData>>[] = [];
    for (let i = 0; i < count; i += 1) {
      const item = this.#lazyHitItems[i];
      if (item === undefined) continue;
      candidates.push({
        item: { item, worldShift: this.#lazyHitShift[i] ?? 0 },
        x: this.#lazyHitX[i] ?? 0,
        y: this.#lazyHitY[i] ?? 0,
        width: this.#lazyHitW[i] ?? 0,
        height: this.#lazyHitH[i] ?? 0,
        anchorX: this.#lazyHitAx[i] ?? 0,
        anchorY: this.#lazyHitAy[i] ?? 0,
        hitRadius: this.#lazyHitHr[i] ?? 0,
        drawIndex: i,
      });
    }
    this.#hitGrid.build(candidates);
  }

  redraw(): this {
    const map = this.#mapRef;
    const cache = this.#cache;
    if (map === null || cache === null || this.#animatingZoom) return this;

    const size = map.getSize();
    const zoom = map.getZoom();
    const dpr = cache.resolveDpr();
    const paddingRatio = this.#resolvePaddingRatio();
    const padX = Math.round(size.x * paddingRatio);
    const padY = Math.round(size.y * paddingRatio);

    const viewBounds = map.getBounds();
    const west = viewBounds.getWest();
    const east = viewBounds.getEast();
    const worldCopies = this.options.worldCopies !== false;

    const topLeft = map.containerPointToLayerPoint([0, 0]);
    const useInlineMercator = LEAFLET_EPSG3857 !== undefined && map.options.crs === LEAFLET_EPSG3857;
    const worldScale = useInlineMercator ? 256 * Math.pow(2, zoom) : 0;
    const pixelOrigin = useInlineMercator ? map.getPixelOrigin() : null;
    const originOffsetX = pixelOrigin !== null ? pixelOrigin.x + topLeft.x : 0;
    const originOffsetY = pixelOrigin !== null ? pixelOrigin.y + topLeft.y : 0;

    let placedCount = 0;
    let hasCollide = false;
    let hasNonZeroZ = false;
    this.#placedItems.length = 0;

    for (const item of this.#items.values()) {
      if (!Number.isFinite(item.lat) || !Number.isFinite(item.lng)) continue;
      const dims = getSourceDimensions(item.source);
      const scale = item.scale !== undefined && Number.isFinite(item.scale) && item.scale > 0 ? item.scale : 1;
      const drawWidth = dims.width * scale;
      const drawHeight = dims.height * scale;
      const anchorX = item.anchorX ?? dims.width / 2;
      const anchorY = item.anchorY ?? dims.height / 2;
      const drawAnchorX = anchorX * scale;
      const drawAnchorY = anchorY * scale;

      let minShift = 0;
      let maxShift = 0;
      if (worldCopies) {
        minShift = Math.floor((west - item.lng) / 360);
        maxShift = Math.ceil((east - item.lng) / 360);
        // Guard against extreme zoom-out loops
        if (maxShift - minShift > 8) {
          minShift = Math.max(minShift, -4);
          maxShift = Math.min(maxShift, 4);
        }
      }

      let baseRawX = 0;
      let baseRawY = 0;
      if (useInlineMercator) {
        const clampedLat = Math.max(Math.min(EPSG3857_MAX_LAT, item.lat), -EPSG3857_MAX_LAT);
        const sin = Math.sin(clampedLat * DEG_TO_RAD);
        const px = EPSG3857_R * item.lng * DEG_TO_RAD;
        const py = (EPSG3857_R * Math.log((1 + sin) / (1 - sin))) / 2;
        baseRawX = worldScale * (EPSG3857_SCALE * px + 0.5);
        baseRawY = worldScale * (-EPSG3857_SCALE * py + 0.5);
      }

      const opacity = item.opacity ?? 1;
      const zIndex = item.zIndex ?? 0;
      const rank = item.rank ?? 0;
      const itemCollides = item.collide === true;

      for (let shift = minShift; shift <= maxShift; shift += 1) {
        let screenX: number;
        let screenY: number;
        if (useInlineMercator) {
          screenX = Math.round(baseRawX + shift * worldScale) - originOffsetX;
          screenY = Math.round(baseRawY) - originOffsetY;
        } else {
          const pt = map.latLngToContainerPoint([item.lat, item.lng + shift * 360]);
          screenX = pt.x;
          screenY = pt.y;
        }

        if (
          screenX + (drawWidth - drawAnchorX) < -padX ||
          screenX - drawAnchorX > size.x + padX ||
          screenY + (drawHeight - drawAnchorY) < -padY ||
          screenY - drawAnchorY > size.y + padY
        ) {
          continue;
        }

        this.#ensurePlacedCapacity(placedCount + 1);
        this.#placedItems.push(item);
        this.#placedShift[placedCount] = shift;
        this.#placedX[placedCount] = screenX;
        this.#placedY[placedCount] = screenY;
        this.#placedW[placedCount] = drawWidth;
        this.#placedH[placedCount] = drawHeight;
        this.#placedAx[placedCount] = drawAnchorX;
        this.#placedAy[placedCount] = drawAnchorY;
        this.#placedOpacity[placedCount] = opacity;
        this.#placedZ[placedCount] = zIndex;
        this.#placedRank[placedCount] = rank;
        if (itemCollides) hasCollide = true;
        if (zIndex !== 0) hasNonZeroZ = true;
        placedCount += 1;
      }
    }

    this.#placedCount = placedCount;

    const visibleIndices = this.#visibleIndices;
    visibleIndices.length = 0;

    if (hasCollide) {
      // Pre-mount spatial-hash collision culling: sort collide:true items by rank ascending
      this.#collisionGrid.clear();
      this.#placedCulled.fill(0, 0, placedCount);
      const collidingIndices = this.#collidingIndices;
      collidingIndices.length = 0;

      for (let i = 0; i < placedCount; i += 1) {
        const pItem = this.#placedItems[i];
        if (pItem !== undefined && pItem.collide === true) {
          collidingIndices.push(i);
        }
      }

      collidingIndices.sort((a, b) => {
        const ra = this.#placedRank[a] ?? 0;
        const rb = this.#placedRank[b] ?? 0;
        if (ra !== rb) return ra - rb;
        return a - b;
      });

      for (let i = 0; i < collidingIndices.length; i += 1) {
        const idx = collidingIndices[i];
        if (idx === undefined) continue;
        const pItem = this.#placedItems[idx];
        if (pItem === undefined) continue;
        const pad = pItem.collisionPadding ?? 0;
        const minX = (this.#placedX[idx] ?? 0) - (this.#placedAx[idx] ?? 0) - pad;
        const minY = (this.#placedY[idx] ?? 0) - (this.#placedAy[idx] ?? 0) - pad;
        const maxX = minX + (this.#placedW[idx] ?? 0) + pad * 2;
        const maxY = minY + (this.#placedH[idx] ?? 0) + pad * 2;
        if (!this.#collisionGrid.tryInsert(minX, minY, maxX, maxY)) {
          this.#placedCulled[idx] = 1;
        }
      }

      for (let i = 0; i < placedCount; i += 1) {
        if (this.#placedCulled[i] === 0) {
          visibleIndices.push(i);
        }
      }
    } else {
      for (let i = 0; i < placedCount; i += 1) {
        visibleIndices.push(i);
      }
    }

    if (hasNonZeroZ) {
      // Sort by zIndex ascending, then stable insertion order
      visibleIndices.sort((a, b) => {
        const za = this.#placedZ[a] ?? 0;
        const zb = this.#placedZ[b] ?? 0;
        if (za !== zb) return za - zb;
        return a - b;
      });
    }

    this.#redrawCount += 1;
    this.#lastRedrawOrigin = topLeft;
    this.#lastRedrawSize = size;
    this.#lastRedrawZoom = zoom;
    this.#lastRedrawPadX = padX;
    this.#lastRedrawPadY = padY;
    this.#renderedCenter = map.getCenter();
    this.#renderedZoom = zoom;

    if (this.#mode === "canvas") {
      this.#renderCanvas(topLeft, cache, size, padX, padY, dpr, visibleIndices);
    } else {
      this.#renderDom(cache, dpr, visibleIndices);
    }

    // Release item references after rendering so user TData is never retained
    this.#placedItems.length = 0;
    this.#placedCount = 0;

    return this;
  }

  #renderCanvas(
    topLeft: L.Point,
    cache: SpriteCanvasCache,
    size: L.Point,
    padX: number,
    padY: number,
    dpr: number,
    visibleIndices: readonly number[],
  ): void {
    const canvas = this.#canvas;
    const ctx = this.#ctx;
    if (canvas === null || ctx === null) return;

    const canvasW = size.x + padX * 2;
    const canvasH = size.y + padY * 2;
    const pixelW = Math.max(1, Math.round(canvasW * dpr));
    const pixelH = Math.max(1, Math.round(canvasH * dpr));

    // Reuse backing buffer when pixel dimensions have not changed
    if (canvas.width !== pixelW || canvas.height !== pixelH) {
      canvas.width = pixelW;
      canvas.height = pixelH;
      canvas.style.width = `${canvasW}px`;
      canvas.style.height = `${canvasH}px`;
    }

    const canvasTopLeft = new LeafletPoint(topLeft.x - padX, topLeft.y - padY);
    LeafletDomUtil.setPosition(canvas, canvasTopLeft);
    canvas.style.transform = `translate3d(${canvasTopLeft.x}px, ${canvasTopLeft.y}px, 0)`;

    ctx.setTransform(1, 0, 0, 1, 0, 0);
    ctx.clearRect(0, 0, pixelW, pixelH);
    ctx.setTransform(dpr, 0, 0, dpr, padX * dpr, padY * dpr);

    const interactive = this.options.interactive !== false;
    if (interactive) {
      this.#lazyHitCount = 0;
      this.#lazyHitItems.length = 0;
    } else {
      this.#clearLazyHitState();
    }

    // Per-redraw local spec cache so cache.getCanvas() runs at most once per unique spec.key per frame
    const specCanvasCache = new Map<string, HTMLCanvasElement | null>();

    for (let i = 0; i < visibleIndices.length; i += 1) {
      const idx = visibleIndices[i];
      if (idx === undefined) continue;
      const item = this.#placedItems[idx];
      if (item === undefined) continue;

      const opacity = this.#placedOpacity[idx] ?? 1;
      if (opacity <= 0) continue;

      const screenX = this.#placedX[idx] ?? 0;
      const screenY = this.#placedY[idx] ?? 0;
      const drawWidth = this.#placedW[idx] ?? 0;
      const drawHeight = this.#placedH[idx] ?? 0;
      const drawAnchorX = this.#placedAx[idx] ?? 0;
      const drawAnchorY = this.#placedAy[idx] ?? 0;
      const rotation = item.rotation ?? 0;
      const src = item.source;

      let drawable: HTMLCanvasElement | HTMLImageElement | null = null;
      switch (src.kind) {
        case "canvas":
          drawable = src.canvas;
          break;
        case "spec": {
          const cached = specCanvasCache.get(src.spec.key);
          if (cached !== undefined) {
            drawable = cached;
          } else {
            const resolved = cache.getCanvas(src.spec, dpr, this.#onAsyncAssetLoad);
            specCanvasCache.set(src.spec.key, resolved);
            drawable = resolved;
          }
          break;
        }
        case "url": {
          const img = cache.getImage(src.url, this.#onAsyncAssetLoad, src.crossOrigin);
          if (img !== null && img.complete && img.naturalWidth > 0) {
            drawable = img;
          }
          break;
        }
        default: {
          const _exhaustive: never = src;
          void _exhaustive;
          break;
        }
      }

      if (drawable !== null) {
        if (opacity === 1 && rotation === 0) {
          try {
            ctx.drawImage(drawable, screenX - drawAnchorX, screenY - drawAnchorY, drawWidth, drawHeight);
          } catch {
            // Skip broken/unready bitmap without aborting the remaining frame
          }
        } else {
          ctx.save();
          try {
            ctx.globalAlpha = opacity;
            if (rotation !== 0) {
              ctx.translate(screenX, screenY);
              ctx.rotate(rotation);
              ctx.translate(-drawAnchorX, -drawAnchorY);
            } else {
              ctx.translate(screenX - drawAnchorX, screenY - drawAnchorY);
            }
            ctx.drawImage(drawable, 0, 0, drawWidth, drawHeight);
          } catch {
            // Skip broken/unready bitmap while always restoring canvas state
          } finally {
            ctx.restore();
          }
        }
      }

      if (interactive) {
        const hitIdx = this.#lazyHitCount;
        this.#ensureLazyHitCapacity(hitIdx + 1);
        this.#lazyHitItems.push(item);
        this.#lazyHitShift[hitIdx] = this.#placedShift[idx] ?? 0;
        this.#lazyHitX[hitIdx] = screenX;
        this.#lazyHitY[hitIdx] = screenY;
        this.#lazyHitW[hitIdx] = drawWidth;
        this.#lazyHitH[hitIdx] = drawHeight;
        this.#lazyHitAx[hitIdx] = drawAnchorX;
        this.#lazyHitAy[hitIdx] = drawAnchorY;
        this.#lazyHitHr[hitIdx] = (item.hitRadius ?? 0) * (item.scale ?? 1);
        this.#lazyHitCount = hitIdx + 1;
      }
    }

    if (interactive) {
      this.#hitGridDirty = true;
    }
  }

  #renderDom(
    cache: SpriteCanvasCache,
    dpr: number,
    visibleIndices: readonly number[],
  ): void {
    const dom = this.#domFallback;
    if (dom === null) return;

    const entries: DomRenderEntry<TData>[] = [];
    for (let i = 0; i < visibleIndices.length; i += 1) {
      const idx = visibleIndices[i];
      if (idx === undefined) continue;
      const item = this.#placedItems[idx];
      if (item === undefined) continue;
      const iconUrl = dom.resolveIconUrl(item, cache, dpr);
      if (iconUrl === null) continue;
      const worldShift = this.#placedShift[idx] ?? 0;
      const drawWidth = this.#placedW[idx] ?? 0;
      const drawHeight = this.#placedH[idx] ?? 0;
      const drawAnchorX = this.#placedAx[idx] ?? 0;
      const drawAnchorY = this.#placedAy[idx] ?? 0;
      const dims = getSourceDimensions(item.source);
      entries.push({
        renderKey: worldShift === 0 ? item.key : `${item.key}#w${worldShift}`,
        item,
        worldShift,
        lat: item.lat,
        lng: item.lng + worldShift * 360,
        width: drawWidth,
        height: drawHeight,
        anchorX: drawAnchorX,
        anchorY: drawAnchorY,
        opacity: this.#placedOpacity[idx] ?? 1,
        zIndexOffset: this.#placedZ[idx] ?? 0,
        iconKey: `${dims.key}|${drawWidth}x${drawHeight}|${drawAnchorX},${drawAnchorY}`,
        iconUrl,
      });
    }

    dom.render(entries);
  }

  #scheduleRedraw(): void {
    if (this.#redrawRafId !== null || this.#animatingZoom || this.#mapRef === null) return;
    this.#redrawRafId = requestAnimationFrame(() => {
      this.#redrawRafId = null;
      this.redraw();
    });
  }

  #resolvePaddingRatio(): number {
    const raw = this.options.padding ?? DEFAULT_PADDING;
    return Number.isFinite(raw) && raw >= 0 ? raw : DEFAULT_PADDING;
  }

  #hasZoomAnimClass(map: L.Map): boolean {
    if (typeof map.getPane !== "function") return false;
    const mapPane = map.getPane("mapPane");
    return mapPane !== undefined && mapPane.classList.contains("leaflet-zoom-anim");
  }

  #isMapZoomAnimSettled(map: L.Map): boolean {
    const internalAnimating = (map as unknown as { _animatingZoom?: boolean })._animatingZoom;
    return internalAnimating === false && !this.#hasZoomAnimClass(map);
  }

  #updateTransform(center: L.LatLng, zoom: number): void {
    const map = this.#mapRef;
    const canvas = this.#canvas;
    if (map === null || canvas === null) return;

    const baseCenter = this.#renderedCenter ?? map.getCenter();
    const baseZoom = this.#renderedZoom ?? map.getZoom();
    const scale = map.getZoomScale(zoom, baseZoom);
    const size = map.getSize();
    const viewHalf = new LeafletPoint(
      size.x / 2 + this.#lastRedrawPadX,
      size.y / 2 + this.#lastRedrawPadY,
    );
    const currentCenterPoint = map.project(baseCenter, zoom);
    const newPixelOrigin = map
      .project(center, zoom)
      .subtract(size.divideBy(2))
      .subtract(map.containerPointToLayerPoint([0, 0]))
      .round();
    const topLeftOffset = viewHalf
      .multiplyBy(-scale)
      .add(currentCenterPoint)
      .subtract(newPixelOrigin);

    canvas.style.transformOrigin = "0 0";
    canvas.style.transform = `translate3d(${topLeftOffset.x}px, ${topLeftOffset.y}px, 0) scale(${scale})`;
  }

  readonly #onMove = (): void => {
    const map = this.#mapRef;
    if (map === null || this.#mode !== "canvas") return;
    if (this.#animatingZoom) {
      if (this.#isMapZoomAnimSettled(map)) {
        this.#animatingZoom = false;
      } else {
        return;
      }
    }
    if (this.#lastRedrawOrigin === null || this.#lastRedrawSize === null) {
      this.redraw();
      return;
    }
    if (this.#lastRedrawZoom !== map.getZoom()) {
      // Continuous zoom (pinch / flyTo): keep canvas GPU-scaled until moveend/zoomend
      this.#updateTransform(map.getCenter(), map.getZoom());
      return;
    }

    // Pan hysteresis: skip redraw while viewport stays inside overscan padding margin
    const currentOrigin = map.containerPointToLayerPoint([0, 0]);
    const dx = Math.abs(currentOrigin.x - this.#lastRedrawOrigin.x);
    const dy = Math.abs(currentOrigin.y - this.#lastRedrawOrigin.y);
    const paddingRatio = this.#resolvePaddingRatio();
    const maxDx = this.#lastRedrawSize.x * paddingRatio;
    const maxDy = this.#lastRedrawSize.y * paddingRatio;

    if (dx > maxDx || dy > maxDy) {
      this.redraw();
    }
  };

  readonly #onMoveEnd = (): void => {
    const map = this.#mapRef;
    if (map === null) return;
    if (this.#animatingZoom) {
      if (this.#isMapZoomAnimSettled(map)) {
        this.#animatingZoom = false;
      } else {
        return;
      }
    }
    this.redraw();
  };

  readonly #onResize = (): void => {
    const map = this.#mapRef;
    if (map === null) return;
    if (this.#animatingZoom) {
      if (this.#isMapZoomAnimSettled(map)) {
        this.#animatingZoom = false;
      } else {
        return;
      }
    }
    this.redraw();
  };

  #removeInteractiveClass(map: L.Map, container: HTMLElement): void {
    if (!(map as unknown as { _hoveredCanvasLayer?: unknown })._hoveredCanvasLayer) {
      container.classList.remove("leaflet-interactive");
    }
  }

  #isBlockedOverlayTarget(target: EventTarget | null, container: HTMLElement): boolean {
    let el: Element | null =
      target instanceof Element ? target : target instanceof Node ? target.parentElement : null;
    while (el !== null && el !== container) {
      if (
        el.classList.contains("leaflet-control") ||
        el.classList.contains("leaflet-control-container") ||
        el.classList.contains("leaflet-popup-pane") ||
        el.classList.contains("leaflet-tooltip-pane") ||
        (el as { _leaflet_disable_click?: boolean })._leaflet_disable_click === true
      ) {
        return true;
      }
      el = el.parentElement;
    }
    return false;
  }

  #isMapDraggingMoved(map: L.Map): boolean {
    return Boolean((map.dragging as { moved?: () => boolean } | undefined)?.moved?.());
  }

  #isMapDraggingMoving(map: L.Map): boolean {
    return Boolean((map.dragging as { moving?: () => boolean } | undefined)?.moving?.());
  }

  #clearHoverState(): void {
    if (this.#hoveredKey === null) return;
    this.#hoveredKey = null;
    this.#hoveredShift = 0;
    if (this.#mapRef !== null) {
      this.#removeInteractiveClass(this.#mapRef, this.#mapRef.getContainer());
    }
  }

  readonly #onZoom = (): void => {
    const map = this.#mapRef;
    if (map === null || this.#mode !== "canvas") return;
    this.#updateTransform(map.getCenter(), map.getZoom());
  };

  readonly #onZoomAnim = (ev: L.ZoomAnimEvent): void => {
    const map = this.#mapRef;
    if (map === null || this.#canvas === null) return;

    // Leaflet's internal _proxy zoomanim listener is registered during Map init (before layers).
    // On a canceled/no-op zoom where _proxy's transform is unchanged, Leaflet synchronously calls
    // _onZoomTransitionEnd() BEFORE this listener runs, leaving map._animatingZoom === false and
    // .leaflet-zoom-anim removed. Do not enter #animatingZoom in that already-settled state.
    if (this.#isMapZoomAnimSettled(map)) {
      this.#animatingZoom = false;
      this.redraw();
      return;
    }

    const baseZoom = this.#renderedZoom ?? map.getZoom();
    const internalAnimating = (map as unknown as { _animatingZoom?: boolean })._animatingZoom;
    const paneAnimating = this.#hasZoomAnimClass(map);
    this.#animatingZoom = paneAnimating || internalAnimating === true || ev.zoom !== baseZoom;
    this.#updateTransform(ev.center, ev.zoom);
  };

  readonly #onZoomEnd = (): void => {
    this.#animatingZoom = false;
    this.redraw();
  };

  readonly #onViewReset = (): void => {
    this.#animatingZoom = false;
    this.redraw();
  };

  readonly #onPointerDown = (ev: PointerEvent): void => {
    this.#pointerDownPos = { x: ev.clientX, y: ev.clientY };
    this.#dragMoved = false;
  };

  readonly #onPointerMove = (ev: MouseEvent): void => {
    const down = this.#pointerDownPos;
    if (down !== null && Math.hypot(ev.clientX - down.x, ev.clientY - down.y) > 4) {
      this.#dragMoved = true;
    }
    this.#pendingMouseEvent = ev;
    if (this.#moveRafId !== null) return;
    this.#moveRafId = requestAnimationFrame(() => {
      this.#moveRafId = null;
      const map = this.#mapRef;
      const lastEv = this.#pendingMouseEvent;
      this.#pendingMouseEvent = null;
      if (map === null || lastEv === null || this.options.interactive === false) return;

      const container = map.getContainer();
      if (this.#isBlockedOverlayTarget(lastEv.target, container) || this.#isMapDraggingMoving(map)) {
        if (this.#hoveredKey !== null) {
          const prev = this.#items.get(this.#hoveredKey);
          const prevShift = this.#hoveredShift;
          this.#hoveredKey = null;
          this.#hoveredShift = 0;
          this.#removeInteractiveClass(map, container);
          if (prev !== undefined) {
            const pt = eventToContainerPoint(map, lastEv);
            this.#emitSpriteEvent("spriteout", prev, prevShift, pt, lastEv);
          }
        }
        return;
      }

      this.#ensureHitGridBuilt();
      const pt = eventToContainerPoint(map, lastEv);
      const hit = this.#hitGrid.pick(pt.x, pt.y);

      if (hit !== null) {
        const nextKey = hit.item.item.key;
        const nextShift = hit.item.worldShift;
        if (this.#hoveredKey !== nextKey || this.#hoveredShift !== nextShift) {
          if (this.#hoveredKey !== null) {
            const prev = this.#items.get(this.#hoveredKey);
            if (prev !== undefined) {
              this.#emitSpriteEvent("spriteout", prev, this.#hoveredShift, pt, lastEv);
            }
          }
          this.#hoveredKey = nextKey;
          this.#hoveredShift = nextShift;
          container.classList.add("leaflet-interactive");
          this.#emitSpriteEvent("spritehover", hit.item.item, nextShift, pt, lastEv);
        }
      } else if (this.#hoveredKey !== null) {
        const prev = this.#items.get(this.#hoveredKey);
        const prevShift = this.#hoveredShift;
        this.#hoveredKey = null;
        this.#hoveredShift = 0;
        this.#removeInteractiveClass(map, container);
        if (prev !== undefined) {
          this.#emitSpriteEvent("spriteout", prev, prevShift, pt, lastEv);
        }
      }
    });
  };

  readonly #onPointerClick = (ev: MouseEvent): void => {
    const map = this.#mapRef;
    const wasDrag = this.#dragMoved || (map !== null && this.#isMapDraggingMoved(map));
    this.#pointerDownPos = null;
    this.#dragMoved = false;
    if (map === null || this.options.interactive === false || wasDrag) return;
    if (this.#isBlockedOverlayTarget(ev.target, map.getContainer())) return;
    this.#ensureHitGridBuilt();
    const pt = eventToContainerPoint(map, ev);
    const hit = this.#hitGrid.pick(pt.x, pt.y);
    if (hit !== null) {
      this.#emitSpriteEvent("spriteclick", hit.item.item, hit.item.worldShift, pt, ev);
      if (this.options.stopPropagationOnHit !== false) {
        ev.stopPropagation();
      }
    }
  };

  readonly #onPointerDblClick = (ev: MouseEvent): void => {
    const map = this.#mapRef;
    if (map === null || this.options.interactive === false) return;
    if (this.#isBlockedOverlayTarget(ev.target, map.getContainer())) return;
    this.#ensureHitGridBuilt();
    const pt = eventToContainerPoint(map, ev);
    const hit = this.#hitGrid.pick(pt.x, pt.y);
    if (hit !== null) {
      this.#emitSpriteEvent("spritedblclick", hit.item.item, hit.item.worldShift, pt, ev);
      if (this.options.stopPropagationOnHit !== false) {
        ev.stopPropagation();
      }
    }
  };

  readonly #onPointerContextMenu = (ev: MouseEvent): void => {
    const map = this.#mapRef;
    if (map === null || this.options.interactive === false) return;
    if (this.#isBlockedOverlayTarget(ev.target, map.getContainer())) return;
    this.#ensureHitGridBuilt();
    const pt = eventToContainerPoint(map, ev);
    const hit = this.#hitGrid.pick(pt.x, pt.y);
    if (hit !== null) {
      this.#emitSpriteEvent("spritecontextmenu", hit.item.item, hit.item.worldShift, pt, ev);
      if (this.options.stopPropagationOnHit !== false) {
        ev.stopPropagation();
      }
    }
  };

  readonly #onPointerOut = (ev: MouseEvent): void => {
    const map = this.#mapRef;
    if (map === null || this.#hoveredKey === null) return;
    const related = ev.relatedTarget;
    if (related instanceof Node && map.getContainer().contains(related)) return;
    const prev = this.#items.get(this.#hoveredKey);
    const prevShift = this.#hoveredShift;
    this.#hoveredKey = null;
    this.#hoveredShift = 0;
    this.#removeInteractiveClass(map, map.getContainer());
    if (prev !== undefined) {
      const pt = eventToContainerPoint(map, ev);
      this.#emitSpriteEvent("spriteout", prev, prevShift, pt, ev);
    }
  };

  #emitSpriteEvent(
    type: "spriteclick" | "spritehover" | "spriteout" | "spritecontextmenu" | "spritedblclick",
    item: SpriteItem<TData>,
    worldShift: number,
    containerPoint: L.Point,
    originalEvent: MouseEvent | PointerEvent | undefined,
  ): void {
    const payload = {
      item,
      worldShift,
      containerPoint,
      originalEvent,
    };
    this.fire(type, payload);
  }
}

export function createSpriteLayer<TData = unknown>(
  options: SpriteLayerOptions = {},
): SpriteLayer<TData> {
  return new SpriteLayer<TData>(options);
}
