import * as THREE from 'three';

/**
 * Softer, smoother sun shadows: three's PCF filter takes 5 hardware-filtered taps on a rotated
 * disc, which leaves a grainy edge; this takes 16 (on the same Vogel disc, rotated per pixel), so
 * the penumbra is a smooth gradient the way engine shadows look. Set once, before any material
 * is compiled.
 */
const chunk = THREE.ShaderChunk.shadowmap_pars_fragment;
const FIVE = /shadow = \(\s*texture\( shadowMap, vec3\( shadowCoord\.xy \+ vogelDiskSample\( 0, 5, phi \)[\s\S]*?\) \* 0\.2;/;
if (FIVE.test(chunk)) {
  THREE.ShaderChunk.shadowmap_pars_fragment = chunk.replace(
    FIVE,
    `shadow = 0.0;
				for ( int i = 0; i < 16; i ++ ) {
					shadow += texture( shadowMap, vec3( shadowCoord.xy + vogelDiskSample( i, 16, phi ) * radius, shadowCoord.z ) );
				}
				shadow /= 16.0;`,
  );
} else {
  console.warn('Nukkad: shadow filter not found (three changed); keeping its own');
}

export const SOFT_SHADOW_RADIUS = 3.2;
