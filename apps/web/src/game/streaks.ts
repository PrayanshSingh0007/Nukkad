import * as THREE from 'three';
import { FullScreenQuad, Pass } from 'three/addons/postprocessing/Pass.js';

const VERTEX = 'varying vec2 vUv; void main() { vUv = uv; gl_Position = vec4(position.xy, 0.0, 1.0); }';

/**
 * Anamorphic light streaks, as film shot through anamorphic lenses (and Unreal's lens flares)
 * draws them: bright lamps and headlights smear into a thin, bluish horizontal line. Done on a
 * small buffer of its own: the bright parts are picked out at a quarter of the width and an
 * eighth of the height (so a line stays thin), stretched sideways by six blur steps of growing
 * reach, then added over the picture.
 */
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
  private readonly add = new FullScreenQuad(
    new THREE.ShaderMaterial({
      uniforms: { tDiffuse: { value: null }, tStreak: { value: null }, uStrength: { value: 0 } },
      vertexShader: VERTEX,
      fragmentShader: /* glsl */ `
        uniform sampler2D tDiffuse;
        uniform sampler2D tStreak;
        uniform float uStrength;
        varying vec2 vUv;
        void main() {
          vec3 c = texture2D(tDiffuse, vUv).rgb;
          vec3 s = texture2D(tStreak, vUv).rgb;
          // Bluish, like a coated anamorphic lens; the colour of the light shows through a little.
          float l = dot(s, vec3(0.2126, 0.7152, 0.0722));
          c += mix(vec3(l) * vec3(0.45, 0.68, 1.0), s, 0.25) * uStrength;
          gl_FragColor = vec4(c, 1.0);
        }`,
      depthTest: false,
      depthWrite: false,
    }),
  );

  override setSize(width: number, height: number): void {
    const w = Math.max(1, Math.round(width / 4));
    const h = Math.max(1, Math.round(height / 8));
    this.a.setSize(w, h);
    this.b.setSize(w, h);
  }

  override render(renderer: THREE.WebGLRenderer, writeBuffer: THREE.WebGLRenderTarget, readBuffer: THREE.WebGLRenderTarget): void {
    const addMaterial = this.add.material as THREE.ShaderMaterial;
    addMaterial.uniforms.tDiffuse.value = readBuffer.texture;
    addMaterial.uniforms.uStrength.value = this.strength;
    if (this.strength > 0.001) {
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
      addMaterial.uniforms.tStreak.value = from.texture;
    } else addMaterial.uniforms.uStrength.value = 0;
    renderer.setRenderTarget(this.renderToScreen ? null : writeBuffer);
    this.add.render(renderer);
  }

  override dispose(): void {
    this.a.dispose();
    this.b.dispose();
    this.pick.dispose();
    this.blur.dispose();
    this.add.dispose();
  }
}
