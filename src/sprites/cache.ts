import type { SpriteCacheOptions, SpriteSpec } from "./types.js";

const DEFAULT_MAX_ENTRIES = 512;
const DEFAULT_MAX_DPR = 3;

interface ImageEntry {
  readonly image: HTMLImageElement;
  loaded: boolean;
  failed: boolean;
  callbacks: Array<() => void>;
}

/**
 * Instance-scoped LRU cache for rasterized sprite canvases, SVG/PNG data URLs,
 * and decoded HTMLImageElement instances.
 *
 * Evicted and disposed canvases have their backing stores zeroed
 * (`width = 0; height = 0`) to release GPU/heap memory immediately.
 */
export class SpriteCanvasCache {
  readonly #maxEntries: number;
  readonly #maxDpr: number;
  readonly #canvasCache = new Map<string, HTMLCanvasElement>();
  readonly #svgUrlCache = new Map<string, string>();
  readonly #bitmapUrlCache = new Map<string, string>();
  readonly #imageCache = new Map<string, ImageEntry>();
  #disposed = false;

  constructor(options: SpriteCacheOptions = {}) {
    this.#maxEntries = Math.max(1, Math.floor(options.maxEntries ?? DEFAULT_MAX_ENTRIES));
    this.#maxDpr =
      options.maxDpr !== undefined && Number.isFinite(options.maxDpr) && options.maxDpr >= 1
        ? options.maxDpr
        : DEFAULT_MAX_DPR;
  }

  get size(): number {
    return this.#canvasCache.size;
  }

  get imageCacheSize(): number {
    return this.#imageCache.size;
  }

  get maxEntries(): number {
    return this.#maxEntries;
  }

  get maxDpr(): number {
    return this.#maxDpr;
  }

  /**
   * Resolves a device pixel ratio clamped to [1, maxDpr] and snapped to 0.25 increments.
   */
  resolveDpr(dpr?: number): number {
    const raw =
      dpr !== undefined
        ? dpr
        : typeof window !== "undefined" && Number.isFinite(window.devicePixelRatio)
          ? window.devicePixelRatio
          : 1;
    if (!Number.isFinite(raw) || raw <= 1) return 1;
    const clamped = Math.min(raw, this.#maxDpr);
    return Math.max(1, Math.min(this.#maxDpr, Math.round(clamped * 4) / 4));
  }

  /**
   * Returns a cached offscreen HTMLCanvasElement rasterized at the effective DPR.
   * For `spec.draw`, renders synchronously. For `spec.svg`, schedules decode and
   * draws into the cached canvas once loaded (calling `onLoad` when ready if provided).
   */
  getCanvas(spec: SpriteSpec, dpr?: number, onLoad?: () => void): HTMLCanvasElement | null {
    if (this.#disposed) return null;
    if (typeof document === "undefined") return null;

    const effectiveDpr = this.resolveDpr(dpr);
    const cacheKey = `${spec.key}|dpr=${effectiveDpr}`;
    const existing = this.#canvasCache.get(cacheKey);
    if (existing !== undefined) {
      // Refresh LRU recency
      this.#canvasCache.delete(cacheKey);
      this.#canvasCache.set(cacheKey, existing);
      return existing;
    }

    const canvas = document.createElement("canvas");
    const pixelW = Math.max(1, Math.round(spec.width * effectiveDpr));
    const pixelH = Math.max(1, Math.round(spec.height * effectiveDpr));
    canvas.width = pixelW;
    canvas.height = pixelH;

    const ctx = canvas.getContext("2d");
    if (ctx !== null) {
      ctx.setTransform(effectiveDpr, 0, 0, effectiveDpr, 0, 0);
      if (spec.draw !== undefined) {
        spec.draw(ctx);
      } else if (spec.svg !== undefined) {
        const svgUrl = this.getSvgUrl(spec);
        if (svgUrl !== null) {
          const img = this.getImage(svgUrl, () => {
            if (this.#disposed || canvas.width === 0 || canvas.height === 0 || img === null) return;
            const drawCtx = canvas.getContext("2d");
            if (drawCtx !== null) {
              drawCtx.setTransform(effectiveDpr, 0, 0, effectiveDpr, 0, 0);
              drawCtx.clearRect(0, 0, spec.width, spec.height);
              drawCtx.drawImage(img, 0, 0, spec.width, spec.height);
            }
            if (onLoad !== undefined) onLoad();
          });
          if (img !== null && img.complete && img.naturalWidth > 0) {
            ctx.drawImage(img, 0, 0, spec.width, spec.height);
          }
        }
      }
    }

    this.#setCanvasLru(cacheKey, canvas);
    return canvas;
  }

  /**
   * Returns a cached SVG data URL for a SpriteSpec that defines `svg()`.
   */
  getSvgUrl(spec: SpriteSpec): string | null {
    if (this.#disposed || spec.svg === undefined) return null;
    const existing = this.#svgUrlCache.get(spec.key);
    if (existing !== undefined) {
      this.#svgUrlCache.delete(spec.key);
      this.#svgUrlCache.set(spec.key, existing);
      return existing;
    }
    const markup = spec.svg();
    const url = `data:image/svg+xml;charset=utf-8,${encodeURIComponent(markup)}`;
    this.#setStringLru(this.#svgUrlCache, spec.key, url);
    return url;
  }

  /**
   * Returns a PNG data URL rasterized at effective DPR, falling back to SVG data URL
   * if canvas rasterization is unavailable (e.g. SVG-only or non-DOM environment).
   */
  getBitmapUrl(spec: SpriteSpec, dpr?: number): string | null {
    if (this.#disposed) return null;
    const effectiveDpr = this.resolveDpr(dpr);
    const cacheKey = `${spec.key}|dpr=${effectiveDpr}`;
    const existing = this.#bitmapUrlCache.get(cacheKey);
    if (existing !== undefined) {
      this.#bitmapUrlCache.delete(cacheKey);
      this.#bitmapUrlCache.set(cacheKey, existing);
      return existing;
    }

    if (spec.draw !== undefined) {
      const canvas = this.getCanvas(spec, effectiveDpr);
      if (canvas !== null) {
        try {
          const dataUrl = canvas.toDataURL("image/png");
          this.#setStringLru(this.#bitmapUrlCache, cacheKey, dataUrl);
          return dataUrl;
        } catch {
          // Fall through to SVG fallback
        }
      }
    }

    const svgUrl = this.getSvgUrl(spec);
    if (svgUrl !== null) {
      this.#setStringLru(this.#bitmapUrlCache, cacheKey, svgUrl);
    }
    return svgUrl;
  }

  /**
   * Returns an LRU-cached HTMLImageElement for a URL.
   * Multiple callers waiting on an in-flight image are queued and drained on `onload`.
   */
  getImage(
    url: string,
    onLoad?: () => void,
    crossOrigin?: "anonymous" | "use-credentials",
  ): HTMLImageElement | null {
    if (this.#disposed || typeof Image === "undefined") return null;

    const cacheKey = crossOrigin !== undefined ? `${url}|cors=${crossOrigin}` : url;
    const existing = this.#imageCache.get(cacheKey);
    if (existing !== undefined) {
      this.#imageCache.delete(cacheKey);
      this.#imageCache.set(cacheKey, existing);
      if (existing.loaded) {
        if (onLoad !== undefined) onLoad();
      } else if (!existing.failed && onLoad !== undefined) {
        existing.callbacks.push(onLoad);
      }
      return existing.image;
    }

    const image = new Image();
    if (crossOrigin !== undefined) {
      image.crossOrigin = crossOrigin;
    }
    const entry: ImageEntry = {
      image,
      loaded: false,
      failed: false,
      callbacks: onLoad !== undefined ? [onLoad] : [],
    };

    image.onload = () => {
      entry.loaded = true;
      const queue = entry.callbacks.splice(0, entry.callbacks.length);
      if (this.#disposed) return;
      for (const cb of queue) {
        cb();
      }
    };

    image.onerror = () => {
      entry.failed = true;
      entry.callbacks.length = 0;
    };

    this.#setImageLru(cacheKey, entry);
    image.src = url;
    return image;
  }

  /**
   * Clears all caches and zeroes every cached canvas backing store.
   */
  dispose(): void {
    this.#disposed = true;
    for (const canvas of this.#canvasCache.values()) {
      canvas.width = 0;
      canvas.height = 0;
    }
    this.#canvasCache.clear();
    this.#svgUrlCache.clear();
    this.#bitmapUrlCache.clear();
    for (const entry of this.#imageCache.values()) {
      entry.callbacks.length = 0;
      entry.image.onload = null;
      entry.image.onerror = null;
    }
    this.#imageCache.clear();
  }

  #setCanvasLru(key: string, canvas: HTMLCanvasElement): void {
    while (this.#canvasCache.size >= this.#maxEntries) {
      const oldestKey = this.#canvasCache.keys().next().value;
      if (oldestKey === undefined) break;
      const oldest = this.#canvasCache.get(oldestKey);
      this.#canvasCache.delete(oldestKey);
      if (oldest !== undefined) {
        oldest.width = 0;
        oldest.height = 0;
      }
    }
    this.#canvasCache.set(key, canvas);
  }

  #setStringLru(map: Map<string, string>, key: string, value: string): void {
    while (map.size >= this.#maxEntries) {
      const oldestKey = map.keys().next().value;
      if (oldestKey === undefined) break;
      map.delete(oldestKey);
    }
    map.set(key, value);
  }

  #setImageLru(url: string, entry: ImageEntry): void {
    while (this.#imageCache.size >= this.#maxEntries) {
      const oldestKey = this.#imageCache.keys().next().value;
      if (oldestKey === undefined) break;
      const oldest = this.#imageCache.get(oldestKey);
      this.#imageCache.delete(oldestKey);
      if (oldest !== undefined) {
        oldest.callbacks.length = 0;
        oldest.image.onload = null;
        oldest.image.onerror = null;
      }
    }
    this.#imageCache.set(url, entry);
  }
}
