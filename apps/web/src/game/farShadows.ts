import * as THREE from 'three';

/**
 * Far shadows, the way engines cascade them (Unreal's cascaded and distance-field shadows): the
 * sharp sun shadow only covers about 100 m around you, so past that buildings stood in flat light
 * and a long street looked pasted on. A second, coarser shadow map now covers about a kilometre
 * around you, holding only buildings (the layer `FAR_SHADOW_LAYER`). Where the sharp map ends
 * the sun's shadow fades over to the far one.
 *
 * The second map belongs to a light of its own that gives no light (black): three.js draws its
 * shadow map; the lighting code is patched once so the sun (the first directional light) reads
 * it outside its own map, and the black light skips its own shadow lookup. The sun moves slowly,
 * so the far map is redrawn only every couple of seconds or after you have moved 40 m.
 */
export const FAR_SHADOW_LAYER = 3;
const RANGE = 520;
const SIZE = 2048;
const SNAP = 40;
const REDRAW_S = 2;

const SHADOW_LINE =
  'directLight.color *= ( directLight.visible && receiveShadow ) ? getShadow( directionalShadowMap[ i ], directionalLightShadow.shadowMapSize, directionalLightShadow.shadowIntensity, directionalLightShadow.shadowBias, directionalLightShadow.shadowRadius, vDirectionalShadowCoord[ i ] ) : 1.0;';

/** After the sun's light is worked out: kept for later (leaves lit from behind, materials.ts). */
const RE_DIRECT = 'RE_Direct( directLight, geometryPosition, geometryNormal, geometryViewDir, geometryClearcoatNormal, material, reflectedLight );';
const SUN_RECORD = /* glsl */ `
		#if UNROLLED_LOOP_INDEX == 0
		nkSunLit = directLight.color;
		nkSunDir = directLight.direction;
		#endif`;
const SUN_INFO = 'getDirectionalLightInfo( directionalLight, directLight );';
/** Where the sun's shadow is looked up (after its light, and the clouds, are known). */
const DIR_SHADOW_IF = '#if defined( USE_SHADOWMAP ) && ( UNROLLED_LOOP_INDEX < NUM_DIR_LIGHT_SHADOWS )';

const PATCHED_LINE = /* glsl */ `
		#if NUM_DIR_LIGHT_SHADOWS > 1 && UNROLLED_LOOP_INDEX == 1
		// The far-shadow light gives no light: nothing to shade.
		#elif NUM_DIR_LIGHT_SHADOWS > 1 && UNROLLED_LOOP_INDEX == 0
		if ( directLight.visible && receiveShadow ) {
			vec4 nkNear = vDirectionalShadowCoord[ 0 ];
			vec3 nkN = nkNear.xyz / nkNear.w;
			// 1 well inside the sharp map, 0 at (and beyond) its edge.
			vec2 nkEdge = min( nkN.xy, 1.0 - nkN.xy );
			float nkInside = smoothstep( 0.0, 0.12, min( nkEdge.x, nkEdge.y ) ) * step( nkN.z, 1.0 );
			// The far map always counts: tall buildings outside the sharp map (or too far towards
			// the sun for it) still throw their long shadows into it.
			DirectionalLightShadow nkFar = directionalLightShadows[ 1 ];
			float nkShadow = getShadow( directionalShadowMap[ 1 ], nkFar.shadowMapSize, nkFar.shadowIntensity, nkFar.shadowBias, nkFar.shadowRadius, vDirectionalShadowCoord[ 1 ] );
			if ( nkInside > 0.001 ) {
				float nkSharp = getShadow( directionalShadowMap[ 0 ], directionalLightShadow.shadowMapSize, directionalLightShadow.shadowIntensity, directionalLightShadow.shadowBias, directionalLightShadow.shadowRadius, nkNear );
				nkShadow = mix( nkShadow, min( nkShadow, nkSharp ), nkInside );
			}
			directLight.color *= nkShadow;
		}
		#else
		${SHADOW_LINE}
		#endif`;

let patched = false;

/** Patches three.js's lighting code (once, before anything compiles). */
export function installFarShadows(): boolean {
  if (patched) return true;
  const chunks = THREE.ShaderChunk as unknown as Record<string, string>;
  const begin = chunks.lights_fragment_begin;
  if (!begin.includes(SHADOW_LINE) || !begin.includes(SUN_INFO) || !begin.includes(DIR_SHADOW_IF)) {
    console.warn('Nukkad: far shadows are off (this three.js lights code looks different)');
    return false;
  }
  // The sun's light reaching this point, before and after shadows: nkSunOpen, nkSunLit.
  const dirLoop = begin.indexOf(SUN_INFO);
  const sunDirect = begin.indexOf(RE_DIRECT, dirLoop);
  const head = begin.slice(0, sunDirect + RE_DIRECT.length).replace(DIR_SHADOW_IF, `#if UNROLLED_LOOP_INDEX == 0\n\t\tnkSunOpen = directLight.color;\n\t\t#endif\n\t\t${DIR_SHADOW_IF}`);
  chunks.lights_fragment_begin =
    `#define NK_SUN_LIT\nvec3 nkSunLit = vec3( 0.0 );\nvec3 nkSunOpen = vec3( 0.0 );\nvec3 nkSunDir = vec3( 0.0, 1.0, 0.0 );\n` +
    (head + SUN_RECORD + begin.slice(sunDirect + RE_DIRECT.length)).replace(SHADOW_LINE, PATCHED_LINE);
  patched = true;
  return true;
}

export class FarShadows {
  /** Gives no light; only its shadow map is used (by the sun). Added to the scene after the sun. */
  readonly light = new THREE.DirectionalLight(0x000000, 0);
  private at: [number, number] | null = null;
  private drawnAt = -Infinity;
  private readonly direction = new THREE.Vector3();

  constructor() {
    const light = this.light;
    light.castShadow = true;
    light.shadow.mapSize.set(SIZE, SIZE);
    const camera = light.shadow.camera;
    camera.left = -RANGE;
    camera.right = RANGE;
    camera.top = RANGE;
    camera.bottom = -RANGE;
    camera.near = 1;
    camera.far = 1600;
    camera.updateProjectionMatrix();
    camera.layers.set(FAR_SHADOW_LAYER);
    // A texel is about half a metre: bias to match, and a soft edge (it's far away).
    light.shadow.bias = -0.0008;
    light.shadow.normalBias = 0.6;
    light.shadow.radius = 2;
    light.shadow.autoUpdate = false;
    light.shadow.needsUpdate = true;
  }

  get enabled(): boolean {
    return this.light.visible;
  }

  set enabled(on: boolean) {
    if (on === this.light.visible) return;
    this.light.visible = on;
    this.light.castShadow = on;
    this.at = null;
  }

  /** Each frame: where you are, the sun's direction (towards the sun), the time (ms). */
  update(x: number, y: number, z: number, sunDir: THREE.Vector3, nowMs: number): void {
    if (!this.light.visible) return;
    const sx = Math.round(x / SNAP) * SNAP;
    const sz = Math.round(z / SNAP) * SNAP;
    const moved = !this.at || this.at[0] !== sx || this.at[1] !== sz;
    const turned = this.direction.distanceToSquared(sunDir) > 0.0004;
    if (!moved && !(turned && nowMs - this.drawnAt > REDRAW_S * 1000)) return;
    this.at = [sx, sz];
    this.drawnAt = nowMs;
    this.direction.copy(sunDir);
    const light = this.light;
    light.target.position.set(sx, y, sz);
    light.position.set(sx + sunDir.x * 700, y + sunDir.y * 700, sz + sunDir.z * 700);
    light.target.updateMatrixWorld();
    light.updateMatrixWorld();
    light.shadow.needsUpdate = true;
  }

  dispose(): void {
    this.light.shadow.map?.dispose();
    this.light.removeFromParent();
  }
}
