import * as THREE from 'three';

/**
 * Road dust on vehicles, as on any car in Bengaluru: a fine pale-brown film, heavy on the sills,
 * bumpers and wheels (thrown up from the road), patchy higher up, and different on every copy
 * (a few freshly washed, most dusty). Dust dulls the paint (rougher, less clear coat). Glass only
 * gets the low splash. Added to a vehicle material's own shader once; models sit with their wheels
 * at y = 0, so height above the road is the model's own y.
 */
const DUST = new THREE.Color(0.47, 0.41, 0.34);

export function addRoadDust(material: THREE.MeshStandardMaterial): void {
  if (material.userData.nkDust) return;
  material.userData.nkDust = true;
  const glass = material.userData.reflect === 2.2;
  const before = material.onBeforeCompile;
  // Taken now: three's default key is the shader hook's own source, which is about to change.
  const baseKey = material.customProgramCacheKey();
  material.onBeforeCompile = (shader, renderer) => {
    before.call(material, shader, renderer);
    shader.vertexShader = shader.vertexShader
      .replace('#include <common>', '#include <common>\nvarying float vNkDustY;\nvarying vec3 vNkDustP;\nvarying float vNkDustAmt;')
      .replace(
        '#include <begin_vertex>',
        `#include <begin_vertex>
         vNkDustY = position.y;
         #ifdef USE_INSTANCING
           float nkSeed = fract(sin(float(gl_InstanceID) * 12.9898 + 4.1) * 43758.5453); // the copy's slot: steady while it drives
         #else
           float nkSeed = 0.6;
         #endif
         vNkDustP = position + nkSeed * 17.0; // each copy's own pattern
         // Some just washed, most dusty, a few very dusty.
         vNkDustAmt = nkSeed < 0.15 ? 0.1 : 0.35 + 0.65 * nkSeed;`,
      );
    shader.fragmentShader = shader.fragmentShader
      .replace(
        '#include <common>',
        `#include <common>
         varying float vNkDustY;
         varying vec3 vNkDustP;
         varying float vNkDustAmt;
         float nkDustHash(vec3 p) { return fract(sin(dot(p, vec3(127.1, 311.7, 74.7))) * 43758.5453); }
         float nkDustNoise(vec3 p) {
           vec3 i = floor(p);
           vec3 f = fract(p);
           f = f * f * (3.0 - 2.0 * f);
           return mix(mix(mix(nkDustHash(i), nkDustHash(i + vec3(1, 0, 0)), f.x), mix(nkDustHash(i + vec3(0, 1, 0)), nkDustHash(i + vec3(1, 1, 0)), f.x), f.y),
                      mix(mix(nkDustHash(i + vec3(0, 0, 1)), nkDustHash(i + vec3(1, 0, 1)), f.x), mix(nkDustHash(i + vec3(0, 1, 1)), nkDustHash(i + vec3(1, 1, 1)), f.x), f.y), f.z);
         }
         float nkDust = 0.0;`,
      )
      .replace(
        '#include <color_fragment>',
        `#include <color_fragment>
         {
           float patchy = nkDustNoise(vNkDustP * 3.1) * 0.6 + nkDustNoise(vNkDustP * 11.0) * 0.4;
           float low = 1.0 - smoothstep(0.18, 0.8, vNkDustY);
           nkDust = vNkDustAmt * (low * (0.5 + 0.5 * patchy) + ${glass ? '0.0' : '0.16 * smoothstep(0.35, 0.8, patchy)'});
           nkDust = clamp(nkDust, 0.0, 1.0);
           diffuseColor.rgb = mix(diffuseColor.rgb, vec3(${DUST.r}, ${DUST.g}, ${DUST.b}), nkDust * 0.62);
         }`,
      )
      .replace('#include <roughnessmap_fragment>', '#include <roughnessmap_fragment>\nroughnessFactor = mix(roughnessFactor, 0.92, nkDust * 0.85);')
      .replace(
        '#include <lights_physical_fragment>',
        `#include <lights_physical_fragment>
         #ifdef USE_CLEARCOAT
           material.clearcoat *= 1.0 - nkDust * 0.8;
         #endif`,
      );
  };
  material.customProgramCacheKey = () => `${baseKey}-dust1-${glass ? 'glass' : 'body'}`;
  material.needsUpdate = true;
}
