import * as THREE from 'three';
import { FullScreenQuad, Pass } from 'three/addons/postprocessing/Pass.js';

const SIZE = 16;

/**
 * Eye adaptation, as Unreal's auto exposure does it: how bright the picture is (before tone
 * mapping) is measured on a tiny 16 × 16 copy, weighted towards the middle of the screen, read
 * back every few frames; the exposure then eases towards what that brightness needs — quickly
 * when it gets brighter (stepping out into the sun), slowly when it gets darker (eyes take
 * longer to open up). It only nudges the game's own exposure (a dark night stays dark).
 * Passes the picture through untouched.
 */
export class AutoExposurePass extends Pass {
  /** The exposure factor to apply (1 = the game's own). */
  factor = 1;
  private readonly target = new THREE.WebGLRenderTarget(SIZE, SIZE, { type: THREE.FloatType, depthBuffer: false });
  private readonly quad = new FullScreenQuad(
    new THREE.ShaderMaterial({
      uniforms: { tDiffuse: { value: null } },
      vertexShader: 'varying vec2 vUv; void main() { vUv = uv; gl_Position = vec4(position.xy, 0.0, 1.0); }',
      // Each of the 16 × 16 cells: the mean log brightness of 4 × 4 samples in it.
      fragmentShader: /* glsl */ `
        uniform sampler2D tDiffuse;
        varying vec2 vUv;
        void main() {
          float sum = 0.0;
          for (int y = 0; y < 4; y++) {
            for (int x = 0; x < 4; x++) {
              vec2 uv = vUv + (vec2(float(x), float(y)) - 1.5) / ${SIZE * 4}.0;
              vec3 c = texture2D(tDiffuse, uv).rgb;
              sum += log(dot(c, vec3(0.2126, 0.7152, 0.0722)) + 0.0001);
            }
          }
          gl_FragColor = vec4(sum / 16.0, 0.0, 0.0, 1.0);
        }`,
      depthTest: false,
      depthWrite: false,
    }),
  );
  private readonly pixels = new Float32Array(SIZE * SIZE * 4);
  private frame = 0;
  /** A read-back is on its way. */
  private reading = false;
  private wanted = 1;
  /** The brightness (geometric mean) the game's own exposure is made for: the factor is 1 here. */
  private readonly reference: number;

  constructor(reference = 0.17) {
    super();
    this.needsSwap = false;
    this.reference = reference;
  }

  /** The measured brightness last time (for tuning). */
  measured = 0;
  /** The most it may brighten the picture (lower at night: eyes never fully adapt to a city night). */
  maxFactor = 1.45;

  override render(renderer: THREE.WebGLRenderer, _write: THREE.WebGLRenderTarget, readBuffer: THREE.WebGLRenderTarget): void {
    this.frame++;
    if (this.frame % 6 !== 0 || this.reading) return;
    (this.quad.material as THREE.ShaderMaterial).uniforms.tDiffuse.value = readBuffer.texture;
    const before = renderer.getRenderTarget();
    renderer.setRenderTarget(this.target);
    this.quad.render(renderer);
    renderer.setRenderTarget(before);
    // Read back without waiting for the GPU (a plain read stalled the frame every 6th time):
    // the answer comes a frame or two later, which eye adaptation never notices.
    this.reading = true;
    renderer
      .readRenderTargetPixelsAsync(this.target, 0, 0, SIZE, SIZE, this.pixels)
      .then(() => this.measure())
      .catch(() => undefined)
      .finally(() => {
        this.reading = false;
      });
  }

  /** The picture's brightness from the read-back cells, and the exposure it wants. */
  private measure(): void {
    // Centre-weighted: the middle of the screen counts most (where you look).
    let sum = 0;
    let weights = 0;
    for (let y = 0; y < SIZE; y++) {
      for (let x = 0; x < SIZE; x++) {
        const dx = (x + 0.5) / SIZE - 0.5;
        const dy = (y + 0.5) / SIZE - 0.45;
        const w = Math.exp(-(dx * dx + dy * dy) * 6);
        sum += this.pixels[(y * SIZE + x) * 4] * w;
        weights += w;
      }
    }
    this.measured = Math.exp(sum / weights);
    // Only part of the way (exponent 0.55), within limits, so the art direction survives.
    this.wanted = Math.min(this.maxFactor, Math.max(0.62, Math.pow(this.reference / Math.max(0.0005, this.measured), 0.55)));
  }

  /** Eases the factor towards what the picture needs: brighter fast, darker slowly. */
  adapt(dt: number): void {
    const rate = this.wanted < this.factor ? 2.4 : 0.8;
    this.factor += (this.wanted - this.factor) * Math.min(1, dt * rate);
  }

  override dispose(): void {
    this.target.dispose();
    this.quad.dispose();
  }
}
