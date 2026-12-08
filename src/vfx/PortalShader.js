/**
 * PortalShader — Single unified WebGL2 ShaderMaterial program (1 GPU program!) driving:
 *   Mode 0: Analytical swirling gothic-arch PortalVortexShader (mirror_rift_arch opening)
 *   Mode 1: Expanding Refracting Fisheye Glass Warp Sphere (Acornia Beat 4 / f08d)
 *   Mode 2: Jagged electric-cyan / golden radial ground ripple ring mesh (f08d / f22)
 * Synchronizes GLOBAL_SHADER_UNIFORMS radial Mirror Wave across the entire scene.
 */

import * as THREE from 'three';
import { EVENTS } from '../core/EventBus.js';
import {
  PALETTES,
  PORTAL_CONFIG,
  WORLD_IDS,
  WORLD_LAYOUT,
} from '../data/gameConfig.js';
import {
  GLOBAL_SHADER_UNIFORMS,
  setMirrorWaveState,
} from './MaterialEnhancer.js';

// ============================================================================
// UNIFIED PORTAL / WARP-SPHERE / RIPPLE-RING SHADER (1 WEBGL PROGRAM TOTAL!)
// ============================================================================

const PORTAL_UNIFIED_VERT = /* glsl */ `
varying vec2 vUv;
varying vec3 vViewNormal;
varying vec3 vViewDir;
varying vec3 vLocalPos;
void main() {
  vUv = uv;
  vLocalPos = normalize( position );
  vec4 mvPos = modelViewMatrix * vec4( position, 1.0 );
  vViewNormal = normalize( normalMatrix * normal );
  vViewDir = normalize( -mvPos.xyz );
  gl_Position = projectionMatrix * mvPos;
}
`;

const PORTAL_UNIFIED_FRAG = /* glsl */ `
uniform int uPortalMode; // 0 = Arch Vortex, 1 = Fisheye Warp Sphere, 2 = Jagged Ground Ripple Ring
uniform float uTime;
uniform float uProximity;
uniform float uWorldBlend;
uniform float uChargeBoost;
uniform float uProgress;
uniform float uOpacity;
uniform float uBandNormWidth;
uniform vec3 uCoreColor;
uniform vec3 uMidColor;
uniform vec3 uCyanColor;
uniform vec3 uMagentaColor;
uniform vec3 uGoldColor;
varying vec2 vUv;
varying vec3 vViewNormal;
varying vec3 vViewDir;
varying vec3 vLocalPos;

float pvHash2( vec2 p ) {
  p = fract( p * vec2( 127.1, 311.7 ) );
  p += dot( p, p + 34.5 );
  return fract( p.x * p.y );
}

float pvHash3( vec3 p ) {
  p = fract( p * 0.1031 );
  p += dot( p, p.yzx + 33.33 );
  return fract( ( p.x + p.y ) * p.z );
}

float pvNoise2( vec2 p ) {
  vec2 i = floor( p );
  vec2 f = fract( p );
  f = f * f * ( 3.0 - 2.0 * f );
  float a = pvHash2( i );
  float b = pvHash2( i + vec2( 1.0, 0.0 ) );
  float c = pvHash2( i + vec2( 0.0, 1.0 ) );
  float d = pvHash2( i + vec2( 1.0, 1.0 ) );
  return mix( mix( a, b, f.x ), mix( c, d, f.x ), f.y );
}

float pvFbm2( vec2 p ) {
  return pvNoise2( p ) * 0.62 + pvNoise2( p * 2.15 + vec2( 5.2, 1.3 ) ) * 0.38;
}

void main() {
  if ( uPortalMode == 0 ) {
    // MODE 0: GOTHIC ARCH SWIRLING PORTAL VORTEX
    vec2 p = vUv * 2.0 - 1.0;
    vec2 archP = p;
    float topPinch = 1.0 + smoothstep( 0.15, 0.95, p.y ) * 0.32;
    archP.x *= topPinch;
    float ovalDist = length( vec2( archP.x * 1.05, max( 0.0, archP.y - 0.05 ) * 1.04 ) );
    float lowerBox = max( abs( p.x ) * 1.05, max( 0.0, -p.y - 0.02 ) * 1.02 );
    float archDist = mix( lowerBox, ovalDist, smoothstep( -0.15, 0.15, p.y ) );
    float baseFade = smoothstep( -0.98, -0.78, p.y );
    float archMask = ( 1.0 - smoothstep( 0.86, 0.99, archDist ) ) * baseFade;
    if ( archMask < 0.01 ) discard;

    vec2 c = vec2( p.x, p.y - 0.04 );
    float r = length( c );
    float theta = atan( c.y, c.x );
    float speed = 1.85 + uProximity * 1.45 + uChargeBoost * 2.2;
    float swirl = theta + 4.2 * ( 1.0 - clamp( r, 0.0, 1.0 ) ) - uTime * speed;

    float arms = sin( swirl * 3.0 ) * 0.5 + 0.5;
    float arms2 = cos( swirl * 5.0 - uTime * 1.6 ) * 0.5 + 0.5;
    vec2 fbmCoord = vec2( cos( swirl ) * r * 2.8, sin( swirl ) * r * 2.8 ) + vec2( uTime * 0.35, -uTime * 0.45 );
    float plasma = pvFbm2( fbmCoord );
    float energy = clamp( arms * 0.55 + arms2 * 0.25 + plasma * 0.45, 0.0, 1.0 );

    vec3 outerAccent = mix( uCyanColor, uGoldColor, uWorldBlend * 0.65 );
    vec3 col = mix( uCoreColor, uMidColor, smoothstep( 0.12, 0.58, r + energy * 0.28 ) );
    col = mix( col, outerAccent * 1.55, smoothstep( 0.42, 0.88, energy * ( 0.45 + r * 0.75 ) ) );

    float rimBand = smoothstep( 0.64, 0.89, archDist ) * archMask;
    float rimPulse = 0.82 + 0.18 * sin( uTime * 4.5 + theta * 4.0 );
    vec3 rimCol = mix( uMagentaColor, outerAccent, 0.5 + 0.5 * sin( theta * 2.0 - uTime * 2.4 ) );
    col += rimCol * rimBand * ( 1.55 + uProximity * 0.8 + uChargeBoost * 1.3 ) * rimPulse;

    float centerSpark = ( 1.0 - smoothstep( 0.0, 0.28, r ) ) * ( 0.45 + 0.55 * plasma );
    col += mix( outerAccent, vec3( 1.0 ), 0.5 ) * centerSpark * ( 0.85 + uProximity * 0.65 );

    float alpha = clamp( archMask * ( 0.86 + rimBand * 0.14 ), 0.0, 0.98 );
    gl_FragColor = vec4( col, alpha );
  } else if ( uPortalMode == 1 ) {
    // MODE 1: CRISP REFRACTING FISHEYE GLASS WARP SPHERE (Beat 4 / f08d — clear center, razor-sharp refracting rim)
    vec3 N = normalize( vViewNormal );
    vec3 V = normalize( vViewDir );
    float ndotv = abs( dot( N, V ) );
    float fresnel = pow( 1.0 - clamp( ndotv, 0.0, 1.0 ), 3.0 );

    float lensRing = sin( ndotv * 22.0 - uTime * 13.0 ) * 0.5 + 0.5;
    float caustic = smoothstep( 0.76, 0.99, lensRing ) * pow( 1.0 - ndotv, 1.6 );

    vec3 prism = mix( uCyanColor, uMagentaColor, smoothstep( 0.30, 0.82, fresnel ) );
    prism = mix( prism, uGoldColor, caustic * 0.72 );

    vec3 cell = floor( vLocalPos * 8.0 );
    float facetRnd = pvHash3( cell );
    float facetSheen = smoothstep( 0.84, 0.99, fract( dot( vLocalPos, vec3( 5.3, 7.1, 4.7 ) ) + facetRnd ) );

    vec3 darkGlass = mix( vec3( 0.04, 0.02, 0.12 ), vec3( 0.14, 0.06, 0.28 ), 1.0 - ndotv );
    vec3 col = darkGlass * 0.55 + prism * ( fresnel * 3.1 + caustic * 1.65 ) + vec3( 1.0 ) * facetSheen * fresnel * 1.9;

    float edgeAlpha = ( 0.02 + fresnel * 0.88 + caustic * 0.24 ) * uOpacity;
    if ( edgeAlpha < 0.01 ) discard;
    gl_FragColor = vec4( col, clamp( edgeAlpha, 0.0, 0.90 ) );
  } else {
    // MODE 2: JAGGED ELECTRIC-CYAN / GOLDEN GROUND RIPPLE RING (f08d / f22)
    vec2 p = vUv * 2.0 - 1.0;
    float r = length( p );
    if ( r > 1.0 ) discard;

    float ang = atan( p.y, p.x );
    float jag1 = sin( ang * 16.0 + uTime * 14.0 ) * 0.028;
    float jag2 = cos( ang * 29.0 - uTime * 11.0 ) * 0.014;
    float jag3 = sin( ang * 43.0 + uTime * 19.0 ) * 0.007;
    float targetR = 0.84 + jag1 + jag2 + jag3;

    float dist = abs( r - targetR );
    float coreBand = 1.0 - smoothstep( 0.0, uBandNormWidth * 0.38, dist );
    float outerGlow = 1.0 - smoothstep( 0.0, uBandNormWidth * 1.35, dist );

    float goldR = targetR - 0.055 + cos( ang * 21.0 + uTime * 15.0 ) * 0.016;
    float goldBand = 1.0 - smoothstep( 0.0, uBandNormWidth * 0.52, abs( r - goldR ) );

    float wake = smoothstep( targetR - 0.24, targetR - 0.02, r ) * ( 1.0 - smoothstep( targetR - 0.02, targetR + 0.02, r ) );

    vec3 col = uMagentaColor * wake * 0.65
             + uCyanColor * outerGlow * 2.1
             + uGoldColor * goldBand * 2.2
             + vec3( 1.0, 0.99, 0.95 ) * coreBand * 2.9;

    float alpha = clamp( ( outerGlow * 0.92 + goldBand * 0.85 + wake * 0.34 ) * uOpacity, 0.0, 0.98 );
    if ( alpha < 0.01 ) discard;
    gl_FragColor = vec4( col, alpha );
  }

  #include <tonemapping_fragment>
  #include <colorspace_fragment>
}
`;

function createUnifiedPortalMaterial(mode, options = {}) {
  const worldBlendUniform =
    typeof options.fixedWorldBlend === 'number'
      ? { value: options.fixedWorldBlend }
      : GLOBAL_SHADER_UNIFORMS.uWorldBlend;

  const mat = new THREE.ShaderMaterial({
    uniforms: {
      uPortalMode: { value: mode },
      uTime: GLOBAL_SHADER_UNIFORMS.uTime,
      uProximity: { value: options.proximity ?? 0.0 },
      uWorldBlend: worldBlendUniform,
      uChargeBoost: { value: 0.0 },
      uProgress: { value: 0.0 },
      uOpacity: { value: mode === 0 ? 1.0 : 0.0 },
      uBandNormWidth: { value: 0.09 },
      uCoreColor: { value: new THREE.Color(options.coreColor || PALETTES.mirror.skyTop) },
      uMidColor: { value: new THREE.Color(options.midColor || '#6B30D9') },
      uCyanColor: { value: new THREE.Color(options.cyanColor || PALETTES.mirror.riftCyan) },
      uMagentaColor: { value: new THREE.Color(options.magentaColor || PALETTES.mirror.rimMagenta) },
      uGoldColor: { value: new THREE.Color(options.lightBeaconColor || PALETTES.light.sparkleGold) },
    },
    vertexShader: PORTAL_UNIFIED_VERT,
    fragmentShader: PORTAL_UNIFIED_FRAG,
    transparent: true,
    depthWrite: false,
    side: THREE.DoubleSide,
  });
  mat.customProgramCacheKey = () => 'portal-unified-v2';
  return mat;
}

/**
 * Factory for standalone swirling Mirror Rift PortalVortex ShaderMaterial.
 */
export function createPortalVortexMaterial(optionsOrWorldMode = {}) {
  const options =
    typeof optionsOrWorldMode === 'number'
      ? { fixedWorldBlend: optionsOrWorldMode }
      : optionsOrWorldMode || {};
  return createUnifiedPortalMaterial(0, options);
}

/**
 * Factory for a mounted Mirror Rift PortalVortex mesh sized to the arch opening.
 */
export function createPortalVortexMesh(options = {}) {
  const width = options.width ?? WORLD_LAYOUT.mirrorArch.vortexSize.width;
  const height = options.height ?? WORLD_LAYOUT.mirrorArch.vortexSize.height;
  const geo = new THREE.PlaneGeometry(width, height, 1, 1);
  const mat = createPortalVortexMaterial(options);
  const mesh = new THREE.Mesh(geo, mat);
  mesh.name = options.name || 'MirrorPortalVortex';
  mesh.renderOrder = 3;
  return mesh;
}

export function createWarpSphereMaterial() {
  return createUnifiedPortalMaterial(1);
}

export function createMirrorWaveRingMaterial() {
  return createUnifiedPortalMaterial(2);
}

export class PortalShader {
  /**
   * @param {object} options
   * @param {THREE.Scene} options.scene
   * @param {import('../core/EventBus.js').EventBus} [options.bus]
   * @param {object} [options.config]
   * @param {boolean} [options.autoMountVortex=true]
   */
  constructor({ scene, bus = null, config = null, autoMountVortex = true } = {}) {
    if (!scene) {
      throw new Error('PortalShader requires a THREE.Scene');
    }
    this.scene = scene;
    this.bus = bus;
    this.config = config;

    this.root = new THREE.Group();
    this.root.name = 'PortalShaderRoot';
    this.scene.add(this.root);

    this._vortexes = [];
    this._vortexMaterials = [];

    // 1. Canonical Portal Vortex inside hollow mirror_rift_arch
    this.vortexMesh = null;
    if (autoMountVortex) {
      const vc = WORLD_LAYOUT.mirrorArch.vortexCenter;
      const vs = WORLD_LAYOUT.mirrorArch.vortexSize;
      this.vortexMesh = createPortalVortexMesh({ width: vs.width, height: vs.height });
      this.vortexMesh.position.set(vc.x, vc.y, vc.z);
      this.root.add(this.vortexMesh);
      this._vortexes.push(this.vortexMesh);
      this._vortexMaterials.push(this.vortexMesh.material);
    }

    // 2. Refracting Fisheye Glass Warp Sphere (Beat 4 / f08d)
    this._warpGeo = new THREE.SphereGeometry(1.0, 28, 20);
    this._warpMat = createWarpSphereMaterial();
    this.warpSphere = new THREE.Mesh(this._warpGeo, this._warpMat);
    this.warpSphere.name = 'MirrorWarpBubble';
    this.warpSphere.visible = false;
    this.warpSphere.renderOrder = 6;
    this.root.add(this.warpSphere);

    // 3. Jagged Electric-Cyan / Golden Ground Ripple Ring Mesh
    this._waveGeo = new THREE.PlaneGeometry(2.0, 2.0, 1, 1);
    this._waveGeo.rotateX(-Math.PI * 0.5);
    this._waveMat = createMirrorWaveRingMaterial();
    this.waveRing = new THREE.Mesh(this._waveGeo, this._waveMat);
    this.waveRing.name = 'MirrorGroundRippleRing';
    this.waveRing.position.set(0, 0.08, 0);
    this.waveRing.visible = false;
    this.waveRing.renderOrder = 5;
    this.root.add(this.waveRing);

    // Runtime transition state
    this._proximity = 0.0;
    this._targetProximity = 0.0;
    this._chargeGlow = 0.0;
    this._targetChargeGlow = 0.0;
    this._waveActive = false;
    this._externalWaveDriven = false;
    this._autoWaveElapsed = 0.0;
    this._autoWaveDuration = 0.55;
    this._waveOriginX = 0;
    this._waveOriginZ = 0;
    this._waveRadius = -10.0;
    this._waveToMirror = true;

    this._unsubs = [];
    this._bindEvents();
  }

  /**
   * Create and register a PortalVortex ShaderMaterial for SanctuaryBuilder / MirrorDungeonBuilder.
   * Automatically hides the standalone fallback vortexMesh so there is never duplicate z-fighting.
   * @param {number|object} [worldModeOrOpts=0.0]
   */
  createVortexMaterial(worldModeOrOpts = 0.0) {
    const mat = createPortalVortexMaterial(worldModeOrOpts);
    this._vortexMaterials.push(mat);
    if (this.vortexMesh) {
      this.vortexMesh.visible = false;
    }
    return mat;
  }

  /**
   * Register or attach an additional swirling portal vortex mesh (e.g. on a secondary arch).
   */
  attachVortexTo(parent, pos = { x: 0, y: 1.95, z: 0 }, size = WORLD_LAYOUT.mirrorArch.vortexSize) {
    const mesh = createPortalVortexMesh({ width: size.width, height: size.height });
    mesh.position.set(pos.x, pos.y, pos.z);
    if (parent) parent.add(mesh);
    else this.root.add(mesh);
    this._vortexes.push(mesh);
    this._vortexMaterials.push(mesh.material);
    return mesh;
  }

  /**
   * Direct wave setter invoked by PortalController._syncExternalShaders().
   */
  setWave(originX, originZ, radius, active, enteringMirror, waveT = 0) {
    if (!active) {
      this._endWave();
      return;
    }
    this._waveActive = true;
    this._externalWaveDriven = true;
    this._applyWaveProgress(waveT, radius, originX, originZ, Boolean(enteringMirror));
  }

  /**
   * Object-form wave setter invoked by PortalController._syncExternalShaders().
   */
  updateWave(opts = {}) {
    this.setWave(
      opts.originX ?? this._waveOriginX,
      opts.originZ ?? this._waveOriginZ,
      opts.radius ?? this._waveRadius,
      opts.active ?? false,
      opts.enteringMirror ?? opts.toWorld === WORLD_IDS.SHADOW_MIRROR,
      opts.waveT ?? opts.t01 ?? 0
    );
  }

  setProximity(p01) {
    this._targetProximity = THREE.MathUtils.clamp(p01, 0.0, 1.0);
  }

  /**
   * Programmatically trigger the radial Mirror Wave + Warp Sphere (also driven by EventBus).
   */
  triggerWave(originX, originZ, toWorld = WORLD_IDS.SHADOW_MIRROR, durationSec = 0.55) {
    this._waveActive = true;
    this._externalWaveDriven = false;
    this._autoWaveElapsed = 0;
    this._autoWaveDuration = Math.max(0.15, durationSec);
    this._waveOriginX = originX;
    this._waveOriginZ = originZ;
    this._waveToMirror = toWorld === WORLD_IDS.SHADOW_MIRROR;
    this._applyWaveProgress(0.0, 0.25, originX, originZ, this._waveToMirror);
  }

  _applyWaveProgress(t01, radius, originX, originZ, toMirror) {
    const t = THREE.MathUtils.clamp(t01, 0.0, 1.0);
    const maxR = PORTAL_CONFIG.waveMaxRadius || 28.0;
    const curR = Number.isFinite(radius) ? radius : t * maxR;
    this._waveRadius = curR;
    this._waveOriginX = originX;
    this._waveOriginZ = originZ;
    this._waveToMirror = toMirror;

    setMirrorWaveState({
      active: true,
      originX,
      originY: 0,
      originZ,
      radius: curR,
      width: PORTAL_CONFIG.waveEdgeWidth || 1.25,
      targetMirror: toMirror,
      edgeColorHex: toMirror ? PALETTES.mirror.riftCyan : PALETTES.light.sparkleGold,
    });

    this.waveRing.visible = t < 0.995;
    this.waveRing.position.set(originX, 0.08, originZ);
    const meshRadius = Math.max(0.65, curR / 0.84);
    this.waveRing.scale.set(meshRadius, 1.0, meshRadius);
    const ringFade = 1.0 - THREE.MathUtils.smoothstep(t, 0.72, 1.0);
    this._waveMat.uniforms.uOpacity.value = ringFade;
    this._waveMat.uniforms.uBandNormWidth.value = THREE.MathUtils.clamp(1.6 / Math.max(1.2, curR), 0.045, 0.22);

    const warpT = THREE.MathUtils.clamp(t / 0.78, 0.0, 1.0);
    if (warpT < 0.995) {
      const easeOut = 1.0 - Math.pow(1.0 - warpT, 3.0);
      const minR = PORTAL_CONFIG.warpBubbleMinRadius || 0.25;
      const maxBubbleR = PORTAL_CONFIG.warpBubbleMaxRadius || 5.6;
      const bubbleR = THREE.MathUtils.lerp(minR, maxBubbleR, easeOut);
      this.warpSphere.visible = true;
      this.warpSphere.position.set(originX, 1.15, originZ);
      this.warpSphere.scale.setScalar(bubbleR);
      this._warpMat.uniforms.uProgress.value = warpT;
      const bubbleOpacity =
        THREE.MathUtils.smoothstep(warpT, 0.0, 0.14) *
        (1.0 - THREE.MathUtils.smoothstep(warpT, 0.62, 1.0));
      this._warpMat.uniforms.uOpacity.value = bubbleOpacity;
    } else {
      this.warpSphere.visible = false;
      this._warpMat.uniforms.uOpacity.value = 0.0;
    }
  }

  _endWave() {
    this._waveActive = false;
    this._externalWaveDriven = false;
    this._targetChargeGlow = 0.0;
    this._waveRadius = -10.0;
    this.waveRing.visible = false;
    this.warpSphere.visible = false;
    this._waveMat.uniforms.uOpacity.value = 0.0;
    this._warpMat.uniforms.uOpacity.value = 0.0;
    setMirrorWaveState({ active: false, radius: -10.0, chargeGlow: 0.0 });
  }

  _bindEvents() {
    if (!this.bus) return;

    this._unsubs.push(
      this.bus.on(EVENTS.PLAYER_MOVED, (payload) => {
        if (!payload) return;
        const arch = WORLD_LAYOUT.mirrorArch;
        const dx = payload.x - arch.x;
        const dz = payload.z - arch.z;
        const dist = Math.hypot(dx, dz);
        this.setProximity(1.0 - THREE.MathUtils.clamp((dist - 1.5) / 6.5, 0.0, 1.0));
      })
    );

    this._unsubs.push(
      this.bus.on(EVENTS.WORLD_TRANSITION_START, (payload) => {
        if (!payload) return;
        this._waveOriginX = payload.originX ?? 0;
        this._waveOriginZ = payload.originZ ?? 0;
        this._waveToMirror = payload.toWorld === WORLD_IDS.SHADOW_MIRROR;
        this._targetChargeGlow = 0.95;
      })
    );

    this._unsubs.push(
      this.bus.on(EVENTS.WORLD_WIPE_CHARGE_PEAK, (payload) => {
        this._targetChargeGlow = 1.0;
        if (payload) {
          this._waveOriginX = payload.originX ?? this._waveOriginX;
          this._waveOriginZ = payload.originZ ?? this._waveOriginZ;
          this._waveToMirror = payload.toWorld === WORLD_IDS.SHADOW_MIRROR;
        }
        this.warpSphere.visible = true;
        this.warpSphere.position.set(this._waveOriginX, 1.15, this._waveOriginZ);
        this.warpSphere.scale.setScalar(PORTAL_CONFIG.warpBubbleMinRadius || 0.25);
        this._warpMat.uniforms.uOpacity.value = 0.72;
      })
    );

    this._unsubs.push(
      this.bus.on(EVENTS.WORLD_WAVE_PROGRESS, (payload) => {
        if (!payload) return;
        this._waveActive = true;
        this._externalWaveDriven = true;
        const t01 = payload.t01 ?? 0;
        const originX = payload.originX ?? this._waveOriginX;
        const originZ = payload.originZ ?? this._waveOriginZ;
        const toMirror = payload.toWorld === WORLD_IDS.SHADOW_MIRROR;
        this._applyWaveProgress(t01, payload.radius, originX, originZ, toMirror);
      })
    );

    this._unsubs.push(
      this.bus.on(EVENTS.WORLD_TRANSITION_END, () => {
        this._endWave();
      })
    );

    this._unsubs.push(
      this.bus.on(EVENTS.WORLD_RESTORATION_START, (payload) => {
        this.triggerWave(
          payload?.originX ?? 0,
          payload?.originZ ?? -2.5,
          WORLD_IDS.LIGHT_SANCTUARY,
          payload?.durationSec ?? PORTAL_CONFIG.restorationDurationSec
        );
      })
    );

    this._unsubs.push(
      this.bus.on(EVENTS.WORLD_RESTORATION_COMPLETE, () => {
        this._endWave();
      })
    );

    this._unsubs.push(
      this.bus.on(EVENTS.GAME_RESET, () => {
        this.reset();
      })
    );
  }

  update(realDt, scaledDt = realDt) {
    const dt = Number.isFinite(realDt) && realDt > 0 ? realDt : 0;

    const proxAlpha = 1.0 - Math.exp(-6.0 * dt);
    this._proximity = THREE.MathUtils.lerp(this._proximity, this._targetProximity, proxAlpha);

    const chargeAlpha = 1.0 - Math.exp(-8.5 * dt);
    this._chargeGlow = THREE.MathUtils.lerp(this._chargeGlow, this._targetChargeGlow, chargeAlpha);
    GLOBAL_SHADER_UNIFORMS.uMirrorChargeGlow.value = this._chargeGlow;

    for (let i = 0; i < this._vortexMaterials.length; i++) {
      const mat = this._vortexMaterials[i];
      if (mat && mat.uniforms) {
        mat.uniforms.uProximity.value = this._proximity;
        mat.uniforms.uChargeBoost.value = this._chargeGlow;
      }
    }

    if (this._waveActive && !this._externalWaveDriven) {
      this._autoWaveElapsed += dt;
      const t = Math.min(1.0, this._autoWaveElapsed / this._autoWaveDuration);
      const easeOut = 1.0 - Math.pow(1.0 - t, 3.0);
      const radius = easeOut * (PORTAL_CONFIG.waveMaxRadius || 28.0);
      this._applyWaveProgress(t, radius, this._waveOriginX, this._waveOriginZ, this._waveToMirror);
      if (t >= 1.0) {
        this._endWave();
      }
    }
  }

  getPrewarmMeshes() {
    return [...this._vortexes, this.warpSphere, this.waveRing];
  }

  getDebugState() {
    return {
      waveActive: this._waveActive,
      waveRadius: this._waveRadius,
      warpVisible: this.warpSphere.visible,
      rippleVisible: this.waveRing.visible,
      proximity: this._proximity,
      chargeGlow: this._chargeGlow,
      vortexCount: this._vortexMaterials.length,
    };
  }

  reset() {
    this._proximity = 0;
    this._targetProximity = 0;
    this._chargeGlow = 0;
    this._targetChargeGlow = 0;
    this._endWave();
  }

  dispose() {
    for (let i = 0; i < this._unsubs.length; i++) {
      this._unsubs[i]();
    }
    this._unsubs.length = 0;

    for (let i = 0; i < this._vortexes.length; i++) {
      const m = this._vortexes[i];
      m.geometry.dispose();
      m.material.dispose();
      if (m.parent) m.parent.remove(m);
    }
    this._vortexes.length = 0;
    this._vortexMaterials.length = 0;

    this._warpGeo.dispose();
    this._warpMat.dispose();
    this._waveGeo.dispose();
    this._waveMat.dispose();
    this.scene.remove(this.root);
  }
}

export default PortalShader;
