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
 */
export class BounceLightPass extends Pass {
  /** 0 = off … 1 = full. */
  strength = 0;
  /** Lens dirt lit by bright lights: 0 = off … 1 = full (night). */
  dirt = 0;
  /** The aspect ratio of the picture (so the dirt specks stay round). */
  aspect = 1;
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
  private readonly add = new FullScreenQuad(
    new THREE.ShaderMaterial({
      uniforms: { tDiffuse: { value: null }, tBounce: { value: null }, tGlow: { value: null }, uStrength: { value: 0 }, uDirt: { value: 0 }, uAspect: { value: 1 }, uLocal: { value: 0 }, uMean: { value: 0.17 } },
      vertexShader: VERTEX,
      fragmentShader: /* glsl */ `
        uniform sampler2D tDiffuse;
        uniform sampler2D tBounce;
        uniform sampler2D tGlow;
        uniform float uStrength;
        uniform float uDirt;
        uniform float uAspect;
        uniform float uLocal;
        uniform float uMean;
        varying vec2 vUv;
        float hash(vec2 p) { return fract(sin(dot(p, vec2(12.9898, 78.233))) * 43758.5453); }
        // Smudges (big, soft) and specks (small) scattered over the lens.
        float lensDirt(vec2 uv) {
          vec2 d = uv * vec2(uAspect, 1.0);
          float dirt = 0.0;
          for (int k = 0; k < 3; k++) {
            float scale = k == 0 ? 3.2 : (k == 1 ? 7.0 : 16.0);
            vec2 g = d * scale + float(k) * 13.7;
            vec2 cell = floor(g);
            vec2 f = fract(g) - 0.5;
            vec2 off = vec2(hash(cell + 3.1), hash(cell + 7.7)) - 0.5;
            float radius = (k == 0 ? 0.42 : (k == 1 ? 0.26 : 0.12)) * (0.45 + 0.55 * hash(cell + 11.3));
            float on = step(k == 2 ? 0.62 : 0.48, hash(cell + float(k) * 17.0));
            dirt += on * smoothstep(radius, radius * (k == 2 ? 0.5 : 0.15), length(f - off * 0.45)) * (k == 0 ? 0.5 : (k == 1 ? 0.4 : 0.6));
          }
          return dirt;
        }
        void main() {
          vec3 c = texture2D(tDiffuse, vUv).rgb;
          vec4 blurred = texture2D(tBounce, vUv);
          vec3 around = blurred.rgb;
          float l = dot(c, vec3(0.2126, 0.7152, 0.0722));
          // Local exposure: how bright this part of the picture is (the blurred light around,
          // leaning on the pixel's own where the two differ a lot, so the edge between a dark
          // building and a bright sky gets no halo), against the whole picture's average.
          if (uLocal > 0.001) {
            float la = log(max(dot(around, vec3(0.2126, 0.7152, 0.0722)), 1e-4));
            float lp = log(max(l, 1e-4));
            float region = mix(la, lp, smoothstep(0.7, 2.2, abs(lp - la)) * 0.7);
            float away = log(max(uMean, 1e-4)) - region; // > 0 darker than average, < 0 brighter
            float adjust = away > 0.0 ? away * 0.2 : away * 0.28;
            float gain = exp(clamp(adjust * uLocal, -0.45, 0.35));
            c *= gain;
            l *= gain;
          }
          // The spot's own colour (its "albedo" as far as the picture tells), so the bounce takes
          // its tint: a grey wall picks up the warm road, not the road's brightness alone.
          vec3 albedo = c / max(l, 0.04) * 0.5;
          float shade = 1.0 - smoothstep(0.05, 0.55, l);
          c += around * mix(vec3(0.5), albedo, 0.6) * shade * uStrength * 0.2;
          // Lens dirt lit by the bright lights around (tinted by them, a little warm).
          if (uDirt > 0.001) {
            float lit = texture2D(tGlow, vUv).a;
            vec3 tint = normalize(around + 0.001) * 1.2;
            c += mix(vec3(1.0, 0.88, 0.7), tint, 0.5) * lensDirt(vUv) * lit * uDirt * 13.0;
          }
          gl_FragColor = vec4(c, 1.0);
        }`,
      depthTest: false,
      depthWrite: false,
    }),
  );

  override setSize(width: number, height: number): void {
    this.a.setSize(Math.max(1, Math.round(width / 8)), Math.max(1, Math.round(height / 8)));
    this.b.setSize(this.a.width, this.a.height);
    this.c.setSize(Math.max(1, Math.round(width / 32)), Math.max(1, Math.round(height / 32)));
    this.d.setSize(this.c.width, this.c.height);
  }

  override render(renderer: THREE.WebGLRenderer, writeBuffer: THREE.WebGLRenderTarget, readBuffer: THREE.WebGLRenderTarget): void {
    const add = this.add.material as THREE.ShaderMaterial;
    add.uniforms.tDiffuse.value = readBuffer.texture;
    add.uniforms.uStrength.value = this.strength;
    add.uniforms.uDirt.value = this.dirt;
    add.uniforms.uAspect.value = this.aspect;
    add.uniforms.uLocal.value = this.local;
    add.uniforms.uMean.value = this.mean;
    if (this.strength > 0.001 || this.dirt > 0.001 || this.local > 0.001) {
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
      add.uniforms.tBounce.value = this.a.texture;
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
        add.uniforms.tGlow.value = this.c.texture;
      }
    } else {
      add.uniforms.uStrength.value = 0;
      add.uniforms.uDirt.value = 0;
      add.uniforms.uLocal.value = 0;
    }
    renderer.setRenderTarget(this.renderToScreen ? null : writeBuffer);
    this.add.render(renderer);
  }

  override dispose(): void {
    this.a.dispose();
    this.b.dispose();
    this.c.dispose();
    this.d.dispose();
    this.copy.dispose();
    this.blur.dispose();
    this.add.dispose();
  }
}
