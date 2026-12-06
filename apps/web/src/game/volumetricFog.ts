import * as THREE from 'three';
import { FullScreenQuad, Pass } from 'three/addons/postprocessing/Pass.js';
import type { DepthRenderPass } from './ssr.ts';

/** How many street lamps (the nearest) light the haze. */
export const LAMPS = 16;
const VERTEX = 'varying vec2 vUv; void main() { vUv = uv; gl_Position = vec4(position.xy, 0.0, 1.0); }';

/**
 * Volumetric fog, the way Unreal's lights it: sunlight scattered by the haze only where the sun
 * really reaches. Along each view ray (32 steps, up to 320 m), every point of air checks the
 * sun's shadow maps (the sharp one near you, which has the trees, else the far one with the
 * buildings): lit air glows towards the sun, air in a building's or a tree's shadow doesn't, so
 * beams of light fall between buildings and through leaves, and shadows stand in the haze.
 * Worked out at half size; the height fog pass lays it over the picture (VOL_COMPOSITE_GLSL) with
 * an upscale that respects depth, so a near building's outline doesn't glow.
 */
export const VOL_COMPOSITE_PARS = /* glsl */ `
  uniform sampler2D tVolHalf;
  uniform vec2 uVolTexel;
  uniform vec3 uVolSunColor;
  uniform float uVolStrength;
  uniform vec3 uVolLampColor;
  uniform float uVolOn;
`;
/**
 * Adds the light in the haze to `colour.rgb` at `vUv`, for a pixel `nkVolZ` metres away: 3 × 3
 * half-size taps, each weighted by how close its distance is to this pixel's (so a near
 * building's outline doesn't glow).
 */
export const VOL_COMPOSITE_GLSL = /* glsl */ `
  if (uVolOn > 0.5) {
    float nkSum = 0.0;
    float nkLampSum = 0.0;
    float nkWeights = 0.0;
    for (int y = -1; y <= 1; y++) {
      for (int x = -1; x <= 1; x++) {
        vec3 s = texture2D(tVolHalf, vUv + vec2(float(x), float(y)) * uVolTexel).rgb;
        float w = 1.0 / (0.02 + abs(s.y - nkVolZ) / max(nkVolZ, 0.5)) * (x == 0 && y == 0 ? 2.0 : 1.0);
        nkSum += s.x * w;
        nkLampSum += s.z * w;
        nkWeights += w;
      }
    }
    colour.rgb += uVolSunColor * (nkSum / nkWeights) * uVolStrength + uVolLampColor * (nkLampSum / nkWeights);
  }
`;

export class VolumetricFogPass extends Pass {
  /** 0 = off … 1 = full. */
  strength = 0;
  private readonly source: DepthRenderPass;
  private readonly half = new THREE.WebGLRenderTarget(1, 1, { type: THREE.HalfFloatType, depthBuffer: false });
  private readonly march = new FullScreenQuad(
    new THREE.ShaderMaterial({
      uniforms: {
        tDepth: { value: null },
        tNear: { value: null },
        tFar: { value: null },
        uNearMat: { value: new THREE.Matrix4() },
        uFarMat: { value: new THREE.Matrix4() },
        uHasNear: { value: 0 },
        uHasFar: { value: 0 },
        uInvProj: { value: new THREE.Matrix4() },
        uCamWorld: { value: new THREE.Matrix4() },
        uCam: { value: new THREE.Vector3() },
        uSunDir: { value: new THREE.Vector3(0, 1, 0) },
        uDensity: { value: 0 },
        uFalloff: { value: 0.018 },
        uBase: { value: 0 },
        uSunOn: { value: 0 },
        uLamps: { value: Array.from({ length: LAMPS }, () => new THREE.Vector4()) },
        uLampCount: { value: 0 },
      },
      vertexShader: VERTEX,
      fragmentShader: /* glsl */ `
        uniform sampler2D tDepth;
        uniform sampler2DShadow tNear;
        uniform sampler2DShadow tFar;
        uniform mat4 uNearMat;
        uniform mat4 uFarMat;
        uniform float uHasNear;
        uniform float uHasFar;
        uniform mat4 uInvProj;
        uniform mat4 uCamWorld;
        uniform vec3 uCam;
        uniform vec3 uSunDir;
        uniform float uDensity;
        uniform float uFalloff;
        uniform float uBase;
        uniform float uSunOn;
        uniform vec4 uLamps[${LAMPS}];
        uniform int uLampCount;
        varying vec2 vUv;
        float sunAt(vec3 p) {
          if (uHasNear > 0.5) {
            vec3 s = (uNearMat * vec4(p, 1.0)).xyz;
            if (all(greaterThan(s, vec3(0.02))) && all(lessThan(s, vec3(0.98)))) return texture(tNear, s);
          }
          if (uHasFar > 0.5) {
            vec3 s = (uFarMat * vec4(p, 1.0)).xyz;
            if (all(greaterThan(s, vec3(0.0))) && all(lessThan(s, vec3(1.0)))) return texture(tFar, s);
          }
          return 1.0;
        }
        void main() {
          float d = texture2D(tDepth, vUv).r;
          vec4 v = uInvProj * vec4(vUv * 2.0 - 1.0, d * 2.0 - 1.0, 1.0);
          vec3 view = v.xyz / v.w;
          vec3 world = (uCamWorld * vec4(view, 1.0)).xyz;
          vec3 ray = world - uCam;
          float len = length(ray);
          vec3 dir = ray / max(len, 1e-4);
          float dist = d >= 0.99999 ? 320.0 : min(len, 320.0);
          // A fixed per-pixel offset for the steps (interleaved gradient noise): no banding, and
          // the upscale's taps smooth the grain away.
          float jitter = fract(52.9829189 * fract(dot(gl_FragCoord.xy, vec2(0.06711056, 0.00583715))));
          const int STEPS = 32;
          float stepLen = dist / float(STEPS);
          float lit = 0.0;
          float through = 1.0;
          if (uSunOn > 0.5) {
            for (int i = 0; i < STEPS; i++) {
              vec3 p = uCam + dir * ((float(i) + jitter) * stepLen);
              float density = uDensity * exp(-uFalloff * max(p.y - uBase, 0.0));
              lit += through * density * stepLen * sunAt(p);
              through *= exp(-density * stepLen);
            }
          }
          // Street lamps in the haze: light from a point falls off with the square of distance, and
          // along a ray its scattering adds up exactly to (atan(end) − atan(start)) / h, h being
          // how close the ray passes. Only up to what is in front (so a wall hides a lamp's glow).
          float lamps = 0.0;
          float lampLen = d >= 0.99999 ? 25.0 : len;
          for (int i = 0; i < ${LAMPS}; i++) {
            if (i >= uLampCount) break;
            vec4 L = uLamps[i];
            vec3 toL = L.xyz - uCam;
            float s0 = dot(toL, dir);
            float h = max(length(toL - dir * s0), 1.5); // (closer than this the exact formula blows up: a headlight beside you)
            float air = uDensity * exp(-uFalloff * max(L.y - uBase, 0.0));
            lamps += L.w * air * (atan((lampLen - s0) / h) - atan(-s0 / h)) / h;
          }
          // Henyey-Greenstein: haze throws most light forwards (looking towards the sun), a little
          // all round.
          float g = 0.62;
          float c = dot(dir, uSunDir);
          float phase = (1.0 - g * g) / pow(1.0 + g * g - 2.0 * g * c, 1.5) * 0.08 + 0.1;
          gl_FragColor = vec4(lit * phase, -view.z, lamps, 1.0);
        }`,
      depthTest: false,
      depthWrite: false,
    }),
  );
  /**
   * What the height fog pass needs to add this light (it is added there, not in a full-screen
   * pass of its own): shared uniform objects, see VOL_COMPOSITE_GLSL.
   */
  readonly composite = {
    tVolHalf: { value: null as THREE.Texture | null },
    uVolTexel: { value: new THREE.Vector2() },
    uVolSunColor: { value: new THREE.Color() },
    uVolStrength: { value: 0 },
    uVolLampColor: { value: new THREE.Color(1.0, 0.72, 0.42) },
    uVolOn: { value: 0 },
  };

  constructor(source: DepthRenderPass) {
    super();
    this.source = source;
    this.needsSwap = false; // it only fills its own half-size buffer
  }

  override setSize(width: number, height: number): void {
    this.half.setSize(Math.max(1, Math.round(width / 2)), Math.max(1, Math.round(height / 2)));
  }

  /**
   * Each frame: the camera; the sun (direction towards it, and its light's colour); the two
   * shadow-casting lights (near: the sun, far: the far-shadow light); the fog (density per metre
   * at the base, thinning with height by falloff, base height) and how strong the beams are.
   */
  set(camera: THREE.PerspectiveCamera, sunDir: THREE.Vector3, sunColor: THREE.Color, near: THREE.DirectionalLight, far: THREE.DirectionalLight | null, density: number, falloff: number, base: number, strength: number): void {
    const m = (this.march.material as THREE.ShaderMaterial).uniforms;
    m.uInvProj.value.copy(camera.projectionMatrixInverse);
    m.uCamWorld.value.copy(camera.matrixWorld);
    m.uCam.value.setFromMatrixPosition(camera.matrixWorld);
    m.uSunDir.value.copy(sunDir).normalize();
    const nearMap = near.castShadow ? near.shadow.map?.depthTexture ?? null : null;
    const farMap = far && far.castShadow && far.visible ? far.shadow.map?.depthTexture ?? null : null;
    m.tNear.value = nearMap;
    m.uHasNear.value = nearMap ? 1 : 0;
    m.uNearMat.value.copy(near.shadow.matrix);
    m.tFar.value = farMap;
    m.uHasFar.value = farMap ? 1 : 0;
    if (far) m.uFarMat.value.copy(far.shadow.matrix);
    m.uDensity.value = density;
    m.uFalloff.value = falloff;
    m.uBase.value = base;
    this.composite.uVolSunColor.value.copy(sunColor);
    this.strength = strength;
    const sunOn = strength > 0.001 && (nearMap !== null || farMap !== null);
    m.uSunOn.value = sunOn ? 1 : 0;
    this.enabled = density > 0 && (sunOn || m.uLampCount.value > 0);
    this.composite.uVolOn.value = this.enabled ? 1 : 0;
  }

  /**
   * The street lamps lighting the haze: (x, y, z, brightness) of the nearest, at most `LAMPS`.
   * Brightness 0 turns them off (by day).
   */
  setLamps(lamps: readonly THREE.Vector4[], count: number): void {
    const m = (this.march.material as THREE.ShaderMaterial).uniforms;
    const slots = m.uLamps.value as THREE.Vector4[];
    const n = Math.min(count, LAMPS);
    for (let i = 0; i < n; i++) slots[i].copy(lamps[i]);
    m.uLampCount.value = n;
  }

  override render(renderer: THREE.WebGLRenderer): void {
    const m = (this.march.material as THREE.ShaderMaterial).uniforms;
    m.tDepth.value = this.source.depth;
    const before = renderer.getRenderTarget();
    renderer.setRenderTarget(this.half);
    this.march.render(renderer);
    renderer.setRenderTarget(before);
    const u = this.composite;
    u.tVolHalf.value = this.half.texture;
    u.uVolTexel.value.set(1 / this.half.width, 1 / this.half.height);
    u.uVolStrength.value = this.strength;
  }

  override dispose(): void {
    this.half.dispose();
    this.march.dispose();
  }
}
