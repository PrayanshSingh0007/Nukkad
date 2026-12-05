import * as THREE from 'three';
import { FullScreenQuad, Pass } from 'three/addons/postprocessing/Pass.js';

const VERTEX = 'varying vec2 vUv; void main() { vUv = uv; gl_Position = vec4(position.xy, 0.0, 1.0); }';
/** Three spike directions (each makes two opposite spikes): a six-pointed star, turned a little. */
const ANGLES = [15, 75, 135].map((d) => THREE.MathUtils.degToRad(d));
const STEPS = 6;

/**
 * Starbursts, the diffraction spikes a camera's aperture blades draw from a very bright point
 * (Unreal's convolution bloom gives the same look): the sun, and sun glints off windscreens and
 * chrome, sprout thin six-pointed stars. Only light far brighter than anything lit (over 3 in the
 * HDR picture, the sun disc is about 12) takes part, on a quarter-size buffer: picked out, then
 * smeared along each of three directions in steps that reach twice as far each time, and added.
 */
export class StarburstPass extends Pass {
  /** 0 = off … 1 = full. */
  strength = 0;
  private readonly clearColor = new THREE.Color();
  private readonly bright = new THREE.WebGLRenderTarget(1, 1, { type: THREE.HalfFloatType, depthBuffer: false });
  private readonly a = new THREE.WebGLRenderTarget(1, 1, { type: THREE.HalfFloatType, depthBuffer: false });
  private readonly b = new THREE.WebGLRenderTarget(1, 1, { type: THREE.HalfFloatType, depthBuffer: false });
  private readonly sum = new THREE.WebGLRenderTarget(1, 1, { type: THREE.HalfFloatType, depthBuffer: false });
  private readonly pick = new FullScreenQuad(
    new THREE.ShaderMaterial({
      uniforms: { tDiffuse: { value: null }, uTexel: { value: new THREE.Vector2() } },
      vertexShader: VERTEX,
      // The brightest of 2 × 2 samples (a glint a pixel wide is not lost), only what is over 3.
      fragmentShader: /* glsl */ `
        uniform sampler2D tDiffuse;
        uniform vec2 uTexel;
        varying vec2 vUv;
        void main() {
          vec3 best = vec3(0.0);
          float bl = 0.0;
          for (int i = 0; i < 4; i++) {
            vec2 o = vec2(float(i - (i / 2) * 2), float(i / 2)) - 0.5;
            vec3 c = texture2D(tDiffuse, vUv + o * uTexel * 2.0).rgb;
            float l = dot(c, vec3(0.2126, 0.7152, 0.0722));
            if (l > bl) { bl = l; best = c; }
          }
          gl_FragColor = vec4(min(best * (max(bl - 3.0, 0.0) / max(bl, 0.001)), vec3(20.0)), 1.0);
        }`,
      depthTest: false,
      depthWrite: false,
    }),
  );
  private readonly smear = new FullScreenQuad(
    new THREE.ShaderMaterial({
      uniforms: { tSource: { value: null }, uStep: { value: new THREE.Vector2() } },
      vertexShader: VERTEX,
      fragmentShader: /* glsl */ `
        uniform sampler2D tSource;
        uniform vec2 uStep;
        varying vec2 vUv;
        void main() {
          vec3 c = texture2D(tSource, vUv).rgb * 0.5;
          c += (texture2D(tSource, vUv + uStep).rgb + texture2D(tSource, vUv - uStep).rgb) * 0.25;
          gl_FragColor = vec4(c, 1.0);
        }`,
      depthTest: false,
      depthWrite: false,
    }),
  );
  /** Adds one direction's spikes into the sum (additive). */
  private readonly gather = new FullScreenQuad(
    new THREE.ShaderMaterial({
      uniforms: { tSource: { value: null } },
      vertexShader: VERTEX,
      fragmentShader: 'uniform sampler2D tSource; varying vec2 vUv; void main() { gl_FragColor = vec4(texture2D(tSource, vUv).rgb, 1.0); }',
      depthTest: false,
      depthWrite: false,
      blending: THREE.AdditiveBlending,
      transparent: true,
    }),
  );
  private readonly add = new FullScreenQuad(
    new THREE.ShaderMaterial({
      uniforms: { tDiffuse: { value: null }, tStar: { value: null }, uStrength: { value: 0 } },
      vertexShader: VERTEX,
      fragmentShader: /* glsl */ `
        uniform sampler2D tDiffuse;
        uniform sampler2D tStar;
        uniform float uStrength;
        varying vec2 vUv;
        void main() {
          vec3 c = texture2D(tDiffuse, vUv).rgb;
          vec3 s = texture2D(tStar, vUv).rgb;
          // A touch warmer along the spikes (the blades' diffraction smears colour a little).
          c += s * vec3(1.0, 0.93, 0.82) * uStrength;
          gl_FragColor = vec4(c, 1.0);
        }`,
      depthTest: false,
      depthWrite: false,
    }),
  );

  override setSize(width: number, height: number): void {
    const w = Math.max(1, Math.round(width / 4));
    const h = Math.max(1, Math.round(height / 4));
    for (const t of [this.bright, this.a, this.b, this.sum]) t.setSize(w, h);
  }

  override render(renderer: THREE.WebGLRenderer, writeBuffer: THREE.WebGLRenderTarget, readBuffer: THREE.WebGLRenderTarget): void {
    const add = this.add.material as THREE.ShaderMaterial;
    add.uniforms.tDiffuse.value = readBuffer.texture;
    add.uniforms.uStrength.value = this.strength;
    if (this.strength > 0.001) {
      const pick = this.pick.material as THREE.ShaderMaterial;
      pick.uniforms.tDiffuse.value = readBuffer.texture;
      pick.uniforms.uTexel.value.set(1 / readBuffer.width, 1 / readBuffer.height);
      renderer.setRenderTarget(this.bright);
      this.pick.render(renderer);
      renderer.setRenderTarget(this.sum);
      renderer.getClearColor(this.clearColor);
      const clearAlpha = renderer.getClearAlpha();
      renderer.setClearColor(0x000000, 1);
      renderer.clear();
      renderer.setClearColor(this.clearColor, clearAlpha);
      const smear = this.smear.material as THREE.ShaderMaterial;
      const gather = this.gather.material as THREE.ShaderMaterial;
      const aspect = this.bright.width / this.bright.height;
      for (const angle of ANGLES) {
        let from = this.bright;
        let to = this.a;
        for (let i = 0; i < STEPS; i++) {
          smear.uniforms.tSource.value = from.texture;
          const reach = 2 ** i;
          smear.uniforms.uStep.value.set((Math.cos(angle) * reach) / this.bright.width, (Math.sin(angle) * reach * aspect) / this.bright.width);
          renderer.setRenderTarget(to);
          this.smear.render(renderer);
          from = to;
          to = to === this.a ? this.b : this.a;
        }
        gather.uniforms.tSource.value = from.texture;
        renderer.setRenderTarget(this.sum);
        this.gather.render(renderer);
      }
      add.uniforms.tStar.value = this.sum.texture;
    } else add.uniforms.uStrength.value = 0;
    renderer.setRenderTarget(this.renderToScreen ? null : writeBuffer);
    this.add.render(renderer);
  }

  override dispose(): void {
    for (const t of [this.bright, this.a, this.b, this.sum]) t.dispose();
    this.pick.dispose();
    this.smear.dispose();
    this.gather.dispose();
    this.add.dispose();
  }
}
