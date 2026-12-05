import * as THREE from 'three';
import { FullScreenQuad, Pass } from 'three/addons/postprocessing/Pass.js';
import type { DepthRenderPass } from './ssr.ts';
import { CLOUD_PATTERN_GLSL, CLOUD_SCALE_M } from '../atmosphere/cloudShadows.ts';

const VERTEX = 'varying vec2 vUv; void main() { vUv = uv; gl_Position = vec4(position.xy, 0.0, 1.0); }';
const N = 64;

/**
 * A tiling 3D noise for cloud shapes (made once, here, from numbers; nothing downloaded):
 * R: billowy Worley noise in three octaves (round, cauliflower-like lumps), G: finer Worley for
 * eating away the edges. 64³ texels, wrapping in every direction.
 */
function cloudNoise(): THREE.Data3DTexture {
  const data = new Uint8Array(N * N * N * 2);
  let seed = 12345;
  const random = (): number => {
    seed = (seed * 1664525 + 1013904223) >>> 0;
    return seed / 4294967296;
  };
  // Feature points: one per cell, for grids of 4, 8, 16 and 32 cells across.
  const grids = [4, 8, 16, 32].map((cells) => {
    const points = new Float32Array(cells * cells * cells * 3);
    for (let i = 0; i < points.length; i++) points[i] = random();
    return { cells, points };
  });
  const worley = (g: { cells: number; points: Float32Array }, x: number, y: number, z: number): number => {
    const c = g.cells;
    const fx = x * c;
    const fy = y * c;
    const fz = z * c;
    const ix = Math.floor(fx);
    const iy = Math.floor(fy);
    const iz = Math.floor(fz);
    let best = 9;
    for (let dz = -1; dz <= 1; dz++) {
      for (let dy = -1; dy <= 1; dy++) {
        for (let dx = -1; dx <= 1; dx++) {
          const cx = ix + dx;
          const cy = iy + dy;
          const cz = iz + dz;
          const w = ((((cx % c) + c) % c) + (((cy % c) + c) % c) * c + (((cz % c) + c) % c) * c * c) * 3;
          const px = cx + g.points[w] - fx;
          const py = cy + g.points[w + 1] - fy;
          const pz = cz + g.points[w + 2] - fz;
          const d = px * px + py * py + pz * pz;
          if (d < best) best = d;
        }
      }
    }
    return 1 - Math.min(1, Math.sqrt(best));
  };
  for (let z = 0; z < N; z++) {
    for (let y = 0; y < N; y++) {
      for (let x = 0; x < N; x++) {
        const u = (x + 0.5) / N;
        const v = (y + 0.5) / N;
        const w = (z + 0.5) / N;
        const shape = worley(grids[0], u, v, w) * 0.625 + worley(grids[1], u, v, w) * 0.25 + worley(grids[2], u, v, w) * 0.125;
        const detail = worley(grids[2], u, v, w) * 0.625 + worley(grids[3], u, v, w) * 0.375;
        const o = (x + y * N + z * N * N) * 2;
        data[o] = Math.round(Math.min(1, Math.max(0, shape)) * 255);
        data[o + 1] = Math.round(Math.min(1, Math.max(0, detail)) * 255);
      }
    }
  }
  const texture = new THREE.Data3DTexture(data, N, N, N);
  texture.format = THREE.RGFormat;
  texture.type = THREE.UnsignedByteType;
  texture.wrapS = texture.wrapT = texture.wrapR = THREE.RepeatWrapping;
  texture.minFilter = texture.magFilter = THREE.LinearFilter;
  texture.unpackAlignment = 1;
  texture.needsUpdate = true;
  return texture;
}

/**
 * Volumetric clouds, as Unreal draws them: a real layer of cumulus 1.2–2.6 km up, made of 3D
 * noise, that each sky pixel's ray marches through (40 steps). At every step the light still
 * reaching that bit of cloud from the sun is found by a short march towards the sun (self-
 * shadowing: bright tops, dark grey bellies), with forward scattering (silver linings round the
 * sun), the darker "powder" look of a cloud's edge seen from the shaded side, sky light from above
 * and, at night, the city's orange glow from below. They drift with the wind, close over in rain
 * and fade into the haze far off. Where they are comes from the cloud-shadow pattern, so each
 * shadow on the ground belongs to a cloud overhead. Worked out at a third of the size, then laid over the sky (not over
 * buildings). The sky's own flat puffy clouds are turned off while this runs.
 */
export class VolumetricCloudsPass extends Pass {
  private readonly source: DepthRenderPass;
  private readonly noise = cloudNoise();
  private readonly half = new THREE.WebGLRenderTarget(1, 1, { type: THREE.HalfFloatType, depthBuffer: false });
  private readonly march = new FullScreenQuad(
    new THREE.ShaderMaterial({
      uniforms: {
        tNoise: { value: this.noise },
        uInvProj: { value: new THREE.Matrix4() },
        uCamWorld: { value: new THREE.Matrix4() },
        uCam: { value: new THREE.Vector3() },
        uSunDir: { value: new THREE.Vector3(0, 1, 0) },
        uSunColor: { value: new THREE.Color() },
        uSkyTop: { value: new THREE.Color() },
        uHorizon: { value: new THREE.Color() },
        uCityGlow: { value: new THREE.Color() },
        uOffset: { value: new THREE.Vector2() },
        uThreshold: { value: 0.68 },
        uDark: { value: 0 },
        uFlash: { value: 0 },
        uBase: { value: 0 },
      },
      vertexShader: VERTEX,
      fragmentShader: /* glsl */ `
        precision highp sampler3D;
        uniform sampler3D tNoise;
        uniform mat4 uInvProj;
        uniform mat4 uCamWorld;
        uniform vec3 uCam;
        uniform vec3 uSunDir;
        uniform vec3 uSunColor;
        uniform vec3 uSkyTop;
        uniform vec3 uHorizon;
        uniform vec3 uCityGlow;
        uniform vec2 uOffset;
        uniform float uThreshold;
        uniform float uDark;
        uniform float uFlash;
        uniform float uBase;
        varying vec2 vUv;
        const float BOTTOM = 1200.0;
        const float TOP = 2600.0;
        // The 3D shapes repeat a whole number of times in the cloud pattern's own repeat, so the
        // wind offset can wrap without a jump.
        const float SHAPE_M = ${(CLOUD_SCALE_M * 256 / 40).toFixed(1)};
        const float DETAIL_M = ${(CLOUD_SCALE_M * 256 / 200).toFixed(1)};
        ${CLOUD_PATTERN_GLSL}
        /** How much of the sky is cloud over this point's ground footprint (0–1). */
        float coverAt(vec3 p) {
          vec2 foot = p.xz - uSunDir.xz / max(uSunDir.y, 0.25) * (p.y - uBase);
          return smoothstep(uThreshold - 0.05, uThreshold + 0.12, nkCloudPattern(foot, uOffset));
        }
        // Where the cloud is, 0 = clear air … about 1 = thick.
        float cloudAt(vec3 p, float coverHere, bool detailed) {
          float h = clamp((p.y - uBase - BOTTOM) / (TOP - BOTTOM), 0.0, 1.0);
          vec3 q = vec3(p.x + uOffset.x, p.y, p.z + uOffset.y);
          // Where clouds are comes from the same drifting pattern as the cloud shadows on the
          // ground (coverAt): this bit of cloud is over the ground point the sun would cast it onto,
          // so every shadow belongs to a cloud overhead.
          // Cumulus profile: a flat base, a rounded top that narrows.
          float profile = smoothstep(0.0, 0.08, h) * (1.0 - smoothstep(0.5, 1.0, h));
          float cover = coverHere * profile;
          // The noise sits mostly between 0.3 and 0.7: stretched to 0–1 first.
          float shape = clamp((texture(tNoise, q / SHAPE_M).r - 0.3) / 0.4, 0.0, 1.0);
          float d = clamp((shape - (1.0 - cover)) / max(cover, 0.05), 0.0, 1.0);
          if (detailed && d > 0.0) {
            float detail = clamp((texture(tNoise, q / DETAIL_M + vec3(0.0, 0.0, 0.31)).g - 0.3) / 0.4, 0.0, 1.0);
            d = clamp(d - (1.0 - detail) * 0.32 * (1.0 - h * 0.5), 0.0, 1.0);
          }
          return d;
        }
        float hg(float c, float g) { return (1.0 - g * g) / pow(1.0 + g * g - 2.0 * g * c, 1.5) / 12.566; }
        void main() {
          vec4 v = uInvProj * vec4(vUv * 2.0 - 1.0, 1.0, 1.0);
          vec3 dir = normalize((uCamWorld * vec4(v.xyz / v.w, 0.0)).xyz);
          if (dir.y < 0.01) { gl_FragColor = vec4(0.0); return; }
          float t0 = (uBase + BOTTOM - uCam.y) / dir.y;
          float t1 = (uBase + TOP - uCam.y) / dir.y;
          t1 = min(t1, t0 + 9000.0);
          if (t0 > 60000.0) { gl_FragColor = vec4(0.0); return; }
          const int STEPS = 32;
          float stepLen = (t1 - t0) / float(STEPS);
          float jitter = fract(52.9829189 * fract(dot(gl_FragCoord.xy, vec2(0.06711056, 0.00583715))));
          float c = dot(dir, uSunDir);
          float phase = mix(hg(c, 0.62), hg(c, -0.25), 0.35) * 12.566;
          vec3 light = vec3(0.0);
          float through = 1.0;
          float toward = 0.0;
          float sigma = 0.0042 * (1.0 + uDark * 1.5);
          for (int i = 0; i < STEPS; i++) {
            vec3 p = uCam + dir * (t0 + (float(i) + jitter) * stepLen);
            float coverHere = coverAt(p);
            float d = cloudAt(p, coverHere, true);
            if (d <= 0.001) continue;
            // Light reaching this point from the sun: 4 steps towards it, growing.
            // (Deep inside, once little of what is behind still shows, the last answer is kept.)
            if (through > 0.3) {
              toward = 0.0;
              float ls = 60.0;
              vec3 lp = p;
              for (int k = 0; k < 4; k++) {
                lp += uSunDir * ls;
                toward += cloudAt(lp, coverHere, false) * ls; // same footprint: it lies along the sun
                ls *= 1.9;
              }
            }
            float h = clamp((p.y - uBase - BOTTOM) / (TOP - BOTTOM), 0.0, 1.0);
            float sun = exp(-toward * sigma) * (1.0 - exp(-d * stepLen * sigma * 2.0)) * 2.0; // Beer + powder
            vec3 lit = uSunColor * sun * phase * (1.0 - uDark * 0.8)
              + uSkyTop * (0.45 + 0.55 * h) * 1.1 * (1.0 - uDark * 0.45)
              + uCityGlow * (1.0 - h)
              + vec3(0.75, 0.8, 1.0) * uFlash * 3.0;
            float a = 1.0 - exp(-d * sigma * stepLen);
            light += through * a * lit;
            through *= 1.0 - a;
            if (through < 0.02) break;
          }
          // Far clouds fade into the horizon haze.
          float haze = 1.0 - exp(-t0 / 22000.0);
          float alpha = (1.0 - through);
          light = mix(light, uHorizon * alpha, haze);
          alpha *= smoothstep(0.01, 0.06, dir.y);
          light *= smoothstep(0.01, 0.06, dir.y);
          gl_FragColor = vec4(light, alpha);
        }`,
      depthTest: false,
      depthWrite: false,
    }),
  );
  private readonly add = new FullScreenQuad(
    new THREE.ShaderMaterial({
      uniforms: { tDiffuse: { value: null }, tDepth: { value: null }, tClouds: { value: null }, uCloudTexel: { value: new THREE.Vector2() } },
      vertexShader: VERTEX,
      fragmentShader: /* glsl */ `
        uniform sampler2D tDiffuse;
        uniform sampler2D tDepth;
        uniform sampler2D tClouds;
        uniform vec2 uCloudTexel;
        varying vec2 vUv;
        void main() {
          vec4 c = texture2D(tDiffuse, vUv);
          if (texture2D(tDepth, vUv).r < 0.99999) { gl_FragColor = c; return; }
          // A soft 3 × 3 tent over the small picture: hides the grain of the per-pixel step offsets.
          vec4 cloud = vec4(0.0);
          for (int y = -1; y <= 1; y++) {
            for (int x = -1; x <= 1; x++) {
              float w = (x == 0 ? 2.0 : 1.0) * (y == 0 ? 2.0 : 1.0);
              cloud += texture2D(tClouds, vUv + vec2(float(x), float(y)) * uCloudTexel) * w;
            }
          }
          cloud /= 16.0;
          gl_FragColor = vec4(c.rgb * (1.0 - cloud.a) + cloud.rgb, c.a);
        }`,
      depthTest: false,
      depthWrite: false,
    }),
  );

  constructor(source: DepthRenderPass) {
    super();
    this.source = source;
  }

  override setSize(width: number, height: number): void {
    this.half.setSize(Math.max(1, Math.round(width / 3)), Math.max(1, Math.round(height / 3)));
  }

  /**
   * Each frame: the camera; the sun (direction towards it, its light); the sky's colours; the
   * city's glow on the cloud base (night); the cloud pattern's wind offset and threshold (from
   * the cloud shadows, lower = more cloud); how dark (rain, night); lightning (0–1); the ground level.
   */
  set(camera: THREE.PerspectiveCamera, sunDir: THREE.Vector3, sunColor: THREE.Color, top: THREE.Color, horizon: THREE.Color, cityGlow: THREE.Color, offset: THREE.Vector2, threshold: number, dark: number, flash: number, ground: number): void {
    const u = (this.march.material as THREE.ShaderMaterial).uniforms;
    u.uInvProj.value.copy(camera.projectionMatrixInverse);
    u.uCamWorld.value.copy(camera.matrixWorld);
    u.uCam.value.setFromMatrixPosition(camera.matrixWorld);
    u.uSunDir.value.copy(sunDir).normalize();
    u.uSunColor.value.copy(sunColor);
    u.uSkyTop.value.copy(top);
    u.uHorizon.value.copy(horizon);
    u.uCityGlow.value.copy(cityGlow);
    u.uOffset.value.copy(offset);
    u.uThreshold.value = threshold;
    u.uDark.value = dark;
    u.uFlash.value = flash;
    u.uBase.value = ground;
  }

  override render(renderer: THREE.WebGLRenderer, writeBuffer: THREE.WebGLRenderTarget, readBuffer: THREE.WebGLRenderTarget): void {
    renderer.setRenderTarget(this.half);
    this.march.render(renderer);
    const a = (this.add.material as THREE.ShaderMaterial).uniforms;
    a.tDiffuse.value = readBuffer.texture;
    a.tDepth.value = this.source.depth;
    a.tClouds.value = this.half.texture;
    a.uCloudTexel.value.set(1 / this.half.width, 1 / this.half.height);
    renderer.setRenderTarget(this.renderToScreen ? null : writeBuffer);
    this.add.render(renderer);
  }

  override dispose(): void {
    this.noise.dispose();
    this.half.dispose();
    this.march.dispose();
    this.add.dispose();
  }
}
