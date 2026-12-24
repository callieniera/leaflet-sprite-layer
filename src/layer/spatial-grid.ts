export const SPATIAL_CELL_SIZE = 128;
export const MAX_GRID_COORD = 1e6;
export const HIT_GRID_THRESHOLD = 64;

export interface Aabb {
  readonly minX: number;
  readonly minY: number;
  readonly maxX: number;
  readonly maxY: number;
}

export interface HitCandidate<T> {
  readonly item: T;
  readonly x: number;
  readonly y: number;
  readonly width: number;
  readonly height: number;
  readonly anchorX: number;
  readonly anchorY: number;
  readonly hitRadius: number;
  readonly drawIndex: number;
}

/**
 * Packs two integer cell coordinates into a single 32-bit integer key.
 */
export function packCellKey(gx: number, gy: number): number {
  return ((gx & 0xffff) << 16) | (gy & 0xffff);
}

function isValidCoord(value: number): boolean {
  return Number.isFinite(value) && Math.abs(value) <= MAX_GRID_COORD;
}

function isValidAabb(minX: number, minY: number, maxX: number, maxY: number): boolean {
  return (
    isValidCoord(minX) &&
    isValidCoord(minY) &&
    isValidCoord(maxX) &&
    isValidCoord(maxY) &&
    maxX >= minX &&
    maxY >= minY
  );
}

function hitTestsCandidate<T>(candidate: HitCandidate<T>, px: number, py: number): boolean {
  if (candidate.hitRadius > 0) {
    const dx = px - candidate.x;
    const dy = py - candidate.y;
    return dx * dx + dy * dy <= candidate.hitRadius * candidate.hitRadius;
  }
  const minX = candidate.x - candidate.anchorX;
  const minY = candidate.y - candidate.anchorY;
  const maxX = minX + candidate.width;
  const maxY = minY + candidate.height;
  return px >= minX && px <= maxX && py >= minY && py <= maxY;
}

/**
 * 128px spatial hash grid for reverse-draw-order hit-testing.
 * Skips grid bucket allocation when `items.length <= 64`.
 */
export class SpatialHitGrid<T> {
  readonly #cellSize: number;
  #entries: HitCandidate<T>[] = [];
  #buckets: Map<number, HitCandidate<T>[]> | null = null;

  constructor(cellSize: number = SPATIAL_CELL_SIZE) {
    this.#cellSize = cellSize > 0 ? cellSize : SPATIAL_CELL_SIZE;
  }

  get size(): number {
    return this.#entries.length;
  }

  get usesGrid(): boolean {
    return this.#buckets !== null;
  }

  clear(): void {
    this.#entries = [];
    this.#buckets = null;
  }

  build(entries: readonly HitCandidate<T>[]): void {
    this.#entries = [];
    this.#buckets = null;

    for (let i = 0; i < entries.length; i += 1) {
      const entry = entries[i];
      if (entry === undefined) continue;
      if (!isValidCoord(entry.x) || !isValidCoord(entry.y)) continue;
      this.#entries.push(entry);
    }

    if (this.#entries.length <= HIT_GRID_THRESHOLD) {
      return;
    }

    const buckets = new Map<number, HitCandidate<T>[]>();
    const cs = this.#cellSize;

    for (let i = 0; i < this.#entries.length; i += 1) {
      const entry = this.#entries[i];
      if (entry === undefined) continue;

      const minX =
        entry.hitRadius > 0 ? entry.x - entry.hitRadius : entry.x - entry.anchorX;
      const maxX =
        entry.hitRadius > 0 ? entry.x + entry.hitRadius : entry.x - entry.anchorX + entry.width;
      const minY =
        entry.hitRadius > 0 ? entry.y - entry.hitRadius : entry.y - entry.anchorY;
      const maxY =
        entry.hitRadius > 0 ? entry.y + entry.hitRadius : entry.y - entry.anchorY + entry.height;

      if (!isValidAabb(minX, minY, maxX, maxY)) continue;

      const gx0 = Math.floor(minX / cs);
      const gx1 = Math.floor(maxX / cs);
      const gy0 = Math.floor(minY / cs);
      const gy1 = Math.floor(maxY / cs);

      for (let gx = gx0; gx <= gx1; gx += 1) {
        for (let gy = gy0; gy <= gy1; gy += 1) {
          const key = packCellKey(gx, gy);
          let bucket = buckets.get(key);
          if (bucket === undefined) {
            bucket = [];
            buckets.set(key, bucket);
          }
          bucket.push(entry);
        }
      }
    }

    this.#buckets = buckets;
  }

  /**
   * Returns the top-most (highest `drawIndex`) hit candidate at (px, py), or null.
   */
  pick(px: number, py: number): HitCandidate<T> | null {
    if (!isValidCoord(px) || !isValidCoord(py)) return null;

    if (this.#buckets === null) {
      for (let i = this.#entries.length - 1; i >= 0; i -= 1) {
        const candidate = this.#entries[i];
        if (candidate !== undefined && hitTestsCandidate(candidate, px, py)) {
          return candidate;
        }
      }
      return null;
    }

    const gx = Math.floor(px / this.#cellSize);
    const gy = Math.floor(py / this.#cellSize);
    const bucket = this.#buckets.get(packCellKey(gx, gy));
    if (bucket === undefined) return null;

    let best: HitCandidate<T> | null = null;
    for (let i = bucket.length - 1; i >= 0; i -= 1) {
      const candidate = bucket[i];
      if (candidate === undefined) continue;
      if (best !== null && candidate.drawIndex <= best.drawIndex) continue;
      if (hitTestsCandidate(candidate, px, py)) {
        best = candidate;
      }
    }
    return best;
  }
}

/**
 * 128px spatial hash grid for pre-mount AABB label collision detection.
 * Non-finite or extreme (`|coord| > 1e6`) coordinates immediately report a collision.
 */
export class SpatialCollisionGrid {
  readonly #cellSize: number;
  readonly #buckets = new Map<number, Aabb[]>();

  constructor(cellSize: number = SPATIAL_CELL_SIZE) {
    this.#cellSize = cellSize > 0 ? cellSize : SPATIAL_CELL_SIZE;
  }

  clear(): void {
    this.#buckets.clear();
  }

  /**
   * Returns true if the box overlaps any existing box OR has non-finite / extreme coords.
   */
  collides(minX: number, minY: number, maxX: number, maxY: number): boolean {
    if (!isValidAabb(minX, minY, maxX, maxY)) {
      return true;
    }

    const cs = this.#cellSize;
    const gx0 = Math.floor(minX / cs);
    const gx1 = Math.floor(maxX / cs);
    const gy0 = Math.floor(minY / cs);
    const gy1 = Math.floor(maxY / cs);

    for (let gx = gx0; gx <= gx1; gx += 1) {
      for (let gy = gy0; gy <= gy1; gy += 1) {
        const bucket = this.#buckets.get(packCellKey(gx, gy));
        if (bucket === undefined) continue;
        for (let i = 0; i < bucket.length; i += 1) {
          const existing = bucket[i];
          if (existing === undefined) continue;
          if (
            minX < existing.maxX &&
            maxX > existing.minX &&
            minY < existing.maxY &&
            maxY > existing.minY
          ) {
            return true;
          }
        }
      }
    }
    return false;
  }

  /**
   * Inserts the AABB if it does not collide with any existing box.
   * Returns true if inserted, false if culled due to collision or invalid coords.
   */
  tryInsert(minX: number, minY: number, maxX: number, maxY: number): boolean {
    if (this.collides(minX, minY, maxX, maxY)) {
      return false;
    }

    const box: Aabb = { minX, minY, maxX, maxY };
    const cs = this.#cellSize;
    const gx0 = Math.floor(minX / cs);
    const gx1 = Math.floor(maxX / cs);
    const gy0 = Math.floor(minY / cs);
    const gy1 = Math.floor(maxY / cs);

    for (let gx = gx0; gx <= gx1; gx += 1) {
      for (let gy = gy0; gy <= gy1; gy += 1) {
        const key = packCellKey(gx, gy);
        let bucket = this.#buckets.get(key);
        if (bucket === undefined) {
          bucket = [];
          this.#buckets.set(key, bucket);
        }
        bucket.push(box);
      }
    }
    return true;
  }
}
