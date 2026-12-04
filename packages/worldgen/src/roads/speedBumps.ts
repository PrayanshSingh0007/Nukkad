import { UNITS_PER_METRE, hash01 } from '@nukkad/shared';
import type { AreaPack, LineKind } from '@nukkad/shared';
import { heightAt } from '../terrain/grid.ts';
import type { TerrainGrid } from '../terrain/grid.ts';
import { LINE_STYLES } from '../style/palette.ts';

/** Per speed bump: x, y (the road surface), z, the road's direction there (radians), half width. */
export const BUMP_STRIDE = 5;

/** Speed-breakers are put across the lanes people live on (and narrow tertiary roads). */
const BUMP_KINDS = new Set<LineKind>(['residential', 'living', 'tertiary']);
/** One chance every this many metres along a road. */
const SPACING_M = 80;
/** Not this close to a road's ends (the junctions). */
const END_GAP_M = 18;

/**
 * Bengaluru's speed-breakers: humps across the smaller roads, now and then (about one 80 m
 * stretch in three), seeded so everyone has the same ones. Not on bridges and flyovers.
 */
export function placeSpeedBumps(pack: AreaPack, terrain: TerrainGrid): Float32Array {
  const out: number[] = [];
  pack.lines.forEach((line, index) => {
    if (!BUMP_KINDS.has(line.kind) || line.b || line.w > 9 || line.w < 3) return;
    const pts = line.pts.map((v) => v / UNITS_PER_METRE);
    const lengths: number[] = [];
    let total = 0;
    for (let i = 2; i < pts.length; i += 2) {
      const l = Math.hypot(pts[i] - pts[i - 2], pts[i + 1] - pts[i - 1]);
      lengths.push(l);
      total += l;
    }
    if (total < 2 * END_GAP_M + 10) return;
    const seed = Math.round(pts[0] * 10) * 73856093 + Math.round(pts[1] * 10) * 19349663 + index;
    for (let k = 0; (k + 0.5) * SPACING_M < total; k++) {
      if (hash01(seed, 4100 + k) > 0.34) continue;
      // Somewhere in the middle half of the stretch, clear of the ends.
      const d = (k + 0.25 + 0.5 * hash01(seed, 4200 + k)) * SPACING_M;
      if (d < END_GAP_M || d > total - END_GAP_M) continue;
      let left = d;
      for (let s = 0; s < lengths.length; s++) {
        if (left > lengths[s]) {
          left -= lengths[s];
          continue;
        }
        const ax = pts[s * 2];
        const az = pts[s * 2 + 1];
        const dx = pts[s * 2 + 2] - ax;
        const dz = pts[s * 2 + 3] - az;
        const t = lengths[s] > 0 ? left / lengths[s] : 0;
        const x = ax + dx * t;
        const z = az + dz * t;
        out.push(x, heightAt(terrain, x, z) + LINE_STYLES[line.kind].lift, z, Math.atan2(dx, dz), line.w / 2 - 0.2);
        break;
      }
    }
  });
  return new Float32Array(out);
}
