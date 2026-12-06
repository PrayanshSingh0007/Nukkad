import * as THREE from 'three';
import { RenderPass } from 'three/addons/postprocessing/RenderPass.js';
import { FullScreenQuad } from 'three/addons/postprocessing/Pass.js';
import { ShaderPass } from 'three/addons/postprocessing/ShaderPass.js';

/**
 * Draws the scene, then copies its depth into a texture of its own, so later passes (the height
 * fog, the wet-road reflections, heat haze, motion blur) can all read the scene's depth: the
 * composer swaps between two buffers, and a later pass drawing into the one that held the depth
 * would otherwise wipe it while another is reading it.
 */
export class DepthRenderPass extends RenderPass {
  /** The scene's depth (0–1, as the depth buffer has it), for this frame. */
  depth: THREE.Texture | null = null;
  private readonly copy = new THREE.WebGLRenderTarget(1, 1, { type: THREE.FloatType, format: THREE.RedFormat, depthBuffer: false, minFilter: THREE.NearestFilter, magFilter: THREE.NearestFilter });
  private readonly quad = new FullScreenQuad(
    new THREE.ShaderMaterial({
      uniforms: { tDepth: { value: null } },
      vertexShader: 'varying vec2 vUv; void main() { vUv = uv; gl_Position = vec4(position.xy, 0.0, 1.0); }',
      fragmentShader: 'uniform sampler2D tDepth; varying vec2 vUv; void main() { gl_FragColor = vec4(texture2D(tDepth, vUv).r, 0.0, 0.0, 1.0); }',
      depthTest: false,
      depthWrite: false,
    }),
  );

  override setSize(width: number, height: number): void {
    this.copy.setSize(width, height);
  }

  /** The texture the depth is copied into (the same object every frame, filled once drawn). */
  get depthCopy(): THREE.Texture {
    return this.copy.texture;
  }

  override render(renderer: THREE.WebGLRenderer, writeBuffer: THREE.WebGLRenderTarget, readBuffer: THREE.WebGLRenderTarget, deltaTime: number, maskActive: boolean): void {
    super.render(renderer, writeBuffer, readBuffer, deltaTime, maskActive);
    const depth = this.renderToScreen ? null : readBuffer.depthTexture;
    if (!depth) {
      this.depth = null;
      return;
    }
    if (this.copy.width !== readBuffer.width || this.copy.height !== readBuffer.height) this.copy.setSize(readBuffer.width, readBuffer.height);
    (this.quad.material as THREE.ShaderMaterial).uniforms.tDepth.value = depth;
    const before = renderer.getRenderTarget();
    renderer.setRenderTarget(this.copy);
    this.quad.render(renderer);
    renderer.setRenderTarget(before);
    this.depth = this.copy.texture;
  }

  override dispose(): void {
    super.dispose();
    this.copy.dispose();
    this.quad.dispose();
  }
}

/**
 * Screen-space reflections on wet ground, as Unreal and Unity do them: for every pixel of road
 * or pavement facing up, a ray is marched along the mirrored view direction through the depth
 * buffer; where it meets something on screen (a building, a car, a lit lamp, a person) that is
 * what the wet surface shows, strongest at grazing angles (Fresnel), patchy where water pools,
 * rippled a little, fading at the screen's edges and with distance. Where the ray finds nothing
 * the road's own sky reflection stays.
 */
const SHADER = {
  uniforms: {
    tDiffuse: { value: null as THREE.Texture | null },
    tDepth: { value: null as THREE.Texture | null },
    uProj: { value: new THREE.Matrix4() },
    uInvProj: { value: new THREE.Matrix4() },
    uCamWorld: { value: new THREE.Matrix4() },
    uTexel: { value: new THREE.Vector2(1 / 1280, 1 / 720) },
    uWet: { value: 0 },
    uTime: { value: 0 },
  },
  vertexShader: 'varying vec2 vUv; void main() { vUv = uv; gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0); }',
  fragmentShader: /* glsl */ `
    uniform sampler2D tDiffuse;
    uniform sampler2D tDepth;
    uniform mat4 uProj;
    uniform mat4 uInvProj;
    uniform mat4 uCamWorld;
    uniform vec2 uTexel;
    uniform float uWet;
    uniform float uTime;
    varying vec2 vUv;
    vec3 viewAt(vec2 uv) {
      float d = texture2D(tDepth, uv).r;
      vec4 v = uInvProj * vec4(uv * 2.0 - 1.0, d * 2.0 - 1.0, 1.0);
      return v.xyz / v.w;
    }
    float hash(vec2 p) { return fract(sin(dot(p, vec2(12.9898, 78.233))) * 43758.5453); }
    float noise(vec2 p) {
      vec2 i = floor(p), f = fract(p);
      f = f * f * (3.0 - 2.0 * f);
      return mix(mix(hash(i), hash(i + vec2(1, 0)), f.x), mix(hash(i + vec2(0, 1)), hash(i + vec2(1, 1)), f.x), f.y);
    }
    void main() {
      vec4 colour = texture2D(tDiffuse, vUv);
      gl_FragColor = colour;
      float d = texture2D(tDepth, vUv).r;
      if (d >= 0.99999 || uWet < 0.02) return;
      vec3 p = viewAt(vUv);
      float dist = length(p);
      if (dist > 140.0) return;
      // The surface's normal from its neighbours' depths: only ground that faces up mirrors.
      vec3 px = viewAt(vUv + vec2(uTexel.x, 0.0)) - p;
      vec3 py = viewAt(vUv + vec2(0.0, uTexel.y)) - p;
      vec3 n = normalize(cross(px, py));
      if (dot(n, p) > 0.0) n = -n;
      mat3 toWorld = mat3(uCamWorld);
      vec3 nw = toWorld * n;
      if (nw.y < 0.9) return;
      vec3 world = (uCamWorld * vec4(p, 1.0)).xyz;
      // Water pools in patches; the wet film ripples (more in heavy rain).
      float pools = smoothstep(0.35, 0.75, noise(world.xz * 0.22) * 0.7 + noise(world.xz * 0.9) * 0.3);
      vec2 ripple = (vec2(noise(world.xz * 3.0 + uTime * 0.6), noise(world.xz * 3.0 + 17.0 - uTime * 0.5)) - 0.5) * 0.05;
      vec3 nr = normalize(n + transpose(toWorld) * vec3(ripple.x, 0.0, ripple.y));
      vec3 v = normalize(p);
      vec3 r = normalize(reflect(v, nr));
      // March the reflected ray through the depth picture.
      float t = 0.3 + hash(vUv * 977.0 + uTime) * 0.4;
      float stepLen = 0.35;
      vec2 hitUv = vec2(-1.0);
      vec3 q;
      for (int i = 0; i < 32; i++) {
        q = p + r * t;
        vec4 clip = uProj * vec4(q, 1.0);
        vec2 suv = clip.xy / clip.w * 0.5 + 0.5;
        if (suv.x < 0.0 || suv.x > 1.0 || suv.y < 0.0 || suv.y > 1.0 || clip.w < 0.0) break;
        float sceneZ = viewAt(suv).z;
        float behind = sceneZ - q.z; // > 0: the ray has gone behind what is drawn there
        if (behind > 0.02 && behind < 0.6 + t * 0.06) {
          // Refine between the last two steps.
          float lo = t - stepLen;
          float hi = t;
          for (int k = 0; k < 5; k++) {
            float mid = (lo + hi) * 0.5;
            vec3 m = p + r * mid;
            vec4 mc = uProj * vec4(m, 1.0);
            vec2 muv = mc.xy / mc.w * 0.5 + 0.5;
            if (viewAt(muv).z - m.z > 0.0) hi = mid; else lo = mid;
          }
          vec3 h = p + r * hi;
          vec4 hc = uProj * vec4(h, 1.0);
          hitUv = hc.xy / hc.w * 0.5 + 0.5;
          break;
        }
        t += stepLen;
        stepLen *= 1.13;
      }
      if (hitUv.x < 0.0) return;
      vec3 seen = texture2D(tDiffuse, hitUv).rgb;
      vec2 edge = smoothstep(vec2(0.0), vec2(0.08), hitUv) * smoothstep(vec2(0.0), vec2(0.08), 1.0 - hitUv);
      float fade = edge.x * edge.y * (1.0 - smoothstep(25.0, 70.0, t)) * (1.0 - smoothstep(90.0, 140.0, dist));
      float fresnel = 0.05 + 0.95 * pow(1.0 - max(dot(-v, nr), 0.0), 5.0);
      float strength = uWet * (0.25 + 0.75 * pools) * mix(0.35, 1.0, fresnel) * fade;
      gl_FragColor = vec4(mix(colour.rgb, seen, clamp(strength, 0.0, 0.85)), colour.a);
    }`,
};

export class WetReflectionPass extends ShaderPass {
  private readonly source: DepthRenderPass;

  constructor(source: DepthRenderPass) {
    super(SHADER);
    this.source = source;
  }

  override render(renderer: THREE.WebGLRenderer, writeBuffer: THREE.WebGLRenderTarget, readBuffer: THREE.WebGLRenderTarget, deltaTime: number, maskActive: boolean): void {
    this.uniforms.tDepth.value = this.source.depth;
    super.render(renderer, writeBuffer, readBuffer, deltaTime, maskActive);
  }

  /** Each frame: the camera, the screen's pixel size and how wet the ground is (0–1). */
  set(camera: THREE.PerspectiveCamera, width: number, height: number, wet: number, time: number): void {
    const u = this.uniforms;
    u.uProj.value.copy(camera.projectionMatrix);
    u.uInvProj.value.copy(camera.projectionMatrixInverse);
    u.uCamWorld.value.copy(camera.matrixWorld);
    u.uTexel.value.set(1 / Math.max(1, width), 1 / Math.max(1, height));
    u.uWet.value = wet;
    u.uTime.value = time;
    this.enabled = wet > 0.02 && this.source.depth !== null;
  }
}
