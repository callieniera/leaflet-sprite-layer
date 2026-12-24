import * as LeafletNamespace from "leaflet";
import type * as L from "leaflet";

interface LeafletRuntime {
  readonly Layer: typeof L.Layer;
  readonly LayerGroup: typeof L.LayerGroup;
  readonly Marker: typeof L.Marker;
  readonly Icon: typeof L.Icon;
  readonly Point: typeof L.Point;
  readonly DomUtil: {
    readonly setPosition: typeof L.DomUtil.setPosition;
  };
  readonly Util: {
    readonly setOptions: typeof L.Util.setOptions;
  };
  readonly EPSG3857?: unknown;
  readonly CRS?: {
    readonly EPSG3857?: unknown;
  };
}

// Leaflet 2.0 exposes ESM named exports only; fall back to default export for Leaflet 1.8+.
const ns = LeafletNamespace as unknown as LeafletRuntime & { readonly default?: LeafletRuntime };
const runtime: LeafletRuntime = ns.Layer !== undefined ? ns : (ns.default ?? ns);

export const IS_LEAFLET_V2: boolean = runtime.EPSG3857 !== undefined;
export const LeafletLayer: typeof L.Layer = runtime.Layer;
export const LeafletLayerGroup: typeof L.LayerGroup = runtime.LayerGroup;
export const LeafletMarker: typeof L.Marker = runtime.Marker;
export const LeafletIcon: typeof L.Icon = runtime.Icon;
export const LeafletPoint: typeof L.Point = runtime.Point;
export const LeafletDomUtil = runtime.DomUtil;
export const LeafletUtil = runtime.Util;
export const LEAFLET_EPSG3857: unknown = runtime.EPSG3857 ?? runtime.CRS?.EPSG3857;

export function toLeafletPoint(expr: L.PointExpression): L.Point {
  if (Array.isArray(expr)) {
    return new LeafletPoint(expr[0], expr[1]);
  }
  const pt = expr as { readonly x: number; readonly y: number };
  return pt instanceof LeafletPoint ? pt : new LeafletPoint(pt.x, pt.y);
}

// Leaflet 2.0 uses map.pointerEventToContainerPoint(); fall back to mouseEventToContainerPoint() on Leaflet 1.8+.
export function eventToContainerPoint(map: L.Map, ev: MouseEvent | PointerEvent): L.Point {
  if (typeof map.pointerEventToContainerPoint === "function") {
    return map.pointerEventToContainerPoint(ev);
  }
  const legacyMap = map as unknown as {
    mouseEventToContainerPoint: (event: MouseEvent | PointerEvent) => L.Point;
  };
  return legacyMap.mouseEventToContainerPoint(ev);
}
