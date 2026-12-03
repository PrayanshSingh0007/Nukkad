import * as THREE from 'three';
import { OUTFIT_COLORS } from '@nukkad/shared';
import { ROCKETBOX_AVATARS, RocketboxPerson, loadRocketbox, rocketboxReady } from '../player/avatar/rocketbox.ts';
import { STUDENT_AVATARS, type Uniform, schoolTime, studentHeight } from './students.ts';

/** A place someone may be inside a building (world): sitting on a seat or standing at work. */
export interface InsideSpot {
  x: number;
  y: number;
  z: number;
  /** Which way they face (the avatar's facing angle). */
  facing: number;
  pose: 'sit' | 'stand';
  /** 0–1, fixed per spot: who is there, whether anyone is, what they wear. */
  seed: number;
}

const NEAR_M = 16;
const LOOK_M = 4.5;

/**
 * People inside the building you are in or at: shopkeepers behind their counters, the barber at
 * the chair, the receptionist, people on sofas and benches, at office desks, in pews, at the
 * darshini's standing tables. Realistic (Rocketbox) people, the nearest few on your floor; most
 * work places are staffed, about a third of the seats taken. Anyone close turns to look at you.
 * In a school the seats are students in uniform (nearly all taken in class time, empty after
 * school) and the teachers stand at the front.
 */
export class InsidePeople {
  readonly group = new THREE.Group();
  private readonly pool: { person: RocketboxPerson; at: number; kid: number }[] = [];
  /** The uniform when the building is a school (its seats are students), else null. */
  private school: Uniform | null = null;
  /** The game's time of day (schools fill and empty with it). */
  hour = 12;
  private spots: InsideSpot[] = [];
  private limit = 0;
  private searchIn = 0;
  private readonly look = new THREE.Vector3();

  setLimit(limit: number): void {
    this.limit = limit;
    if (limit > 0) void loadRocketbox();
  }

  /** The building's spots (empty when none is open); `school` = its uniform when it is a school. */
  setSpots(spots: InsideSpot[], school: Uniform | null = null): void {
    this.spots = spots;
    this.school = school;
    for (const slot of this.pool) {
      slot.at = -1;
      slot.person.root.visible = false;
    }
    this.searchIn = 0;
  }

  /** (x, y, z) = you. */
  update(dt: number, x: number, y: number, z: number): void {
    const assets = this.limit > 0 && this.spots.length > 0 ? rocketboxReady() : null;
    if (!assets) {
      for (const slot of this.pool) slot.person.root.visible = false;
      return;
    }
    this.searchIn -= dt;
    if (this.searchIn <= 0) {
      this.searchIn = 0.5;
      const wanted = this.spots
        .map((s, i) => ({ i, d: Math.hypot(s.x - x, s.z - z), s }))
        .filter(({ s, d }) => d < NEAR_M && Math.abs(s.y - y) < 2.2 && (s.seed * 9.73) % 1 < this.share(s.pose))
        // In a school the teachers come first (a class of students needs its teacher).
        .sort((a, b) => a.d - b.d + (this.school ? (a.s.pose === 'stand' ? -12 : 0) - (b.s.pose === 'stand' ? -12 : 0) : 0))
        .slice(0, this.limit)
        .map((n) => n.i);
      for (const slot of this.pool) {
        if (slot.at >= 0 && !wanted.includes(slot.at)) {
          slot.at = -1;
          slot.person.root.visible = false;
        }
      }
      for (const i of wanted) {
        if (this.pool.some((slot) => slot.at === i)) continue;
        const spot = this.spots[i];
        const student = this.school !== null && spot.pose === 'sit';
        const pick = i * 5 + Math.floor(spot.seed * 8);
        const avatar = student ? STUDENT_AVATARS[pick % STUDENT_AVATARS.length] : pick % ROCKETBOX_AVATARS.length;
        const kid = student ? Math.round(studentHeight(spot.seed) * 100) : 0;
        let slot = this.pool.find((s) => s.at < 0 && s.person.avatar === avatar && s.kid === kid) ?? null;
        if (!slot) {
          const person = new RocketboxPerson(assets, avatar, spot.seed, kid ? kid / 100 : undefined);
          this.group.add(person.root);
          const free = this.pool.find((s) => s.at < 0);
          if (free) {
            free.person.dispose();
            free.person = person;
            free.kid = kid;
            slot = free;
          } else {
            slot = { person, at: -1, kid };
            this.pool.push(slot);
          }
        }
        slot.at = i;
        if (student && this.school) {
          slot.person.setTop(this.school.top, this.school.stripes ?? null);
          slot.person.setBottom(this.school.bottom);
        } else {
          const dye = (spot.seed * 7.13) % 1;
          slot.person.setTop(null);
          slot.person.setTint(dye < 0.34 ? 0 : 1 + Math.floor(((dye - 0.34) / 0.66) * OUTFIT_COLORS.length));
          slot.person.setBottom(null);
        }
        slot.person.setUmbrella(null);
        slot.person.root.position.set(spot.x, spot.y, spot.z);
        slot.person.root.rotation.set(0, spot.facing, 0);
        slot.person.root.visible = true;
      }
    }
    for (const slot of this.pool) {
      if (slot.at < 0) continue;
      const spot = this.spots[slot.at];
      // Someone close turns to look at you (the head turns, within reach).
      const near = Math.hypot(spot.x - x, spot.z - z) < LOOK_M && Math.abs(spot.y - y) < 1.5;
      slot.person.lookAt(near ? this.look.set(x, y + 1.55, z) : null);
      // Seated ones sit; some standing customers chat; workers stand ready.
      const chatting = spot.pose === 'stand' && (spot.seed * 13.7) % 1 < 0.3;
      slot.person.update(dt, 0, spot.pose === 'sit' ? 3 : chatting ? 4 : 0);
    }
  }

  /** How many of these spots are taken: in a school by the hour, elsewhere a third of the seats. */
  private share(pose: InsideSpot['pose']): number {
    if (!this.school) return pose === 'stand' ? 0.85 : 0.35;
    const time = schoolTime(this.hour);
    if (pose === 'sit') return time === 'classes' ? 0.9 : time === 'closed' ? 0 : 0.25;
    return time === 'closed' ? 0.15 : 0.9;
  }

  dispose(): void {
    for (const slot of this.pool) slot.person.dispose();
    this.group.removeFromParent();
  }
}
