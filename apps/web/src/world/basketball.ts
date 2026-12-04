import * as THREE from 'three';
import { RocketboxPerson, loadRocketbox, rocketboxReady } from '../player/avatar/rocketbox.ts';
import type { Court } from './pitches.ts';
import { STUDENT_AVATARS, type Uniform, schoolTime, studentHeight } from './students.ts';

const BALL_R = 0.12;
const GRAVITY = 9.81;
const NEAR_M = 85;
/** Players per side (a half-court game at one basket): three, or two on a small court. */
const sideFor = (court: Court): number => (court.a < 8 ? 2 : 3);

type BallState = 'held' | 'gather' | 'shot' | 'pass' | 'loose';

interface Player {
  person: RocketboxPerson | null;
  seed: number;
  team: 0 | 1;
  /** Court position (a along, b across), velocity, where they are heading. */
  a: number;
  b: number;
  va: number;
  vb: number;
  ta: number;
  tb: number;
  retarget: number;
  facing: number;
}

/** A sound the game wants played: what, and where. */
export interface CourtSound {
  kind: 'bounce' | 'rim' | 'swish';
  x: number;
  y: number;
  z: number;
}

let ballTexture: THREE.CanvasTexture | null = null;

/** An orange basketball with its black seams, drawn once. */
function basketballTexture(): THREE.CanvasTexture {
  if (ballTexture) return ballTexture;
  const canvas = document.createElement('canvas');
  canvas.width = 256;
  canvas.height = 128;
  const c = canvas.getContext('2d') as CanvasRenderingContext2D;
  c.fillStyle = '#c8581f';
  c.fillRect(0, 0, 256, 128);
  for (let i = 0; i < 2500; i++) {
    c.fillStyle = `rgba(${Math.random() < 0.5 ? 90 : 230},${Math.random() < 0.5 ? 40 : 120},20,0.12)`;
    c.fillRect(Math.random() * 256, Math.random() * 128, 1.5, 1.5);
  }
  c.strokeStyle = '#1b1310';
  c.lineWidth = 3;
  c.beginPath();
  c.moveTo(0, 64);
  c.lineTo(256, 64);
  for (const x of [64, 192]) {
    c.moveTo(x, 0);
    c.lineTo(x, 128);
  }
  c.stroke();
  for (const x of [0, 128, 256]) {
    c.beginPath();
    c.ellipse(x, 64, 34, 64, 0, 0, Math.PI * 2);
    c.stroke();
  }
  ballTexture = new THREE.CanvasTexture(canvas);
  ballTexture.colorSpace = THREE.SRGBColorSpace;
  return ballTexture;
}

/**
 * Students playing basketball on a court: three against three at one basket (two a side on a
 * small court), in uniform. The one
 * with the ball dribbles (the ball bounces between the hand and the court), drives, passes and
 * shoots (both hands up on the ball, an arc to the rim: in through the net, or off the rim);
 * loose balls bounce and roll until someone runs them down, and whoever gets it attacks. The
 * others find space, and each defender marks one attacker, between them and the basket.
 */
export class BasketballGame {
  readonly group = new THREE.Group();
  readonly sounds: CourtSound[] = [];
  private readonly court: Court;
  private readonly players: Player[] = [];
  private readonly ball: THREE.Mesh;
  private readonly uniform: Uniform;
  /** Which end's basket they play at (+1 or −1 along the court). */
  private readonly end: 1 | -1;
  private state: BallState = 'loose';
  private holder = -1;
  private receiver = -1;
  private offense: 0 | 1 = 0;
  private t = 0;
  private dur = 1;
  private decideIn = 1;
  private dribble = 0;
  private make = false;
  private readonly from = new THREE.Vector3();
  private readonly to = new THREE.Vector3();
  private apex = 1;
  private readonly pos = new THREE.Vector3();
  private readonly vel = new THREE.Vector3();
  private readonly hoop = new THREE.Vector3();
  private readonly handL = new THREE.Vector3();
  private readonly handR = new THREE.Vector3();
  private random: () => number;
  /** Whether they are playing (school time), and whether you are near enough to see. */
  private active = false;

  constructor(court: Court, seed: number, uniform: Uniform) {
    this.court = court;
    this.uniform = uniform;
    this.end = seed % 2 === 0 ? 1 : -1;
    let s = (seed * 9301 + 49297) % 233280 || 7;
    this.random = () => {
      s = (s * 9301 + 49297) % 233280;
      return s / 233280;
    };
    const w = this.world(this.end * court.rimA, 0);
    this.hoop.set(w[0], court.y + 3.05, w[1]);
    const side = sideFor(court);
    for (let i = 0; i < side * 2; i++) {
      const p: Player = { person: null, seed: ((seed * 31 + i * 17) % 97) / 97, team: i < side ? 0 : 1, a: 0, b: 0, va: 0, vb: 0, ta: 0, tb: 0, retarget: 0, facing: 0 };
      [p.a, p.b] = this.spot(i % side, p.team === 1);
      p.ta = p.a;
      p.tb = p.b;
      this.players.push(p);
    }
    this.ball = new THREE.Mesh(new THREE.SphereGeometry(BALL_R, 20, 14), new THREE.MeshStandardMaterial({ map: basketballTexture(), roughness: 0.75 }));
    this.ball.castShadow = true;
    this.group.add(this.ball);
    this.reset();
  }

  /** Court (a, b) → world (x, z). */
  private world(a: number, b: number): [number, number] {
    const c = this.court;
    return [c.cx + c.ux * a - c.uz * b, c.cz + c.uz * a + c.ux * b];
  }

  /** World (x, z) → court (a, b). */
  private local(x: number, z: number): [number, number] {
    const c = this.court;
    const dx = x - c.cx;
    const dz = z - c.cz;
    return [dx * c.ux + dz * c.uz, -dx * c.uz + dz * c.ux];
  }

  /** A spot round the three-point arc (0, 1, 2 = left wing, top, right wing); defenders a step in. */
  private spot(k: number, inside: boolean): [number, number] {
    const angle = (k - 1) * 1.05 + (this.random() - 0.5) * 0.5;
    const r = (inside ? 4.2 : 5.6) + this.random() * 1.2;
    const a = this.end * (this.court.rimA - Math.cos(angle) * r);
    const b = Math.sin(angle) * r;
    return this.clamp(a, b);
  }

  private clamp(a: number, b: number): [number, number] {
    const c = this.court;
    const lo = this.end > 0 ? 0.6 : -c.a + 0.4;
    const hi = this.end > 0 ? c.a - 0.4 : -0.6;
    return [Math.max(lo, Math.min(hi, a)), Math.max(-c.b + 0.4, Math.min(c.b - 0.4, b))];
  }

  private reset(): void {
    this.state = 'held';
    this.offense = 0;
    this.holder = 1;
    this.decideIn = 1.5;
  }

  /**
   * One frame. (px, pz) = you, for who is near; hour = game time; rain 0–1. The players appear
   * only in school time and dry weather, and are drawn only near you.
   */
  update(dt: number, px: number, pz: number, hour: number, rain: number, limit: number): void {
    const time = schoolTime(hour);
    const playing = time === 'arriving' || time === 'leaving' || (time === 'classes' && this.end > 0);
    const near = Math.hypot(px - this.court.cx, pz - this.court.cz) < NEAR_M;
    this.active = playing && rain < 0.3 && near && limit > 0;
    this.group.visible = this.active;
    if (!this.active) return;
    const assets = rocketboxReady();
    if (!assets) {
      void loadRocketbox();
      return;
    }
    for (const p of this.players) {
      if (p.person) continue;
      const avatar = STUDENT_AVATARS[Math.floor(p.seed * 97) % STUDENT_AVATARS.length];
      p.person = new RocketboxPerson(assets, avatar, p.seed, studentHeight(p.seed));
      p.person.setTop(this.uniform.top, this.uniform.stripes ?? null);
      p.person.setBottom(this.uniform.bottom);
      this.group.add(p.person.root);
    }
    dt = Math.min(dt, 0.05);
    this.think(dt);
    this.move(dt);
    this.moveBall(dt);
    this.draw(dt);
  }

  /** Where each player wants to go. */
  private think(dt: number): void {
    const hoopA = this.end * this.court.rimA;
    const attackers = this.players.map((p, i) => ({ p, i })).filter(({ p }) => p.team === this.offense);
    const defenders = this.players.filter((p) => p.team !== this.offense);
    const [ba, bb] = this.local(this.pos.x, this.pos.z);
    attackers.forEach(({ p, i }, k) => {
      p.retarget -= dt;
      if (this.state === 'loose') {
        // Run the ball down (the nearest attacker; the others hang back).
        if (this.chaser(this.offense) === i) [p.ta, p.tb] = [ba, bb];
        return;
      }
      if (i === this.holder && this.state === 'held') {
        if (p.retarget <= 0) {
          // Drive: somewhere 2–6 m from the basket.
          const angle = (this.random() - 0.5) * 2.2;
          const r = 2 + this.random() * 4;
          [p.ta, p.tb] = this.clamp(hoopA - this.end * Math.cos(angle) * r, Math.sin(angle) * r);
          p.retarget = 1.5 + this.random() * 1.5;
        }
        return;
      }
      if (p.retarget <= 0 && i !== this.holder) {
        [p.ta, p.tb] = this.spot(k, false);
        p.retarget = 2.5 + this.random() * 2;
      }
    });
    // Each defender marks one attacker, a step towards the basket from them; one chases loose balls.
    defenders.forEach((d, k) => {
      const i = this.players.indexOf(d);
      if (this.state === 'loose' && this.chaser(d.team) === i) {
        [d.ta, d.tb] = [ba, bb];
        return;
      }
      const man = attackers[k % attackers.length].p;
      const toA = hoopA - man.a;
      const toB = -man.b;
      const l = Math.hypot(toA, toB) || 1;
      const gap = man === this.players[this.holder] ? 1.0 : 1.6;
      [d.ta, d.tb] = this.clamp(man.a + (toA / l) * gap, man.b + (toB / l) * gap);
    });
  }

  /** The player of a team nearest the ball. */
  private chaser(team: 0 | 1): number {
    const [ba, bb] = this.local(this.pos.x, this.pos.z);
    let best = -1;
    let bestD = Infinity;
    this.players.forEach((p, i) => {
      if (p.team !== team) return;
      const d = Math.hypot(p.a - ba, p.b - bb);
      if (d < bestD) {
        bestD = d;
        best = i;
      }
    });
    return best;
  }

  /** Steering towards their targets, keeping out of each other's way. */
  private move(dt: number): void {
    this.players.forEach((p, i) => {
      const stopped = (i === this.holder && this.state === 'gather') || (i === this.receiver && this.state === 'pass');
      const chasing = this.state === 'loose' && (this.chaser(0) === i || this.chaser(1) === i);
      const max = stopped ? 0 : chasing ? 4.6 : i === this.holder ? 3.2 : 3.6;
      let wa = (p.ta - p.a) * 2.2;
      let wb = (p.tb - p.b) * 2.2;
      for (const q of this.players) {
        if (q === p) continue;
        const da = p.a - q.a;
        const db = p.b - q.b;
        const d = Math.hypot(da, db);
        if (d > 0.01 && d < 0.85) {
          wa += (da / d) * (0.85 - d) * 6;
          wb += (db / d) * (0.85 - d) * 6;
        }
      }
      const l = Math.hypot(wa, wb);
      if (l > max) {
        wa = (wa / l) * max;
        wb = (wb / l) * max;
      }
      const ease = Math.min(1, dt * 5);
      p.va += (wa - p.va) * ease;
      p.vb += (wb - p.vb) * ease;
      [p.a, p.b] = this.clamp(p.a + p.va * dt, p.b + p.vb * dt);
    });
  }

  private hands(p: Player): number {
    return (p.person ? studentHeight(p.seed) : 1.5) * 0.62;
  }

  private moveBall(dt: number): void {
    const c = this.court;
    const floor = c.y + BALL_R;
    this.t += dt;
    if (this.state === 'held') {
      const p = this.players[this.holder];
      // Dribbling at the right hand: down to the court and back up, about twice a second.
      const fx = -Math.sin(p.facing);
      const fz = -Math.cos(p.facing);
      const [x, z] = this.world(p.a, p.b);
      const before = this.dribble;
      this.dribble += dt * Math.PI * 2 * 1.8;
      const up = Math.abs(Math.cos(this.dribble / 2));
      this.pos.set(x + fx * 0.32 - fz * 0.3, floor + up * (this.hands(p) - 0.1 - BALL_R), z + fz * 0.32 + fx * 0.3);
      // The bounce is at the bottom (half way round each cycle).
      if (Math.floor((this.dribble + Math.PI) / (Math.PI * 2)) !== Math.floor((before + Math.PI) / (Math.PI * 2))) this.sounds.push({ kind: 'bounce', x: this.pos.x, y: this.pos.y, z: this.pos.z });
      this.decideIn -= dt;
      if (this.decideIn <= 0) {
        this.decideIn = 0.9 + this.random() * 1.0;
        const toHoop = Math.hypot(p.a - this.end * c.rimA, p.b);
        const roll = this.random();
        if (toHoop < 6.8 && roll < 0.42) {
          this.state = 'gather';
          this.t = 0;
          this.dur = 0.42;
        } else if (roll < 0.75) {
          const mates = this.players.map((_, i) => i).filter((i) => i !== this.holder && this.players[i].team === this.offense);
          this.receiver = mates[Math.floor(this.random() * mates.length)];
          this.from.copy(this.pos).setY(c.y + this.hands(p) + 0.25);
          this.state = 'pass';
          this.t = 0;
          const q = this.players[this.receiver];
          const [qx, qz] = this.world(q.a, q.b);
          this.dur = 0.3 + Math.hypot(qx - x, qz - z) / 11;
          this.apex = 0.25 + Math.hypot(qx - x, qz - z) * 0.04;
        }
      }
    } else if (this.state === 'gather') {
      // Ball up in both hands, over the head.
      const p = this.players[this.holder];
      const [x, z] = this.world(p.a, p.b);
      const k = Math.min(1, this.t / this.dur);
      const fx = -Math.sin(p.facing);
      const fz = -Math.cos(p.facing);
      const top = c.y + studentHeight(p.seed) + 0.18;
      this.pos.set(x + fx * (0.3 - 0.12 * k), c.y + this.hands(p) + (top - c.y - this.hands(p)) * k, z + fz * (0.3 - 0.12 * k));
      if (this.t >= this.dur) {
        const d = Math.hypot(this.hoop.x - this.pos.x, this.hoop.z - this.pos.z);
        this.make = this.random() < Math.max(0.3, 0.72 - d * 0.06);
        this.from.copy(this.pos);
        this.to.copy(this.hoop);
        if (!this.make) {
          // Off the front or the side of the rim.
          const ang = this.random() * Math.PI * 2;
          this.to.x += Math.cos(ang) * 0.24;
          this.to.z += Math.sin(ang) * 0.24;
        }
        this.state = 'shot';
        this.t = 0;
        this.dur = 0.85 + d * 0.045;
        this.apex = 1.3 + d * 0.13;
        this.holder = -1;
      }
    } else if (this.state === 'shot' || this.state === 'pass') {
      const k = Math.min(1, this.t / this.dur);
      const target = this.state === 'pass' ? this.receiverHands() : this.to;
      this.pos.lerpVectors(this.from, target, k);
      this.pos.y += this.apex * 4 * k * (1 - k);
      if (k >= 1) {
        if (this.state === 'pass') {
          this.holder = this.receiver;
          this.receiver = -1;
          this.state = 'held';
          this.decideIn = 0.6 + this.random() * 0.8;
          this.players[this.holder].retarget = 0;
        } else if (this.make) {
          // Through the net: straight down, a little spin out.
          this.sounds.push({ kind: 'swish', x: this.pos.x, y: this.pos.y, z: this.pos.z });
          this.pos.y -= 0.2;
          this.vel.set((this.random() - 0.5) * 0.6, -1.5, (this.random() - 0.5) * 0.6);
          this.state = 'loose';
          this.offense = this.offense === 0 ? 1 : 0; // the other side's ball
        } else {
          this.sounds.push({ kind: 'rim', x: this.pos.x, y: this.pos.y, z: this.pos.z });
          // Off the rim, away from the basket.
          const awayA = -this.end * (1 + this.random());
          const awayB = (this.random() - 0.5) * 3;
          const l = Math.hypot(awayA, awayB);
          const s = 2.2 + this.random() * 2;
          this.vel.set(((c.ux * awayA - c.uz * awayB) / l) * s, 2.2 + this.random() * 1.5, ((c.uz * awayA + c.ux * awayB) / l) * s);
          this.state = 'loose';
        }
      }
    } else if (this.state === 'loose') {
      this.vel.y -= GRAVITY * dt;
      this.pos.addScaledVector(this.vel, dt);
      if (this.pos.y < floor) {
        this.pos.y = floor;
        if (this.vel.y < -0.8) this.sounds.push({ kind: 'bounce', x: this.pos.x, y: this.pos.y, z: this.pos.z });
        this.vel.y = Math.abs(this.vel.y) > 0.6 ? -this.vel.y * 0.66 : 0;
        this.vel.x *= 0.88;
        this.vel.z *= 0.88;
      }
      if (this.pos.y <= floor + 0.001) {
        this.vel.x *= 1 - Math.min(1, dt * 0.8);
        this.vel.z *= 1 - Math.min(1, dt * 0.8);
      }
      // The fence and the half-court line keep it in play.
      const [ba, bb] = this.local(this.pos.x, this.pos.z);
      const [ca, cb] = this.clamp(ba, bb);
      if (ca !== ba || cb !== bb) {
        const [x, z] = this.world(ca, cb);
        this.pos.x = x;
        this.pos.z = z;
        this.vel.x *= -0.5;
        this.vel.z *= -0.5;
      }
      // Picked up by whoever gets to it first (below head height).
      if (this.pos.y < c.y + 1.6) {
        this.players.forEach((p, i) => {
          if (this.state !== 'loose') return;
          const [px, pz] = this.world(p.a, p.b);
          if (Math.hypot(px - this.pos.x, pz - this.pos.z) < 0.55) {
            this.holder = i;
            this.offense = p.team;
            this.state = 'held';
            this.decideIn = 0.8 + this.random();
            p.retarget = 0;
          }
        });
      }
    }
  }

  private receiverHands(): THREE.Vector3 {
    const q = this.players[this.receiver];
    const [x, z] = this.world(q.a, q.b);
    return this.to.set(x, this.court.y + this.hands(q) + 0.25, z);
  }

  private draw(dt: number): void {
    const c = this.court;
    this.ball.position.copy(this.pos);
    this.ball.rotation.x += dt * (this.state === 'shot' ? -9 : 4);
    this.players.forEach((p, i) => {
      const person = p.person;
      if (!person) return;
      const [x, z] = this.world(p.a, p.b);
      const speed = Math.hypot(p.va, p.vb);
      // Face where they run; standing, face the ball (the shooter faces the basket).
      let fx: number;
      let fz: number;
      if (i === this.holder && this.state === 'gather') {
        fx = this.hoop.x - x;
        fz = this.hoop.z - z;
      } else if (speed > 0.6) {
        fx = c.ux * p.va - c.uz * p.vb;
        fz = c.uz * p.va + c.ux * p.vb;
      } else {
        fx = this.pos.x - x;
        fz = this.pos.z - z;
      }
      const want = Math.atan2(-fx, -fz);
      p.facing += Math.atan2(Math.sin(want - p.facing), Math.cos(want - p.facing)) * Math.min(1, dt * 8);
      person.root.position.set(x, c.y, z);
      person.root.rotation.set(0, p.facing, 0);
      // Hands: the dribbling hand on the ball; both on it to shoot; up to catch a pass.
      if (i === this.holder && this.state === 'held') {
        person.setHands(null, this.handR.copy(this.pos).setY(Math.max(this.pos.y + BALL_R, c.y + this.hands(p) - 0.15)));
      } else if (i === this.holder && this.state === 'gather') {
        const sx = Math.cos(p.facing) * 0.13;
        const sz = -Math.sin(p.facing) * 0.13;
        person.setHands(this.handL.set(this.pos.x - sx, this.pos.y, this.pos.z - sz), this.handR.set(this.pos.x + sx, this.pos.y, this.pos.z + sz));
      } else if (i === this.receiver && this.state === 'pass') {
        const at = this.receiverHands();
        const sx = Math.cos(p.facing) * 0.15;
        const sz = -Math.sin(p.facing) * 0.15;
        person.setHands(this.handL.set(at.x - sx, at.y, at.z - sz), this.handR.set(at.x + sx, at.y, at.z + sz));
      } else person.setHands(null, null);
      person.update(dt, speed);
    });
  }

  dispose(): void {
    for (const p of this.players) p.person?.dispose();
    this.ball.geometry.dispose();
    (this.ball.material as THREE.Material).dispose();
    this.group.removeFromParent();
  }
}
