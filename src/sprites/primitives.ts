const XML_ESCAPE_RE = /[&<>"']/g;

const XML_ENTITIES: Readonly<Record<string, string>> = {
  "&": "&amp;",
  "<": "&lt;",
  ">": "&gt;",
  '"': "&quot;",
  "'": "&apos;",
};

/**
 * Escapes special XML characters for safe interpolation into SVG markup.
 */
export function escapeXml(text: string): string {
  return text.replace(XML_ESCAPE_RE, (ch) => XML_ENTITIES[ch] ?? ch);
}

/**
 * Wraps inner SVG body markup in a standalone SVG document with matching viewBox.
 */
export function svgDoc(width: number, height: number, body: string): string {
  const safeW = Number.isFinite(width) && width > 0 ? width : 0;
  const safeH = Number.isFinite(height) && height > 0 ? height : 0;
  return `<svg xmlns="http://www.w3.org/2000/svg" width="${safeW}" height="${safeH}" viewBox="0 0 ${safeW} ${safeH}">${body}</svg>`;
}

/**
 * Traces a rounded rectangle path onto the given Canvas2D context.
 */
export function drawRoundedRect(
  ctx: CanvasRenderingContext2D,
  x: number,
  y: number,
  width: number,
  height: number,
  radius: number,
): void {
  const maxR = Math.min(width, height) / 2;
  const r = Math.max(0, Math.min(radius, maxR));
  ctx.beginPath();
  ctx.moveTo(x + r, y);
  ctx.lineTo(x + width - r, y);
  ctx.quadraticCurveTo(x + width, y, x + width, y + r);
  ctx.lineTo(x + width, y + height - r);
  ctx.quadraticCurveTo(x + width, y + height, x + width - r, y + height);
  ctx.lineTo(x + r, y + height);
  ctx.quadraticCurveTo(x, y + height, x, y + height - r);
  ctx.lineTo(x, y + r);
  ctx.quadraticCurveTo(x, y, x + r, y);
  ctx.closePath();
}

let measureCtx: CanvasRenderingContext2D | null = null;

function getMeasureContext(): CanvasRenderingContext2D | null {
  if (measureCtx !== null) return measureCtx;
  if (typeof document === "undefined") return null;
  const canvas = document.createElement("canvas");
  measureCtx = canvas.getContext("2d");
  return measureCtx;
}

/**
 * Measures rendered text width using a lazily allocated offscreen canvas context,
 * falling back to an approximate monospace estimate in non-DOM (SSR) environments.
 */
export function measureTextWidth(text: string, font: string): number {
  const ctx = getMeasureContext();
  if (ctx !== null) {
    ctx.font = font;
    return ctx.measureText(text).width;
  }
  const match = /(\d+(?:\.\d+)?)px/.exec(font);
  const px = match !== null ? Number(match[1]) : 12;
  return text.length * px * 0.6;
}

const glyphPathCache = new Map<string, Path2D>();

/**
 * Returns a cached Path2D instance for an SVG path data string.
 * Returns null if Path2D is unavailable (e.g. non-DOM SSR).
 */
export function getGlyphPath(d: string): Path2D | null {
  const existing = glyphPathCache.get(d);
  if (existing !== undefined) return existing;
  if (typeof Path2D === "undefined") return null;
  const path = new Path2D(d);
  glyphPathCache.set(d, path);
  return path;
}
