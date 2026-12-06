import * as THREE from 'three';
import { FullScreenQuad, Pass } from 'three/addons/postprocessing/Pass.js';

const VERTEX = 'varying vec2 vUv; void main() { vUv = uv; gl_Position = vec4(position.xy, 0.0, 1.0); }';

/**
 * Bounce light, a cheap cousin of Unreal's Lumen: light that hits a surface bounces off it in
 * that surface's colour, so a sunlit road warms the shaded wall beside it, a red shopfront tints
 * the pavement, a bright courtyard lifts the shade under a balcony. The picture is shrunk to an
 * eighth and blurred wide (what each spot "sees" around it), and that soft light is added back
 * to the darker parts of the picture, tinted by each spot's own colour. Daylight mostly.
 *
 * The same blurred buffer also carries how much bright light (lamps, headlights, signs) is
 * around each spot, which lights up dirt on the lens at night, as Unreal's lens dirt mask does:
 * smudges and specks glow faintly wherever a bright light sits behind them.
 *
 * This pass only fills its small buffers; the final camera pass adds the result
 * (BOUNCE_COMPOSITE_GLSL with the `composite` uniforms), saving a full-screen pass.
 */
/** Declarations for the composite (the final pass already has `uAspect`, the picture's aspect ratio). */
export const BOUNCE_COMPOSITE_PARS = /* glsl */ `
  uniform sampler2D tBounce;
  uniform sampler2D tGlow;
  uniform float uBStrength;
  uniform float uDirt;
  uniform float uLocal;
  uniform float uMean;
  float nkDirtHash(vec2 p) { return fract(sin(dot(p, vec2(12.9898, 78.233))) * 43758.5453); }
  // Smudges (big, soft) and specks (small) scattered over the lens.
  float nkLensDirt(vec2 uv) {
    vec2 d = uv * vec2(uAspect, 1.0);
    float dirt = 0.0;
    for (int k = 0; k < 3; k++) {
      float scale = k == 0 ? 3.2 : (k == 1 ? 7.0 : 16.0);
      vec2 g = d * scale + float(k) * 13.7;
      vec2 cell = floor(g);
      vec2 f = fract(g) - 0.5;
      vec2 off = vec2(nkDirtHash(cell + 3.1), nkDirtHash(cell + 7.7)) - 0.5;
      float radius = (k == 0 ? 0.42 : (k == 1 ? 0.26 : 0.12)) * (0.45 + 0.55 * nkDirtHash(cell + 11.3));
      float on = step(k == 2 ? 0.62 : 0.48, nkDirtHash(cell + float(k) * 17.0));
      dirt += on * smoothstep(radius, radius * (k == 2 ? 0.5 : 0.15), length(f - off * 0.45)) * (k == 0 ? 0.5 : (k == 1 ? 0.4 : 0.6));
    }
    return dirt;
  }
`;
/** Applies local exposure, bounce light and lens dirt to the colour `c` at `vUv` (in the final pass). */
export const BOUNCE_COMPOSITE_GLSL = /* glsl */ `
  if (uBStrength > 0.001 || uLocal > 0.001) {
    vec4 nkBlurred = texture2D(tBounce, vUv);
    vec3 nkAround = nkBlurred.rgb;
    float nkL = dot(c, vec3(0.2126, 0.7152, 0.0722));
    // Local exposure: how bright this part of the picture is (the blurred light around,
    // leaning on the pixel's own where the two differ a lot, so the edge between a dark
    // building and a bright sky gets no halo), against the whole picture's average.
    if (uLocal > 0.001) {
      float la = log(max(dot(nkAround, vec3(0.2126, 0.7152, 0.0722)), 1e-4));
      float lp = log(max(nkL, 1e-4));
      float region = mix(la, lp, smoothstep(0.7, 2.2, abs(lp - la)) * 0.7);
      float away = log(max(uMean, 1e-4)) - region; // > 0 darker than average, < 0 brighter
      float adjust = away > 0.0 ? away * 0.2 : away * 0.28;
      float gain = exp(clamp(adjust * uLocal, -0.45, 0.35));
      c *= gain;
      nkL *= gain;
    }
    // The spot's own colour (its "albedo" as far as the picture tells), so the bounce takes
    // its tint: a grey wall picks up the warm road, not the road's brightness alone.
    vec3 nkAlbedo = c / max(nkL, 0.04) * 0.5;
    float nkShade = 1.0 - smoothstep(0.05, 0.55, nkL);
    c += nkAround * mix(vec3(0.5), nkAlbedo, 0.6) * nkShade * uBStrength * 0.2;
    // Lens dirt lit by the bright lights around (tinted by them, a little warm).
    if (uDirt > 0.001) {
      float lit = texture2D(tGlow, vUv).a;
      vec3 tint = normalize(nkAround + 0.001) * 1.2;
      c += mix(vec3(1.0, 0.88, 0.7), tint, 0.5) * nkLensDirt(vUv) * lit * uDirt * 6.0;
    }
  }
`;

export class BounceLightPass extends Pass {
  /** 0 = off … 1 = full. */
  strength = 0;
  /** Lens dirt lit by bright lights: 0 = off … 1 = full (night). */
  dirt = 0;
  /**
   * Local exposure, as Unreal 5 has it: dark areas are opened up a little and bright ones held
   * back, judged against the picture's average brightness, so a bright sky keeps its clouds and
   * deep shade keeps its detail. 0 = off … 1 = full.
   */
  local = 0;
  /** The picture's average brightness (geometric mean, from the auto exposure). */
  mean = 0.17;
  private readonly a = new THREE.WebGLRenderTarget(1, 1, { type: THREE.HalfFloatType, depthBuffer: false });
  private readonly b = new THREE.WebGLRenderTarget(1, 1, { type: THREE.HalfFloatType, depthBuffer: false });
  /** A much smaller, wider-blurred copy: how much bright light is around, for the lens dirt. */
  private readonly c = new THREE.WebGLRenderTarget(1, 1, { type: THREE.HalfFloatType, depthBuffer: false });
  private readonly d = new THREE.WebGLRenderTarget(1, 1, { type: THREE.HalfFloatType, depthBuffer: false });
  private readonly copy = new FullScreenQuad(
    new THREE.ShaderMaterial({
      uniforms: { tDiffuse: { value: null }, uTexel: { value: new THREE.Vector2() } },
      vertexShader: VERTEX,
      // Each small pixel covers 8 × 8 of the picture: 4 × 4 samples (each blending 2 × 2).
      // rgb: their average (capped); alpha: the brightest light among them, so a small lamp or
      // headlight is not missed by the shrinking.
      fragmentShader: /* glsl */ `
        uniform sampler2D tDiffuse;
        uniform vec2 uTexel;
        varying vec2 vUv;
        void main() {
          vec3 sum = vec3(0.0);
          float bright = 0.0;
          for (int y = 0; y < 4; y++) {
            for (int x = 0; x < 4; x++) {
              vec3 c = texture2D(tDiffuse, vUv + (vec2(float(x), float(y)) * 2.0 - 3.0) * uTexel).rgb;
              sum += min(c, vec3(3.0));
              bright = max(bright, dot(c, vec3(0.2126, 0.7152, 0.0722)));
            }
          }
          gl_FragColor = vec4(sum / 16.0, min(max(bright - 0.45, 0.0), 6.0));
        }`,
      depthTest: false,
      depthWrite: false,
    }),
  );
  private readonly blur = new FullScreenQuad(
    new THREE.ShaderMaterial({
      uniforms: { tSource: { value: null }, uDir: { value: new THREE.Vector2() } },
      vertexShader: VERTEX,
      fragmentShader: /* glsl */ `
        uniform sampler2D tSource;
        uniform vec2 uDir;
        varying vec2 vUv;
        void main() {
          vec4 c = texture2D(tSource, vUv);
          float total = 1.0;
          for (int i = 1; i <= 4; i++) {
            float w = exp(-float(i * i) * 0.12);
            c += (texture2D(tSource, vUv + uDir * float(i)) + texture2D(tSource, vUv - uDir * float(i))) * w;
            total += 2.0 * w;
          }
          gl_FragColor = c / total;
        }`,
      depthTest: false,
      depthWrite: false,
    }),
  );
  /**
   * What the final camera pass needs to add all this (it is added there, not in a full-screen
   * pass of its own: each of those cost 1–2 ms). Shared uniform objects: give them to that pass.
   */
  readonly composite = {
    tBounce: { value: null as THREE.Texture | null },
    tGlow: { value: null as THREE.Texture | null },
    uBStrength: { value: 0 },
    uDirt: { value: 0 },
    uLocal: { value: 0 },
    uMean: { value: 0.17 },
  };

  constructor() {
    super();
    this.needsSwap = false; // it only fills its own small buffers
  }

  override setSize(width: number, height: number): void {
    this.a.setSize(Math.max(1, Math.round(width / 8)), Math.max(1, Math.round(height / 8)));
    this.b.setSize(this.a.width, this.a.height);
    this.c.setSize(Math.max(1, Math.round(width / 32)), Math.max(1, Math.round(height / 32)));
    this.d.setSize(this.c.width, this.c.height);
  }

  override render(renderer: THREE.WebGLRenderer, _writeBuffer: THREE.WebGLRenderTarget, readBuffer: THREE.WebGLRenderTarget): void {
    const out = this.composite;
    const on = this.strength > 0.001 || this.dirt > 0.001 || this.local > 0.001;
    out.uBStrength.value = on ? this.strength : 0;
    out.uLocal.value = on ? this.local : 0;
    out.uDirt.value = 0;
    out.uMean.value = this.mean;
    if (!on) return;
    const before = renderer.getRenderTarget();
    const copy = this.copy.material as THREE.ShaderMaterial;
    copy.uniforms.tDiffuse.value = readBuffer.texture;
    copy.uniforms.uTexel.value.set(1 / readBuffer.width, 1 / readBuffer.height);
    renderer.setRenderTarget(this.a);
    this.copy.render(renderer);
    // Wide blur: across, then down, twice (in pixels of the small buffer, growing).
    const blur = this.blur.material as THREE.ShaderMaterial;
    for (const reach of [1.5, 3]) {
      blur.uniforms.tSource.value = this.a.texture;
      blur.uniforms.uDir.value.set(reach / this.a.width, 0);
      renderer.setRenderTarget(this.b);
      this.blur.render(renderer);
      blur.uniforms.tSource.value = this.b.texture;
      blur.uniforms.uDir.value.set(0, reach / this.a.height);
      renderer.setRenderTarget(this.a);
      this.blur.render(renderer);
    }
    out.tBounce.value = this.a.texture;
    if (this.dirt > 0.001) {
      // Shrink again (blurring on the way) and blur wide: a bright light lights up dirt across
      // a good part of the lens, not only right where it is.
      blur.uniforms.tSource.value = this.a.texture;
      blur.uniforms.uDir.value.set(2 / this.a.width, 0);
      renderer.setRenderTarget(this.c);
      this.blur.render(renderer);
      for (const reach of [1.5, 3]) {
        blur.uniforms.tSource.value = this.c.texture;
        blur.uniforms.uDir.value.set(reach / this.c.width, 0);
        renderer.setRenderTarget(this.d);
        this.blur.render(renderer);
        blur.uniforms.tSource.value = this.d.texture;
        blur.uniforms.uDir.value.set(0, reach / this.c.height);
        renderer.setRenderTarget(this.c);
        this.blur.render(renderer);
      }
      out.tGlow.value = this.c.texture;
      out.uDirt.value = this.dirt;
    }
    renderer.setRenderTarget(before);
  }

  override dispose(): void {
    this.a.dispose();
    this.b.dispose();
    this.c.dispose();
    this.d.dispose();
    this.copy.dispose();
    this.blur.dispose();
  }
}
