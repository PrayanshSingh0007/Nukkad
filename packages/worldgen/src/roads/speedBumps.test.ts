import { describe, expect, it } from 'vitest';
import type { AreaPack, PackLine } from '@nukkad/shared';
import { terrainFromPack } from '../terrain/grid.ts';
import { BUMP_STRIDE, placeSpeedBumps } from './speedBumps.ts';

/** Flat ground 2 km across. */
const flat = terrainFromPack({ size: 21, cell: 100, base: 0, heights: new Array(21 * 21).fill(500) });

/** A straight road along x from −len/2 to len/2 (points in decimetres). */
function road(kind: PackLine['kind'], len: number, w = 6, b?: 1): PackLine {
  return { kind, w, pts: [(-len / 2) * 10, 0, (len / 2) * 10, 0], ...(b ? { b } : {}) } as PackLine;
}

const pack = (lines: PackLine[]): AreaPack => ({ lines }) as unknown as AreaPack;

describe('placeSpeedBumps', () => {
  it('puts bumps across residential lanes, on the road, clear of the ends', () => {
    const lines = Array.from({ length: 30 }, (_, i) => {
      const line = road('residential', 1200);
      line.pts = line.pts.map((v, k) => (k % 2 === 1 ? i * 300 : v)); // 30 m apart
      return line;
    });
    const bumps = placeSpeedBumps(pack(lines), flat);
    expect(bumps.length / BUMP_STRIDE).toBeGreaterThan(20);
    for (let i = 0; i < bumps.length; i += BUMP_STRIDE) {
      expect(Math.abs(bumps[i])).toBeLessThanOrEqual(600 - 18);
      expect(bumps[i + 1]).toBeCloseTo(5 + 0.08, 2); // the ground + the road's own lift
      expect(Math.abs(Math.sin(bumps[i + 3]))).toBeCloseTo(1, 3); // along x
      expect(bumps[i + 4]).toBeCloseTo(2.8, 3); // half the road, inside the kerbs
    }
  });

  it('never on main roads, bridges or very wide roads', () => {
    const lines = Array.from({ length: 20 }, () => [road('primary', 1200), road('residential', 1200, 6, 1), road('tertiary', 1200, 12)]).flat();
    expect(placeSpeedBumps(pack(lines), flat).length).toBe(0);
  });
});
