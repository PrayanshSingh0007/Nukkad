import * as THREE from 'three';
import { ROCKETBOX_AVATARS, RocketboxPerson, loadRocketbox, rocketboxReady } from '../player/avatar/rocketbox.ts';

/** A school uniform: the shirt and the trousers or skirt (web colours), and the shirt's stripes. */
export interface Uniform {
  top: string;
  bottom: string;
  stripes?: readonly [string, string];
}

/** The everyday Bengaluru school uniform, for schools whose own is not known: a white shirt and navy trousers or skirt. */
export const SCHOOL_UNIFORM: Uniform = { top: '#eeede6', bottom: '#1d2740' };

/** GEAR's own, as the owner described it: a khaki shirt with blue and black vertical stripes, khaki trousers. */
export const GEAR_UNIFORM: Uniform = { top: '#c2ad84', bottom: '#a8926a', stripes: ['#25407e', '#141414'] };

/** The uniform for a school by its name (GEAR's own; the everyday one elsewhere). */
export function uniformFor(name: string | undefined): Uniform {
  return /gear innovative/i.test(name ?? '') ? GEAR_UNIFORM : SCHOOL_UNIFORM;
}

/**
 * Which people models play students: those whose top has sleeves (Female_Adult_13's is a
 * sleeveless top, which a school shirt is not).
 */
export const STUDENT_AVATARS: readonly number[] = ROCKETBOX_AVATARS.map((_, i) => i).filter((i) => ROCKETBOX_AVATARS[i].file !== 'Female_Adult_13');

/** A student's height, metres (middle and high school), seeded 0–1. */
export function studentHeight(seed: number): number {
  return 1.4 + ((seed * 17.31) % 1) * 0.26;
}

/** Is school on at this hour (classes), or are students arriving or going home? */
export function schoolTime(hour: number): 'closed' | 'arriving' | 'classes' | 'leaving' {
  if (hour >= 7.3 && hour < 8.25) return 'arriving';
  if (hour >= 8.25 && hour < 15.25) return 'classes';
  if (hour >= 15.25 && hour < 17.5) return 'leaving';
  return 'closed';
}

/** Where a student stands, sits or talks outside (world); `facing` is the avatar's angle. */
export interface StudentSpot {
  x: number;
  y: number;
  z: number;
  facing: number;
  pose: 'stand' | 'talk' | 'sit';
  seed: number;
}

/** A path walked back and forth (world x, y, z per point). */
export interface StudentWalk {
  points: number[];
  seed: number;
}

const NEAR_M = 70;
const LOOK_M = 4.5;

interface Walker {
  walk: StudentWalk;
  /** Distance along the path, and which way (1 out, −1 back). */
  along: number;
  dir: 1 | -1;
  speed: number;
  length: number;
}

/**
 * Students outside a school: groups chatting on the forecourt, some on the benches, and some
 * walking between the gate and the doors — in uniform, sized as teenagers. Most are there as
 * school starts and ends, a few in class time (a free period), none at night. The nearest few
 * (the quality's limit) are drawn; anyone close turns to look at you.
 */
export class Students {
  readonly group = new THREE.Group();
  private readonly spots: StudentSpot[];
  private readonly walkers: Walker[];
  private readonly uniform: Uniform;
  private readonly pool: { person: RocketboxPerson; at: number; kid: number }[] = [];
  private limit = 0;
  private searchIn = 0;
  private readonly look = new THREE.Vector3();

  constructor(spots: StudentSpot[], walks: StudentWalk[], uniform: Uniform = SCHOOL_UNIFORM) {
    this.spots = spots;
    this.uniform = uniform;
    this.walkers = walks.map((walk) => {
      let length = 0;
      for (let i = 3; i < walk.points.length; i += 3) length += Math.hypot(walk.points[i] - walk.points[i - 3], walk.points[i + 2] - walk.points[i - 1]);
      return { walk, along: ((walk.seed * 7.7) % 1) * length, dir: walk.seed < 0.5 ? 1 : -1, speed: 1.05 + ((walk.seed * 3.3) % 1) * 0.35, length };
    });
  }

  setLimit(limit: number): void {
    this.limit = limit;
    if (limit > 0 && this.spots.length + this.walkers.length > 0) void loadRocketbox();
  }

  /** Index into spots, then walkers. */
  private where(i: number): { x: number; y: number; z: number; facing: number } {
    if (i < this.spots.length) return this.spots[i];
    const w = this.walkers[i - this.spots.length];
    const p = w.walk.points;
    let left = w.along;
    for (let k = 3; k < p.length; k += 3) {
      const dx = p[k] - p[k - 3];
      const dz = p[k + 2] - p[k - 1];
      const seg = Math.hypot(dx, dz);
      if (left <= seg || k === p.length - 3) {
        const t = seg > 0 ? Math.min(1, left / seg) : 0;
        const fx = dx * w.dir;
        const fz = dz * w.dir;
        return { x: p[k - 3] + dx * t, y: p[k - 2] + (p[k + 1] - p[k - 2]) * t, z: p[k - 1] + dz * t, facing: Math.atan2(-fx, -fz) };
      }
      left -= seg;
    }
    return { x: p[0], y: p[1], z: p[2], facing: 0 };
  }

  /** Who is there at this hour (0–1 seed against the share present). */
  private present(seed: number, walking: boolean, hour: number): boolean {
    const time = schoolTime(hour);
    if (time === 'closed') return false;
    const share = time === 'classes' ? (walking ? 0.25 : 0.3) : 1;
    return (seed * 9.73) % 1 < share;
  }

  /** (x, y, z) = you; hour = the game's time of day. */
  update(dt: number, x: number, y: number, z: number, hour: number): void {
    const assets = this.limit > 0 ? rocketboxReady() : null;
    if (!assets) {
      for (const slot of this.pool) slot.person.root.visible = false;
      return;
    }
    for (const w of this.walkers) {
      w.along += w.dir * w.speed * dt;
      if (w.along > w.length) {
        w.along = w.length;
        w.dir = -1;
      } else if (w.along < 0) {
        w.along = 0;
        w.dir = 1;
      }
    }
    this.searchIn -= dt;
    if (this.searchIn <= 0) {
      this.searchIn = 0.5;
      const count = this.spots.length + this.walkers.length;
      const wanted: number[] = [];
      for (let i = 0; i < count; i++) {
        const walking = i >= this.spots.length;
        const seed = walking ? this.walkers[i - this.spots.length].walk.seed : this.spots[i].seed;
        if (!this.present(seed, walking, hour)) continue;
        const p = this.where(i);
        if (Math.hypot(p.x - x, p.z - z) < NEAR_M && Math.abs(p.y - y) < 12) wanted.push(i);
      }
      wanted.sort((a, b) => {
        const pa = this.where(a);
        const pb = this.where(b);
        return Math.hypot(pa.x - x, pa.z - z) - Math.hypot(pb.x - x, pb.z - z);
      });
      wanted.length = Math.min(wanted.length, this.limit);
      for (const slot of this.pool) {
        if (slot.at >= 0 && !wanted.includes(slot.at)) {
          slot.at = -1;
          slot.person.root.visible = false;
        }
      }
      for (const i of wanted) {
        if (this.pool.some((slot) => slot.at === i)) continue;
        const seed = i < this.spots.length ? this.spots[i].seed : this.walkers[i - this.spots.length].walk.seed;
        const avatar = STUDENT_AVATARS[(i * 3 + Math.floor(seed * 8)) % STUDENT_AVATARS.length];
        const kid = Math.round(studentHeight(seed) * 100);
        let slot = this.pool.find((s) => s.at < 0 && s.person.avatar === avatar && s.kid === kid) ?? null;
        if (!slot) {
          const person = new RocketboxPerson(assets, avatar, seed, kid / 100);
          person.setTop(this.uniform.top, this.uniform.stripes ?? null);
          person.setBottom(this.uniform.bottom);
          this.group.add(person.root);
          const free = this.pool.find((s) => s.at < 0);
          if (free) {
            free.person.dispose();
            free.person.root.removeFromParent();
            free.person = person;
            free.kid = kid;
            slot = free;
          } else {
            slot = { person, at: -1, kid };
            this.pool.push(slot);
          }
        }
        slot.at = i;
        slot.person.setUmbrella(null);
        slot.person.root.visible = true;
      }
    }
    for (const slot of this.pool) {
      if (slot.at < 0) continue;
      const p = this.where(slot.at);
      slot.person.root.position.set(p.x, p.y, p.z);
      slot.person.root.rotation.set(0, p.facing, 0);
      const walking = slot.at >= this.spots.length;
      const near = Math.hypot(p.x - x, p.z - z) < LOOK_M && Math.abs(p.y - y) < 1.5;
      slot.person.lookAt(near ? this.look.set(x, y + 1.55, z) : null);
      if (walking) slot.person.update(dt, this.walkers[slot.at - this.spots.length].speed, 0);
      else {
        const spot = this.spots[slot.at];
        slot.person.update(dt, 0, spot.pose === 'sit' ? 3 : spot.pose === 'talk' ? 4 : 0);
      }
    }
  }

  dispose(): void {
    for (const slot of this.pool) slot.person.dispose();
    this.group.removeFromParent();
  }
}
