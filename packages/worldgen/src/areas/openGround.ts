import type { AreaKind, AreaPack } from '@nukkad/shared';
import { UNITS_PER_METRE } from '@nukkad/shared';
import { fillPolygon } from './groundMap.ts';

/** Ground that is built on or paved: no weeds there. */
const PAVED: ReadonlySet<AreaKind> = new Set<AreaKind>(['water', 'pool', 'pitch', 'playground', 'sand', 'rock', 'parking', 'plaza']);
/** Room left beside a road's own width (its footpaths and kerbs). */
const ROADSIDE_M = 3;

/**
 * Where the ground is open earth (one byte per pixel, the same grid as the ground colour map:
 * 255 = open, 0 = a road with its footpaths, a path, a railway, a building, water or a paved
 * area). Weeds and dry grass grow only on open ground.
 */
export function paintOpenGround(pack: AreaPack, size: number): Uint8Array {
  const blocked = new Uint8Array(size * size * 4);
  const scale = size / (2 * pack.halfSize * UNITS_PER_METRE);
  const offset = pack.halfSize * UNITS_PER_METRE;
  const toPixels = (ring: number[]): number[] => ring.map((value) => (value + offset) * scale);
  for (const building of pack.buildings) fillPolygon(blocked, size, [toPixels(building.ring), ...(building.holes ?? []).map(toPixels)], [255, 255, 255]);
  for (const area of pack.areas) {
    if (PAVED.has(area.kind)) fillPolygon(blocked, size, [toPixels(area.ring), ...(area.holes ?? []).map(toPixels)], [255, 255, 255]);
  }
  // Every line (roads, paths, railways, streams) as a thick stroke: its width plus the roadside.
  const metresPerPixel = (2 * pack.halfSize) / size;
  for (const line of pack.lines) {
    const reach = (line.w / 2 + ROADSIDE_M) / metresPerPixel;
    const pts = toPixels(line.pts);
    for (let i = 0; i + 3 < pts.length; i += 2) {
      const ax = pts[i];
      const ay = pts[i + 1];
      const bx = pts[i + 2];
      const by = pts[i + 3];
      const dx = bx - ax;
      const dy = by - ay;
      const len2 = dx * dx + dy * dy || 1;
      const x0 = Math.max(0, Math.floor(Math.min(ax, bx) - reach));
      const x1 = Math.min(size - 1, Math.ceil(Math.max(ax, bx) + reach));
      const y0 = Math.max(0, Math.floor(Math.min(ay, by) - reach));
      const y1 = Math.min(size - 1, Math.ceil(Math.max(ay, by) + reach));
      for (let y = y0; y <= y1; y++) {
        for (let x = x0; x <= x1; x++) {
          const t = Math.max(0, Math.min(1, ((x + 0.5 - ax) * dx + (y + 0.5 - ay) * dy) / len2));
          const ex = x + 0.5 - (ax + t * dx);
          const ey = y + 0.5 - (ay + t * dy);
          if (ex * ex + ey * ey <= reach * reach) blocked[(y * size + x) * 4] = 255;
        }
      }
    }
  }
  const open = new Uint8Array(size * size);
  for (let k = 0; k < size * size; k++) open[k] = blocked[k * 4] ? 0 : 255;
  return open;
}
