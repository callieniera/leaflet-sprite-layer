import type * as L from "leaflet";
import { IS_LEAFLET_V2, LeafletIcon, LeafletLayerGroup, LeafletMarker } from "./leaflet-compat.js";
import type { SpriteCanvasCache } from "../sprites/cache.js";
import type { SpriteItem } from "./types.js";

export const DOM_MOUNT_CHUNK_THRESHOLD = 40;
export const DOM_MOUNT_CHUNK_SIZE = 30;
export const DOM_UNMOUNT_CHUNK_THRESHOLD = 60;
export const DOM_UNMOUNT_CHUNK_SIZE = 50;

export interface DomRenderEntry<TData> {
  readonly renderKey: string;
  readonly item: SpriteItem<TData>;
  readonly worldShift: number;
  readonly lat: number;
  readonly lng: number;
  readonly width: number;
  readonly height: number;
  readonly anchorX: number;
  readonly anchorY: number;
  readonly opacity: number;
  readonly zIndexOffset: number;
  readonly iconKey: string;
  readonly iconUrl: string;
}

interface MarkerState<TData> {
  readonly marker: L.Marker;
  mounted: boolean;
  lat: number;
  lng: number;
  opacity: number;
  zIndexOffset: number;
  iconKey: string;
  item: SpriteItem<TData>;
  worldShift: number;
}

export interface DomFallbackCallbacks<TData> {
  readonly onClick: (item: SpriteItem<TData>, worldShift: number, event: { readonly containerPoint: L.Point; readonly originalEvent?: MouseEvent | PointerEvent }) => void;
  readonly onDblClick: (
    item: SpriteItem<TData>,
    worldShift: number,
    event: { readonly containerPoint: L.Point; readonly originalEvent?: MouseEvent | PointerEvent },
  ) => void;
  readonly onContextMenu: (
    item: SpriteItem<TData>,
    worldShift: number,
    event: { readonly containerPoint: L.Point; readonly originalEvent?: MouseEvent | PointerEvent },
  ) => void;
  readonly onMouseOver: (
    item: SpriteItem<TData>,
    worldShift: number,
    event: { readonly containerPoint: L.Point; readonly originalEvent?: MouseEvent | PointerEvent },
  ) => void;
  readonly onMouseOut: (
    item: SpriteItem<TData>,
    worldShift: number,
    event: { readonly containerPoint: L.Point; readonly originalEvent?: MouseEvent | PointerEvent },
  ) => void;
}

/**
 * Keyed, rAF-chunked DOM marker fallback renderer for SpriteLayer.
 *
 * Diffs entries by renderKey, updates only changed marker properties,
 * re-queues unmounted entries on rapid re-renders, and cleanly cancels
 * queued rAF work on dispose.
 */
export class DomFallbackRenderer<TData = unknown> {
  readonly #group: L.LayerGroup;
  readonly #pane: string;
  readonly #interactive: boolean;
  readonly #stopPropagationOnHit: boolean;
  readonly #callbacks: DomFallbackCallbacks<TData>;
  readonly #states = new Map<string, MarkerState<TData>>();
  #mountQueue: string[] = [];
  #unmountQueue: L.Marker[] = [];
  #mountRafId: number | null = null;
  #unmountRafId: number | null = null;
  #generation = 0;

  constructor(
    map: L.Map,
    pane: string,
    interactive: boolean,
    callbacks: DomFallbackCallbacks<TData>,
    stopPropagationOnHit = true,
  ) {
    this.#pane = pane;
    this.#interactive = interactive;
    this.#stopPropagationOnHit = stopPropagationOnHit;
    this.#callbacks = callbacks;
    this.#group = new LeafletLayerGroup().addTo(map);
  }

  get mountedCount(): number {
    let count = 0;
    for (const state of this.#states.values()) {
      if (state.mounted) count += 1;
    }
    return count;
  }

  get totalStateCount(): number {
    return this.#states.size;
  }

  get pendingMountCount(): number {
    return this.#mountQueue.length;
  }

  get pendingUnmountCount(): number {
    return this.#unmountQueue.length;
  }

  resolveIconUrl(item: SpriteItem<TData>, cache: SpriteCanvasCache, dpr: number): string | null {
    const src = item.source;
    switch (src.kind) {
      case "url":
        return src.url;
      case "spec":
        return cache.getBitmapUrl(src.spec, dpr);
      case "canvas":
        try {
          return src.canvas.toDataURL("image/png");
        } catch {
          return null;
        }
      default: {
        const _exhaustive: never = src;
        return _exhaustive;
      }
    }
  }

  render(entries: readonly DomRenderEntry<TData>[]): void {
    this.#generation += 1;
    const gen = this.#generation;
    const nextKeys = new Set<string>();
    const toMount: string[] = [];

    for (let i = 0; i < entries.length; i += 1) {
      const entry = entries[i];
      if (entry === undefined) continue;
      nextKeys.add(entry.renderKey);

      const existing = this.#states.get(entry.renderKey);
      if (existing !== undefined) {
        existing.item = entry.item;
        existing.worldShift = entry.worldShift;
        if (existing.lat !== entry.lat || existing.lng !== entry.lng) {
          existing.lat = entry.lat;
          existing.lng = entry.lng;
          existing.marker.setLatLng([entry.lat, entry.lng]);
        }
        if (existing.iconKey !== entry.iconKey) {
          existing.iconKey = entry.iconKey;
          existing.marker.setIcon(this.#createIcon(entry));
        }
        if (existing.zIndexOffset !== entry.zIndexOffset) {
          existing.zIndexOffset = entry.zIndexOffset;
          existing.marker.setZIndexOffset(entry.zIndexOffset);
        }
        if (existing.opacity !== entry.opacity) {
          existing.opacity = entry.opacity;
          existing.marker.setOpacity(entry.opacity);
        }
        // Re-queue if previous rAF drain did not finish mounting this entry
        if (!existing.mounted) {
          toMount.push(entry.renderKey);
        }
        continue;
      }

      const markerOptions: L.MarkerOptions & {
        readonly bubblingMouseEvents?: boolean;
        readonly bubblingPointerEvents?: boolean;
      } = {
        icon: this.#createIcon(entry),
        pane: this.#pane,
        interactive: this.#interactive,
        opacity: entry.opacity,
        zIndexOffset: entry.zIndexOffset,
        bubblingMouseEvents: !this.#stopPropagationOnHit,
        bubblingPointerEvents: !this.#stopPropagationOnHit,
      };
      const marker = new LeafletMarker([entry.lat, entry.lng], markerOptions);

      const state: MarkerState<TData> = {
        marker,
        mounted: false,
        lat: entry.lat,
        lng: entry.lng,
        opacity: entry.opacity,
        zIndexOffset: entry.zIndexOffset,
        iconKey: entry.iconKey,
        item: entry.item,
        worldShift: entry.worldShift,
      };

      if (this.#interactive) {
        marker.on("click", (ev) => {
          this.#callbacks.onClick(state.item, state.worldShift, ev as { readonly containerPoint: L.Point; readonly originalEvent?: MouseEvent | PointerEvent });
        });
        marker.on("dblclick", (ev) => {
          this.#callbacks.onDblClick(state.item, state.worldShift, ev as { readonly containerPoint: L.Point; readonly originalEvent?: MouseEvent | PointerEvent });
        });
        marker.on("contextmenu", (ev) => {
          this.#callbacks.onContextMenu(state.item, state.worldShift, ev as { readonly containerPoint: L.Point; readonly originalEvent?: MouseEvent | PointerEvent });
        });
        const overEvent = IS_LEAFLET_V2 ? "pointerover" : "mouseover";
        const outEvent = IS_LEAFLET_V2 ? "pointerout" : "mouseout";
        marker.on(overEvent, (ev) => {
          this.#callbacks.onMouseOver(state.item, state.worldShift, ev as unknown as { readonly containerPoint: L.Point; readonly originalEvent?: MouseEvent | PointerEvent });
        });
        marker.on(outEvent, (ev) => {
          this.#callbacks.onMouseOut(state.item, state.worldShift, ev as unknown as { readonly containerPoint: L.Point; readonly originalEvent?: MouseEvent | PointerEvent });
        });
      }

      this.#states.set(entry.renderKey, state);
      toMount.push(entry.renderKey);
    }

    // Collect removals
    const toUnmount: L.Marker[] = [];
    for (const [key, state] of this.#states) {
      if (!nextKeys.has(key)) {
        this.#states.delete(key);
        if (state.mounted) {
          state.mounted = false;
          toUnmount.push(state.marker);
        }
      }
    }

    this.#cancelRafs();
    this.#mountQueue = toMount;
    this.#unmountQueue = toUnmount;

    // Drain unmounts
    if (this.#unmountQueue.length > DOM_UNMOUNT_CHUNK_THRESHOLD) {
      this.#scheduleUnmountDrain(gen);
    } else {
      for (const marker of this.#unmountQueue) {
        this.#group.removeLayer(marker);
      }
      this.#unmountQueue.length = 0;
    }

    // Drain mounts
    if (this.#mountQueue.length > DOM_MOUNT_CHUNK_THRESHOLD) {
      this.#mountChunk(DOM_MOUNT_CHUNK_SIZE);
      if (this.#mountQueue.length > 0) {
        this.#scheduleMountDrain(gen);
      }
    } else {
      this.#mountChunk(this.#mountQueue.length);
    }
  }

  setItemOpacity(key: string, opacity: number): void {
    for (const state of this.#states.values()) {
      if (state.item.key === key && state.opacity !== opacity) {
        state.opacity = opacity;
        state.marker.setOpacity(opacity);
      }
    }
  }

  dispose(): void {
    this.#generation += 1;
    this.#cancelRafs();
    this.#mountQueue.length = 0;
    this.#unmountQueue.length = 0;
    this.#group.clearLayers();
    this.#group.remove();
    this.#states.clear();
  }

  #createIcon(entry: DomRenderEntry<TData>): L.Icon {
    return new LeafletIcon({
      iconUrl: entry.iconUrl,
      iconSize: [entry.width, entry.height],
      iconAnchor: [entry.anchorX, entry.anchorY],
      className: this.#interactive ? "leaflet-sprite-dom-icon leaflet-interactive" : "leaflet-sprite-dom-icon",
    });
  }

  #mountChunk(count: number): void {
    const batch = this.#mountQueue.splice(0, count);
    for (let i = 0; i < batch.length; i += 1) {
      const key = batch[i];
      if (key === undefined) continue;
      const state = this.#states.get(key);
      if (state === undefined || state.mounted) continue;
      state.mounted = true;
      this.#group.addLayer(state.marker);
    }
  }

  #scheduleMountDrain(gen: number): void {
    this.#mountRafId = requestAnimationFrame(() => {
      this.#mountRafId = null;
      if (gen !== this.#generation) return;
      this.#mountChunk(DOM_MOUNT_CHUNK_SIZE);
      if (this.#mountQueue.length > 0) {
        this.#scheduleMountDrain(gen);
      }
    });
  }

  #scheduleUnmountDrain(gen: number): void {
    this.#unmountRafId = requestAnimationFrame(() => {
      this.#unmountRafId = null;
      if (gen !== this.#generation) return;
      const batch = this.#unmountQueue.splice(0, DOM_UNMOUNT_CHUNK_SIZE);
      for (let i = 0; i < batch.length; i += 1) {
        const marker = batch[i];
        if (marker !== undefined) {
          this.#group.removeLayer(marker);
        }
      }
      if (this.#unmountQueue.length > 0) {
        this.#scheduleUnmountDrain(gen);
      }
    });
  }

  #cancelRafs(): void {
    if (this.#mountRafId !== null) {
      cancelAnimationFrame(this.#mountRafId);
      this.#mountRafId = null;
    }
    if (this.#unmountRafId !== null) {
      cancelAnimationFrame(this.#unmountRafId);
      this.#unmountRafId = null;
    }
  }
}
