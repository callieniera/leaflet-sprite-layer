import type * as L from "leaflet";
import type { SpriteCanvasCache } from "../sprites/cache.js";
import type { SpriteSource } from "../sprites/types.js";

export type SpriteRendererMode = "auto" | "canvas" | "dom";
export type ResolvedSpriteMode = "canvas" | "dom";

export interface SpriteItem<TData = unknown> {
  readonly key: string;
  readonly lat: number;
  readonly lng: number;
  readonly source: SpriteSource;
  readonly anchorX?: number;
  readonly anchorY?: number;
  readonly opacity?: number;
  readonly zIndex?: number;
  readonly rotation?: number;
  readonly scale?: number;
  readonly hitRadius?: number;
  readonly collide?: boolean;
  readonly rank?: number;
  readonly collisionPadding?: number;
  readonly data?: TData;
}

export interface SpriteLayerOptions {
  readonly pane?: string;
  readonly attribution?: string;
  readonly padding?: number;
  readonly interactive?: boolean;
  readonly stopPropagationOnHit?: boolean;
  readonly renderer?: SpriteRendererMode;
  readonly maxDpr?: number;
  readonly worldCopies?: boolean;
  readonly spriteCache?: SpriteCanvasCache;
  readonly zIndex?: number;
}

export interface SpritePickResult<TData = unknown> {
  readonly item: SpriteItem<TData>;
  readonly worldShift: number;
  readonly containerPoint: L.Point;
  readonly screenX: number;
  readonly screenY: number;
}

export interface SpriteEvent<TData = unknown> {
  readonly type: string;
  readonly target: unknown;
  readonly sourceTarget?: unknown;
  readonly propagatedFrom?: unknown;
  readonly item: SpriteItem<TData>;
  readonly worldShift: number;
  readonly containerPoint: L.Point;
  readonly originalEvent: MouseEvent | PointerEvent | undefined;
}
