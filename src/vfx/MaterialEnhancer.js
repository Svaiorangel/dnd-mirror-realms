/**
 * MaterialEnhancer — Unified WebGL2 / GLSL ES 3.00 `onBeforeCompile` stylized shader pipeline.
 * Safe on SkinnedMesh, InstancedMesh, meshy-n1 baseColor GLBs, and meshy-7 4K PBR GLBs.
 *
 * Features:
 * - Deterministic customProgramCacheKey (minimal shader permutations, Early-Z preserved on D0)
 * - View-space Fresnel rim lighting + warm cinnamon / royal-violet shadow-hue lift
 * - Crisp golden selection outline pulse (uHighlight / uSelectPulse)
 * - Pure solid-white #FFFFFF full-body emissive hit-flash (uHitFlash + WCAG reduceFlash guard)
 * - Speck-free 3D FBM noise dissolve (uDissolve, uDissolveEdgeColor) for enemy deaths & white vine shatter
 * - Height-weighted GPU vertex wind sway (uWindTime, uWindStrength, base pinned at y=0)
 * - World-space jagged electric-cyan/gold radial Mirror Wave sweep (uMirrorWaveOrigin/Radius/Active)
 */

import * as THREE from 'three';
import { EVENTS } from '../core/EventBus.js';
import {
  COMBAT_CONFIG,
  LIGHTING_PRESETS,
  MATERIAL_ROLE_PRESETS,
  PALETTES,
  VFX_CONFIG,
  WORLD_IDS,
} from '../data/gameConfig.js';

const LIGHT_PRESET = LIGHTING_PRESETS[WORLD_IDS.LIGHT_SANCTUARY];
const TIME_WRAP = VFX_CONFIG.timeWrapSec || 600.0;

/**
 * Shared global uniform objects bound by reference into every enhanced material.
 * Updating these once per frame updates all materials with ZERO per-material loops.
 */
export const GLOBAL_SHADER_UNIFORMS = {
  uTime: { value: 0.0 },
  uWindTime: { value: 0.0 },
  uWorldBlend: { value: 0.0 }, // 0.0 = LIGHT_SANCTUARY, 1.0 = SHADOW_MIRROR

  // Shadow-hue lift: warm cinnamon-terracotta (Light) -> royal violet (Mirror)
  uShadowLiftColor: { value: new THREE.Color(LIGHT_PRESET.shadowLiftColor) },
  uShadowLiftStrength: { value: LIGHT_PRESET.shadowLiftStrength },

  // Global ambient rim modulation
  uGlobalRimColor: { value: new THREE.Color(PALETTES.light.keyLight) },
  uGlobalRimBoost: { value: 1.0 },

  // World-space jagged electric-cyan / golden radial Mirror Wave (Acornia Beat 4)
  uMirrorWaveOrigin: { value: new THREE.Vector3(0, 0, 0) },
  uMirrorWaveRadius: { value: -10.0 },
  uMirrorWaveWidth: { value: 1.35 },
  uMirrorWaveEdgeColor: { value: new THREE.Color(PALETTES.mirror.riftCyan) },
  uMirrorWaveGoldColor: { value: new THREE.Color(PALETTES.light.sparkleGold) },
  uMirrorWaveActive: { value: 0.0 },
  uMirrorTargetState: { value: 1.0 }, // 1.0 -> sweeping into Mirror, 0.0 -> sweeping back to Light
  uMirrorChargeGlow: { value: 0.0 },  // Beat 2 golden silhouette outline flare

  // Subtle indigo-plum albedo harmonization for shared architecture/props in Mirror World
  uMirrorAlbedoTint: { value: new THREE.Color('#6F496E') },

  // WCAG 2.3.1 reduce-flashing toggle (0.0 = full solid white, 1.0 = soft warm reduced tint)
  uReduceFlashing: { value: 0.0 },

  // Shared dappled canopy gobo params (for enhanced ground materials)
  uGoboEnabled: { value: 0.0 }, // LightingDirector owns projected overlay by default to avoid double-darkening
  uGoboStrength: { value: 0.34 },
  uGoboScale: { value: 0.24 },
  uGoboSpeed: { value: 0.55 },
  uGoboSunColor: { value: new THREE.Color('#FFF2C8') },
  uGoboShadeColor: { value: new THREE.Color('#9E5E47') },
};

const GLSL_NOISE_3D = /* glsl */ `
float stHash31( vec3 p ) {
  p = fract( p * 0.1031 );
  p += dot( p, p.yzx + 33.33 );
  return fract( ( p.x + p.y ) * p.z );
}
float stNoise3D( vec3 p ) {
  vec3 i = floor( p );
  vec3 f = fract( p );
  f = f * f * ( 3.0 - 2.0 * f );
  float n000 = stHash31( i + vec3( 0.0, 0.0, 0.0 ) );
  float n100 = stHash31( i + vec3( 1.0, 0.0, 0.0 ) );
  float n010 = stHash31( i + vec3( 0.0, 1.0, 0.0 ) );
  float n110 = stHash31( i + vec3( 1.0, 1.0, 0.0 ) );
  float n001 = stHash31( i + vec3( 0.0, 0.0, 1.0 ) );
  float n101 = stHash31( i + vec3( 1.0, 0.0, 1.0 ) );
  float n011 = stHash31( i + vec3( 0.0, 1.0, 1.0 ) );
  float n111 = stHash31( i + vec3( 1.0, 1.0, 1.0 ) );
  float nx00 = mix( n000, n100, f.x );
  float nx10 = mix( n010, n110, f.x );
  float nx01 = mix( n001, n101, f.x );
  float nx11 = mix( n011, n111, f.x );
  float nxy0 = mix( nx00, nx10, f.y );
  float nxy1 = mix( nx01, nx11, f.y );
  return mix( nxy0, nxy1, f.z );
}
float stFbm3D( vec3 p ) {
  return stNoise3D( p ) * 0.65 + stNoise3D( p * 2.13 + vec3( 7.1, 3.7, 5.3 ) ) * 0.35;
}
`;

const _tmpColor = new THREE.Color();
const _tmpRecoilColor = new THREE.Color();

/**
 * Enforce sRGB / linear colorSpace hygiene and calibrate meshy-n1 vs meshy-7 4K PBR parameters.
 * Preserves 100% of authored PBR maps on meshy-7 assets.
 * @param {THREE.Material} material
 * @param {string} [role='prop']
 * @param {string} [pbrProfile]
 */
export function calibrateMeshyMaterial(material, role = 'prop', pbrProfile = undefined) {
  if (!material) return;

  // Texture colorSpace discipline (Gate G2: colorMapsNotSRGB.length === 0)
  if (material.map && material.map.isTexture) {
    material.map.colorSpace = THREE.SRGBColorSpace;
  }
  if (material.emissiveMap && material.emissiveMap.isTexture) {
    material.emissiveMap.colorSpace = THREE.SRGBColorSpace;
  }
  if (material.normalMap && material.normalMap.isTexture) {
    material.normalMap.colorSpace = THREE.NoColorSpace;
  }
  if (material.roughnessMap && material.roughnessMap.isTexture) {
    material.roughnessMap.colorSpace = THREE.NoColorSpace;
  }
  if (material.metalnessMap && material.metalnessMap.isTexture) {
    material.metalnessMap.colorSpace = THREE.NoColorSpace;
  }
  if (material.aoMap && material.aoMap.isTexture) {
    material.aoMap.colorSpace = THREE.NoColorSpace;
  }

  if (!material.isMeshStandardMaterial && !material.isMeshPhysicalMaterial) return;

  const preset = MATERIAL_ROLE_PRESETS[role] || MATERIAL_ROLE_PRESETS.prop;
  const hasFullPbrMaps =
    pbrProfile === 'meshy-7-pbr' ||
    Boolean(material.roughnessMap || material.metalnessMap || material.normalMap);

  if (!hasFullPbrMaps) {
    // meshy-n1 baseColor-only export often ships with roughness=1.0, metalness=0.0 (flat clay)
    material.roughness = preset.n1Roughness;
    material.metalness = preset.n1Metalness;
  } else {
    // Preserve authored meshy-7 4K PBR maps while preventing crushed pitch-black metals
    if (material.metalness > 0.85 && !material.metalnessMap) {
      material.metalness = 0.78;
    }
    if (material.roughness < 0.14 && !material.roughnessMap) {
      material.roughness = 0.18;
    }
  }

  material.envMapIntensity = preset.envMapIntensity;
}

/**
 * Enhance a MeshStandardMaterial or MeshPhysicalMaterial in-place with Acornia stylized shading.
 * Safe for static meshes, SkinnedMesh, and InstancedMesh.
 *
 * @param {THREE.MeshStandardMaterial|THREE.MeshPhysicalMaterial} material
 * @param {object} [options]
 * @returns {object|null} Per-material uniform handle map (stored at `material.userData.stylizedUniforms`)
 */
export function enhanceMaterial(material, options = {}) {
  if (!material || (!material.isMeshStandardMaterial && !material.isMeshPhysicalMaterial)) {
    return null;
  }

  const role = options.role || 'prop';
  const preset = MATERIAL_ROLE_PRESETS[role] || MATERIAL_ROLE_PRESETS.prop;

  if (options.calibrate !== false) {
    calibrateMeshyMaterial(material, role, options.pbrProfile);
  }

  // Standardize DoubleSide across stylized-pbr-v2 materials so FrontSide vs DoubleSide Meshy GLBs
  // share a single compiled shader program (-1 to -2 WebGL programs) with zero backface holes on capes/leaves.
  material.side = THREE.DoubleSide;

  // Idempotent guard: allow updating wind / rim / dissolve options on already-enhanced material
  if (material.userData && material.userData.__stylizedEnhanced && material.userData.stylizedUniforms) {
    const u = material.userData.stylizedUniforms;
    if (options.windStrength !== undefined) u.uWindStrength.value = options.windStrength;
    if (options.highlight !== undefined) u.uHighlight.value = options.highlight;
    if (options.rimColor !== undefined) {
      u.uRimColor.value.set(options.rimColor);
      u.uRimAutoWorld.value = 0.0;
    }
    if (options.rimStrength !== undefined) {
      u.uRimStrength.value = options.rimStrength;
      u.uRimAutoWorld.value = 0.0;
    }
    if (options.rimPower !== undefined) u.uRimPower.value = options.rimPower;
    return u;
  }

  const supportsDissolve =
    options.supportsDissolve !== undefined
      ? Boolean(options.supportsDissolve)
      : Boolean(preset.supportsDissolve);

  const rimColorLight = options.rimColorLight || preset.rimColorLight;
  const rimColorMirror = options.rimColorMirror || preset.rimColorMirror;
  const rimPower = options.rimPower ?? preset.rimPowerLight ?? 2.8;
  const rimStrengthLight = options.rimStrengthLight ?? preset.rimStrengthLight ?? 0.4;
  const rimStrengthMirror = options.rimStrengthMirror ?? preset.rimStrengthMirror ?? 0.7;
  const dissolveEdgeColor = options.dissolveEdgeColor || preset.dissolveEdgeColor || '#FF4FD8';
  const dissolveEdgeWidth = options.dissolveEdgeWidth ?? 0.085;
  const dissolveScale = options.dissolveScale ?? 4.2;
  const windStrength = options.windStrength ?? (options.windSway ? 0.16 : 0.0);
  const windHeight = options.windHeight ?? 3.6;
  const windFreq = options.windFreq ?? 1.65;
  const tintInMirror =
    options.tintInMirror !== undefined ? options.tintInMirror : role === 'prop' ? 0.34 : 0.0;

  const highlightUniform = { value: options.highlight ?? 0.0 };

  const localUniforms = {
    uRimColor: { value: new THREE.Color(options.rimColor || rimColorLight) },
    uRimColorLight: { value: new THREE.Color(rimColorLight) },
    uRimColorMirror: { value: new THREE.Color(rimColorMirror) },
    uRimPower: { value: rimPower },
    uRimStrength: { value: options.rimStrength ?? rimStrengthLight },
    uRimStrengthLight: { value: rimStrengthLight },
    uRimStrengthMirror: { value: rimStrengthMirror },
    uRimAutoWorld: { value: options.rimColor || options.rimStrength !== undefined ? 0.0 : 1.0 },

    // Selection highlight (dual alias uHighlight & uSelectPulse referencing exact same object!)
    uHighlight: highlightUniform,
    uSelectPulse: highlightUniform,
    uHighlightColor: { value: new THREE.Color(options.highlightColor || PALETTES.light.selectionGold) },

    // Full-body pure solid-white #FFFFFF hit-flash
    uHitFlash: { value: 0.0 },
    uHitFlashColor: { value: new THREE.Color(options.hitFlashColor || PALETTES.mirror.hitFlashWhite) },

    // GPU height-weighted vertex wind sway (0.0 disables wind with zero extra program variant)
    uWindStrength: { value: windStrength },
    uWindHeight: { value: Math.max(0.25, windHeight) },
    uWindFreq: { value: windFreq },

    // Speck-free 3D noise dissolve
    uDissolve: { value: 0.0 },
    uDissolveEdgeWidth: { value: dissolveEdgeWidth },
    uDissolveEdgeColor: { value: new THREE.Color(dissolveEdgeColor) },
    uDissolveScale: { value: dissolveScale },

    // Shared prop tint in Mirror World
    uTintInMirror: { value: tintInMirror },
  };

  // Single deterministic program key across all enhanced PBR materials (minimizes WebGL program count for Gate G9!)
  material.customProgramCacheKey = () => 'stylized-pbr-v2';

  material.onBeforeCompile = (shader) => {
    Object.assign(shader.uniforms, GLOBAL_SHADER_UNIFORMS, localUniforms);

    // 1. VERTEX SHADER: height-weighted wind sway (pinned at y=0) + skinned/instanced worldPos
    shader.vertexShader = shader.vertexShader
      .replace(
        '#include <common>',
        `#include <common>
        uniform float uWindTime;
        uniform float uWindStrength;
        uniform float uWindHeight;
        uniform float uWindFreq;
        varying vec3 vStylizedWorldPos;`
      )
      .replace(
        '#include <begin_vertex>',
        `#include <begin_vertex>
        if ( uWindStrength > 0.0001 ) {
          float stH = clamp( max( 0.0, transformed.y ) / uWindHeight, 0.0, 1.0 );
          float stPin = smoothstep( 0.08, 0.95, stH );
          float stPhase = modelMatrix[3].x * 0.73 + modelMatrix[3].z * 0.59;
          #ifdef USE_INSTANCING
            stPhase += instanceMatrix[3].x * 0.73 + instanceMatrix[3].z * 0.59;
          #endif
          float stWave1 = sin( uWindTime * uWindFreq + stPhase + transformed.y * 0.9 );
          float stWave2 = cos( uWindTime * ( uWindFreq * 1.47 ) + stPhase * 1.3 + transformed.x * 0.8 );
          transformed.x += ( stWave1 * 0.75 + stWave2 * 0.25 ) * uWindStrength * stPin * stPin;
          transformed.z += ( stWave2 * 0.65 - stWave1 * 0.35 ) * uWindStrength * stPin * stPin * 0.7;
        }`
      )
      .replace(
        '#include <project_vertex>',
        `#include <project_vertex>
        {
          vec4 stWorldPos = vec4( transformed, 1.0 );
          #ifdef USE_INSTANCING
            stWorldPos = instanceMatrix * stWorldPos;
          #endif
          stWorldPos = modelMatrix * stWorldPos;
          vStylizedWorldPos = stWorldPos.xyz;
        }`
      );

    // 2. FRAGMENT SHADER: uniforms (ZERO inline initializers!) + texture-free 3D noise
    shader.fragmentShader = shader.fragmentShader.replace(
      '#include <common>',
      `#include <common>
      uniform float uTime;
      uniform float uWorldBlend;
      uniform vec3 uShadowLiftColor;
      uniform float uShadowLiftStrength;
      uniform vec3 uGlobalRimColor;
      uniform float uGlobalRimBoost;
      uniform vec3 uMirrorWaveOrigin;
      uniform float uMirrorWaveRadius;
      uniform float uMirrorWaveWidth;
      uniform vec3 uMirrorWaveEdgeColor;
      uniform vec3 uMirrorWaveGoldColor;
      uniform float uMirrorWaveActive;
      uniform float uMirrorTargetState;
      uniform float uMirrorChargeGlow;
      uniform vec3 uMirrorAlbedoTint;
      uniform float uReduceFlashing;

      uniform vec3 uRimColor;
      uniform vec3 uRimColorLight;
      uniform vec3 uRimColorMirror;
      uniform float uRimPower;
      uniform float uRimStrength;
      uniform float uRimStrengthLight;
      uniform float uRimStrengthMirror;
      uniform float uRimAutoWorld;
      uniform float uHighlight;
      uniform vec3 uHighlightColor;
      uniform float uHitFlash;
      uniform vec3 uHitFlashColor;
      uniform float uTintInMirror;
      uniform float uDissolve;
      uniform float uDissolveEdgeWidth;
      uniform vec3 uDissolveEdgeColor;
      uniform float uDissolveScale;
      varying vec3 vStylizedWorldPos;
      ${GLSL_NOISE_3D}`
    );

    // 3. DISSOLVE EARLY DISCARD (gated strictly by uDissolve > 0.001; zero edge specks at 0.0, 100% discard at 1.0)
    shader.fragmentShader = shader.fragmentShader.replace(
      '#include <clipping_planes_fragment>',
      `#include <clipping_planes_fragment>
      float stDissolveEdge = 0.0;
      if ( uDissolve > 0.001 ) {
        float stN = stFbm3D( vStylizedWorldPos * uDissolveScale + vec3( 0.0, -uTime * 0.85, 0.0 ) );
        float stCut = uDissolve * ( 1.0 + uDissolveEdgeWidth ) - uDissolveEdgeWidth;
        if ( stN <= stCut ) discard;
        stDissolveEdge = 1.0 - smoothstep( stCut, stCut + uDissolveEdgeWidth, stN );
      }`
    );

    // 4. SHADOW-HUE LIFT + VIEW-SPACE FRESNEL RIM + SELECTION OUTLINE + RADIAL MIRROR WAVE
    shader.fragmentShader = shader.fragmentShader.replace(
      '#include <lights_fragment_end>',
      `#include <lights_fragment_end>
      {
        float stLocalMirror = uWorldBlend;
        float stMirrorEdge = 0.0;
        float stMirrorGoldAccent = 0.0;

        if ( uMirrorWaveActive > 0.5 ) {
          vec2 stDeltaXZ = vStylizedWorldPos.xz - uMirrorWaveOrigin.xz;
          float stWaveDist = length( stDeltaXZ );
          float stAng = atan( stDeltaXZ.y, stDeltaXZ.x );
          float stJitter = sin( stAng * 14.0 + uTime * 9.5 ) * 0.28 + cos( stAng * 23.0 - uTime * 6.5 ) * 0.14;
          float stD = stWaveDist + stJitter;
          float stInside = 1.0 - smoothstep( uMirrorWaveRadius - 0.38, uMirrorWaveRadius + 0.38, stD );
          stLocalMirror = mix( 1.0 - uMirrorTargetState, uMirrorTargetState, stInside );
          float stDistToRing = abs( stD - uMirrorWaveRadius );
          stMirrorEdge = 1.0 - smoothstep( 0.0, uMirrorWaveWidth, stDistToRing );
          stMirrorGoldAccent = 1.0 - smoothstep( 0.0, uMirrorWaveWidth * 0.42, abs( stD - ( uMirrorWaveRadius - 0.35 ) ) );
        }

        // Cool plum-indigo harmonization on shared props in Mirror World
        if ( uTintInMirror > 0.001 && stLocalMirror > 0.001 ) {
          vec3 stTint = mix( vec3( 1.0 ), uMirrorAlbedoTint, stLocalMirror * uTintInMirror );
          reflectedLight.directDiffuse *= stTint;
          reflectedLight.indirectDiffuse *= stTint;
        }

        // Stylized shadow-hue lift (warm cinnamon in Light / deep royal violet in Mirror)
        reflectedLight.indirectDiffuse += uShadowLiftColor * uShadowLiftStrength * diffuseColor.rgb;

        // View-space Fresnel rim (100% skinning, instancing & normalMap safe)
        vec3 stN = normalize( normal );
        vec3 stV = normalize( vViewPosition );
        float stNdotV = clamp( dot( stN, stV ), 0.0, 1.0 );
        float stFresnel = pow( 1.0 - stNdotV, uRimPower );

        vec3 stViewUp = normalize( ( viewMatrix * vec4( 0.0, 1.0, 0.0, 0.0 ) ).xyz );
        float stUpMask = smoothstep( -0.35, 0.72, dot( stN, stViewUp ) );

        vec3 stAutoCol = mix( uRimColorLight, uRimColorMirror, stLocalMirror );
        float stAutoStr = mix( uRimStrengthLight, uRimStrengthMirror, stLocalMirror );
        vec3 stRimCol = mix( uRimColor, stAutoCol, uRimAutoWorld );
        float stRimStr = mix( uRimStrength, stAutoStr, uRimAutoWorld ) * uGlobalRimBoost;

        totalEmissiveRadiance += stRimCol * stFresnel * stRimStr * mix( 0.42, 1.18, stUpMask );

        // Crisp golden selection outline / rim pulse on nearby interactables (Trait #13)
        if ( uHighlight > 0.001 ) {
          float stSelRim = smoothstep( 0.28, 0.76, 1.0 - stNdotV );
          float stPulse = 0.76 + 0.24 * sin( uTime * 6.5 );
          totalEmissiveRadiance += uHighlightColor * stSelRim * uHighlight * stPulse * 1.55;
        }

        // Jagged electric-cyan + gold radial Mirror Wave sweep band (Trait #4)
        if ( stMirrorEdge > 0.001 || stMirrorGoldAccent > 0.001 ) {
          vec3 stWaveCol = uMirrorWaveEdgeColor * stMirrorEdge * ( 1.85 + stFresnel * 1.5 )
                         + uMirrorWaveGoldColor * stMirrorGoldAccent * 1.45;
          totalEmissiveRadiance += stWaveCol;
        }

        // Beat 2 golden silhouette outline flare as Mirror shift charges
        if ( uMirrorChargeGlow > 0.001 ) {
          float stChargeEdge = smoothstep( 0.40, 0.84, 1.0 - stNdotV );
          totalEmissiveRadiance += uMirrorWaveGoldColor * stChargeEdge * uMirrorChargeGlow * 2.1;
        }

        // Glowing HDR burn rim along dissolve frontier (white cracks for vines / magenta for foes)
        if ( stDissolveEdge > 0.001 ) {
          totalEmissiveRadiance += uDissolveEdgeColor * stDissolveEdge * 2.65;
        }
      }`
    );

    // 5. PURE SOLID-WHITE #FFFFFF FULL-BODY EMISSIVE HIT-FLASH (pre-tonemap)
    shader.fragmentShader = shader.fragmentShader.replace(
      '#include <opaque_fragment>',
      `#include <opaque_fragment>
      if ( uHitFlash > 0.001 ) {
        vec3 stFlashCol = mix( uHitFlashColor * 1.85, vec3( 1.0, 0.78, 0.55 ), uReduceFlashing );
        float stFlashAmt = mix( uHitFlash, uHitFlash * 0.52, uReduceFlashing );
        gl_FragColor.rgb = mix( gl_FragColor.rgb, stFlashCol, clamp( stFlashAmt, 0.0, 1.0 ) );
      }`
    );
  };

  material.userData = material.userData || {};
  material.userData.__stylizedEnhanced = true;
  material.userData.stylizedUniforms = localUniforms;
  material.needsUpdate = true;

  return localUniforms;
}

export const enhanceStylizedMaterial = enhanceMaterial;

/**
 * Enhance a ground floor MeshStandardMaterial with world-space radial Mirror Wave
 * transformation, warm shadow-hue lift, and optional dappled canopy gobo.
 * @param {THREE.MeshStandardMaterial} material
 * @param {object} [options]
 */
export function enhanceGroundMaterial(material, options = {}) {
  if (!material || (!material.isMeshStandardMaterial && !material.isMeshPhysicalMaterial)) {
    return null;
  }
  if (material.userData && material.userData.__stylizedGround) {
    return material.userData.stylizedUniforms;
  }

  calibrateMeshyMaterial(material, 'prop', options.pbrProfile);

  const localUniforms = {
    uMirrorFloorTint: { value: new THREE.Color(options.mirrorFloorTint || PALETTES.mirror.groundCrimsonWood) },
    uEnableGroundGobo: { value: options.enableGobo ? 1.0 : 0.0 },
  };

  material.customProgramCacheKey = () => 'stylized-ground-v2';

  material.onBeforeCompile = (shader) => {
    Object.assign(shader.uniforms, GLOBAL_SHADER_UNIFORMS, localUniforms);

    shader.vertexShader = shader.vertexShader
      .replace(
        '#include <common>',
        `#include <common>
        varying vec3 vStylizedWorldPos;`
      )
      .replace(
        '#include <project_vertex>',
        `#include <project_vertex>
        {
          vec4 stW = vec4( transformed, 1.0 );
          #ifdef USE_INSTANCING
            stW = instanceMatrix * stW;
          #endif
          stW = modelMatrix * stW;
          vStylizedWorldPos = stW.xyz;
        }`
      );

    shader.fragmentShader = shader.fragmentShader
      .replace(
        '#include <common>',
        `#include <common>
        uniform float uTime;
        uniform float uWorldBlend;
        uniform vec3 uShadowLiftColor;
        uniform float uShadowLiftStrength;
        uniform vec3 uMirrorWaveOrigin;
        uniform float uMirrorWaveRadius;
        uniform float uMirrorWaveWidth;
        uniform vec3 uMirrorWaveEdgeColor;
        uniform vec3 uMirrorWaveGoldColor;
        uniform float uMirrorWaveActive;
        uniform float uMirrorTargetState;
        uniform float uGoboEnabled;
        uniform float uGoboStrength;
        uniform float uGoboScale;
        uniform float uGoboSpeed;
        uniform vec3 uGoboSunColor;
        uniform vec3 uGoboShadeColor;
        uniform vec3 uMirrorFloorTint;
        uniform float uEnableGroundGobo;
        varying vec3 vStylizedWorldPos;`
      )
      .replace(
        '#include <lights_fragment_end>',
        `#include <lights_fragment_end>
        {
          float stLocalMirror = uWorldBlend;
          float stWaveGlow = 0.0;
          float stGoldGlow = 0.0;

          if ( uMirrorWaveActive > 0.5 ) {
            vec2 stDelta = vStylizedWorldPos.xz - uMirrorWaveOrigin.xz;
            float stDist = length( stDelta );
            float stAng = atan( stDelta.y, stDelta.x );
            float stJit = sin( stAng * 16.0 + uTime * 10.0 ) * 0.34 + cos( stAng * 27.0 - uTime * 7.0 ) * 0.16;
            float stD = stDist + stJit;
            float stIn = 1.0 - smoothstep( uMirrorWaveRadius - 0.42, uMirrorWaveRadius + 0.42, stD );
            stLocalMirror = mix( 1.0 - uMirrorTargetState, uMirrorTargetState, stIn );
            stWaveGlow = 1.0 - smoothstep( 0.0, uMirrorWaveWidth * 1.15, abs( stD - uMirrorWaveRadius ) );
            stGoldGlow = 1.0 - smoothstep( 0.0, uMirrorWaveWidth * 0.48, abs( stD - ( uMirrorWaveRadius - 0.45 ) ) );
          }

          // Living swaying dappled tree-canopy shadow gobo across Light Sanctuary floor (Acornia Trait #2)
          float stUseGobo = max( uGoboEnabled, uEnableGroundGobo ) * ( 1.0 - stLocalMirror );
          if ( stUseGobo > 0.01 ) {
            vec2 stDrift = vec2(
              sin( uTime * uGoboSpeed ) * 0.52 + cos( uTime * ( uGoboSpeed * 0.56 ) ) * 0.24,
              cos( uTime * ( uGoboSpeed * 0.82 ) ) * 0.44 + sin( uTime * ( uGoboSpeed * 0.42 ) ) * 0.20
            );
            vec2 stP1 = ( vStylizedWorldPos.xz + stDrift ) * uGoboScale;
            mat2 stRot = mat2( 0.80, -0.60, 0.60, 0.80 );
            vec2 stP2 = ( stRot * ( vStylizedWorldPos.xz - stDrift * 0.65 ) ) * ( uGoboScale * 1.75 );
            float stL1 = sin( stP1.x * 1.85 + stP1.y * 0.95 ) * cos( stP1.y * 1.65 - stP1.x * 0.85 );
            float stL2 = sin( stP2.x * 2.4 - stP2.y * 1.9 ) * cos( stP2.y * 2.1 + stP2.x * 1.4 );
            float stCanopy = stL1 * 0.58 + stL2 * 0.42;
            float stRadialBias = smoothstep( 2.0, 11.0, length( vStylizedWorldPos.xz ) ) * 0.20;
            float stSunMask = smoothstep( -0.32, 0.46, stCanopy - stRadialBias );
            vec3 stGoboTint = mix( mix( vec3( 1.0 ), uGoboShadeColor, uGoboStrength ), uGoboSunColor * 1.07, stSunMask );
            reflectedLight.directDiffuse *= mix( vec3( 1.0 ), stGoboTint, stUseGobo );
          }

          // Radial Mirror Wave terrain flip: transform sunlit floor into deep crimson-indigo Shadowfell behind the frontier (T4 / f08d)
          if ( stLocalMirror > 0.001 ) {
            vec3 stDarkStone = mix( uMirrorFloorTint, vec3( 0.16, 0.09, 0.24 ), 0.35 );
            vec3 stFloorGrade = mix( vec3( 1.0 ), stDarkStone * 1.15, stLocalMirror * 0.92 );
            reflectedLight.directDiffuse *= stFloorGrade;
            reflectedLight.indirectDiffuse *= mix( vec3( 1.0 ), stDarkStone * 0.95, stLocalMirror * 0.85 );
            // Crisp dark ink-violet shadow contrast pool behind passing Mirror Wave
            float stArcanePool = sin( vStylizedWorldPos.x * 0.55 + uTime * 0.25 ) * cos( vStylizedWorldPos.z * 0.55 - uTime * 0.2 );
            float stPoolMask = smoothstep( 0.15, 0.85, stArcanePool * 0.5 + 0.5 );
            reflectedLight.indirectDiffuse += vec3( 0.16, 0.04, 0.22 ) * stPoolMask * stLocalMirror * 0.25;
          }

          // Shadow-hue lift
          reflectedLight.indirectDiffuse += uShadowLiftColor * uShadowLiftStrength * diffuseColor.rgb;

          // Radiant electric-cyan + golden radial Mirror Wave edge across ground (T4 / f08d / f22)
          if ( stWaveGlow > 0.001 || stGoldGlow > 0.001 ) {
            totalEmissiveRadiance += uMirrorWaveEdgeColor * stWaveGlow * 2.65
                                   + uMirrorWaveGoldColor * stGoldGlow * 2.15;
          }
        }`
      );
  };

  material.userData = material.userData || {};
  material.userData.__stylizedGround = true;
  material.userData.__stylizedEnhanced = true;
  material.userData.stylizedUniforms = localUniforms;
  material.needsUpdate = true;
  return localUniforms;
}

/**
 * Traverse an Object3D (loaded Meshy GLB, SkinnedMesh, or prop Group), calibrate & enhance
 * every MeshStandardMaterial / MeshPhysicalMaterial, and return an array of uniform handles.
 * @param {THREE.Object3D} root
 * @param {object} [options]
 * @returns {Array<object>}
 */
export function enhanceObject(root, options = {}) {
  const handles = [];
  if (!root || typeof root.traverse !== 'function') return handles;

  const visited = new Set();
  root.traverse((node) => {
    if (!node.isMesh || !node.material) return;
    const mats = Array.isArray(node.material) ? node.material : [node.material];
    for (let i = 0; i < mats.length; i++) {
      const mat = mats[i];
      if (!mat || visited.has(mat)) continue;
      visited.add(mat);
      const u = enhanceMaterial(mat, options);
      if (u) handles.push(u);
    }
  });

  root.userData = root.userData || {};
  root.userData.stylizedHandles = handles;
  return handles;
}

/**
 * Advance global wrapped shader clock (prevents mediump float jitter on mobile GPUs).
 * @param {number} realDt
 * @param {number} [scaledDt=realDt]
 */
export function updateGlobalShaders(realDt, scaledDt = realDt) {
  const dt = Number.isFinite(realDt) && realDt > 0 ? realDt : 0;
  const wdt = Number.isFinite(scaledDt) && scaledDt > 0 ? scaledDt : dt;
  GLOBAL_SHADER_UNIFORMS.uTime.value = (GLOBAL_SHADER_UNIFORMS.uTime.value + dt) % TIME_WRAP;
  GLOBAL_SHADER_UNIFORMS.uWindTime.value = (GLOBAL_SHADER_UNIFORMS.uWindTime.value + wdt) % TIME_WRAP;
}

/**
 * Toggle WCAG 2.3.1 reduce-flashing mode globally across all materials.
 * @param {boolean} enabled
 */
export function setReduceFlashing(enabled) {
  GLOBAL_SHADER_UNIFORMS.uReduceFlashing.value = enabled ? 1.0 : 0.0;
}

/**
 * Update global world blend scalar (0 = Light Sanctuary, 1 = Shadowfell Mirror).
 * @param {number} blend01
 */
export function setWorldBlend(blend01) {
  GLOBAL_SHADER_UNIFORMS.uWorldBlend.value = THREE.MathUtils.clamp(blend01, 0.0, 1.0);
}

/**
 * Update global world-space radial Mirror Wave shader uniforms.
 * @param {object} state
 */
export function setMirrorWaveState({
  active,
  originX,
  originY = 0,
  originZ,
  radius,
  width,
  targetMirror,
  chargeGlow,
  edgeColorHex,
} = {}) {
  if (active !== undefined) GLOBAL_SHADER_UNIFORMS.uMirrorWaveActive.value = active ? 1.0 : 0.0;
  if (originX !== undefined && originZ !== undefined) {
    GLOBAL_SHADER_UNIFORMS.uMirrorWaveOrigin.value.set(originX, originY, originZ);
  }
  if (radius !== undefined) GLOBAL_SHADER_UNIFORMS.uMirrorWaveRadius.value = radius;
  if (width !== undefined) GLOBAL_SHADER_UNIFORMS.uMirrorWaveWidth.value = width;
  if (targetMirror !== undefined) GLOBAL_SHADER_UNIFORMS.uMirrorTargetState.value = targetMirror ? 1.0 : 0.0;
  if (chargeGlow !== undefined) GLOBAL_SHADER_UNIFORMS.uMirrorChargeGlow.value = chargeGlow;
  if (edgeColorHex !== undefined) GLOBAL_SHADER_UNIFORMS.uMirrorWaveEdgeColor.value.set(edgeColorHex);
}

/**
 * Extract stylized uniform handles from either an Object3D, a Material, or a pre-collected handle array.
 */
function resolveHandles(target) {
  if (!target) return null;
  if (Array.isArray(target)) return target;
  if (target.uHitFlash) return [target];
  if (target.userData?.stylizedHandles) return target.userData.stylizedHandles;
  if (target.userData?.stylizedUniforms) return [target.userData.stylizedUniforms];
  if (typeof target.traverse === 'function') {
    const collected = [];
    target.traverse((node) => {
      if (!node.isMesh || !node.material) return;
      const mats = Array.isArray(node.material) ? node.material : [node.material];
      for (let i = 0; i < mats.length; i++) {
        const u = mats[i]?.userData?.stylizedUniforms;
        if (u) collected.push(u);
      }
    });
    if (collected.length > 0) {
      target.userData = target.userData || {};
      target.userData.stylizedHandles = collected;
    }
    return collected;
  }
  return null;
}

/**
 * DI-ready MaterialEnhancer service managing per-entity hit-flashes (with WCAG <= 3Hz cooldown),
 * dissolve animations (enemy deaths & white crack-line vine shatter), highlights, and global shader clock.
 */
export class MaterialEnhancer {
  /**
   * @param {object} [options]
   * @param {import('../core/EventBus.js').EventBus} [options.bus]
   * @param {object} [options.config]
   */
  constructor({ bus = null, config = null } = {}) {
    this.bus = bus;
    this.config = config;
    this.globals = GLOBAL_SHADER_UNIFORMS;

    /** @type {Array<{ id: string, handles: object[], elapsed: number, holdSec: number, decaySec: number, peakHex: string, recoilHex: string }>} */
    this._activeFlashes = [];
    /** @type {Map<string, number>} entityId -> lastPeakTimeSec for WCAG <= 3 Hz guard */
    this._flashCooldowns = new Map();
    /** @type {Array<{ handles: object[], elapsed: number, durationSec: number, onComplete: Function|null }>} */
    this._activeDissolves = [];
    /** @type {Map<string, object[]>} registered entityId -> handles for EventBus hit-flash auto-routing */
    this._entityRegistry = new Map();

    this._clockSec = 0;
    this._wcagCooldownSec = (COMBAT_CONFIG.hitFlash.wcagCooldownMs || 334) * 0.001;
    this._unsubs = [];

    if (this.bus) {
      this._unsubs.push(
        this.bus.on(EVENTS.SETTINGS_CHANGED, (payload) => {
          if (payload && typeof payload.reduceFlash === 'boolean') {
            setReduceFlashing(payload.reduceFlash);
          }
        })
      );
      this._unsubs.push(
        this.bus.on(EVENTS.COMBAT_HIT, (payload) => {
          if (!payload || !payload.targetId) return;
          const handles = this._entityRegistry.get(payload.targetId);
          if (!handles) return;
          this.triggerHitFlash(handles, {
            entityId: payload.targetId,
            isCrit: Boolean(payload.isCrit),
            tier: payload.tier || 'small',
          });
        })
      );
      this._unsubs.push(
        this.bus.on(EVENTS.GAME_RESET, () => {
          this.reset();
        })
      );
    }
  }

  /**
   * Enhance an Object3D and optionally register it under `entityId` for automatic EventBus hit-flashes.
   */
  enhanceObject(root, options = {}) {
    const handles = enhanceObject(root, options);
    if (options.entityId && handles.length > 0) {
      this._entityRegistry.set(options.entityId, handles);
    }
    return handles;
  }

  enhance(target, options = {}) {
    if (!target) return null;
    if (target.isMaterial) return enhanceMaterial(target, options);
    return this.enhanceObject(target, options);
  }

  enhanceMaterial(material, options = {}) {
    return enhanceMaterial(material, options);
  }

  enhanceGroundMaterial(material, options = {}) {
    return enhanceGroundMaterial(material, options);
  }

  setMirrorWave(state) {
    setMirrorWaveState(state);
  }

  setWorldBlend(blend01) {
    setWorldBlend(blend01);
  }

  registerEntity(entityId, target) {
    const handles = resolveHandles(target);
    if (entityId && handles && handles.length > 0) {
      this._entityRegistry.set(entityId, handles);
    }
  }

  unregisterEntity(entityId) {
    if (entityId) {
      this._entityRegistry.delete(entityId);
      this._flashCooldowns.delete(entityId);
    }
  }

  /**
   * Trigger pure solid-white #FFFFFF comic hit-flash (75–90ms hold -> warm crimson recoil decay),
   * enforcing WCAG 2.3.1 (<= 3 full-white peaks/sec per entity).
   */
  triggerHitFlash(target, { entityId = '', isCrit = false, tier = 'small', holdMs, decayMs } = {}) {
    const handles = resolveHandles(target);
    if (!handles || handles.length === 0) return false;

    const tierCfg = COMBAT_CONFIG.hitTiers[tier] || COMBAT_CONFIG.hitTiers.small;
    const holdSec = ((holdMs ?? tierCfg.flashHoldMs) || 80) * 0.001;
    const decaySec = ((decayMs ?? tierCfg.flashDecayMs) || 55) * 0.001;

    // WCAG 2.3.1 photosensitivity ceiling (<= 3 full-white flashes/sec on same entity)
    let peakStrength = 1.0;
    let peakHex = isCrit ? COMBAT_CONFIG.hitFlash.critColor : COMBAT_CONFIG.hitFlash.peakColor;
    if (entityId) {
      const lastPeak = this._flashCooldowns.get(entityId);
      if (lastPeak !== undefined && this._clockSec - lastPeak < this._wcagCooldownSec) {
        peakStrength = 0.45;
        peakHex = COMBAT_CONFIG.hitFlash.recoilColor;
      } else {
        this._flashCooldowns.set(entityId, this._clockSec);
      }
    }

    for (let i = 0; i < handles.length; i++) {
      handles[i].uHitFlash.value = peakStrength;
      handles[i].uHitFlashColor.value.set(peakHex);
    }

    // Update existing active flash entry if already present (zero extra allocations on rapid hits)
    for (let i = 0; i < this._activeFlashes.length; i++) {
      const entry = this._activeFlashes[i];
      if (entry.handles === handles || (entityId && entry.id === entityId)) {
        entry.handles = handles;
        entry.elapsed = 0;
        entry.holdSec = holdSec;
        entry.decaySec = decaySec;
        entry.peakStrength = peakStrength;
        entry.peakHex = peakHex;
        entry.recoilHex = COMBAT_CONFIG.hitFlash.recoilColor;
        return true;
      }
    }

    this._activeFlashes.push({
      id: entityId,
      handles,
      elapsed: 0,
      holdSec,
      decaySec,
      peakStrength,
      peakHex,
      recoilHex: COMBAT_CONFIG.hitFlash.recoilColor,
    });
    return true;
  }

  /**
   * Animate speck-free 3D noise dissolve (0 -> 1) for enemy deaths or white crack-line vine shatter.
   */
  triggerDissolve(target, { durationSec = 0.45, edgeColorHex = '#FF4FD8', edgeWidth = 0.085, onComplete = null } = {}) {
    const handles = resolveHandles(target);
    if (!handles || handles.length === 0) return false;

    for (let i = 0; i < handles.length; i++) {
      handles[i].uDissolve.value = 0.002;
      handles[i].uDissolveEdgeColor.value.set(edgeColorHex);
      handles[i].uDissolveEdgeWidth.value = edgeWidth;
    }

    this._activeDissolves.push({
      handles,
      elapsed: 0,
      durationSec: Math.max(0.05, durationSec),
      onComplete,
    });
    return true;
  }

  /**
   * Set crisp golden selection outline pulse on an interactable prop / NPC / chest.
   */
  setHighlight(target, strength01, colorHex = undefined) {
    const handles = resolveHandles(target);
    if (!handles) return;
    const clamped = THREE.MathUtils.clamp(strength01, 0.0, 1.0);
    for (let i = 0; i < handles.length; i++) {
      handles[i].uHighlight.value = clamped;
      if (colorHex) handles[i].uHighlightColor.value.set(colorHex);
    }
  }

  /**
   * Reset dissolve back to solid (0.0) on pooled entity reuse or game reset.
   */
  resetDissolve(target) {
    const handles = resolveHandles(target);
    if (!handles) return;
    for (let i = 0; i < handles.length; i++) {
      handles[i].uDissolve.value = 0.0;
      handles[i].uHitFlash.value = 0.0;
    }
  }

  setReduceFlashing(enabled) {
    setReduceFlashing(enabled);
  }

  update(realDt, scaledDt = realDt) {
    const dt = Number.isFinite(realDt) && realDt > 0 ? realDt : 0;
    this._clockSec += dt;
    updateGlobalShaders(dt, scaledDt);

    // Update active hit-flashes on unscaled realDt so white flash pops crisply during hitstop!
    for (let i = this._activeFlashes.length - 1; i >= 0; i--) {
      const f = this._activeFlashes[i];
      f.elapsed += dt;
      if (f.elapsed <= f.holdSec) {
        for (let j = 0; j < f.handles.length; j++) {
          f.handles[j].uHitFlash.value = f.peakStrength;
          f.handles[j].uHitFlashColor.value.set(f.peakHex);
        }
      } else {
        const t = Math.min(1.0, (f.elapsed - f.holdSec) / Math.max(0.001, f.decaySec));
        const ease = (1.0 - t) * (1.0 - t);
        _tmpRecoilColor.set(f.recoilHex);
        _tmpColor.set(f.peakHex).lerp(_tmpRecoilColor, Math.min(1.0, t * 1.4));
        const strength = f.peakStrength * ease;
        for (let j = 0; j < f.handles.length; j++) {
          f.handles[j].uHitFlash.value = strength;
          f.handles[j].uHitFlashColor.value.copy(_tmpColor);
        }
        if (t >= 1.0) {
          for (let j = 0; j < f.handles.length; j++) {
            f.handles[j].uHitFlash.value = 0.0;
            f.handles[j].uHitFlashColor.value.set(PALETTES.mirror.hitFlashWhite);
          }
          // Swap-and-pop removal (zero splice GC)
          const last = this._activeFlashes.length - 1;
          if (i !== last) this._activeFlashes[i] = this._activeFlashes[last];
          this._activeFlashes.pop();
        }
      }
    }

    // Update active dissolves on scaledDt
    const ddt = Number.isFinite(scaledDt) && scaledDt > 0 ? scaledDt : dt;
    for (let i = this._activeDissolves.length - 1; i >= 0; i--) {
      const d = this._activeDissolves[i];
      d.elapsed += ddt;
      const t = Math.min(1.0, d.elapsed / d.durationSec);
      const val = t * t; // easeInQuad
      for (let j = 0; j < d.handles.length; j++) {
        d.handles[j].uDissolve.value = val;
      }
      if (t >= 1.0) {
        const cb = d.onComplete;
        const last = this._activeDissolves.length - 1;
        if (i !== last) this._activeDissolves[i] = this._activeDissolves[last];
        this._activeDissolves.pop();
        if (cb) cb();
      }
    }
  }

  reset() {
    for (let i = 0; i < this._activeFlashes.length; i++) {
      const handles = this._activeFlashes[i].handles;
      for (let j = 0; j < handles.length; j++) {
        handles[j].uHitFlash.value = 0.0;
      }
    }
    this._activeFlashes.length = 0;
    this._activeDissolves.length = 0;
    this._flashCooldowns.clear();

    setWorldBlend(0.0);
    setMirrorWaveState({ active: false, radius: -10.0, chargeGlow: 0.0 });
  }

  dispose() {
    for (let i = 0; i < this._unsubs.length; i++) {
      this._unsubs[i]();
    }
    this._unsubs.length = 0;
    this._entityRegistry.clear();
    this._activeFlashes.length = 0;
    this._activeDissolves.length = 0;
    this._flashCooldowns.clear();
  }
}

export default MaterialEnhancer;
