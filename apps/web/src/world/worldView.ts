import * as THREE from 'three';
import { CHUNK_SIZE } from '@nukkad/shared';
import { BENCH_STRIDE, LAMP_STRIDE, TANK_STRIDE, TREE_STRIDE, heightAt } from '@nukkad/worldgen';
import type { ChunkData, MeshData, PropSet, TerrainGrid } from '@nukkad/worldgen';
import type { ReadyMessage } from '../workers/protocol.ts';
import { OPEN_GROUND, createMaterials } from './materials.ts';
import { LitterView } from './litterView.ts';
import type { WorldMaterials } from './materials.ts';
import { LAMP_HEAD_OFFSET, createPropModels } from './propModels.ts';
import { LampBeams } from './lampBeams.ts';
import { FAR_SHADOW_LAYER } from '../game/farShadows.ts';
import { WetReflections } from './wetReflections.ts';
import { LampInsects } from './lampInsects.ts';
import { StringLights } from './stringLights.ts';
import { StallSteam } from './stallSteam.ts';
import { PerchedBirds } from './perchedBirds.ts';
import { StreetDogs } from './streetDogs.ts';
import { type Court, type PitchSolid, Pitches } from './pitches.ts';
import { type LandmarkSolid, Landmarks } from './landmarks.ts';
import { SpeedBumps } from './speedBumps.ts';
import type { StudentSpot, StudentWalk } from './students.ts';
import { RooftopLaundry } from './rooftopLaundry.ts';
import { WallPosters } from './wallPosters.ts';
import { FallingLeaves } from './fallingLeaves.ts';
import { createLeafyTrees, leafAtlas, speciesOf } from './treeModels.ts';
import { GrassView } from './grassView.ts';
import { buildPetals, buildWires } from './streetDressing.ts';
import { Signs } from './signs.ts';
import { createSurfaceUniforms, loadSurfaces } from './surfaces.ts';

/** At most this many trees of each kind cast shadows at once. */
const SHADOW_TREES = 250;
/**
 * Old Bengaluru avenue trees are big: rain trees spread wide umbrellas over the road, gulmohars
 * and neems stand tall. Per species (order of TREE_SPECIES), on top of each tree's own size.
 */
const SPECIES_GROWTH = [1.55, 1.05, 1, 1.2, 1.3, 1.1, 1, 1];

export interface WorldViewOptions {
  /** How many trees to draw (the list is shuffled, so any prefix is evenly spread). */
  maxTrees: number;
  windows: boolean;
  /** Photo-scanned surface detail (Medium and High). */
  photoSurfaces?: boolean;
  /** Sharper ground texture at flat angles; 1 = off. */
  anisotropy: number;
  /** 0 = simple low-poly trees (Low) · 1 = leafy (Medium) · 2 = leafy, full detail (High). */
  leafyTrees?: 0 | 1 | 2;
}

/** `extraName` = what the shader calls the extra numbers (aWin for buildings, aRoad for roads). */
function meshToGeometry(mesh: MeshData, extraName = 'aWin'): THREE.BufferGeometry {
  const geometry = new THREE.BufferGeometry();
  geometry.setAttribute('position', new THREE.BufferAttribute(mesh.positions, 3));
  geometry.setAttribute('normal', new THREE.BufferAttribute(mesh.normals, 3, true));
  geometry.setAttribute('color', new THREE.BufferAttribute(mesh.colors, 3, true));
  if (mesh.extra) geometry.setAttribute(extraName, new THREE.BufferAttribute(mesh.extra, mesh.extraSize));
  geometry.setIndex(new THREE.BufferAttribute(mesh.indices, 1));
  geometry.computeBoundingSphere();
  return geometry;
}

/** Everything of one loaded world that is on screen: terrain, water, props and chunk meshes. */
/** Reused for the steam's light. */
const STEAM_LIGHT = new THREE.Color();
const STEAM_WARM = new THREE.Color();

export class WorldView {
  readonly group = new THREE.Group();
  readonly terrain: TerrainGrid;
  readonly counts = { trees: 0, lamps: 0, benches: 0, gateLamps: 0, cables: 0 };
  private readonly materials: WorldMaterials;
  private readonly groundMap: THREE.DataTexture;
  private readonly openMap: THREE.DataTexture;
  private readonly chunks = new Map<string, THREE.Group>();
  private readonly treeMeshes: (THREE.InstancedMesh | null)[] = [];
  /** Invisible copies of only the trees near you; they exist just to cast sun shadows (layer 1). */
  private readonly shadowTrees: (THREE.InstancedMesh | null)[] = [];
  private shadowTreesAt: [number, number] | null = null;
  private treeLimit = 0;
  private treePositions = new Float32Array(0);
  /** Grass tufts around the player (Medium and High). */
  private grass: GrassView | null = null;
  private litter: LitterView | null = null;
  private treeVariants = new Uint8Array(0);
  private lampHeads: THREE.MeshBasicMaterial | null = null;
  /** Street-lamp heads (x, y, z per lamp), for the lamp light in the night haze. */
  lampHeadPositions: Float32Array | null = null;
  private halos: THREE.Points | null = null;
  private beams: LampBeams | null = null;
  /** Lights mirrored in wet roads: [x, groundY, z, height, r, g, b, width] per light. */
  private readonly wetLights: number[] = [];
  private wet: WetReflections | null = null;
  private insects: LampInsects | null = null;
  private stringLights: StringLights | null = null;
  private steam: StallSteam | null = null;
  private perched: PerchedBirds | null = null;
  /** Street dogs round the bus stops and carts. */
  private dogs: StreetDogs | null = null;
  /** Sports pitches and courts with their lines, goals, hoops and nets. */
  private pitches: Pitches | null = null;
  /** Real buildings with their own look (GEAR school's arch and name band). */
  private landmarks: Landmarks;
  /** Speed-breakers across the smaller roads (felt when you drive over them). */
  readonly bumps: SpeedBumps;
  private laundry: RooftopLaundry | null = null;
  private posters: WallPosters | null = null;
  /** Where ground pigeons gather: [x, y, z] (carts and bus stops), set before the cables are added. */
  private groundFlockSpots: number[] = [];
  private leaves: FallingLeaves | null = null;
  private haloMaterial: THREE.PointsMaterial | null = null;
  private rainLevel = 0;
  private globeMaterial: THREE.MeshBasicMaterial | null = null;
  private globeHalos: THREE.Points | null = null;
  private globeHaloMaterial: THREE.PointsMaterial | null = null;
  private cables: THREE.LineSegments | null = null;
  private cableMaterial: THREE.LineBasicMaterial | null = null;
  private glow: THREE.InstancedMesh | null = null;
  private glowMaterial: THREE.MeshBasicMaterial | null = null;
  private readonly signs: Signs;
  private readonly borders: THREE.LineSegments;
  private readonly halfSize: number;

  constructor(ready: ReadyMessage, options: WorldViewOptions) {
    this.terrain = ready.terrainHeights;
    this.halfSize = ready.info.halfSize;
    if (ready.pitches?.length) {
      this.pitches = new Pitches(ready.pitches, this.terrain);
      this.group.add(this.pitches.group);
    }
    this.bumps = new SpeedBumps(ready.bumps ?? new Float32Array(0));
    if (this.bumps.mesh) this.group.add(this.bumps.mesh);
    this.landmarks = new Landmarks(ready.doors, ready.info, this.terrain, ready.pitches ?? []);
    this.group.add(this.landmarks.group);
    // Water tanks (and the washing by them) on a roof that a landmark opened to the air go too.
    const tanks = ready.props.tanks;
    const kept: number[] = [];
    for (let i = 0; i + TANK_STRIDE <= tanks.length; i += TANK_STRIDE) {
      if (!this.landmarks.openAt(tanks[i], tanks[i + 1], tanks[i + 2])) for (let k = 0; k < TANK_STRIDE; k++) kept.push(tanks[i + k]);
    }
    if (kept.length !== tanks.length) ready.props.tanks = new Float32Array(kept);

    const { size, pixels } = ready.groundMap;
    // Open earth, for the ground shader's far-off weed patches.
    this.openMap = new THREE.DataTexture(ready.groundMap.open, size, size, THREE.RedFormat);
    this.openMap.magFilter = THREE.LinearFilter;
    this.openMap.minFilter = THREE.LinearFilter;
    this.openMap.needsUpdate = true;
    OPEN_GROUND.uOpenMap.value = this.openMap;
    OPEN_GROUND.uOpenHalf.value = ready.info.halfSize;
    this.groundMap = new THREE.DataTexture(pixels, size, size, THREE.RGBAFormat);
    this.groundMap.colorSpace = THREE.SRGBColorSpace;
    this.groundMap.magFilter = THREE.LinearFilter;
    this.groundMap.minFilter = THREE.LinearMipmapLinearFilter;
    this.groundMap.generateMipmaps = true;
    this.groundMap.anisotropy = options.anisotropy;
    this.groundMap.needsUpdate = true;
    const surfaces = createSurfaceUniforms();
    const leafy = options.leafyTrees ?? 0;
    this.materials = createMaterials(this.groundMap, options.windows, surfaces, leafy > 0 ? leafAtlas() : null);
    if (options.photoSurfaces) void loadSurfaces(surfaces, options.anisotropy);

    const terrainGeometry = new THREE.BufferGeometry();
    terrainGeometry.setAttribute('position', new THREE.BufferAttribute(ready.terrain.positions, 3));
    terrainGeometry.setAttribute('normal', new THREE.BufferAttribute(ready.terrain.normals, 3));
    terrainGeometry.setAttribute('uv', new THREE.BufferAttribute(ready.terrain.uvs, 2));
    terrainGeometry.setIndex(new THREE.BufferAttribute(ready.terrain.indices, 1));
    terrainGeometry.computeBoundingSphere();
    const ground = new THREE.Mesh(terrainGeometry, this.materials.terrain);
    ground.receiveShadow = true;
    this.group.add(ground);

    if (ready.water) this.group.add(new THREE.Mesh(meshToGeometry(ready.water), this.materials.water));
    this.addProps(ready.props, leafy);
    if (leafy > 0) {
      // Street dressing: overhead wires between the poles, petals under flowering trees.
      const wires = buildWires(ready.props.lamps);
      if (wires) this.group.add(wires);
      const petals = buildPetals(ready.props.trees, this.treeVariants, options.maxTrees);
      if (petals) this.group.add(petals);
      const landmarks = this.landmarks;
      this.grass = new GrassView(this.materials.trees, this.terrain, ready.groundMap, this.halfSize, leafy === 2 ? 26 : 14, (x, z) => landmarks.paved(x, z));
      this.group.add(this.grass.mesh);
      // Rubble and litter on the same open earth.
      this.litter = new LitterView(this.terrain, ready.groundMap, this.halfSize, (x, z) => landmarks.paved(x, z));
      this.group.add(this.litter.group);
    }
    // Landmarks with their own name boards don't get the plain shop-style sign as well.
    const boards = this.landmarks.boards;
    this.signs = new Signs(boards.size ? ready.places.filter((place) => !boards.has(place.name ?? '')) : ready.places, this.terrain, options.anisotropy);
    if (this.signs.mesh) this.group.add(this.signs.mesh);
    if (this.signs.pools) this.group.add(this.signs.pools);
    this.setTreeLimit(options.maxTrees);

    this.borders = this.buildChunkBorders(ready.info.chunksPerSide);
    this.borders.visible = false;
    this.group.add(this.borders);
  }

  get chunkCount(): number {
    return this.chunks.size;
  }

  /**
   * Shows one chunk: at most two meshes (buildings, ground overlay). A chunk already on
   * screen is replaced in the same frame (far → near detail), so there is never a hole.
   */
  addChunk(chunk: ChunkData): void {
    const key = `${chunk.cx},${chunk.cz}`;
    const group = new THREE.Group();
    if (chunk.buildings) {
      const buildings = new THREE.Mesh(meshToGeometry(chunk.buildings), this.materials.buildings);
      // Every chunk's buildings cast shadows: near ones in the sharp map, all in the far one.
      buildings.castShadow = true;
      buildings.layers.enable(FAR_SHADOW_LAYER);
      buildings.receiveShadow = true;
      group.add(buildings);
    }
    if (chunk.ground) {
      const ground = new THREE.Mesh(meshToGeometry(chunk.ground, 'aRoad'), this.materials.ground);
      ground.receiveShadow = true;
      group.add(ground);
    }
    this.removeChunk(key);
    this.chunks.set(key, group);
    this.group.add(group);
  }

  /** Takes a chunk off the screen and frees its GPU memory. */
  removeChunk(key: string): void {
    const group = this.chunks.get(key);
    if (!group) return;
    for (const child of group.children) (child as THREE.Mesh).geometry.dispose();
    group.removeFromParent();
    this.chunks.delete(key);
  }

  /** Draws only the first `limit` trees (the list is shuffled, so they stay evenly spread). */
  setTreeLimit(limit: number): void {
    const counts = new Array<number>(this.treeMeshes.length).fill(0);
    const shown = Math.min(limit, this.treeVariants.length);
    for (let t = 0; t < shown; t++) counts[this.treeVariants[t]]++;
    this.treeMeshes.forEach((mesh, variant) => {
      if (mesh) mesh.count = counts[variant];
    });
    this.counts.trees = shown;
    this.treeLimit = shown;
    this.shadowTreesAt = null;
  }

  /** Refills the shadow-casting trees when you have moved more than 10 m. */
  updateShadowTrees(x: number, z: number, range: number): void {
    this.grass?.update(x, z);
    this.litter?.update(x, z);
    if (range <= 0) return;
    const at = this.shadowTreesAt;
    if (at && Math.hypot(at[0] - x, at[1] - z) < 10) return;
    this.shadowTreesAt = [x, z];
    const reach = range + 15;
    const filled = new Array<number>(this.treeMeshes.length).fill(0);
    const seen = new Array<number>(this.treeMeshes.length).fill(0);
    const matrix = new THREE.Matrix4();
    for (let t = 0; t < this.treeLimit; t++) {
      const variant = this.treeVariants[t];
      const index = seen[variant]++;
      if (Math.abs(this.treePositions[t * 2] - x) > reach || Math.abs(this.treePositions[t * 2 + 1] - z) > reach) continue;
      const source = this.treeMeshes[variant];
      const target = this.shadowTrees[variant];
      if (!source || !target || filled[variant] >= SHADOW_TREES) continue;
      source.getMatrixAt(index, matrix);
      target.setMatrixAt(filled[variant]++, matrix);
    }
    this.shadowTrees.forEach((mesh, variant) => {
      if (!mesh) return;
      mesh.count = filled[variant];
      mesh.instanceMatrix.needsUpdate = true;
    });
  }

  setWireframe(on: boolean): void {
    for (const material of this.materials.all) (material as THREE.MeshLambertMaterial).wireframe = on;
  }

  setChunkBorders(on: boolean): void {
    this.borders.visible = on;
  }

  /** Frees everything on the GPU. Call before loading another place. */
  /** The sky and city that shiny landmark glass reflects. */
  setReflections(texture: THREE.Texture | null): void {
    this.landmarks.setReflections(texture);
  }

  /** Basketball courts (where students play). */
  get courts(): Court[] {
    return this.pitches?.courts ?? [];
  }

  /** The courts' flat tops and banks, for the physics. */
  get pitchSolids(): PitchSolid[] {
    return this.pitches?.solids ?? [];
  }

  /** Where students stand, sit and walk outside school landmarks, and the courts they play on. */
  get landmarkStudents(): { spots: StudentSpot[]; walks: StudentWalk[]; courts: Court[] } {
    const ground = this.landmarks.playground;
    const courts = ground ? this.courts.filter((c) => Math.hypot(c.cx - ground.x, c.cz - ground.z) < ground.r) : [];
    return { spots: this.landmarks.studentSpots, walks: this.landmarks.studentWalks, courts };
  }

  /** Solids of the landmarks (stairs, landings, columns) for the physics. */
  get landmarkSolids(): LandmarkSolid[] {
    return this.landmarks.solids;
  }

  /** True where a landmark is open to the air: buildings' outer walls let you walk in there. */
  openAt(x: number, y: number, z: number): boolean {
    return this.landmarks.openAt(x, y, z);
  }

  dispose(): void {
    this.group.traverse((object) => {
      const geometry = (object as THREE.Mesh).geometry as THREE.BufferGeometry | undefined;
      geometry?.dispose();
    });
    for (const material of this.materials.all) material.dispose();
    this.lampHeads?.dispose();
    this.halos?.geometry.dispose();
    this.haloMaterial?.dispose();
    this.beams?.dispose();
    this.wet?.dispose();
    this.insects?.dispose();
    this.stringLights?.dispose();
    this.steam?.dispose();
    this.perched?.dispose();
    this.dogs?.dispose();
    this.pitches?.dispose();
    this.landmarks.dispose();
    this.bumps.dispose();
    this.laundry?.dispose();
    this.posters?.dispose();
    this.leaves?.dispose();
    this.globeHalos?.geometry.dispose();
    this.globeHaloMaterial?.dispose();
    this.globeMaterial?.dispose();
    this.cables?.geometry.dispose();
    this.cableMaterial?.dispose();
    this.signs.dispose();
    this.glowMaterial?.map?.dispose();
    this.glowMaterial?.dispose();
    (this.borders.material as THREE.Material).dispose();
    this.groundMap.dispose();
    this.litter?.dispose();
    if (OPEN_GROUND.uOpenMap.value === this.openMap) OPEN_GROUND.uOpenMap.value = null;
    this.openMap.dispose();
    this.group.removeFromParent();
  }

  /** One instanced mesh per model: hundreds of copies, one draw call each. */
  private addProps(props: PropSet, leafy: 0 | 1 | 2): void {
    const models = createPropModels();
    const treeModels = leafy > 0 ? createLeafyTrees(leafy as 1 | 2) : models.trees;
    // Leaf cards have see-through gaps: their shadows need the same cut-outs.
    const leafShadow = leafy > 0 ? new THREE.MeshDepthMaterial({ depthPacking: THREE.RGBADepthPacking, map: leafAtlas(), alphaTest: 0.4, side: THREE.DoubleSide }) : null;
    const matrix = new THREE.Matrix4();
    const position = new THREE.Vector3();
    const rotation = new THREE.Quaternion();
    const scale = new THREE.Vector3();
    const up = new THREE.Vector3(0, 1, 0);
    const tint = new THREE.Color();
    const place = (mesh: THREE.InstancedMesh, index: number, data: Float32Array, o: number, size: number, angle: number): void => {
      position.set(data[o], data[o + 1], data[o + 2]);
      rotation.setFromAxisAngle(up, angle);
      scale.setScalar(size);
      mesh.setMatrixAt(index, matrix.compose(position, rotation, scale));
    };
    const finish = (mesh: THREE.InstancedMesh): void => {
      mesh.instanceMatrix.needsUpdate = true;
      if (mesh.instanceColor) mesh.instanceColor.needsUpdate = true;
      mesh.computeBoundingSphere();
      this.group.add(mesh);
    };

    const treeCount = props.trees.length / TREE_STRIDE;
    this.treeVariants = new Uint8Array(treeCount);
    this.treePositions = new Float32Array(treeCount * 2);
    for (let t = 0; t < treeCount; t++) {
      this.treePositions[t * 2] = props.trees[t * TREE_STRIDE];
      this.treePositions[t * 2 + 1] = props.trees[t * TREE_STRIDE + 2];
    }
    const perVariant = new Array<number>(treeModels.length).fill(0);
    for (let t = 0; t < treeCount; t++) {
      const mapped = props.trees[t * TREE_STRIDE + 5];
      // (Without leafy trees, a wall bougainvillea is a plain bush.)
      this.treeVariants[t] = leafy > 0 ? speciesOf(mapped, props.trees[t * TREE_STRIDE + 6]) : Math.min(mapped, 2);
      perVariant[this.treeVariants[t]]++;
    }
    treeModels.forEach((geometry, variant) => {
      this.treeMeshes[variant] = null;
      if (perVariant[variant] === 0) return;
      const mesh = new THREE.InstancedMesh(geometry, this.materials.trees, perVariant[variant]);
      mesh.receiveShadow = true;
      const shadow = new THREE.InstancedMesh(geometry, this.materials.trees, SHADOW_TREES);
      shadow.count = 0;
      shadow.castShadow = true;
      shadow.frustumCulled = false;
      shadow.layers.set(1); // the main camera never draws layer 1, the sun's shadow pass does
      if (leafShadow) shadow.customDepthMaterial = leafShadow;
      this.shadowTrees[variant] = shadow;
      this.group.add(shadow);
      let index = 0;
      for (let t = 0; t < treeCount; t++) {
        const o = t * TREE_STRIDE;
        if (this.treeVariants[t] !== variant) continue;
        place(mesh, index, props.trees, o, props.trees[o + 3] * (leafy > 0 ? (SPECIES_GROWTH[variant] ?? 1) : 1), props.trees[o + 4]);
        // Small seeded colour differences so a row of trees is not one flat green.
        const shade = props.trees[o + 6];
        mesh.setColorAt(index, tint.setRGB(0.82 + shade * 0.3, 0.9 + shade * 0.16, 0.8 + shade * 0.2));
        index++;
      }
      finish(mesh);
      this.treeMeshes[variant] = mesh;
    });

    const addSimple = (geometry: THREE.BufferGeometry, data: Float32Array, stride: number): number => {
      const count = data.length / stride;
      if (count === 0) return 0;
      const mesh = new THREE.InstancedMesh(geometry, this.materials.props, count);
      for (let i = 0; i < count; i++) place(mesh, i, data, i * stride, 1, data[i * stride + 3]);
      finish(mesh);
      return count;
    };
    for (let i = 0; i < props.stalls.length; i += 4) this.groundFlockSpots.push(props.stalls[i], props.stalls[i + 1], props.stalls[i + 2]);
    for (let i = 0; i < props.stops.length; i += 4) this.groundFlockSpots.push(props.stops[i], props.stops[i + 1], props.stops[i + 2]);
    // Street dogs: beside the bus shelters, behind the carts and some benches (the way away from
    // the road is the opposite of where each one faces).
    const dogSpots: number[] = [];
    for (let i = 0; i < props.stops.length; i += 4) dogSpots.push(props.stops[i], props.stops[i + 1], props.stops[i + 2], -Math.sin(props.stops[i + 3]), -Math.cos(props.stops[i + 3]), 0);
    for (let i = 0; i < props.stalls.length; i += 4) dogSpots.push(props.stalls[i], props.stalls[i + 1], props.stalls[i + 2], -Math.sin(props.stalls[i + 3]), -Math.cos(props.stalls[i + 3]), 1);
    // And behind some benches (in parks and along streets).
    for (let i = 0; i < props.benches.length; i += BENCH_STRIDE) dogSpots.push(props.benches[i], props.benches[i + 1], props.benches[i + 2], -Math.sin(props.benches[i + 3]), -Math.cos(props.benches[i + 3]), 2);
    if (dogSpots.length > 0) {
      this.dogs = new StreetDogs(dogSpots, this.terrain);
      this.group.add(this.dogs.group);
    }
    this.counts.lamps = addSimple(models.lamp, props.lamps, LAMP_STRIDE);
    this.addLampLights(models.lampHead, props.lamps);
    this.addGateLamps(props.gateLamps);
    if (leafy > 0) {
      this.leaves = new FallingLeaves(this.treeMeshes);
      this.group.add(this.leaves.points);
    }
    if (props.stalls.length > 0) {
      this.steam = new StallSteam(props.stalls, this.materials.time);
      this.group.add(this.steam.points, this.steam.pots);
    }
    if (props.tanks.length > 0) {
      this.laundry = new RooftopLaundry(props.tanks);
      this.group.add(this.laundry.group);
    }
    if (props.posters && props.posters.length > 0) {
      this.posters = new WallPosters(props.posters);
      this.group.add(this.posters.mesh);
    }
    if (props.stringLights && props.stringLights.length > 0) {
      this.stringLights = new StringLights(props.stringLights, this.materials.time);
      this.group.add(this.stringLights.points);
    }
    if (this.wetLights.length > 0) {
      this.wet = new WetReflections(this.wetLights.length / 8, new Float32Array(this.wetLights));
      this.group.add(this.wet.mesh);
    }
    this.addCables(props.cables);
    this.counts.benches = addSimple(models.bench, props.benches, BENCH_STRIDE);
  }

  /**
   * Street lights: glowing heads (one draw call) and soft pools of light on the ground
   * (one more draw call, shown only at night). No real lights: those are far too slow on phones.
   */
  private addLampLights(headGeometry: THREE.BufferGeometry, lamps: Float32Array): void {
    const count = lamps.length / LAMP_STRIDE;
    if (count === 0) return;
    this.lampHeads = new THREE.MeshBasicMaterial({ vertexColors: true, color: 0xd8d2c0 });
    const heads = new THREE.InstancedMesh(headGeometry, this.lampHeads, count);

    const canvas = document.createElement('canvas');
    canvas.width = 64;
    canvas.height = 64;
    const c = canvas.getContext('2d') as CanvasRenderingContext2D;
    const gradient = c.createRadialGradient(32, 32, 0, 32, 32, 32);
    gradient.addColorStop(0, 'rgba(255,255,255,1)');
    gradient.addColorStop(0.45, 'rgba(255,255,255,0.45)');
    gradient.addColorStop(1, 'rgba(255,255,255,0)');
    c.fillStyle = gradient;
    c.fillRect(0, 0, 64, 64);
    this.glowMaterial = new THREE.MeshBasicMaterial({
      map: new THREE.CanvasTexture(canvas),
      color: 0xffc37a,
      transparent: true,
      opacity: 0,
      depthWrite: false,
      blending: THREE.AdditiveBlending,
      polygonOffset: true,
      polygonOffsetFactor: -6,
      polygonOffsetUnits: -6,
      fog: true,
    });
    const pool = new THREE.PlaneGeometry(9, 9).rotateX(-Math.PI / 2);
    this.glow = new THREE.InstancedMesh(pool, this.glowMaterial, count);
    this.glow.visible = false;
    // Halos: a soft glow around each lamp head at night, bigger in rain and haze (light
    // scattering in the air). Points, so the ambient-occlusion pass skips them.
    const haloPositions = new Float32Array(count * 3);
    const beamHeads = new Float32Array(count * 3);
    const beamGrounds = new Float32Array(count);
    this.haloMaterial = new THREE.PointsMaterial({
      map: this.glowMaterial.map,
      color: 0xffcf8a,
      size: 1.8,
      sizeAttenuation: true,
      transparent: true,
      opacity: 0,
      depthWrite: false,
      blending: THREE.AdditiveBlending,
      fog: true,
    });

    const matrix = new THREE.Matrix4();
    const rotation = new THREE.Quaternion();
    const up = new THREE.Vector3(0, 1, 0);
    const one = new THREE.Vector3(1, 1, 1);
    for (let i = 0; i < count; i++) {
      const o = i * LAMP_STRIDE;
      const [x, y, z, angle] = [lamps[o], lamps[o + 1], lamps[o + 2], lamps[o + 3]];
      rotation.setFromAxisAngle(up, angle);
      heads.setMatrixAt(i, matrix.compose(new THREE.Vector3(x, y, z), rotation, one));
      // The pool sits under the lamp head (the arm points along the lamp's +x).
      const px = x + Math.cos(angle) * LAMP_HEAD_OFFSET;
      const pz = z - Math.sin(angle) * LAMP_HEAD_OFFSET;
      const py = heightAt(this.terrain, px, pz) + 0.14;
      this.glow.setMatrixAt(i, matrix.compose(new THREE.Vector3(px, py, pz), rotation, one));
      haloPositions.set([px, y + 5.08, pz], i * 3);
      beamHeads.set([px, y + 4.96, pz], i * 3);
      beamGrounds[i] = py - 0.14;
      this.wetLights.push(px, py - 0.14, pz, y + 4.96 - (py - 0.14), 2.0, 1.3, 0.62, 0.38);
    }
    this.lampHeadPositions = haloPositions;
    this.beams = new LampBeams(beamHeads, beamGrounds);
    this.group.add(this.beams.mesh);
    this.insects = new LampInsects(beamHeads);
    this.group.add(this.insects.points);
    const haloGeometry = new THREE.BufferGeometry();
    haloGeometry.setAttribute('position', new THREE.BufferAttribute(haloPositions, 3));
    this.halos = new THREE.Points(haloGeometry, this.haloMaterial);
    this.halos.visible = false;
    this.halos.renderOrder = 2;
    this.group.add(this.halos);
    for (const mesh of [heads, this.glow]) {
      mesh.instanceMatrix.needsUpdate = true;
      mesh.computeBoundingSphere();
      this.group.add(mesh);
    }
  }

  /**
   * The globe lamps on house gate pillars: frosted glass balls (one draw call) that light up
   * at night, each with a small halo (points, which the AO pass skips).
   */
  private addGateLamps(lamps: Float32Array): void {
    const count = lamps.length / 3;
    if (count === 0) return;
    this.globeMaterial = new THREE.MeshBasicMaterial({ color: 0xe8e2d4 });
    const globes = new THREE.InstancedMesh(new THREE.IcosahedronGeometry(0.17, 2), this.globeMaterial, count);
    const matrix = new THREE.Matrix4();
    for (let i = 0; i < count; i++) {
      const [x, y, z] = [lamps[i * 3], lamps[i * 3 + 1], lamps[i * 3 + 2]];
      globes.setMatrixAt(i, matrix.makeTranslation(x, y, z));
    }
    globes.instanceMatrix.needsUpdate = true;
    globes.computeBoundingSphere();
    this.group.add(globes);
    const geometry = new THREE.BufferGeometry();
    geometry.setAttribute('position', new THREE.BufferAttribute(lamps.slice(), 3));
    this.globeHaloMaterial = new THREE.PointsMaterial({
      map: this.glowMaterial?.map ?? null,
      color: 0xffd9a0,
      size: 0.75,
      sizeAttenuation: true,
      transparent: true,
      opacity: 0,
      depthWrite: false,
      blending: THREE.AdditiveBlending,
      fog: true,
    });
    this.globeHalos = new THREE.Points(geometry, this.globeHaloMaterial);
    this.globeHalos.visible = false;
    this.globeHalos.renderOrder = 2;
    this.group.add(this.globeHalos);
    this.counts.gateLamps = count;
  }

  /**
   * Overhead cables between neighbouring street poles, the way Bengaluru streets look: three
   * wires per span at slightly different heights, each sagging in a curve (more on longer
   * spans). Thin lines in one draw call; the ambient-occlusion pass skips lines.
   */
  private addCables(spans: Float32Array): void {
    const count = spans.length / 6;
    if (count === 0) return;
    const SEGMENTS = 8;
    const WIRES: [height: number, side: number, sag: number][] = [
      [5.02, 0.12, 0.42],
      [4.78, -0.1, 0.55],
      [4.52, 0.04, 0.7],
    ];
    const positions = new Float32Array(count * WIRES.length * SEGMENTS * 2 * 3);
    let o = 0;
    for (let i = 0; i < count; i++) {
      const [ax, ay, az, bx, by, bz] = spans.subarray(i * 6, i * 6 + 6);
      const length = Math.hypot(bx - ax, bz - az) || 1;
      const sx = -(bz - az) / length;
      const sz = (bx - ax) / length;
      for (const [height, side, sag] of WIRES) {
        const droop = sag * (length / 32) * (0.85 + 0.3 * (((i * 7919) % 13) / 13));
        const at = (t: number): [number, number, number] => [
          ax + (bx - ax) * t + sx * side,
          ay + (by - ay) * t + height - droop * 4 * t * (1 - t), // a parabola is close enough to the real catenary
          az + (bz - az) * t + sz * side,
        ];
        for (let k = 0; k < SEGMENTS; k++) {
          positions.set(at(k / SEGMENTS), o);
          positions.set(at((k + 1) / SEGMENTS), o + 3);
          o += 6;
        }
      }
    }
    // Birds sitting on the top wire: none on about half the spans, up to five on the rest.
    const perches: number[] = [];
    for (let i = 0; i < count; i++) {
      const [ax, ay, az, bx, by, bz] = spans.subarray(i * 6, i * 6 + 6);
      const length = Math.hypot(bx - ax, bz - az) || 1;
      const sx = -(bz - az) / length;
      const sz = (bx - ax) / length;
      const [height, side, sag] = WIRES[0];
      const droop = sag * (length / 32) * (0.85 + 0.3 * (((i * 7919) % 13) / 13));
      const r = (salt: number): number => {
        const v = Math.sin(i * 91.7 + salt * 47.3) * 43758.5453;
        return v - Math.floor(v);
      };
      const birds = r(1) < 0.5 ? 0 : 1 + Math.floor(r(2) * 5);
      for (let b = 0; b < birds; b++) {
        const t = 0.15 + 0.7 * r(10 + b);
        const facing = r(20 + b) < 0.5 ? 1 : -1;
        perches.push(ax + (bx - ax) * t + sx * side, ay + (by - ay) * t + height - droop * 4 * t * (1 - t), az + (bz - az) * t + sz * side, Math.atan2(-sx * facing, -sz * facing));
      }
    }
    // Pigeons pecking on the ground round the carts and bus stops (3–7 at about half of them).
    const ground: number[] = [];
    const flocks = [...this.groundFlockSpots];
    for (let f = 0; f < flocks.length; f += 3) {
      const [fx, fz] = [flocks[f], flocks[f + 2]];
      const r = (salt: number): number => {
        const v = Math.sin(fx * 7.7 + fz * 3.1 + salt * 13.3) * 43758.5453;
        return v - Math.floor(v);
      };
      if (r(1) > 0.5) continue;
      const birds = 3 + Math.floor(r(2) * 5);
      const angle = r(3) * Math.PI * 2;
      const cx = fx + Math.sin(angle) * 3.2;
      const cz = fz + Math.cos(angle) * 3.2;
      for (let b = 0; b < birds; b++) {
        const a = r(10 + b) * Math.PI * 2;
        const d = r(20 + b) * 1.6;
        const x = cx + Math.sin(a) * d;
        const z = cz + Math.cos(a) * d;
        perches.push(x, heightAt(this.terrain, x, z) + 0.2, z, r(30 + b) * Math.PI * 2);
        ground.push(perches.length / 4 - 1);
      }
    }
    if (perches.length > 0) {
      const onGround = new Uint8Array(perches.length / 4);
      for (const i of ground) onGround[i] = 1;
      this.perched = new PerchedBirds(new Float32Array(perches), onGround);
      this.group.add(this.perched.group);
    }
    const geometry = new THREE.BufferGeometry();
    geometry.setAttribute('position', new THREE.BufferAttribute(positions, 3));
    geometry.computeBoundingSphere();
    this.cableMaterial = new THREE.LineBasicMaterial({ color: 0x1a1b1d, fog: true, transparent: true, opacity: 0.85 });
    this.cables = new THREE.LineSegments(geometry, this.cableMaterial);
    this.group.add(this.cables);
    this.counts.cables = count;
  }

  /** Moves water and wind. Call every frame. */
  update(dt: number): void {
    this.materials.time.value = (this.materials.time.value + dt) % 3600;
    this.beams?.update(dt);
  }

  /**
   * Things that only matter near you (insects round the nearest lamps, birds on the wires,
   * washing on the roofs). Call every frame. scare = how close the birds let you come (metres).
   * Returns how many birds took off this frame.
   */
  updateNear(dt: number, x: number, z: number, scare = 6): number {
    this.insects?.update(dt, x, z);
    const tookOff = this.perched?.update(dt, x, z, scare) ?? 0;
    this.dogs?.update(dt, x, z, scare);
    this.leaves?.update(dt, x, z);
    this.laundry?.update(dt, x, z);
    return tookOff; // birds that flew off just now
  }

  /** Where the steaming carts stand ([x, ground y, z] each). */
  get carts(): Float32Array {
    return this.steam?.carts ?? new Float32Array(0);
  }

  /** Roof things wait for their building (set by the game from the streamer). */
  setRoofReady(ready: (x: number, z: number) => boolean): void {
    if (this.laundry) this.laundry.roofReady = ready;
  }

  /** Sprite sizes for screen-sized points (string lights, steam). */
  setViewport(heightPx: number, fovDeg: number): void {
    this.stringLights?.setViewport(heightPx, fovDeg);
    this.steam?.setViewport(heightPx, fovDeg);
    this.leaves?.setViewport(heightPx, fovDeg);
  }

  /** The direction the sun (or moon) shines from, for glints on glass and water. */
  /** The true sun direction (glare off wet roads; the light direction is lifted at low sun). */
  setSunDir(dir: THREE.Vector3): void {
    this.materials.sunDir.value.copy(dir);
  }

  setLightDir(dir: THREE.Vector3): void {
    this.materials.lightDir.value.copy(dir);
  }

  /**
   * rain: 0 = dry … 1 = downpour, falling now (drop rings, storm wind, lamp light in the air);
   * wet: how wet the ground and walls are (roads, puddles, darker walls, lights mirrored in the
   * road) — it stays after the rain and dries slowly. Defaults to the rain.
   */
  setRain(rain: number, wet = rain): void {
    this.laundry?.setWorld(rain);
    this.dogs?.setRain(rain, wet);
    this.materials.rain.value = rain;
    this.materials.wet.value = wet;
    this.rainLevel = rain;
    this.wetLevel = wet;
  }
  private wetLevel = 0;

  /** The sky's colours, for what window glass mirrors. */
  setSky(top: THREE.Color, horizon: THREE.Color): void {
    this.materials.sky.uSkyTop.value.copy(top);
    this.materials.sky.uSkyHorizon.value.copy(horizon);
  }

  /** 0 = day … 1 = night: windows, lamp heads and light pools follow it. */
  setNight(night: number): void {
    this.materials.night.value = night;
    this.landmarks.setNight(night);
    this.signs.setNight(night, this.wetLevel);
    // At night the heads are brighter than white (HDR), so the bloom pass gives them a glow.
    const lit = 1 + night * 5;
    this.lampHeads?.color.setRGB((0.85 + night * 0.15) * lit, (0.82 + night * 0.06) * lit, (0.75 - night * 0.2) * lit);
    const rain = this.rainLevel;
    if (this.glow && this.glowMaterial) {
      this.glow.visible = night > 0.05;
      // Wet ground throws more of the light back.
      this.glowMaterial.opacity = night * (0.55 + 0.35 * this.wetLevel);
    }
    // Gate globes: frosted white by day, warm and glowing (brighter than white, for the bloom) at night.
    this.globeMaterial?.color.setRGB(0.91 + night * 3.4, 0.89 + night * 2.6, 0.83 + night * 1.4);
    if (this.globeHalos && this.globeHaloMaterial) {
      this.globeHalos.visible = night > 0.05;
      this.globeHaloMaterial.opacity = night * (0.4 + 0.35 * rain);
      this.globeHaloMaterial.size = 0.75 + 0.6 * rain;
    }
    this.beams?.setLevel(night, rain);
    this.wet?.setLevel(night, this.wetLevel);
    this.insects?.setLevel(night, rain);
    this.stringLights?.setLevel(night);
    this.perched?.setWorld(night, rain);
    this.leaves?.setWorld(rain, STEAM_LIGHT.setRGB(1, 1, 1).multiplyScalar(1 - 0.8 * night));
    // Steam catches the daylight, or the stall's warm bulb at night.
    this.steam?.setLight(STEAM_LIGHT.setRGB(0.92, 0.92, 0.95).multiplyScalar(1 - 0.75 * night).add(STEAM_WARM.setRGB(0.42, 0.3, 0.18).multiplyScalar(night)));
    if (this.halos && this.haloMaterial) {
      this.halos.visible = night > 0.05;
      this.haloMaterial.opacity = night * (0.32 + 0.4 * rain);
      this.haloMaterial.size = 1.8 + 1.4 * rain;
    }
  }

  /** Debug lines along the chunk grid, laid on the ground. */
  private buildChunkBorders(chunksPerSide: number): THREE.LineSegments {
    const points: number[] = [];
    const step = this.terrain.cell;
    const half = this.halfSize;
    const lift = 0.4;
    for (let k = 0; k <= chunksPerSide; k++) {
      const fixed = -half + k * CHUNK_SIZE;
      for (let t = -half; t < half; t += step) {
        points.push(fixed, heightAt(this.terrain, fixed, t) + lift, t, fixed, heightAt(this.terrain, fixed, t + step) + lift, t + step);
        points.push(t, heightAt(this.terrain, t, fixed) + lift, fixed, t + step, heightAt(this.terrain, t + step, fixed) + lift, fixed);
      }
    }
    const geometry = new THREE.BufferGeometry();
    geometry.setAttribute('position', new THREE.Float32BufferAttribute(points, 3));
    return new THREE.LineSegments(geometry, new THREE.LineBasicMaterial({ color: 0xff3d7f }));
  }
}
