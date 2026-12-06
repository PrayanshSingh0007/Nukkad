import * as THREE from 'three';
import { FullScreenQuad, Pass } from 'three/addons/postprocessing/Pass.js';

const VERTEX = 'varying vec2 vUv; void main() { vUv = uv; gl_Position = vec4(position.xy, 0.0, 1.0); }';

/**
 * Anamorphic light streaks, as film shot through anamorphic lenses (and Unreal's lens flares)
 * draws them: bright lamps and headlights smear into a thin, bluish horizontal line. Done on a
 * small buffer of its own: the bright parts are picked out at a quarter of the width and an
 * eighth of the height (so a line stays thin), stretched sideways by six blur steps of growing
 * reach; the final camera pass adds them over the picture (STREAK_COMPOSITE_GLSL).
 */
export const STREAK_COMPOSITE_PARS = /* glsl */ `
  uniform sampler2D tStreak;
  uniform float uStreak;
`;
/** Adds the streaks to the colour `c` at `vUv` (in the final pass). */
export const STREAK_COMPOSITE_GLSL = /* glsl */ `
  if (uStreak > 0.001) {
    vec3 nkS = texture2D(tStreak, vUv).rgb;
    // Bluish, like a coated anamorphic lens; the colour of the light shows through a little.
    float nkSl = dot(nkS, vec3(0.2126, 0.7152, 0.0722));
    c += mix(vec3(nkSl) * vec3(0.45, 0.68, 1.0), nkS, 0.25) * uStreak;
  }
`;

export class StreakPass extends Pass {
  /** 0 = off … 1 = full (night), more in rain. */
  strength = 0;
  private readonly a = new THREE.WebGLRenderTarget(1, 1, { type: THREE.HalfFloatType, depthBuffer: false });
  private readonly b = new THREE.WebGLRenderTarget(1, 1, { type: THREE.HalfFloatType, depthBuffer: false });
  private readonly pick = new FullScreenQuad(
    new THREE.ShaderMaterial({
      uniforms: { tDiffuse: { value: null }, uThreshold: { value: 0.6 } },
      vertexShader: VERTEX,
      fragmentShader: /* glsl */ `
        uniform sampler2D tDiffuse;
        uniform float uThreshold;
        varying vec2 vUv;
        void main() {
          vec3 c = texture2D(tDiffuse, vUv).rgb;
          float l = dot(c, vec3(0.2126, 0.7152, 0.0722));
          gl_FragColor = vec4(min(c * (max(l - uThreshold, 0.0) / max(l, 0.001)), vec3(6.0)), 1.0);
        }`,
      depthTest: false,
      depthWrite: false,
    }),
  );
  private readonly blur = new FullScreenQuad(
    new THREE.ShaderMaterial({
      uniforms: { tSource: { value: null }, uStep: { value: 0 } },
      vertexShader: VERTEX,
      fragmentShader: /* glsl */ `
        uniform sampler2D tSource;
        uniform float uStep;
        varying vec2 vUv;
        void main() {
          vec3 c = texture2D(tSource, vUv).rgb * 0.36;
          c += (texture2D(tSource, vUv + vec2(uStep, 0.0)).rgb + texture2D(tSource, vUv - vec2(uStep, 0.0)).rgb) * 0.22;
          c += (texture2D(tSource, vUv + vec2(uStep * 2.0, 0.0)).rgb + texture2D(tSource, vUv - vec2(uStep * 2.0, 0.0)).rgb) * 0.1;
          gl_FragColor = vec4(c, 1.0);
        }`,
      depthTest: false,
      depthWrite: false,
    }),
  );
  /** What the final camera pass needs to add the streaks (STREAK_COMPOSITE_GLSL). */
  readonly composite = {
    tStreak: { value: null as THREE.Texture | null },
    uStreak: { value: 0 },
  };

  constructor() {
    super();
    this.needsSwap = false; // it only fills its own small buffers
  }

  override setSize(width: number, height: number): void {
    const w = Math.max(1, Math.round(width / 4));
    const h = Math.max(1, Math.round(height / 8));
    this.a.setSize(w, h);
    this.b.setSize(w, h);
  }

  override render(renderer: THREE.WebGLRenderer, _writeBuffer: THREE.WebGLRenderTarget, readBuffer: THREE.WebGLRenderTarget): void {
    this.composite.uStreak.value = 0;
    if (this.strength <= 0.001) return;
    const before = renderer.getRenderTarget();
    (this.pick.material as THREE.ShaderMaterial).uniforms.tDiffuse.value = readBuffer.texture;
    renderer.setRenderTarget(this.a);
    this.pick.render(renderer);
    // Stretch sideways: each step reaches twice as far (texels of the small buffer).
    const blurMaterial = this.blur.material as THREE.ShaderMaterial;
    let from = this.a;
    let to = this.b;
    for (let i = 0; i < 6; i++) {
      blurMaterial.uniforms.tSource.value = from.texture;
      blurMaterial.uniforms.uStep.value = (2 ** i) / this.a.width;
      renderer.setRenderTarget(to);
      this.blur.render(renderer);
      [from, to] = [to, from];
    }
    this.composite.tStreak.value = from.texture;
    this.composite.uStreak.value = this.strength;
    renderer.setRenderTarget(before);
  }

  override dispose(): void {
    this.a.dispose();
    this.b.dispose();
    this.pick.dispose();
    this.blur.dispose();
  }
}
