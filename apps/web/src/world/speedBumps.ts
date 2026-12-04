import * as THREE from 'three';
import { BUMP_STRIDE } from '@nukkad/worldgen';

/** A speed-breaker's hump: this high, this long front to back (metres). */
const HEIGHT_M = 0.11;
const DEPTH_M = 3.2;
/** The last bit at each side of the road slopes down to the kerb. */
const TAPER_M = 0.35;
const CELL_M = 24;

/** Yellow and black stripes across the road, worn where tyres run, dusty and cracked. */
function stripeTexture(): THREE.CanvasTexture {
  const canvas = document.createElement('canvas');
  canvas.width = 256;
  canvas.height = 128;
  const c = canvas.getContext('2d') as CanvasRenderingContext2D;
  // One repeat across the road = 1.8 m: a yellow stripe and a black one.
  c.fillStyle = '#efc12a';
  c.fillRect(0, 0, 128, 128);
  c.fillStyle = '#1a1918';
  c.fillRect(128, 0, 128, 128);
  let seed = 3;
  const random = (): number => {
    seed = (seed * 16807) % 2147483647;
    return seed / 2147483647;
  };
  // Worn and dusty: asphalt grey showing through in speckles and streaks along the travel.
  for (let i = 0; i < 320; i++) {
    const x = random() * 256;
    const y = random() * 128;
    c.fillStyle = `rgba(${92 + random() * 30},${90 + random() * 28},${86 + random() * 26},${0.12 + random() * 0.3})`;
    c.fillRect(x, y, 1 + random() * 2, 2 + random() * 10);
  }
  const texture = new THREE.CanvasTexture(canvas);
  texture.colorSpace = THREE.SRGBColorSpace;
  texture.wrapS = THREE.RepeatWrapping;
  texture.wrapT = THREE.RepeatWrapping;
  texture.anisotropy = 8;
  return texture;
}

/**
 * Speed-breakers: real humps across the smaller roads (yellow and black, worn), which you feel —
 * the car rocks over them on its springs and loses speed, harder the faster you hit them — and
 * which traffic slows down for. One draw call.
 */
export class SpeedBumps {
  readonly mesh: THREE.Mesh | null = null;
  private readonly data: Float32Array;
  private readonly grid = new Map<string, number[]>();

  constructor(data: Float32Array) {
    this.data = data;
    const count = data.length / BUMP_STRIDE;
    if (count === 0) return;
    const pos: number[] = [];
    const nor: number[] = [];
    const uv: number[] = [];
    const index: number[] = [];
    const ALONG = 12;
    for (let b = 0; b < count; b++) {
      const o = b * BUMP_STRIDE;
      const [x, y, z, angle, half] = [data[o], data[o + 1], data[o + 2], data[o + 3], data[o + 4]];
      const key = `${Math.floor(x / CELL_M)},${Math.floor(z / CELL_M)}`;
      const list = this.grid.get(key) ?? [];
      list.push(b);
      this.grid.set(key, list);
      // u along the road (−D/2 … D/2), v across (−half … half).
      const fx = Math.sin(angle);
      const fz = Math.cos(angle);
      const across = [-half, -half + TAPER_M, half - TAPER_M, half];
      const start = pos.length / 3;
      for (let i = 0; i <= ALONG; i++) {
        const u = -DEPTH_M / 2 + (DEPTH_M * i) / ALONG;
        for (const v of across) {
          const h = profile(u) * taper(v, half);
          pos.push(x + fx * u - fz * v, y + h + 0.012, z + fz * u + fx * v);
          // Normal: the slope along u (derivative of the profile), tilted towards the travel.
          const slope = slopeOf(u) * taper(v, half);
          const n = new THREE.Vector3(-fx * slope, 1, -fz * slope).normalize();
          nor.push(n.x, n.y, n.z);
          uv.push(v / 1.8, u / 1.8);
        }
      }
      for (let i = 0; i < ALONG; i++) {
        for (let k = 0; k < across.length - 1; k++) {
          const a = start + i * across.length + k;
          const c = a + across.length;
          index.push(a, c, a + 1, a + 1, c, c + 1);
        }
      }
    }
    const geometry = new THREE.BufferGeometry();
    geometry.setAttribute('position', new THREE.Float32BufferAttribute(pos, 3));
    geometry.setAttribute('normal', new THREE.Float32BufferAttribute(nor, 3));
    geometry.setAttribute('uv', new THREE.Float32BufferAttribute(uv, 2));
    geometry.setIndex(index);
    geometry.computeBoundingSphere();
    const material = new THREE.MeshLambertMaterial({ map: stripeTexture(), side: THREE.DoubleSide, polygonOffset: true, polygonOffsetFactor: -2, polygonOffsetUnits: -2 });
    const mesh = new THREE.Mesh(geometry, material);
    mesh.receiveShadow = true;
    this.mesh = mesh;
  }

  /** How high the hump is above the road at (x, z), metres (0 = no bump there). */
  heightAt(x: number, z: number): number {
    const list = this.grid.get(`${Math.floor(x / CELL_M)},${Math.floor(z / CELL_M)}`);
    let best = 0;
    for (const b of this.near(x, z, list)) {
      const o = b * BUMP_STRIDE;
      const fx = Math.sin(this.data[o + 3]);
      const fz = Math.cos(this.data[o + 3]);
      const dx = x - this.data[o];
      const dz = z - this.data[o + 2];
      const u = dx * fx + dz * fz;
      const v = -dx * fz + dz * fx;
      const half = this.data[o + 4];
      if (Math.abs(u) >= DEPTH_M / 2 || Math.abs(v) >= half) continue;
      best = Math.max(best, profile(u) * taper(v, half));
    }
    return best;
  }

  /**
   * Is there a bump just ahead of (or under) someone at (x, z) going along `heading` (the
   * game's heading: forward = (−sin, −cos))? For drivers slowing down.
   */
  ahead(x: number, z: number, heading: number, reach = 14): boolean {
    const ax = -Math.sin(heading);
    const az = -Math.cos(heading);
    for (const b of this.near(x, z, null, reach)) {
      const o = b * BUMP_STRIDE;
      const dx = this.data[o] - x;
      const dz = this.data[o + 2] - z;
      const along = dx * ax + dz * az;
      const side = Math.abs(-dx * az + dz * ax);
      if (along > -DEPTH_M && along < reach && side < this.data[o + 4] + 1) return true;
    }
    return false;
  }

  /** Bumps in the cells around (x, z). */
  private near(x: number, z: number, list: number[] | undefined | null, reach = 0): number[] {
    if (reach <= 0 && list) return list;
    const out: number[] = [];
    const r = Math.max(1, Math.ceil(reach / CELL_M));
    const cx = Math.floor(x / CELL_M);
    const cz = Math.floor(z / CELL_M);
    for (let i = -r; i <= r; i++) for (let k = -r; k <= r; k++) out.push(...(this.grid.get(`${cx + i},${cz + k}`) ?? []));
    return out;
  }

  dispose(): void {
    if (!this.mesh) return;
    this.mesh.geometry.dispose();
    const material = this.mesh.material as THREE.MeshLambertMaterial;
    material.map?.dispose();
    material.dispose();
    this.mesh.removeFromParent();
  }
}

/** The hump's height along the road: a smooth rise and fall (cos²). */
function profile(u: number): number {
  const t = u / (DEPTH_M / 2);
  if (Math.abs(t) >= 1) return 0;
  const c = Math.cos((t * Math.PI) / 2);
  return HEIGHT_M * c * c;
}

function slopeOf(u: number): number {
  const t = u / (DEPTH_M / 2);
  if (Math.abs(t) >= 1) return 0;
  // d/du [H cos²(πt/2)] = −H (π/2) sin(πt) / (D/2)
  return (-HEIGHT_M * (Math.PI / 2) * Math.sin(Math.PI * t)) / (DEPTH_M / 2);
}

/** Full height across the road, sloping down over the last bit to each side. */
function taper(v: number, half: number): number {
  return Math.max(0, Math.min(1, (half - Math.abs(v)) / TAPER_M));
}
