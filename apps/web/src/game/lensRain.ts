import * as THREE from 'three';
import { ShaderPass } from 'three/addons/postprocessing/ShaderPass.js';

/**
 * Raindrops on the camera's lens, as games and films show rain (Unreal projects do it as a post
 * effect): in rain, drops land on the lens, sit there, shrink as they dry, and now and then a big
 * one runs down leaving a line of tiny droplets behind it. Each drop is a little lens: it shows
 * the street behind it upside down and squeezed, with a bright glint and a dark rim. More drops
 * when you look up into the rain; they dry off over about half a minute after it stops.
 * Drawn from numbers alone (no textures), one pass over the picture.
 */
const SHADER = {
  uniforms: {
    tDiffuse: { value: null as THREE.Texture | null },
    uAmount: { value: 0 },
    uTime: { value: 0 },
    uAspect: { value: 1 },
    uSpeed: { value: 0 },
  },
  vertexShader: 'varying vec2 vUv; void main() { vUv = uv; gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0); }',
  fragmentShader: /* glsl */ `
    uniform sampler2D tDiffuse;
    uniform float uAmount;
    uniform float uTime;
    uniform float uAspect;
    uniform float uSpeed;
    varying vec2 vUv;
    float hash(vec2 p) { return fract(sin(dot(p, vec2(127.1, 311.7))) * 43758.5453); }

    // One layer of drops sitting on the lens: cells across the screen, each with at most one drop
    // that is born, sits and dries away on its own clock. Returns (offset to look through, mask).
    vec3 sitting(vec2 uv, float cells, float size, float salt, float share) {
      vec2 g = uv * vec2(uAspect, 1.0) * cells;
      vec2 id = floor(g);
      vec2 f = fract(g) - 0.5;
      float h = hash(id + salt);
      if (h > uAmount * share) return vec3(0.0);
      // At speed the wind pushes drops outwards and blows them off sooner.
      float life = (6.0 + 10.0 * hash(id + salt + 3.1)) * (1.0 - 0.75 * uSpeed);
      float age = fract(uTime / life + hash(id + salt + 7.7));
      float grow = smoothstep(0.0, 0.03, age) * (1.0 - smoothstep(0.55, 1.0, age)); // lands, then dries
      vec2 at = (vec2(hash(id + salt + 1.3), hash(id + salt + 2.9)) - 0.5) * 0.6;
      vec2 out_ = normalize((id + 0.5) / cells / vec2(uAspect, 1.0) - 0.5 + 1e-4);
      // A drop is a little taller than wide (it sags); at speed it stretches outwards.
      vec2 d = (f - at) * vec2(1.0, 0.86);
      d -= out_ * dot(d, out_) * uSpeed * 0.6;
      float r = size * (0.45 + 0.55 * hash(id + salt + 5.5)) * sqrt(grow);
      if (r < 0.01) return vec3(0.0);
      float l = length(d);
      float mask = smoothstep(r, r * 0.82, l);
      return vec3(d / max(r, 1e-3) * mask, mask);
    }

    // Big drops that run down the lens in columns, wobbling, with tiny droplets left in the trail.
    vec3 running(vec2 uv, float salt) {
      float cols = 9.0;
      vec2 g = vec2(uv.x * uAspect * cols, uv.y);
      float col = floor(g.x);
      float h = hash(vec2(col, salt));
      if (h > uAmount * 0.9) return vec3(0.0);
      float speed = 0.06 + 0.12 * hash(vec2(col, salt + 1.0));
      float period = 1.0 / speed + 2.0;
      float t = fract(uTime / period + h * 13.0) * period;
      float y = 1.15 - t * speed; // from the top down, then a pause off screen
      float wobble = sin(uv.y * 23.0 + h * 40.0) * 0.06 + sin(uv.y * 57.0 + h * 9.0) * 0.025;
      // Across: in screen heights (aspect-corrected), from the drop's centre line.
      float x = (fract(g.x) - 0.5 - wobble - (hash(vec2(col, salt + 2.0)) - 0.5) * 0.4) / cols;
      const float R = 0.02;
      vec2 d = vec2(x, uv.y - y) / R;
      float drop = smoothstep(1.0, 0.8, length(d * vec2(1.0, 0.8)));
      // The trail above it: a thin wet line and a row of tiny beads.
      float above = step(y, uv.y) * (1.0 - smoothstep(0.0, 0.35, uv.y - y));
      float line = smoothstep(0.0035, 0.0, abs(x)) * above * 0.35;
      float bead = smoothstep(0.006, 0.003, length(vec2(x, (fract(uv.y * 40.0) - 0.5) / 40.0))) * above * step(0.5, hash(vec2(col, floor(uv.y * 40.0))));
      float mask = max(drop, max(line, bead));
      vec2 off = d * drop + vec2(x / R * 0.5, 0.0) * (line + bead);
      return vec3(off * mask, mask);
    }

    void main() {
      vec3 c = texture2D(tDiffuse, vUv).rgb;
      if (uAmount < 0.002) { gl_FragColor = vec4(c, 1.0); return; }
      vec3 a = sitting(vUv, 18.0, 0.3, 0.0, 0.5);
      vec3 b = sitting(vUv + 0.37, 34.0, 0.26, 11.0, 0.2);
      vec3 r = running(vUv, 23.0);
      // The strongest drop at this pixel wins (they don't add up).
      vec3 best = a;
      if (b.z > best.z) best = b;
      if (r.z > best.z) best = r;
      float mask = best.z;
      if (mask < 0.002) { gl_FragColor = vec4(c, 1.0); return; }
      vec2 n = best.xy / max(mask, 1e-3); // -1 … 1 across the drop
      // Through a drop: the scene upside down and squeezed (it is a tiny lens), a bit darker.
      vec2 look = vUv - n * vec2(0.055 / uAspect, 0.055) - vec2(0.0, 0.03);
      vec3 through = texture2D(tDiffuse, clamp(look, 0.001, 0.999)).rgb * 0.92;
      float rim = smoothstep(0.55, 1.0, length(n));
      through *= 1.0 - rim * 0.45;
      // A glint near the top-left edge of each drop (light from above).
      float glint = smoothstep(0.35, 0.0, length(n - vec2(-0.35, 0.45))) * 0.6;
      through += vec3(glint) * (0.4 + 0.6 * dot(c, vec3(0.3, 0.6, 0.1)));
      gl_FragColor = vec4(mix(c, through, mask), 1.0);
    }`,
};

export class LensRainPass extends ShaderPass {
  private amount = 0;

  constructor() {
    super(SHADER);
    this.enabled = false;
  }

  /**
   * Each frame: how hard it is raining on the lens (0 = none: dry, indoors), how far the camera
   * looks up (its forward direction's height, −1 … 1), seconds since last frame, the time (s),
   * the picture's aspect ratio, how fast you are going (0 still … 1 fast: drops blown outwards)
   * and whether you are indoors (the lens is dry within a few seconds).
   */
  update(rain: number, lookUp: number, dt: number, seconds: number, aspect: number, speed: number, indoors = false): void {
    this.uniforms.uSpeed.value = speed;
    const wanted = Math.min(1, rain * (0.55 + 0.6 * THREE.MathUtils.smoothstep(lookUp, -0.4, 0.5)));
    // New drops come quickly in rain; the lens dries slowly after.
    const rate = wanted > this.amount ? 0.5 : indoors ? 0.4 : 1 / 30; // indoors you wipe the lens
    this.amount += (wanted - this.amount) * Math.min(1, dt * rate * 3);
    this.uniforms.uAmount.value = this.amount * 0.25;
    this.uniforms.uTime.value = seconds % 10000;
    this.uniforms.uAspect.value = aspect;
    this.enabled = this.amount > 0.003;
  }
}
