import { describe, expect, it } from 'vitest';
import type { AreaPack } from '@nukkad/shared';
import { paintOpenGround } from './openGround.ts';

/** A 200 m square area (half 100 m), 100 px across: 2 m a pixel. Coordinates in decimetres. */
function pack(parts: Partial<AreaPack>): AreaPack {
  return { halfSize: 100, buildings: [], areas: [], lines: [], ...parts } as unknown as AreaPack;
}
/** The mask at a point in metres. */
function at(open: Uint8Array, x: number, z: number): number {
  const px = Math.floor(((x + 100) / 200) * 100);
  const pz = Math.floor(((z + 100) / 200) * 100);
  return open[pz * 100 + px];
}

describe('paintOpenGround', () => {
  it('is all open ground when nothing is mapped', () => {
    const open = paintOpenGround(pack({}), 100);
    expect(open.every((v) => v === 255)).toBe(true);
  });

  it('closes a road with its roadside, a building and paving, and leaves the rest open', () => {
    const open = paintOpenGround(
      pack({
        // A 6 m road along z = 0 from x = −80 to 80.
        lines: [{ id: 1, kind: 'residential', w: 6, pts: [-800, 0, 800, 0] }],
        // A 20 m building at x 40…60, z 30…50.
        buildings: [{ id: 2, kind: 'house', h: 6, floors: 2, ring: [400, 300, 600, 300, 600, 500, 400, 500] }],
        // A parking lot at x −60…−40, z −60…−40.
        areas: [{ id: 3, kind: 'parking', ring: [-600, -600, -400, -600, -400, -400, -600, -400] }],
      } as unknown as Partial<AreaPack>),
      100,
    );
    expect(at(open, 0, 0)).toBe(0); // on the road
    expect(at(open, 0, 5)).toBe(0); // its footpath (3 m + 3 m roadside)
    expect(at(open, 0, 12)).toBe(255); // beyond it
    expect(at(open, 50, 40)).toBe(0); // inside the building
    expect(at(open, -50, -50)).toBe(0); // the parking lot
    expect(at(open, -50, 50)).toBe(255); // open earth
  });
});
