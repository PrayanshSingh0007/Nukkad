import * as THREE from 'three';
import { heightAt } from '@nukkad/worldgen';
import type { TerrainGrid } from '@nukkad/worldgen';
import { patchNoise } from './grassView.ts';

const SPACING = 1.1;
const REFILL_M = 5;
const RADIUS = 28;

/** Rubble: broken brick and concrete, stones (sRGB). */
const RUBBLE = [new THREE.Color().setRGB(0.66, 0.34, 0.22, THREE.SRGBColorSpace), new THREE.Color().setRGB(0.7, 0.68, 0.63, THREE.SRGBColorSpace), new THREE.Color().setRGB(0.56, 0.53, 0.48, THREE.SRGBColorSpace)];
/** Litter: faded plastic bags and wrappers, paper (sRGB). */
const LITTER = [
  new THREE.Color().setRGB(0.76, 0.75, 0.71, THREE.SRGBColorSpace),
  new THREE.Color().setRGB(0.3, 0.42, 0.62, THREE.SRGBColorSpace),
  new THREE.Color().setRGB(0.7, 0.34, 0.42, THREE.SRGBColorSpace),
  new THREE.Color().setRGB(0.22, 0.22, 0.22, THREE.SRGBColorSpace),
  new THREE.Color().setRGB(0.78, 0.7, 0.42, THREE.SRGBColorSpace),
];

/**
 * What lies about on an empty plot in the city: bits of brick and broken concrete, stones, and
 * scraps of plastic and paper, in clumps (most of the ground stays clear). Only on open earth
 * (the same mask the weeds use: never on roads, footpaths, in buildings or on paving) and
 * within about 28 m of you. Two instanced draw calls (rubble, scraps); refilled as you walk.
 */
export class LitterView {
  readonly group = new THREE.Group();
  private readonly rubble: THREE.InstancedMesh;
  private readonly scraps: THREE.InstancedMesh;
  private readonly terrain: TerrainGrid;
  private readonly open: Uint8Array;
  private readonly size: number;
  private readonly half: number;
  private readonly paved: (x: number, z: number) => boolean;
  private at: [number, number] | null = null;

  constructor(terrain: TerrainGrid, groundMap: { size: number; open: Uint8Array }, half: number, paved: (x: number, z: number) => boolean) {
    this.terrain = terrain;
    this.open = groundMap.open;
    this.size = groundMap.size;
    this.half = half;
    this.paved = paved;
    const capacity = Math.ceil((Math.PI * (RADIUS + REFILL_M) ** 2) / (SPACING * SPACING) / 3);
    // A lump (broken brick, a stone): a squashed, low-poly rock.
    const lump = new THREE.IcosahedronGeometry(0.5, 0).scale(1, 0.55, 0.8).translate(0, 0.18, 0);
    // A scrap of plastic or paper: a crumpled, almost flat sheet.
    const sheet = new THREE.PlaneGeometry(1, 1, 2, 2).rotateX(-Math.PI / 2);
    const pos = sheet.getAttribute('position') as THREE.BufferAttribute;
    for (let i = 0; i < pos.count; i++) pos.setY(i, 0.006 + ((i * 7919) % 5) * 0.006);
    sheet.computeVertexNormals();
    const material = new THREE.MeshLambertMaterial({ color: 0xffffff });
    const sheetMaterial = new THREE.MeshLambertMaterial({ color: 0xffffff, side: THREE.DoubleSide });
    this.rubble = new THREE.InstancedMesh(lump, material, capacity);
    this.scraps = new THREE.InstancedMesh(sheet, sheetMaterial, capacity);
    for (const mesh of [this.rubble, this.scraps]) {
      mesh.count = 0;
      mesh.frustumCulled = false;
      mesh.receiveShadow = true;
      mesh.setColorAt(0, new THREE.Color(1, 1, 1));
      this.group.add(mesh);
    }
  }

  update(x: number, z: number): void {
    if (this.at && Math.hypot(this.at[0] - x, this.at[1] - z) < REFILL_M) return;
    this.at = [x, z];
    const matrix = new THREE.Matrix4();
    const position = new THREE.Vector3();
    const rotation = new THREE.Quaternion();
    const euler = new THREE.Euler();
    const scale = new THREE.Vector3();
    const reach = RADIUS + REFILL_M;
    let rubble = 0;
    let scraps = 0;
    const x0 = Math.floor((x - reach) / SPACING);
    const x1 = Math.ceil((x + reach) / SPACING);
    const z0 = Math.floor((z - reach) / SPACING);
    const z1 = Math.ceil((z + reach) / SPACING);
    for (let gx = x0; gx <= x1; gx++) {
      for (let gz = z0; gz <= z1; gz++) {
        const h = Math.abs(Math.sin(gx * 91.7 + gz * 247.3) * 43758.5453) % 1;
        const h2 = Math.abs(Math.sin(gx * 313.1 + gz * 71.9) * 43758.5453) % 1;
        const h3 = Math.abs(Math.sin(gx * 17.3 + gz * 533.9) * 43758.5453) % 1;
        const tx = (gx + h) * SPACING;
        const tz = (gz + h2) * SPACING;
        const d = Math.hypot(tx - x, tz - z);
        if (d > reach) continue;
        const px = Math.min(this.size - 1, Math.max(0, Math.floor(((tx + this.half) / (2 * this.half)) * this.size)));
        const pz = Math.min(this.size - 1, Math.max(0, Math.floor(((tz + this.half) / (2 * this.half)) * this.size)));
        if (this.open[pz * this.size + px] < 200) continue;
        // Clumps: a dump of rubble here, a drift of scraps there.
        const clump = patchNoise(tx * 0.06 + 31.0, tz * 0.06) * 0.75 + patchNoise(tx * 0.25, tz * 0.25 + 5.0) * 0.25;
        if (clump < 0.45 || h3 > (clump - 0.45) * 1.4) continue;
        if (this.paved(tx, tz)) continue;
        const fade = Math.min(1, (reach - d) / 5);
        const isScrap = h3 * 7.3 % 1 < 0.42;
        position.set(tx, heightAt(this.terrain, tx, tz), tz);
        euler.set(isScrap ? (h - 0.5) * 0.4 : (h - 0.5) * 0.8, h2 * Math.PI * 2, isScrap ? (h2 - 0.5) * 0.4 : (h3 - 0.5) * 0.6);
        rotation.setFromEuler(euler);
        if (isScrap && scraps < this.scraps.instanceMatrix.count) {
          const s = (0.18 + h * 0.3) * fade;
          scale.set(s, 1, s * (0.6 + h2 * 0.6));
          this.scraps.setMatrixAt(scraps, matrix.compose(position, rotation, scale));
          this.scraps.setColorAt(scraps++, LITTER[Math.floor(h2 * LITTER.length) % LITTER.length]);
        } else if (!isScrap && rubble < this.rubble.instanceMatrix.count) {
          const s = (0.06 + h * h * 0.2) * fade;
          scale.set(s * (0.8 + h2 * 0.6), s, s);
          this.rubble.setMatrixAt(rubble, matrix.compose(position, rotation, scale));
          this.rubble.setColorAt(rubble++, RUBBLE[Math.floor(h * RUBBLE.length) % RUBBLE.length]);
        }
      }
    }
    for (const [mesh, count] of [[this.rubble, rubble], [this.scraps, scraps]] as const) {
      mesh.count = count;
      mesh.instanceMatrix.needsUpdate = true;
      if (mesh.instanceColor) mesh.instanceColor.needsUpdate = true;
    }
  }

  dispose(): void {
    for (const mesh of [this.rubble, this.scraps]) {
      mesh.geometry.dispose();
      (mesh.material as THREE.Material).dispose();
      mesh.dispose();
    }
    this.group.removeFromParent();
  }
}
