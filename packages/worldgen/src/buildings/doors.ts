import { UNITS_PER_METRE } from '@nukkad/shared';
import type { AreaPack, PackBuilding, PlaceKind } from '@nukkad/shared';
import { distToRing, distToSegment, pointInRing, ringCentroid, signedArea } from '../geom/polygon.ts';
import { heightAt } from '../terrain/grid.ts';
import type { MeshBuilder } from '../mesh/meshBuilder.ts';
import type { TerrainGrid } from '../terrain/grid.ts';
import { linear } from '../style/palette.ts';

/**
 * Every building gets one front door, on the wall that faces its nearest street. Walking up to
 * it lets you go inside: the inside is built on the player's device from the building's kind
 * and size (see apps/web/src/world/interiors.ts).
 */
export type InteriorKind = 'home' | 'supermarket' | 'mall' | 'showroom' | 'school' | 'office' | 'food' | 'shop' | 'worship' | 'hotel' | 'clinic' | 'gym' | 'warehouse';

export interface Door {
  /** The building's id (seed for its inside). */
  id: number;
  x: number;
  z: number;
  /** Ground height at the door, metres. */
  y: number;
  /** Radians: the door looks out along (sin, cos). */
  face: number;
  kind: InteriorKind;
  /** Building width along the door wall and depth behind it, metres. */
  w: number;
  d: number;
  /** Floors above the door's own ground (on a slope the building has more on its low side). */
  floors: number;
  /** Floor to floor, metres. */
  storey: number;
  /** Real name from the map, if the building is a named place. */
  name?: string;
  /** What the place is (pharmacy, salon, bakery…), if the building is one: its inside follows it. */
  place?: PlaceKind;
  /** Wide glass door (shops) instead of a wooden one. */
  wide: boolean;
  /**
   * The inside you can walk into, built where the building stands: a rectangle that fits in its
   * outline, from `left` to `right` metres along the door wall (the door is at 0; along
   * (−cos face, sin face)) and `depth` metres in from it. 0 depth = too awkward to go in.
   */
  left: number;
  right: number;
  depth: number;
  /** The roof, as a world height (the inside stays under it). */
  top: number;
  /** The front wall the door is in: its two ends (x, z), metres. */
  wall: [number, number, number, number];
}

/**
 * The biggest simple room that fits: start from the outline's full extent along and behind the
 * door wall, then pull in whichever side pokes out of the outline until every sample point of
 * the rectangle (1 m grid) is inside.
 */
export function fitRoom(ring: number[], x: number, z: number, nx: number, nz: number, minU: number, maxU: number, depth: number): { left: number; right: number; depth: number } {
  // Along the wall the same way as the outline's extent (minU, maxU) was measured.
  const ux = -nz;
  const uz = nx;
  let left = Math.min(-0.9, minU + 0.3);
  let right = Math.max(0.9, maxU - 0.3);
  let deep = depth - 0.3;
  const inside = (u: number, v: number): boolean => pointInRing(x + ux * u - nx * v, z + uz * u - nz * v, ring);
  for (let iteration = 0; iteration < 40; iteration++) {
    let outLeft = false;
    let outRight = false;
    let outBack = false;
    const stepsU = Math.max(2, Math.ceil(right - left));
    const stepsV = Math.max(2, Math.ceil(deep));
    for (let i = 0; i <= stepsU; i++) {
      const u = left + ((right - left) * i) / stepsU;
      for (let k = 0; k <= stepsV; k++) {
        const v = 0.25 + ((deep - 0.25) * k) / stepsV;
        if (inside(u, v)) continue;
        if (v > deep * 0.6) outBack = true;
        if (u < -0.9) outLeft = true;
        if (u > 0.9) outRight = true;
        if (u >= -0.9 && u <= 0.9 && v <= deep * 0.6) outBack = true;
      }
    }
    if (!outLeft && !outRight && !outBack) return { left, right, depth: deep };
    if (outLeft) left = Math.min(-0.9, left * 0.88);
    if (outRight) right = Math.max(0.9, right * 0.88);
    if (outBack) deep *= 0.88;
    if (deep < 2.4) break;
  }
  return { left: 0, right: 0, depth: 0 };
}

const BY_PLACE: Partial<Record<PlaceKind, InteriorKind>> = {
  supermarket: 'supermarket',
  grocery: 'supermarket',
  food: 'food',
  cafe: 'food',
  bakery: 'food',
  pharmacy: 'shop',
  clinic: 'clinic',
  salon: 'shop',
  clothes: 'shop',
  mobile: 'shop',
  bank: 'office',
  gym: 'gym',
  school: 'school',
  college: 'school',
  office: 'office',
  hotel: 'hotel',
  mall: 'mall',
  showroom: 'showroom',
  shop: 'shop',
  apartments: 'home',
  worship: 'worship',
};

const BY_BUILDING: Partial<Record<PackBuilding['kind'], InteriorKind>> = {
  house: 'home',
  apartments: 'home',
  commercial: 'office',
  retail: 'shop',
  industrial: 'warehouse',
  civic: 'office',
  religious: 'worship',
  generic: 'home',
};

const MIN_AREA_M2 = 25;
const NO_ROADS = new Set(['rail', 'river', 'stream']);

export function findDoors(pack: AreaPack, terrain: TerrainGrid): Door[] {
  const streets = pack.lines.filter((l) => !NO_ROADS.has(l.kind)).map((l) => l.pts.map((v) => v / UNITS_PER_METRE));
  const places = pack.places.map((p) => ({ place: p, x: p.x / UNITS_PER_METRE, z: p.z / UNITS_PER_METRE }));
  const doors: Door[] = [];
  for (const building of pack.buildings) {
    if (building.minH || building.kind === 'shed' || building.kind === 'roof') continue;
    const ring = building.ring.map((v) => v / UNITS_PER_METRE);
    const area = Math.abs(signedArea(ring));
    if (area < MIN_AREA_M2) continue;
    const [cx, cz] = ringCentroid(ring);

    // The nearest street point.
    let best = Infinity;
    let rx = cx;
    let rz = cz + 1;
    for (const p of streets) {
      for (let i = 0; i + 3 < p.length; i += 2) {
        const d = distToSegment(cx, cz, p[i], p[i + 1], p[i + 2], p[i + 3]);
        if (d >= best) continue;
        best = d;
        const dx = p[i + 2] - p[i];
        const dz = p[i + 3] - p[i + 1];
        const t = Math.max(0, Math.min(1, ((cx - p[i]) * dx + (cz - p[i + 1]) * dz) / (dx * dx + dz * dz || 1)));
        rx = p[i] + dx * t;
        rz = p[i + 1] + dz * t;
      }
    }

    // The wall (long enough for a door) that faces that point best.
    const sign = signedArea(ring) > 0 ? 1 : -1;
    let door: { x: number; z: number; nx: number; nz: number; score: number; wall: [number, number, number, number] } | null = null;
    for (let i = 0; i < ring.length; i += 2) {
      const j = (i + 2) % ring.length;
      const ax = ring[i];
      const az = ring[i + 1];
      const bx = ring[j];
      const bz = ring[j + 1];
      const length = Math.hypot(bx - ax, bz - az);
      if (length < 2.6) continue;
      const ux = (bx - ax) / length;
      const uz = (bz - az) / length;
      const nx = uz * sign;
      const nz = -ux * sign;
      const t = Math.max(1.2, Math.min(length - 1.2, (rx - ax) * ux + (rz - az) * uz));
      const px = ax + ux * t;
      const pz = az + uz * t;
      const toX = rx - px;
      const toZ = rz - pz;
      const away = Math.hypot(toX, toZ) || 1;
      const facing = (toX * nx + toZ * nz) / away;
      const score = facing * 10 - away * 0.2;
      if (!door || score > door.score) door = { x: px, z: pz, nx, nz, score, wall: [ax, az, bx, bz] };
    }
    if (!door) continue;
    // Outward check (the formula above assumes a clean outline).
    if (pointInRing(door.x + door.nx * 0.5, door.z + door.nz * 0.5, ring)) {
      door.nx = -door.nx;
      door.nz = -door.nz;
    }

    // Is it a named/known place? Its sign hangs on this building.
    let kind = BY_BUILDING[building.kind] ?? 'home';
    let name: string | undefined;
    let placeKind: PlaceKind | undefined;
    let nearest = 3;
    for (const { place, x, z } of places) {
      if (Math.abs(x - cx) > 80 || Math.abs(z - cz) > 80) continue;
      const d = distToRing(x, z, ring);
      if (d < nearest) {
        nearest = d;
        kind = BY_PLACE[place.kind] ?? kind;
        name = place.real ? place.name : undefined;
        placeKind = place.kind;
      }
    }

    // Size of the inside: the footprint measured along and behind the door wall.
    const ux = -door.nz;
    const uz = door.nx;
    let minU = Infinity;
    let maxU = -Infinity;
    let depth = 0;
    for (let i = 0; i < ring.length; i += 2) {
      const dx = ring[i] - door.x;
      const dz = ring[i + 1] - door.z;
      const u = dx * ux + dz * uz;
      minU = Math.min(minU, u);
      maxU = Math.max(maxU, u);
      depth = Math.max(depth, -(dx * door.nx + dz * door.nz));
    }
    const wide = kind !== 'home' && kind !== 'worship';
    // The building's own ground (its lowest point) and roof.
    let ground = Infinity;
    for (let i = 0; i < ring.length; i += 2) ground = Math.min(ground, heightAt(terrain, ring[i], ring[i + 1]));
    const room = fitRoom(ring, door.x, door.z, door.nx, door.nz, minU, maxU, depth);
    const doorY = heightAt(terrain, door.x, door.z);
    const storey = building.h / Math.max(1, building.floors);
    doors.push({
      id: building.id,
      x: door.x,
      z: door.z,
      y: doorY,
      face: Math.atan2(door.nx, door.nz),
      kind,
      w: maxU - minU,
      d: depth,
      floors: Math.max(1, Math.round((ground + building.h - doorY) / storey)),
      storey,
      ...(name ? { name } : {}),
      ...(placeKind ? { place: placeKind } : {}),
      wide,
      ...room,
      top: ground + building.h,
      wall: door.wall.map((v) => Math.round(v * 100) / 100) as [number, number, number, number],
    });
  }
  return doors;
}

const WOOD = linear('#6a4630');
const FRAME = linear('#d8d0bf');
const GLASS = linear('#2c434d');
const STEEL = linear('#9aa1a7');
const HANDLE = linear('#c9b06a');

/** Draws a door on the facade: a wooden door for homes, a glass shop door for the rest. */
export function appendDoor(mesh: MeshBuilder, door: Door): void {
  const nx = Math.sin(door.face);
  const nz = Math.cos(door.face);
  const ux = nz;
  const uz = -nx;
  const half = door.wide ? 1.2 : 0.55;
  const top = door.wide ? 2.6 : 2.15;
  const y = door.y - 0.05;
  const panel = (out: number, h0: number, h1: number, w: number, color: readonly [number, number, number], shift = 0): void => {
    const x = door.x + nx * out + ux * shift;
    const z = door.z + nz * out + uz * shift;
    const a = mesh.addVertex(x - ux * w, y + h0, z - uz * w, nx, 0, nz, color, 0, 0, 0);
    const b = mesh.addVertex(x + ux * w, y + h0, z + uz * w, nx, 0, nz, color, 0, 0, 0);
    const c = mesh.addVertex(x + ux * w, y + h1, z + uz * w, nx, 0, nz, color, 0, 0, 0);
    const d = mesh.addVertex(x - ux * w, y + h1, z - uz * w, nx, 0, nz, color, 0, 0, 0);
    // Wound to face outward (along n).
    mesh.addTriangle(a, b, c);
    mesh.addTriangle(a, c, d);
  };
  panel(0.04, 0, top + 0.18, half + 0.16, door.wide ? STEEL : FRAME); // frame
  panel(0.06, 0, top, half, door.wide ? GLASS : WOOD); // door
  if (door.wide) panel(0.07, 0, top, 0.03, STEEL); // the line between the two glass leaves
  else panel(0.075, 1.0, 1.1, 0.05, HANDLE, half * 0.7); // handle
  if (AWNING_KINDS.has(door.kind)) appendAwning(mesh, door, nx, nz, ux, uz, y);
}

const AWNING_KINDS = new Set<InteriorKind>(['shop', 'food', 'supermarket']);
const AWNING_COLORS = ['#c0392b', '#1f6f8b', '#2e8b57', '#d98e04', '#7d3c98', '#b03a2e', '#1a5276', '#af601a'].map(linear);

/** A cloth awning sloping out over a shop's front: seen from above and below, with closed ends. */
function appendAwning(mesh: MeshBuilder, door: Door, nx: number, nz: number, ux: number, uz: number, y: number): void {
  const half = Math.min(2.6, Math.max(1.5, door.w * 0.3));
  const reach = 1.25;
  const yWall = y + 2.62;
  const yEdge = y + 2.2;
  const color = AWNING_COLORS[Math.abs(door.id) % AWNING_COLORS.length];
  const dark: [number, number, number] = [Math.round(color[0] * 0.6), Math.round(color[1] * 0.6), Math.round(color[2] * 0.6)];
  const at = (su: number, out: number, height: number): [number, number, number] => [door.x + ux * su * half + nx * (0.05 + out), height, door.z + uz * su * half + nz * (0.05 + out)];
  const corners = [at(-1, 0, yWall), at(1, 0, yWall), at(1, reach, yEdge), at(-1, reach, yEdge)];
  // Slope normal: up and outward.
  const slope = Math.hypot(reach, yWall - yEdge);
  const sx = (nx * (yWall - yEdge)) / slope;
  const sy = reach / slope;
  const sz = (nz * (yWall - yEdge)) / slope;
  const top = corners.map(([px, py, pz]) => mesh.addVertex(px, py, pz, sx, sy, sz, color, 0, 0, 0));
  mesh.addTriangleFacing(top[0], top[1], top[2], true);
  mesh.addTriangleFacing(top[0], top[2], top[3], true);
  const under = corners.map(([px, py, pz]) => mesh.addVertex(px, py - 0.02, pz, -sx, -sy, -sz, dark, 0, 0, 0));
  mesh.addTriangleFacing(under[0], under[1], under[2], false);
  mesh.addTriangleFacing(under[0], under[2], under[3], false);
  // The hanging front edge (valance).
  const v0 = at(-1, reach, yEdge);
  const v1 = at(1, reach, yEdge);
  const a = mesh.addVertex(v0[0], yEdge - 0.22, v0[2], nx, 0, nz, dark, 0, 0, 0);
  const b = mesh.addVertex(v1[0], yEdge - 0.22, v1[2], nx, 0, nz, dark, 0, 0, 0);
  const c = mesh.addVertex(v1[0], yEdge, v1[2], nx, 0, nz, color, 0, 0, 0);
  const d = mesh.addVertex(v0[0], yEdge, v0[2], nx, 0, nz, color, 0, 0, 0);
  mesh.addTriangle(a, b, c);
  mesh.addTriangle(a, c, d);
}
