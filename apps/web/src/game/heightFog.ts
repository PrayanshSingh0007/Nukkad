import * as THREE from 'three';
import { ShaderPass } from 'three/addons/postprocessing/ShaderPass.js';
import type { DepthRenderPass } from './ssr.ts';
import { VOL_COMPOSITE_GLSL, VOL_COMPOSITE_PARS } from './volumetricFog.ts';

/**
 * Exponential height fog with sun inscattering, the way Unreal's "Exponential Height Fog" works:
 * the air is thickest near the ground and thins out with height (so tower tops stand clear above
 * the haze and a long street fades into it), and looking towards the sun the haze glows warm with
 * its light. Worked out per pixel from the depth buffer, after the scene is drawn; the sky is
 * left alone (it has its own haze).
 */
const SHADER = {
  uniforms: {
    tDiffuse: { value: null as THREE.Texture | null },
    tDepth: { value: null as THREE.Texture | null },
    uInvProj: { value: new THREE.Matrix4() },
    uCamWorld: { value: new THREE.Matrix4() },
    uCam: { value: new THREE.Vector3() },
    uSunDir: { value: new THREE.Vector3(0, 1, 0) },
    uFogColor: { value: new THREE.Color() },
    uSunColor: { value: new THREE.Color() },
    uDensity: { value: 0.0016 },
    uFalloff: { value: 0.018 },
    uBase: { value: 0 },
    uMax: { value: 0.85 },
  },
  vertexShader: 'varying vec2 vUv; void main() { vUv = uv; gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0); }',
  fragmentShader: /* glsl */ `
    uniform sampler2D tDiffuse;
    uniform sampler2D tDepth;
    uniform mat4 uInvProj;
    uniform mat4 uCamWorld;
    uniform vec3 uCam;
    uniform vec3 uSunDir;
    uniform vec3 uFogColor;
    uniform vec3 uSunColor;
    uniform float uDensity;
    uniform float uFalloff;
    uniform float uBase;
    uniform float uMax;
    varying vec2 vUv;
    ${VOL_COMPOSITE_PARS}
    void main() {
      vec4 colour = texture2D(tDiffuse, vUv);
      float depth = texture2D(tDepth, vUv).r;
      vec4 view = uInvProj * vec4(vUv * 2.0 - 1.0, depth * 2.0 - 1.0, 1.0);
      float nkVolZ = -view.z / view.w;
      if (depth >= 0.99999) { // the sky: no fog here, but the light in the haze (lamps, the sun)
        ${VOL_COMPOSITE_GLSL}
        gl_FragColor = colour;
        return;
      }
      vec3 world = (uCamWorld * vec4(view.xyz / view.w, 1.0)).xyz;
      vec3 ray = world - uCam;
      float dist = length(ray);
      // The fog along the ray: density × e^(−falloff × height above the base), integrated.
      float h0 = max(uCam.y - uBase, 0.0);
      float h1 = max(world.y - uBase, 0.0);
      float dh = h1 - h0;
      float k = uFalloff;
      float along = abs(dh) > 0.01 ? (exp(-k * h0) - exp(-k * h1)) / (k * dh) : exp(-k * h0);
      float fog = min(uMax, 1.0 - exp(-uDensity * dist * along));
      // Towards the sun it glows with the sun's light (forward scattering).
      float toSun = max(dot(ray / max(dist, 0.001), uSunDir), 0.0);
      vec3 tint = mix(uFogColor, uSunColor, pow(toSun, 6.0) * 0.85 + pow(toSun, 32.0) * 0.6);
      colour.rgb = mix(colour.rgb, tint, fog);
      // Then the sunlight and lamplight scattered in that haze (VolumetricFogPass's buffer).
      ${VOL_COMPOSITE_GLSL}
      gl_FragColor = colour;
    }`,
};

export class HeightFogPass extends ShaderPass {
  private readonly source: DepthRenderPass;

  constructor(source: DepthRenderPass) {
    super(SHADER);
    this.source = source;
  }

  override render(renderer: THREE.WebGLRenderer, writeBuffer: THREE.WebGLRenderTarget, readBuffer: THREE.WebGLRenderTarget, deltaTime: number, maskActive: boolean): void {
    this.uniforms.tDepth.value = this.source.depth;
    if (!this.source.depth) {
      this.uniforms.tDepth.value = readBuffer.depthTexture;
    }
    super.render(renderer, writeBuffer, readBuffer, deltaTime, maskActive);
  }

  /**
   * Each frame: the camera, the sun, the haze's colour and how thick it is near the ground (per
   * metre), and the ground level it thins up from.
   */
  set(camera: THREE.PerspectiveCamera, sunDir: THREE.Vector3, horizon: THREE.Color, sun: THREE.Color, density: number, base: number): void {
    const u = this.uniforms;
    u.uInvProj.value.copy(camera.projectionMatrixInverse);
    u.uCamWorld.value.copy(camera.matrixWorld);
    u.uCam.value.setFromMatrixPosition(camera.matrixWorld);
    u.uSunDir.value.copy(sunDir).normalize();
    u.uFogColor.value.copy(horizon);
    u.uSunColor.value.copy(sun);
    u.uDensity.value = density;
    u.uBase.value = base;
  }
}
