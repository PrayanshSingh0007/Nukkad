import * as THREE from 'three';
import { ShaderPass } from 'three/addons/postprocessing/ShaderPass.js';
import type { DepthRenderPass } from './ssr.ts';

/**
 * More of what Unreal's post-processing does, from the scene's depth (the scene pass's own copy):
 * - heat haze: on a hot dry afternoon the air over far, sunlit ground shimmers;
 * - camera motion blur: turning the camera fast smears the world (not your own car or you).
 */
const VERTEX = 'varying vec2 vUv; void main() { vUv = uv; gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0); }';
const VIEW_AT = /* glsl */ `
  uniform sampler2D tDepth;
  uniform mat4 uInvProj;
  vec3 viewAt(vec2 uv) {
    float d = texture2D(tDepth, uv).r;
    vec4 v = uInvProj * vec4(uv * 2.0 - 1.0, d * 2.0 - 1.0, 1.0);
    return v.xyz / v.w;
  }
`;

/** A pass that reads the scene's depth (kept by the scene pass). */
class DepthPass extends ShaderPass {
  protected readonly source: DepthRenderPass;

  constructor(shader: { uniforms: Record<string, THREE.IUniform>; vertexShader: string; fragmentShader: string }, source: DepthRenderPass) {
    super(shader);
    this.source = source;
  }

  override render(renderer: THREE.WebGLRenderer, writeBuffer: THREE.WebGLRenderTarget, readBuffer: THREE.WebGLRenderTarget, deltaTime: number, maskActive: boolean): void {
    this.uniforms.tDepth.value = this.source.depth;
    super.render(renderer, writeBuffer, readBuffer, deltaTime, maskActive);
  }
}

export class HeatHazePass extends DepthPass {
  constructor(source: DepthRenderPass) {
    super(
      {
        uniforms: {
          tDiffuse: { value: null },
          tDepth: { value: null },
          uInvProj: { value: new THREE.Matrix4() },
          uCamWorld: { value: new THREE.Matrix4() },
          uGround: { value: 0 },
          uStrength: { value: 0 },
          uTime: { value: 0 },
        },
        vertexShader: VERTEX,
        fragmentShader: /* glsl */ `
          uniform sampler2D tDiffuse;
          uniform mat4 uCamWorld;
          uniform float uGround;
          uniform float uStrength;
          uniform float uTime;
          varying vec2 vUv;
          ${VIEW_AT}
          float hash(vec2 p) { return fract(sin(dot(p, vec2(12.9898, 78.233))) * 43758.5453); }
          float noise(vec2 p) {
            vec2 i = floor(p), f = fract(p);
            f = f * f * (3.0 - 2.0 * f);
            return mix(mix(hash(i), hash(i + vec2(1, 0)), f.x), mix(hash(i + vec2(0, 1)), hash(i + vec2(1, 1)), f.x), f.y);
          }
          void main() {
            float d = texture2D(tDepth, vUv).r;
            vec3 p = viewAt(vUv);
            vec3 world = (uCamWorld * vec4(p, 1.0)).xyz;
            // Far away and low over the ground (or the sky just above the horizon behind it).
            bool sky = d >= 0.99999;
            float far = sky ? 1.0 : smoothstep(35.0, 120.0, -p.z);
            float low = sky ? smoothstep(0.62, 0.45, vUv.y) : 1.0 - smoothstep(3.0, 14.0, world.y - uGround);
            float amount = uStrength * far * low;
            vec2 q = vec2(vUv.x * 90.0, vUv.y * 140.0 - uTime * 2.2);
            vec2 shift = (vec2(noise(q), noise(q + 31.7)) - 0.5) * 0.0026 * amount;
            gl_FragColor = texture2D(tDiffuse, vUv + shift);
          }`,
      },
      source,
    );
  }

  set(camera: THREE.PerspectiveCamera, ground: number, strength: number, time: number): void {
    const u = this.uniforms;
    u.uInvProj.value.copy(camera.projectionMatrixInverse);
    u.uCamWorld.value.copy(camera.matrixWorld);
    u.uGround.value = ground;
    u.uStrength.value = strength;
    u.uTime.value = time;
    this.enabled = strength > 0.01 && this.source.depth !== null;
  }
}

export class MotionBlurPass extends DepthPass {
  private readonly previous = new THREE.Matrix4();
  private readonly current = new THREE.Matrix4();
  private first = true;

  constructor(source: DepthRenderPass) {
    super(
      {
        uniforms: {
          tDiffuse: { value: null },
          tDepth: { value: null },
          uInvProj: { value: new THREE.Matrix4() },
          uCamWorld: { value: new THREE.Matrix4() },
          uPrevViewProj: { value: new THREE.Matrix4() },
          uAmount: { value: 0 },
        },
        vertexShader: VERTEX,
        fragmentShader: /* glsl */ `
          uniform sampler2D tDiffuse;
          uniform mat4 uCamWorld;
          uniform mat4 uPrevViewProj;
          uniform float uAmount;
          varying vec2 vUv;
          ${VIEW_AT}
          void main() {
            float d = texture2D(tDepth, vUv).r;
            vec3 p = viewAt(vUv);
            bool sky = d >= 0.99999;
            float dist = sky ? 1000.0 : -p.z;
            vec3 world = (uCamWorld * vec4(sky ? normalize(p) * 1000.0 : p, 1.0)).xyz;
            vec4 prev = uPrevViewProj * vec4(world, 1.0);
            vec2 prevUv = prev.xy / prev.w * 0.5 + 0.5;
            vec2 v = (vUv - prevUv) * uAmount;
            // Not what moves with the camera: you, your car (close to the camera).
            v *= smoothstep(7.0, 13.0, dist);
            float l = length(v);
            if (l > 0.035) v *= 0.035 / l;
            if (l < 0.0008) { gl_FragColor = texture2D(tDiffuse, vUv); return; }
            vec3 acc = vec3(0.0);
            for (int i = 0; i < 8; i++) acc += texture2D(tDiffuse, vUv - v * (float(i) / 7.0 - 0.5)).rgb;
            gl_FragColor = vec4(acc / 8.0, 1.0);
          }`,
      },
      source,
    );
  }

  /** Each frame, after the camera has been placed: how strong (a share of the shutter; 0 = off). */
  set(camera: THREE.PerspectiveCamera, amount: number): void {
    const u = this.uniforms;
    this.current.multiplyMatrices(camera.projectionMatrix, camera.matrixWorldInverse);
    if (this.first) {
      this.previous.copy(this.current);
      this.first = false;
    }
    u.uInvProj.value.copy(camera.projectionMatrixInverse);
    u.uCamWorld.value.copy(camera.matrixWorld);
    u.uPrevViewProj.value.copy(this.previous);
    u.uAmount.value = amount;
    // How far the view moved since last frame: when it hardly did (standing, walking, a steady
    // camera), nothing would blur, so the pass is skipped (a full-screen pass costs ~1–2 ms).
    let change = 0;
    const a = this.current.elements;
    const b = this.previous.elements;
    for (let i = 0; i < 16; i++) change = Math.max(change, Math.abs(a[i] - b[i]));
    this.previous.copy(this.current);
    this.enabled = amount > 0.01 && this.source.depth !== null && change * amount > 0.004;
  }
}
