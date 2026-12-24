export interface SpriteSpec {
  readonly key: string;
  readonly width: number;
  readonly height: number;
  readonly svg?: () => string;
  readonly draw?: (ctx: CanvasRenderingContext2D) => void;
}

export type SpriteSource =
  | { readonly kind: "spec"; readonly spec: SpriteSpec }
  | {
      readonly kind: "canvas";
      readonly key: string;
      readonly canvas: HTMLCanvasElement;
      readonly width: number;
      readonly height: number;
    }
  | {
      readonly kind: "url";
      readonly key: string;
      readonly url: string;
      readonly width: number;
      readonly height: number;
      readonly crossOrigin?: "anonymous" | "use-credentials";
    };

export interface SpriteCacheOptions {
  readonly maxEntries?: number;
  readonly maxDpr?: number;
}
