import { UNITS_PER_METRE } from '@nukkad/shared';
import type { BuildingKind, PackBuilding } from '@nukkad/shared';
import { heightAt } from '../terrain/grid.ts';
import type { TerrainGrid } from '../terrain/grid.ts';

/**
 * Buildings keep their full height above the HIGH side of a slope. Every building stands on the
 * lowest ground under it (so it never floats), which buries its uphill side: a 4-floor school on
 * ground that falls 6.5 m showed only 2 floors from its street. Homes, flats, offices, schools and
 * the like get the floors the slope uncovers added at the bottom instead, as hillside buildings
 * really are (at most half as many again). Big sheds, malls, factories and temples are left as
 * they are: those are usually cut into the slope.
 */
const SLOPE_KINDS: ReadonlySet<BuildingKind> = new Set(['house', 'apartments', 'commercial', 'civic', 'generic']);

/** Adds the storeys a slope uncovers under the building (changes `h` and `floors`). */
export function addFloorsForSlope(building: PackBuilding, terrain: TerrainGrid): void {
  if (!SLOPE_KINDS.has(building.kind) || (building.minH ?? 0) > 0 || building.floors < 1) return;
  let low = Infinity;
  let high = -Infinity;
  for (let i = 0; i < building.ring.length; i += 2) {
    const g = heightAt(terrain, building.ring[i] / UNITS_PER_METRE, building.ring[i + 1] / UNITS_PER_METRE);
    low = Math.min(low, g);
    high = Math.max(high, g);
  }
  const storey = building.h / building.floors;
  const extra = Math.min(Math.ceil(building.floors / 2), Math.floor((high - low) / storey + 0.3));
  if (extra <= 0) return;
  building.floors += extra;
  building.h += extra * storey;
}
