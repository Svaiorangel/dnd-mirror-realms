/**
 * LightingDirector — Dual-world procedural SkyDome shader, fog, texel-snapped directional
 * shadow key + hemisphere + dynamic rim lights, flickering amber sconces, transient impact
 * flash light, and the living swaying dappled tree-canopy shadow gobo (Acornia Trait #2).
 * Smoothly crossfades across WORLD_WAVE_PROGRESS / WORLD_SWAPPED with zero per-frame GC.
 */

import * as THREE from 'three';
import { EVENTS } from '../core/EventBus.js';
import {
  LIGHTING_PRESETS,
  PALETTES,
  VFX_CONFIG,
  WORLD_IDS,
  WORLD_LAYOUT,
} from '../data/gameConfig.js';
import { GLOBAL_SHADER_UNIFORMS, setWorldBlend } from './MaterialEnhancer.js';

const LIGHT_P = LIGHTING_PRESETS[WORLD_IDS.LIGHT_SANCTUARY];
const MIRROR_P = LIGHTING_PRESETS[WORLD_IDS.SHADOW_MIRROR];

const SKY_VERT = /* glsl */ `
varying vec3 vWorldDir;
void main() {
  vec4 wp = modelMatrix * vec4( position, 1.0 );
  vWorldDir = normalize( position );
  gl_Position = projectionMatrix * viewMatrix * wp;
}
`;

const SKY_FRAG = /* glsl */ `
uniform float uTime;
uniform float uWorldBlend;
uniform vec3 uLightTop;
uniform vec3 uLightMid;
uniform vec3 uLightHorizon;
uniform vec3 uMirrorTop;
uniform vec3 uMirrorMid;
uniform vec3 uMirrorHorizon;
uniform vec3 uSunDir;
uniform vec3 uSunColor;
uniform vec3 uMirrorNebulaA;
uniform vec3 uMirrorNebulaB;
varying vec3 vWorldDir;

float skyHash( vec2 p ) {
  p = fract( p * vec2( 123.34, 456.21 ) );
  p += dot( p, p + 45.32 );
  return fract( p.x * p.y );
}

float skyNoise( vec2 p ) {
  vec2 i = floor( p );
  vec2 f = fract( p );
  f = f * f * ( 3.0 - 2.0 * f );
  float a = skyHash( i );
  float b = skyHash( i + vec2( 1.0, 0.0 ) );
  float c = skyHash( i + vec2( 0.0, 1.0 ) );
  float d = skyHash( i + vec2( 1.0, 1.0 ) );
  return mix( mix( a, b, f.x ), mix( c, d, f.x ), f.y );
}

void main() {
  vec3 dir = normalize( vWorldDir );
  float h = clamp( dir.y, 0.0, 1.0 );

  // Light Sanctuary: sunlit sky-teal -> pastel lavender -> warm golden horizon
  vec3 lightCol = mix( uLightHorizon, uLightMid, smoothstep( 0.0, 0.34, h ) );
  lightCol = mix( lightCol, uLightTop, smoothstep( 0.28, 0.85, h ) );

  // Warm sun halo & soft painterly storybook clouds
  float sunDot = max( dot( dir, normalize( uSunDir ) ), 0.0 );
  lightCol += uSunColor * ( pow( sunDot, 14.0 ) * 0.45 + pow( sunDot, 96.0 ) * 0.75 );

  vec2 cloudUv = dir.xz / ( max( dir.y, 0.14 ) + 0.18 ) * 1.15 + vec2( uTime * 0.014, uTime * 0.008 );
  float cloud = skyNoise( cloudUv ) * 0.65 + skyNoise( cloudUv * 2.3 + vec2( 4.2, 1.9 ) ) * 0.35;
  float cloudMask = smoothstep( 0.56, 0.78, cloud ) * smoothstep( 0.06, 0.28, h ) * ( 1.0 - smoothstep( 0.65, 0.95, h ) );
  lightCol = mix( lightCol, vec3( 1.0, 0.97, 0.90 ), cloudMask * 0.42 );

  // Shadowfell Mirror: abyssal indigo -> dark violet -> crimson-plum horizon + aurora wisps
  vec3 mirrorCol = mix( uMirrorHorizon, uMirrorMid, smoothstep( 0.0, 0.30, h ) );
  mirrorCol = mix( mirrorCol, uMirrorTop, smoothstep( 0.24, 0.82, h ) );

  float az = atan( dir.z, dir.x );
  float ribbon = sin( az * 3.0 + dir.y * 7.5 - uTime * 0.35 ) * 0.5 + 0.5;
  float ribbon2 = cos( az * 5.0 - dir.y * 5.0 + uTime * 0.25 ) * 0.5 + 0.5;
  float nebMask = smoothstep( 0.35, 0.95, ribbon * ribbon2 ) * smoothstep( 0.05, 0.45, h ) * ( 1.0 - smoothstep( 0.72, 0.98, h ) );
  vec3 nebTint = mix( uMirrorNebulaA, uMirrorNebulaB, ribbon );
  mirrorCol += nebTint * nebMask * 0.34;

  // Crisp subtle twilight stars in upper Mirror dome
  vec2 starCell = floor( vec2( az * 24.0, dir.y * 48.0 ) );
  float starRnd = skyHash( starCell );
  float starTwinkle = 0.55 + 0.45 * sin( uTime * 2.4 + starRnd * 40.0 );
  float starMask = step( 0.982, starRnd ) * smoothstep( 0.22, 0.55, h );
  mirrorCol += vec3( 0.75, 0.92, 1.0 ) * starMask * starTwinkle * 0.7;

  vec3 col = mix( lightCol, mirrorCol, uWorldBlend );
  gl_FragColor = vec4( col, 1.0 );
  #include <tonemapping_fragment>
  #include <colorspace_fragment>
}
`;

// Living swaying dappled tree-canopy shadow gobo (Acornia Trait #2) is driven directly
// through GLOBAL_SHADER_UNIFORMS into MaterialEnhancer's `stylized-ground-v2` shader
// (zero extra GPU program and zero transparent full-floor overdraw!).

export class LightingDirector {
  /**
   * @param {object} options
   * @param {THREE.Scene} options.scene
   * @param {import('../scene/SceneManager.js').SceneManager} [options.sceneManager]
   * @param {THREE.WebGLRenderer} [options.renderer]
   * @param {import('../core/EventBus.js').EventBus} [options.bus]
   * @param {object} [options.config]
   * @param {number} [options.shadowMapSize]
   */
  constructor({
    scene,
    sceneManager = null,
    renderer = null,
    bus = null,
    config = null,
    shadowMapSize = null,
  } = {}) {
    if (!scene) {
      throw new Error('LightingDirector requires a THREE.Scene');
    }
    this.scene = scene;
    this.sceneManager = sceneManager;
    this.renderer = renderer || sceneManager?.renderer || null;
    this.bus = bus;
    this.config = config;

    this.shadowMapSize = shadowMapSize || sceneManager?.quality?.shadowMapSize || 1536;
    this.shadowHalfSize = VFX_CONFIG.shadowFrustumHalfSize || 15.5;

    this.root = new THREE.Group();
    this.root.name = 'LightingDirectorRoot';
    this.scene.add(this.root);

    this.activeWorld = WORLD_IDS.LIGHT_SANCTUARY;
    this.worldBlend = 0.0;
    this.targetWorldBlend = 0.0;
    this._waveDrivingBlend = false;
    this._clockSec = 0.0;

    // Pre-allocated colors & vectors (0 allocations in update)
    this._lightBgCol = new THREE.Color(LIGHT_P.background);
    this._mirrorBgCol = new THREE.Color(MIRROR_P.background);
    this._curBgCol = new THREE.Color(LIGHT_P.background);

    this._lightFogCol = new THREE.Color(LIGHT_P.fogColor);
    this._mirrorFogCol = new THREE.Color(MIRROR_P.fogColor);

    this._lightHemiSky = new THREE.Color(LIGHT_P.hemiSky);
    this._mirrorHemiSky = new THREE.Color(MIRROR_P.hemiSky);
    this._lightHemiGnd = new THREE.Color(LIGHT_P.hemiGround);
    this._mirrorHemiGnd = new THREE.Color(MIRROR_P.hemiGround);

    this._lightKeyCol = new THREE.Color(LIGHT_P.keyColor);
    this._mirrorKeyCol = new THREE.Color(MIRROR_P.keyColor);
    this._lightKeyPos = new THREE.Vector3(...LIGHT_P.keyPosition);
    this._mirrorKeyPos = new THREE.Vector3(...MIRROR_P.keyPosition);
    this._curKeyOffset = new THREE.Vector3(...LIGHT_P.keyPosition);

    this._lightRimCol = new THREE.Color(LIGHT_P.rimColor);
    this._mirrorRimCol = new THREE.Color(MIRROR_P.rimColor);
    this._lightRimPos = new THREE.Vector3(...LIGHT_P.rimPosition);
    this._mirrorRimPos = new THREE.Vector3(...MIRROR_P.rimPosition);

    this._lightShadowLift = new THREE.Color(LIGHT_P.shadowLiftColor);
    this._mirrorShadowLift = new THREE.Color(MIRROR_P.shadowLiftColor);

    this._focusX = 0;
    this._focusZ = 0;
    this._snapRight = new THREE.Vector3();
    this._snapUp = new THREE.Vector3();
    this._snapDir = new THREE.Vector3();
    this._worldUp = new THREE.Vector3(0, 1, 0);

    // 1. Fog
    this.fog = new THREE.Fog(LIGHT_P.fogColor, LIGHT_P.fogNear, LIGHT_P.fogFar);
    this.scene.fog = this.fog;
    this.scene.background = this._curBgCol;

    // 2. Dual-world SkyDome
    this._createSkyDome();

    // 3. Hemisphere + Texel-snapped Key Shadow Caster + Rim Light
    this._createCoreLights();

    // 4. Flickering Amber Sconces, Portal Accent & Pooled Impact Flash Light (zero shadows)
    this._createDynamicPointLights();

    // 5. Living Swaying Dappled Tree-Canopy Shadow Gobo (Acornia Trait #2)
    this._createCanopyGobo();

    // Apply clean initial Light Sanctuary state
    this._applyBlend(0.0);

    // 6. EventBus bindings
    this._unsubs = [];
    this._bindEvents();
  }

  _createSkyDome() {
    this._skyGeo = new THREE.SphereGeometry(68, 28, 18);
    this._skyUniforms = {
      uTime: GLOBAL_SHADER_UNIFORMS.uTime,
      uWorldBlend: GLOBAL_SHADER_UNIFORMS.uWorldBlend,
      uLightTop: { value: new THREE.Color(LIGHT_P.skyTop) },
      uLightMid: { value: new THREE.Color(LIGHT_P.skyMid) },
      uLightHorizon: { value: new THREE.Color(LIGHT_P.skyHorizon) },
      uMirrorTop: { value: new THREE.Color(MIRROR_P.skyTop) },
      uMirrorMid: { value: new THREE.Color(MIRROR_P.skyMid) },
      uMirrorHorizon: { value: new THREE.Color(MIRROR_P.skyHorizon) },
      uSunDir: { value: new THREE.Vector3(...LIGHT_P.keyPosition).normalize() },
      uSunColor: { value: new THREE.Color('#FFF4D2') },
      uMirrorNebulaA: { value: new THREE.Color(PALETTES.mirror.rimMagenta) },
      uMirrorNebulaB: { value: new THREE.Color(PALETTES.mirror.rimCyan) },
    };

    this._skyMat = new THREE.ShaderMaterial({
      uniforms: this._skyUniforms,
      vertexShader: SKY_VERT,
      fragmentShader: SKY_FRAG,
      side: THREE.BackSide,
      depthWrite: false,
      fog: false,
    });

    this.skyDome = new THREE.Mesh(this._skyGeo, this._skyMat);
    this.skyDome.name = 'DualWorldSkyDome';
    this.skyDome.renderOrder = -10;
    this.skyDome.frustumCulled = false;
    this.root.add(this.skyDome);
  }

  _createCoreLights() {
    this.hemiLight = new THREE.HemisphereLight(
      LIGHT_P.hemiSky,
      LIGHT_P.hemiGround,
      LIGHT_P.hemiIntensity
    );
    this.hemiLight.position.set(0, 24, 0);
    this.root.add(this.hemiLight);

    // Single shadow-casting directional key light
    this.keyLight = new THREE.DirectionalLight(LIGHT_P.keyColor, LIGHT_P.keyIntensity);
    this.keyLight.position.copy(this._lightKeyPos);
    this.keyLight.castShadow = true;
    this.keyLight.shadow.mapSize.set(this.shadowMapSize, this.shadowMapSize);
    this.keyLight.shadow.bias = VFX_CONFIG.shadowBias ?? -0.0004;
    this.keyLight.shadow.normalBias = VFX_CONFIG.shadowNormalBias ?? 0.028;

    const half = this.shadowHalfSize;
    this.keyLight.shadow.camera.left = -half;
    this.keyLight.shadow.camera.right = half;
    this.keyLight.shadow.camera.top = half;
    this.keyLight.shadow.camera.bottom = -half;
    this.keyLight.shadow.camera.near = 2.0;
    this.keyLight.shadow.camera.far = 52.0;
    this.keyLight.shadow.camera.updateProjectionMatrix();

    this.root.add(this.keyLight);
    this.root.add(this.keyLight.target);

    // Dynamic accent rim directional light (non-shadow)
    this.rimLight = new THREE.DirectionalLight(LIGHT_P.rimColor, LIGHT_P.rimIntensity);
    this.rimLight.position.copy(this._lightRimPos);
    this.rimLight.castShadow = false;
    this.root.add(this.rimLight);
  }

  _createDynamicPointLights() {
    /** @type {Array<{ light: THREE.PointLight, baseLightInt: number, baseMirrorInt: number, lightCol: THREE.Color, mirrorCol: THREE.Color, phase: number, flickerAmp: number }>} */
    this._sconces = [];

    const addSconce = (x, y, z, lightHex, lightInt, mirrorHex, mirrorInt, distance, phase) => {
      const light = new THREE.PointLight(lightHex, lightInt, distance, 1.55);
      light.position.set(x, y, z);
      light.castShadow = false; // Strictly ZERO PointLight shadows for 60 FPS!
      this.root.add(light);
      this._sconces.push({
        light,
        baseLightInt: lightInt,
        baseMirrorInt: mirrorInt,
        lightCol: new THREE.Color(lightHex),
        mirrorCol: new THREE.Color(mirrorHex),
        phase,
        flickerAmp: 0.14,
      });
    };

    // Archway flanking braziers (shared symmetry at ±2.9, -9.8)
    const archBraziers = WORLD_LAYOUT.light.braziers || [];
    const b0 = archBraziers[0] || { x: -2.9, z: -9.8 };
    const b1 = archBraziers[1] || { x: 2.9, z: -9.8 };
    addSconce(b0.x, 1.85, b0.z, PALETTES.light.brazierFlame, 1.75, PALETTES.mirror.sconceAmber, 3.25, 9.0, 0.4);
    addSconce(b1.x, 1.85, b1.z, PALETTES.light.brazierFlame, 1.75, PALETTES.mirror.sconceAmber, 3.25, 9.0, 2.7);

    // Mirror Rift portal core glow light
    const vc = WORLD_LAYOUT.mirrorArch.vortexCenter;
    addSconce(vc.x, vc.y + 0.25, vc.z + 0.45, PALETTES.mirror.riftCyan, 1.5, PALETTES.mirror.riftCyan, 3.4, 9.5, 1.3);

    // Mirror Arena warm amber side sconces (zero intensity in Light World, glowing in Mirror World)
    addSconce(-9.6, 2.2, 0.8, PALETTES.light.brazierFlame, 0.0, PALETTES.mirror.sconceAmber, 3.1, 10.5, 4.1);
    addSconce(9.6, 2.2, 0.8, PALETTES.light.brazierFlame, 0.0, PALETTES.mirror.sconceAmber, 3.1, 10.5, 5.6);

    // Pooled transient impact flash PointLight (always visible=true with intensity=0 when idle
    // so NUM_POINT_LIGHTS stays constant and Three.js never recompiles PBR shaders at runtime!)
    this.impactLight = new THREE.PointLight('#FFE57F', 0.0, 8.5, 1.6);
    this.impactLight.castShadow = false;
    this.impactLight.visible = true;
    this.root.add(this.impactLight);
    this._impactTimer = 0;
    this._impactDuration = 0.14;
    this._impactPeak = 0;
  }

  _createCanopyGobo() {
    GLOBAL_SHADER_UNIFORMS.uGoboStrength.value = 0.36;
    GLOBAL_SHADER_UNIFORMS.uGoboScale.value = 0.24;
    GLOBAL_SHADER_UNIFORMS.uGoboSpeed.value = 0.55;
    GLOBAL_SHADER_UNIFORMS.uGoboShadeColor.value.set(PALETTES.light.shadowTint);
    GLOBAL_SHADER_UNIFORMS.uGoboSunColor.value.set('#FFF4D0');
    this.canopyGoboMesh = null;
    this._canopyGoboVisible = true;
  }

  _bindEvents() {
    if (!this.bus) return;

    this._unsubs.push(
      this.bus.on(EVENTS.PLAYER_MOVED, (payload) => {
        if (payload && Number.isFinite(payload.x) && Number.isFinite(payload.z)) {
          this.updateShadowFocus(payload.x, payload.z);
        }
      })
    );

    this._unsubs.push(
      this.bus.on(EVENTS.WORLD_TRANSITION_START, (payload) => {
        if (!payload) return;
        const goingMirror = payload.toWorld === WORLD_IDS.SHADOW_MIRROR;
        this.targetWorldBlend = goingMirror ? 1.0 : 0.0;
        this._waveDrivingBlend = true;
      })
    );

    this._unsubs.push(
      this.bus.on(EVENTS.WORLD_WAVE_PROGRESS, (payload) => {
        if (!payload) return;
        const t = THREE.MathUtils.clamp(payload.t01 ?? 0, 0, 1);
        const fastT = THREE.MathUtils.clamp(t / 0.62, 0, 1);
        const goingMirror = payload.toWorld === WORLD_IDS.SHADOW_MIRROR;
        const smooth = fastT * fastT * (3.0 - 2.0 * fastT);
        const nextBlend = goingMirror ? smooth : 1.0 - smooth;
        this._waveDrivingBlend = true;
        this._applyBlend(nextBlend);
      })
    );

    this._unsubs.push(
      this.bus.on(EVENTS.WORLD_SWAPPED, (payload) => {
        if (!payload || !payload.worldId) return;
        this.activeWorld = payload.worldId;
        this.targetWorldBlend = payload.worldId === WORLD_IDS.SHADOW_MIRROR ? 1.0 : 0.0;
        this._waveDrivingBlend = false;
        this._applyBlend(this.targetWorldBlend);
      })
    );

    this._unsubs.push(
      this.bus.on(EVENTS.WORLD_TRANSITION_END, (payload) => {
        this._waveDrivingBlend = false;
        const wid = payload?.worldId || this.activeWorld;
        this.setWorld(wid, true);
      })
    );

    this._unsubs.push(
      this.bus.on(EVENTS.WORLD_RESTORATION_START, () => {
        this._waveDrivingBlend = false;
        this.targetWorldBlend = 0.0;
      })
    );

    this._unsubs.push(
      this.bus.on(EVENTS.COMBAT_HIT, (payload) => {
        if (!payload) return;
        if (payload.isCrit || payload.tier === 'large' || payload.tier === 'medium') {
          const hex = payload.isCrit ? PALETTES.light.sparkleGold : PALETTES.mirror.rimCyan;
          this.flashImpact(
            payload.x ?? 0,
            (payload.y ?? 1.0) + 0.35,
            payload.z ?? 0,
            hex,
            payload.isCrit ? 5.5 : 3.6,
            payload.isCrit ? 0.2 : 0.14
          );
        }
      })
    );

    this._unsubs.push(
      this.bus.on(EVENTS.BOSS_SHIELD_SHATTERED, (payload) => {
        this.flashImpact(
          payload?.x ?? 0,
          (payload?.y ?? 1.4) + 0.6,
          payload?.z ?? -2.5,
          PALETTES.mirror.bossShieldCoral,
          6.2,
          0.26
        );
      })
    );

    this._unsubs.push(
      this.bus.on(EVENTS.BOSS_SLAM, (payload) => {
        this.flashImpact(
          payload?.x ?? 0,
          (payload?.y ?? 0.5) + 0.5,
          payload?.z ?? -2.5,
          PALETTES.light.sparkleGold,
          5.0,
          0.2
        );
      })
    );

    this._unsubs.push(
      this.bus.on(EVENTS.GAME_RESET, () => {
        this.reset();
      })
    );
  }

  /**
   * Set active dimension preset (instant or smooth crossfade).
   * @param {string} worldId
   * @param {boolean} [instant=false]
   */
  setWorld(worldId, instant = false) {
    this.activeWorld = worldId;
    this.targetWorldBlend = worldId === WORLD_IDS.SHADOW_MIRROR ? 1.0 : 0.0;
    this._waveDrivingBlend = false;
    if (instant) {
      this._applyBlend(this.targetWorldBlend);
    }
    if (this.sceneManager) {
      this.sceneManager.setWorldEnvironment(worldId);
    }
  }

  /**
   * Snap directional shadow frustum center to shadow-map texel increments in light space.
   * Eliminates shadow crawling/shimmering during character movement. Zero allocations.
   * @param {number} x
   * @param {number} z
   */
  updateShadowFocus(x, z) {
    this._focusX = x;
    this._focusZ = z;
    this._applyTexelSnappedShadow();
  }

  _applyTexelSnappedShadow() {
    // Compute orthonormal light-space basis from current key light offset
    this._snapDir.copy(this._curKeyOffset).normalize();
    this._snapRight.crossVectors(this._worldUp, this._snapDir).normalize();
    this._snapUp.crossVectors(this._snapDir, this._snapRight).normalize();

    const texelSize = (this.shadowHalfSize * 2.0) / Math.max(256, this.shadowMapSize);

    // Project (focusX, 0, focusZ) onto light right & up axes, quantize to texel grid
    const projR = this._focusX * this._snapRight.x + this._focusZ * this._snapRight.z;
    const projU = this._focusX * this._snapUp.x + this._focusZ * this._snapUp.z;
    const snappedR = Math.round(projR / texelSize) * texelSize;
    const snappedU = Math.round(projU / texelSize) * texelSize;
    const deltaR = snappedR - projR;
    const deltaU = snappedU - projU;

    const tx = this._focusX + this._snapRight.x * deltaR + this._snapUp.x * deltaU;
    const tz = this._focusZ + this._snapRight.z * deltaR + this._snapUp.z * deltaU;

    this.keyLight.target.position.set(tx, 0, tz);
    this.keyLight.position.set(
      tx + this._curKeyOffset.x,
      this._curKeyOffset.y,
      tz + this._curKeyOffset.z
    );
    this.keyLight.target.updateMatrixWorld();
  }

  /**
   * Trigger a pooled transient non-shadow PointLight flash at an impact position.
   */
  flashImpact(x, y, z, colorHex = '#FFE57F', intensity = 4.2, durationSec = 0.16) {
    this.impactLight.position.set(x, y, z);
    this.impactLight.color.set(colorHex);
    this.impactLight.intensity = intensity;
    this.impactLight.visible = true;
    this._impactPeak = intensity;
    this._impactDuration = Math.max(0.04, durationSec);
    this._impactTimer = this._impactDuration;
  }

  _applyBlend(blend01) {
    const b = THREE.MathUtils.clamp(blend01, 0.0, 1.0);
    this.worldBlend = b;
    setWorldBlend(b);

    // Background & Fog
    this._curBgCol.copy(this._lightBgCol).lerp(this._mirrorBgCol, b);
    this.fog.color.copy(this._lightFogCol).lerp(this._mirrorFogCol, b);
    this.fog.near = THREE.MathUtils.lerp(LIGHT_P.fogNear, MIRROR_P.fogNear, b);
    this.fog.far = THREE.MathUtils.lerp(LIGHT_P.fogFar, MIRROR_P.fogFar, b);

    // Hemisphere
    this.hemiLight.color.copy(this._lightHemiSky).lerp(this._mirrorHemiSky, b);
    this.hemiLight.groundColor.copy(this._lightHemiGnd).lerp(this._mirrorHemiGnd, b);
    this.hemiLight.intensity = THREE.MathUtils.lerp(LIGHT_P.hemiIntensity, MIRROR_P.hemiIntensity, b);

    // Key Directional
    this.keyLight.color.copy(this._lightKeyCol).lerp(this._mirrorKeyCol, b);
    this.keyLight.intensity = THREE.MathUtils.lerp(LIGHT_P.keyIntensity, MIRROR_P.keyIntensity, b);
    this._curKeyOffset.copy(this._lightKeyPos).lerp(this._mirrorKeyPos, b);
    this._applyTexelSnappedShadow();

    // Accent Rim Directional
    this.rimLight.color.copy(this._lightRimCol).lerp(this._mirrorRimCol, b);
    this.rimLight.intensity = THREE.MathUtils.lerp(LIGHT_P.rimIntensity, MIRROR_P.rimIntensity, b);
    this.rimLight.position.copy(this._lightRimPos).lerp(this._mirrorRimPos, b);

    // Shadow-hue lift shader global
    GLOBAL_SHADER_UNIFORMS.uShadowLiftColor.value
      .copy(this._lightShadowLift)
      .lerp(this._mirrorShadowLift, b);
    GLOBAL_SHADER_UNIFORMS.uShadowLiftStrength.value = THREE.MathUtils.lerp(
      LIGHT_P.shadowLiftStrength,
      MIRROR_P.shadowLiftStrength,
      b
    );

    // Renderer toneMappingExposure & IBL intensity
    if (this.renderer) {
      this.renderer.toneMappingExposure = THREE.MathUtils.lerp(LIGHT_P.exposure, MIRROR_P.exposure, b);
    }
    if (this.sceneManager) {
      this.sceneManager.setEnvironmentIntensity(
        THREE.MathUtils.lerp(LIGHT_P.envIntensity, MIRROR_P.envIntensity, b)
      );
    }

    const waveOn = GLOBAL_SHADER_UNIFORMS.uMirrorWaveActive.value > 0.5;
    this._canopyGoboVisible = waveOn || b < 0.995;
  }

  /**
   * Frame update (zero allocations).
   * @param {number} realDt
   * @param {number} [scaledDt=realDt]
   */
  update(realDt, scaledDt = realDt) {
    const dt = Number.isFinite(realDt) && realDt > 0 ? realDt : 0;
    this._clockSec += dt;

    // Smooth blend when not actively scrubbed by WORLD_WAVE_PROGRESS
    if (!this._waveDrivingBlend && Math.abs(this.worldBlend - this.targetWorldBlend) > 0.0005) {
      const alpha = 1.0 - Math.exp(-5.5 * dt);
      this._applyBlend(THREE.MathUtils.lerp(this.worldBlend, this.targetWorldBlend, alpha));
    }
    this._canopyGoboVisible =
      GLOBAL_SHADER_UNIFORMS.uMirrorWaveActive.value > 0.5 || this.worldBlend < 0.995;

    // Organic multi-frequency flicker on amber sconces & portal accent lights
    // (Keep light.visible=true permanently and set intensity=0 when idle to avoid NUM_POINT_LIGHTS shader recompile!)
    const b = this.worldBlend;
    for (let i = 0; i < this._sconces.length; i++) {
      const s = this._sconces[i];
      const baseInt = THREE.MathUtils.lerp(s.baseLightInt, s.baseMirrorInt, b);
      if (baseInt <= 0.01) {
        s.light.intensity = 0;
        continue;
      }
      const t = this._clockSec;
      const flicker =
        1.0 +
        Math.sin(t * 7.3 + s.phase) * (s.flickerAmp * 0.6) +
        Math.cos(t * 13.7 + s.phase * 1.9) * (s.flickerAmp * 0.4);
      s.light.intensity = baseInt * flicker;
      s.light.color.copy(s.lightCol).lerp(s.mirrorCol, b);
    }

    // Decay pooled transient impact light
    if (this._impactTimer > 0) {
      this._impactTimer -= dt;
      if (this._impactTimer <= 0) {
        this._impactTimer = 0;
        this.impactLight.intensity = 0;
      } else {
        const u = this._impactTimer / this._impactDuration;
        this.impactLight.intensity = this._impactPeak * u * u;
      }
    }
  }

  getState() {
    return {
      activeWorld: this.activeWorld,
      worldBlend: this.worldBlend,
      canopyGoboVisible: this._canopyGoboVisible,
      fogNear: this.fog.near,
      fogFar: this.fog.far,
      shadowMapSize: this.shadowMapSize,
    };
  }

  reset() {
    this._waveDrivingBlend = false;
    this._focusX = WORLD_LAYOUT.playerSpawn.x;
    this._focusZ = WORLD_LAYOUT.playerSpawn.z;
    this._impactTimer = 0;
    this.impactLight.intensity = 0;
    this.setWorld(WORLD_IDS.LIGHT_SANCTUARY, true);
  }

  dispose() {
    for (let i = 0; i < this._unsubs.length; i++) {
      this._unsubs[i]();
    }
    this._unsubs.length = 0;

    this._skyGeo.dispose();
    this._skyMat.dispose();

    this.scene.remove(this.root);
  }
}

export default LightingDirector;
