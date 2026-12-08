/**
 * 5-Beat 1.25s Acornia-inspired Mirror-World Shift FSM (Trait #4).
 *
 * Beat 1 (0.00–0.25s): Relic / Staff Raise & vortex charge suction
 * Beat 2 (0.25–0.48s): Camera Dolly + 8° Dutch Roll + golden rim silhouette flare
 * Beat 3 (0.48–0.62s): Shake Smear apex + refracting glass warp ignition
 * Beat 4 (0.62–1.05s): Refracting Fisheye Glass Warp Sphere + jagged electric-cyan/gold
 *                      radial ground ripple wave sweeping 0 -> 28m, executing WORLD_SWAPPED
 *                      at 0.72s and Cracked-Mirror Border Snap at 0.82s
 * Beat 5 (1.05–1.25s): Cracked-Mirror Border settle + Dutch-roll recovery + Hero squash-land
 *
 * Triggered seamlessly by Mirror Rift Arch ([E]) OR Mirror Relic Orb ([Q]) anywhere,
 * supporting hitch-free round-trips Light Sanctuary <-> Shadowfell Mirror Arena.
 */

import * as THREE from 'three';
import { EVENTS } from '../core/EventBus.js';
import {
  GAME_MODES,
  PALETTES,
  PORTAL_CONFIG,
  UI_TEXT_TR,
  WORLD_IDS,
  WORLD_LAYOUT,
} from '../data/gameConfig.js';

const COLOR_CYAN_CORE = new THREE.Color('#E0FFFF');
const COLOR_CYAN_GLOW = new THREE.Color(PALETTES.mirror.riftCyan);
const COLOR_GOLD_CORE = new THREE.Color('#FFF6C8');
const COLOR_GOLD_GLOW = new THREE.Color(PALETTES.light.sparkleGold);
const COLOR_SHADOW_TINT = new THREE.Color(PALETTES.mirror.groundCrimsonWood);

/**
 * Shared global shader uniforms read by ground & prop materials across both worlds.
 * Mutated in-place by PortalController with zero per-material loops and zero GC.
 */
export const MIRROR_WAVE_UNIFORMS = {
  uTime: { value: 0.0 },
  uWorldBlend: { value: 0.0 },           // 0.0 = LIGHT_SANCTUARY, 1.0 = SHADOW_MIRROR
  uMirrorWaveActive: { value: 0.0 },     // 0.0 = idle, 1.0 = radial sweep active
  uMirrorWaveOrigin: { value: new THREE.Vector3(0, 0.8, 0) },
  uMirrorWaveRadius: { value: -10.0 },   // expands 0.0 -> 28.0 m
  uMirrorWaveWidth: { value: PORTAL_CONFIG.waveEdgeWidth },
  uMirrorWaveTarget: { value: 1.0 },     // 1.0 -> SHADOW_MIRROR, 0.0 -> LIGHT_SANCTUARY
  uMirrorWaveCoreColor: { value: COLOR_CYAN_CORE.clone() },
  uMirrorWaveGlowColor: { value: COLOR_CYAN_GLOW.clone() },
  uMirrorShadowTint: { value: COLOR_SHADOW_TINT.clone() },
  uMirrorChargeGlow: { value: 0.0 },     // Beat 2-3 golden rim flare
  uReduceFlash: { value: 0.0 },
};

function clamp01(v) {
  return v < 0 ? 0 : v > 1 ? 1 : v;
}

function easeOutCubic(t) {
  const u = 1 - t;
  return 1 - u * u * u;
}

function easeOutQuart(t) {
  const u = 1 - t;
  return 1 - u * u * u * u;
}

function smoothstep(edge0, edge1, x) {
  const t = clamp01((x - edge0) / Math.max(1e-5, edge1 - edge0));
  return t * t * (3 - 2 * t);
}

/**
 * Build the Beat-4 Refracting Fisheye Glass Warp Sphere mesh (WebGL2 GLSL ES 3.00).
 * Chromatic RGB-split Fresnel shell with zero extra render target passes.
 */
function createWarpSphereMesh() {
  const geo = new THREE.SphereGeometry(1.0, 28, 20);
  const mat = new THREE.ShaderMaterial({
    uniforms: {
      uTime: MIRROR_WAVE_UNIFORMS.uTime,
      uOpacity: { value: 0.0 },
      uCoreColor: { value: new THREE.Color('#5CEBFF') },
      uAccentColor: { value: new THREE.Color('#FF3377') },
      uGoldColor: { value: new THREE.Color('#FFD84D') },
      uReduceFlash: MIRROR_WAVE_UNIFORMS.uReduceFlash,
    },
    vertexShader: /* glsl */ `
      varying vec3 vNormalView;
      varying vec3 vViewPos;
      varying vec3 vLocalPos;
      void main() {
        vLocalPos = position;
        vec4 mvPosition = modelViewMatrix * vec4(position, 1.0);
        vViewPos = -mvPosition.xyz;
        vNormalView = normalize(normalMatrix * normal);
        gl_Position = projectionMatrix * mvPosition;
      }
    `,
    fragmentShader: /* glsl */ `
      precision highp float;
      uniform float uTime;
      uniform float uOpacity;
      uniform vec3 uCoreColor;
      uniform vec3 uAccentColor;
      uniform vec3 uGoldColor;
      uniform float uReduceFlash;
      varying vec3 vNormalView;
      varying vec3 vViewPos;
      varying vec3 vLocalPos;

      void main() {
        if (uOpacity <= 0.002) discard;
        vec3 N = normalize(vNormalView);
        vec3 V = normalize(vViewPos);
        float ndv = clamp(abs(dot(N, V)), 0.0, 1.0);
        float fresnel = pow(1.0 - ndv, 2.1);
        float innerGlass = pow(1.0 - ndv, 0.85) * 0.25;

        float angle = atan(vLocalPos.z, vLocalPos.x);
        float lat = vLocalPos.y;
        float shimmerFreq = mix(10.0, 4.5, uReduceFlash);
        float shardBands = 0.5 + 0.5 * sin(angle * 7.0 + lat * 9.0 - uTime * shimmerFreq);
        float facetCracks = smoothstep(0.72, 0.96, abs(sin(angle * 11.0 - lat * 13.0 + uTime * 3.5)));

        // Chromatic fisheye glass refraction tinting (cyan / magenta / gold bands)
        vec3 chroma = mix(uCoreColor, uAccentColor, shardBands * 0.65);
        chroma = mix(chroma, uGoldColor, facetCracks * 0.55);
        vec3 col = chroma * (0.75 + fresnel * 1.45) + vec3(0.92, 0.98, 1.0) * facetCracks * 0.45;

        float alpha = clamp((fresnel * 0.92 + innerGlass + facetCracks * 0.18) * uOpacity, 0.0, 0.86);
        gl_FragColor = vec4(col, alpha);
        #include <tonemapping_fragment>
        #include <colorspace_fragment>
      }
    `,
    transparent: true,
    depthWrite: false,
    blending: THREE.AdditiveBlending,
    side: THREE.DoubleSide,
  });

  const mesh = new THREE.Mesh(geo, mat);
  mesh.name = 'portal_warp_sphere';
  mesh.visible = false;
  mesh.renderOrder = 14;
  mesh.frustumCulled = false;
  return mesh;
}

/**
 * Build the Beat-4 Jagged Electric-Cyan / Golden Radial Ground Ripple Wave ring.
 */
function createGroundRippleMesh() {
  const geo = new THREE.PlaneGeometry(2.0, 2.0, 1, 1);
  geo.rotateX(-Math.PI * 0.5);
  const mat = new THREE.ShaderMaterial({
    uniforms: {
      uTime: MIRROR_WAVE_UNIFORMS.uTime,
      uOpacity: { value: 0.0 },
      uCoreColor: { value: new THREE.Color('#E0FFFF') },
      uGlowColor: { value: new THREE.Color('#5CEBFF') },
      uAccentColor: { value: new THREE.Color('#FFD84D') },
      uReduceFlash: MIRROR_WAVE_UNIFORMS.uReduceFlash,
    },
    vertexShader: /* glsl */ `
      varying vec2 vLocalXZ;
      void main() {
        vLocalXZ = position.xz;
        gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0);
      }
    `,
    fragmentShader: /* glsl */ `
      precision highp float;
      uniform float uTime;
      uniform float uOpacity;
      uniform vec3 uCoreColor;
      uniform vec3 uGlowColor;
      uniform vec3 uAccentColor;
      uniform float uReduceFlash;
      varying vec2 vLocalXZ;

      void main() {
        if (uOpacity <= 0.002) discard;
        float r = length(vLocalXZ);
        if (r > 1.0 || r < 0.45) discard;

        float theta = atan(vLocalXZ.y, vLocalXZ.x);
        float speedScale = mix(1.0, 0.45, uReduceFlash);
        float jag = sin(theta * 14.0 + uTime * 11.0 * speedScale) * 0.032
                  + sin(theta * 29.0 - uTime * 16.0 * speedScale) * 0.016
                  + cos(theta * 7.0 + uTime * 6.0 * speedScale) * 0.022;
        float frontier = 0.86 + jag;
        float distFromFront = abs(r - frontier);

        float coreBand = 1.0 - smoothstep(0.0, 0.042, distFromFront);
        float outerGlow = 1.0 - smoothstep(0.0, 0.145, distFromFront);
        float trailFade = smoothstep(0.50, frontier, r) * (1.0 - smoothstep(frontier, 0.99, r));

        float sparkNoise = 0.5 + 0.5 * sin(theta * 37.0 - uTime * 20.0 * speedScale);
        vec3 col = mix(uGlowColor, uAccentColor, sparkNoise * 0.35);
        col = mix(col, uCoreColor * 1.45, coreBand);

        float alpha = (outerGlow * 0.85 + coreBand * 0.65 + trailFade * 0.25) * uOpacity;
        gl_FragColor = vec4(col, clamp(alpha, 0.0, 0.95));
        #include <tonemapping_fragment>
        #include <colorspace_fragment>
      }
    `,
    transparent: true,
    depthWrite: false,
    blending: THREE.AdditiveBlending,
    side: THREE.DoubleSide,
  });

  const mesh = new THREE.Mesh(geo, mat);
  mesh.name = 'portal_ground_ripple_ring';
  mesh.visible = false;
  mesh.renderOrder = 13;
  mesh.frustumCulled = false;
  return mesh;
}

export class PortalController {
  /**
   * @param {object} options
   * @param {import('../core/EventBus.js').EventBus} options.bus
   * @param {object} [options.config]
   * @param {import('./CollisionSystem.js').CollisionSystem} [options.collisionSystem]
   * @param {THREE.Group|THREE.Scene} [options.vfxParent]
   * @param {object} [options.portalShader] Optional external W7 PortalShader controller
   * @param {object} [options.materialEnhancer] Optional external W7 MaterialEnhancer
   * @param {(worldId: string) => void} [options.onWorldSwap]
   * @param {(fromWorld: string, toWorld: string, trigger: string) => void} [options.onTransitionComplete]
   * @param {() => {x: number, y: number, z: number}} [options.getPlayerPosition]
   * @param {boolean} [options.enableLocalWaveVfx]
   */
  constructor(options = {}) {
    this._bus = options.bus || null;
    this._config = options.config || null;
    this._portalCfg = options.config?.PORTAL_CONFIG || PORTAL_CONFIG;
    this._layout = options.config?.WORLD_LAYOUT || WORLD_LAYOUT;
    this._collisionSystem = options.collisionSystem || null;
    this._portalShader = options.portalShader || null;
    this._materialEnhancer = options.materialEnhancer || null;
    this._onWorldSwap = options.onWorldSwap || null;
    this._onTransitionComplete = options.onTransitionComplete || null;
    this._getPlayerPosition = options.getPlayerPosition || null;

    this._activeWorld = WORLD_IDS.LIGHT_SANCTUARY;
    this._isTransitioning = false;
    this._fromWorld = WORLD_IDS.LIGHT_SANCTUARY;
    this._toWorld = WORLD_IDS.SHADOW_MIRROR;
    this._trigger = 'portal_arch';
    this._elapsed = 0.0;
    this._currentBeat = 0;
    this._swappedInFlight = false;
    this._chargePeakFired = false;
    this._borderSnapFired = false;
    this._landBeatFired = false;

    this._orbCooldown = 0.0;
    this._bossArenaLocked = false;
    this._reduceFlash = false;
    this._reduceShake = false;

    this._originX = 0.0;
    this._originY = 0.8;
    this._originZ = this._layout.mirrorArch.z;
    this._lastPlayerPos = { x: this._layout.playerSpawn.x, y: 0, z: this._layout.playerSpawn.z };

    // Local fallback 3D Beat-4 VFX (skip allocating unused ShaderMaterials when W7 PortalShader owns them!)
    this._enableLocalVfx = options.enableLocalWaveVfx ?? !this._portalShader;
    this._vfxGroup = new THREE.Group();
    this._vfxGroup.name = 'portal_transition_vfx';
    this._warpSphere = null;
    this._groundRipple = null;
    if (this._enableLocalVfx) {
      this._warpSphere = createWarpSphereMesh();
      this._groundRipple = createGroundRippleMesh();
      this._vfxGroup.add(this._warpSphere);
      this._vfxGroup.add(this._groundRipple);
      if (options.vfxParent) {
        options.vfxParent.add(this._vfxGroup);
      }
    }

    // Reused payload objects (zero GC)
    this._wavePayload = { t01: 0, radius: 0, originX: 0, originZ: 0, toWorld: WORLD_IDS.SHADOW_MIRROR };
    this._phasePayload = { beat: 0, phase: 'idle', x: 0, y: 0, z: 0, targetWorld: WORLD_IDS.SHADOW_MIRROR };

    this._unsubs = [];
    this._bindEvents();
  }

  get activeWorld() {
    return this._activeWorld;
  }

  get isTransitioning() {
    return this._isTransitioning;
  }

  get currentBeat() {
    return this._currentBeat;
  }

  get orbCooldownRemaining() {
    return this._orbCooldown;
  }

  get orbCooldown01() {
    const maxCd = this._portalCfg.orbCooldownSec || 2.5;
    return maxCd > 0 ? clamp01(1 - this._orbCooldown / maxCd) : 1;
  }

  get bossArenaLocked() {
    return this._bossArenaLocked;
  }

  get vfxGroup() {
    return this._vfxGroup;
  }

  /**
   * Current swirling speed multiplier for the Mirror Rift Arch vortex shader.
   */
  get archSwirlSpeed() {
    if (!this._isTransitioning) return 1.4;
    if (this._elapsed < 0.62) {
      return 1.4 + smoothstep(0.0, 0.55, this._elapsed) * 5.4;
    }
    return 6.8 - smoothstep(0.62, 1.25, this._elapsed) * 5.4;
  }

  setBossArenaLocked(locked) {
    this._bossArenaLocked = Boolean(locked);
  }

  setPlayerPosition(x, y, z) {
    this._lastPlayerPos.x = x;
    this._lastPlayerPos.y = y;
    this._lastPlayerPos.z = z;
  }

  /**
   * Immediately snap world state without running the 1.25s transition (for startup / reset).
   * @param {string} worldId
   */
  setWorldImmediate(worldId) {
    const target = worldId === WORLD_IDS.SHADOW_MIRROR ? WORLD_IDS.SHADOW_MIRROR : WORLD_IDS.LIGHT_SANCTUARY;
    this._isTransitioning = false;
    this._currentBeat = 0;
    this._elapsed = 0;
    this._activeWorld = target;
    this._fromWorld = target;
    this._toWorld = target;

    MIRROR_WAVE_UNIFORMS.uWorldBlend.value = target === WORLD_IDS.SHADOW_MIRROR ? 1.0 : 0.0;
    MIRROR_WAVE_UNIFORMS.uMirrorWaveActive.value = 0.0;
    MIRROR_WAVE_UNIFORMS.uMirrorWaveRadius.value = -10.0;
    MIRROR_WAVE_UNIFORMS.uMirrorChargeGlow.value = 0.0;
    this._hideLocalVfx();

    if (this._collisionSystem) {
      this._collisionSystem.setActiveWorld(target);
    }
    if (this._onWorldSwap) {
      this._onWorldSwap(target);
    }
  }

  /**
   * Request a 5-beat 1.25s Mirror-World shift (Light <-> Mirror).
   * @param {object} [req]
   * @param {string} [req.toWorld] Target WORLD_IDS value (defaults to opposite world)
   * @param {'portal_arch'|'mirror_orb'|'respawn'} [req.trigger='mirror_orb']
   * @param {number} [req.originX]
   * @param {number} [req.originZ]
   * @param {boolean} [req.force=false] Bypass boss lock & orb cooldown (QA/respawn)
   * @returns {boolean} True if transition started
   */
  requestTransition(req = {}) {
    const trigger = req.trigger || 'mirror_orb';
    const force = Boolean(req.force) || trigger === 'respawn';

    if (this._isTransitioning && !force) {
      return false;
    }

    const toWorld = req.toWorld
      ? (req.toWorld === WORLD_IDS.SHADOW_MIRROR ? WORLD_IDS.SHADOW_MIRROR : WORLD_IDS.LIGHT_SANCTUARY)
      : (this._activeWorld === WORLD_IDS.LIGHT_SANCTUARY ? WORLD_IDS.SHADOW_MIRROR : WORLD_IDS.LIGHT_SANCTUARY);

    if (toWorld === this._activeWorld && !force) {
      return false;
    }

    // Soft-lock safe guard: disable Mirror Orb quick-shift mid-boss fight
    if (!force && this._bossArenaLocked && this._activeWorld === WORLD_IDS.SHADOW_MIRROR) {
      this._emit(EVENTS.CAMERA_SHAKE, {
        trauma: this._reduceShake ? 0.05 : 0.16,
        tier: 'small',
      });
      this._emit(EVENTS.UI_TOAST, {
        messageTr: UI_TEXT_TR.combat.bossLockedToast,
        icon: '🛡️',
        durationMs: 2200,
      });
      return false;
    }

    if (!force && trigger === 'mirror_orb' && this._orbCooldown > 0) {
      return false;
    }

    const playerPos = this._getPlayerPosition ? this._getPlayerPosition() : this._lastPlayerPos;
    const archPos = this._layout.mirrorArch;

    this._originX = req.originX ?? (trigger === 'portal_arch' ? archPos.x : playerPos.x);
    this._originY = (playerPos?.y || 0) + 0.95;
    this._originZ = req.originZ ?? (trigger === 'portal_arch' ? archPos.z : playerPos.z);

    this._fromWorld = this._activeWorld;
    this._toWorld = toWorld;
    this._trigger = trigger;
    this._isTransitioning = true;
    this._elapsed = 0.0;
    this._currentBeat = 1;
    this._swappedInFlight = false;
    this._chargePeakFired = false;
    this._borderSnapFired = false;
    this._landBeatFired = false;

    if (trigger === 'mirror_orb') {
      this._orbCooldown = this._portalCfg.orbCooldownSec;
    }

    const enteringMirror = toWorld === WORLD_IDS.SHADOW_MIRROR;
    MIRROR_WAVE_UNIFORMS.uMirrorWaveOrigin.value.set(this._originX, this._originY, this._originZ);
    MIRROR_WAVE_UNIFORMS.uMirrorWaveTarget.value = enteringMirror ? 1.0 : 0.0;
    MIRROR_WAVE_UNIFORMS.uMirrorWaveRadius.value = 0.0;
    MIRROR_WAVE_UNIFORMS.uMirrorWaveActive.value = 0.0;
    MIRROR_WAVE_UNIFORMS.uMirrorChargeGlow.value = 0.0;

    // Cyan-electric edge when shifting into Shadowfell; radiant gold when returning to Light Sanctuary
    if (enteringMirror) {
      MIRROR_WAVE_UNIFORMS.uMirrorWaveCoreColor.value.copy(COLOR_CYAN_CORE);
      MIRROR_WAVE_UNIFORMS.uMirrorWaveGlowColor.value.copy(COLOR_CYAN_GLOW);
      if (this._warpSphere) {
        this._warpSphere.material.uniforms.uCoreColor.value.set('#5CEBFF');
        this._warpSphere.material.uniforms.uAccentColor.value.set('#FF3377');
      }
      if (this._groundRipple) {
        this._groundRipple.material.uniforms.uCoreColor.value.copy(COLOR_CYAN_CORE);
        this._groundRipple.material.uniforms.uGlowColor.value.copy(COLOR_CYAN_GLOW);
        this._groundRipple.material.uniforms.uAccentColor.value.copy(COLOR_GOLD_GLOW);
      }
    } else {
      MIRROR_WAVE_UNIFORMS.uMirrorWaveCoreColor.value.copy(COLOR_GOLD_CORE);
      MIRROR_WAVE_UNIFORMS.uMirrorWaveGlowColor.value.copy(COLOR_GOLD_GLOW);
      if (this._warpSphere) {
        this._warpSphere.material.uniforms.uCoreColor.value.set('#FFD84D');
        this._warpSphere.material.uniforms.uAccentColor.value.set('#5CEBFF');
      }
      if (this._groundRipple) {
        this._groundRipple.material.uniforms.uCoreColor.value.copy(COLOR_GOLD_CORE);
        this._groundRipple.material.uniforms.uGlowColor.value.copy(COLOR_GOLD_GLOW);
        this._groundRipple.material.uniforms.uAccentColor.value.copy(COLOR_CYAN_GLOW);
      }
    }

    this._syncExternalShaders(0, 0, false, enteringMirror);

    this._emit(EVENTS.GAME_MODE_CHANGED, { prev: GAME_MODES.PLAYING, next: GAME_MODES.PORTAL });
    this._emit(EVENTS.WORLD_TRANSITION_START, {
      fromWorld: this._fromWorld,
      toWorld: this._toWorld,
      originX: this._originX,
      originZ: this._originZ,
      durationSec: this._portalCfg.totalDurationSec,
      trigger: this._trigger,
    });
    this._emit(EVENTS.CAMERA_MODE, {
      mode: 'PORTAL_TRANSITION',
      targetPos: { x: this._originX, y: this._originY, z: this._originZ },
      durationSec: this._portalCfg.totalDurationSec,
    });
    this._emitPhase(1, 'raise');

    return true;
  }

  /**
   * Advance the 5-Beat FSM strictly on unscaled `realDt` so combat hitstop never stalls shifts.
   * @param {number} realDt
   */
  update(realDt) {
    const dt = Math.min(Math.max(realDt || 0, 0), 0.05);
    MIRROR_WAVE_UNIFORMS.uTime.value = (MIRROR_WAVE_UNIFORMS.uTime.value + dt) % 600.0;

    if (this._orbCooldown > 0) {
      this._orbCooldown = Math.max(0, this._orbCooldown - dt);
    }

    if (!this._isTransitioning) return;

    this._elapsed += dt;
    const t = this._elapsed;
    const total = this._portalCfg.totalDurationSec || 1.25;
    const swapPeakSec = this._portalCfg.beats?.swapPeakSec ?? 0.72;
    const borderSnapSec = this._portalCfg.beats?.borderSnapSec ?? 0.82;
    const enteringMirror = this._toWorld === WORLD_IDS.SHADOW_MIRROR;

    // -------------------------------------------------------------------------
    // Beat 1: 0.00 – 0.25s (Relic / Staff Raise)
    // -------------------------------------------------------------------------
    if (t < 0.25) {
      const p1 = clamp01(t / 0.25);
      MIRROR_WAVE_UNIFORMS.uMirrorChargeGlow.value = p1 * 0.35;
    }
    // -------------------------------------------------------------------------
    // Beat 2: 0.25 – 0.48s (Camera Dolly + 8° Dutch Roll + Rim Flare)
    // -------------------------------------------------------------------------
    else if (t < 0.48) {
      if (this._currentBeat < 2) {
        this._currentBeat = 2;
        this._emitPhase(2, 'dolly_roll');
      }
      const p2 = clamp01((t - 0.25) / 0.23);
      MIRROR_WAVE_UNIFORMS.uMirrorChargeGlow.value = 0.35 + p2 * 0.65;
    }
    // -------------------------------------------------------------------------
    // Beat 3: 0.48 – 0.62s (Shake Smear + Wave Ignition)
    // -------------------------------------------------------------------------
    else if (t < 0.62) {
      if (this._currentBeat < 3) {
        this._currentBeat = 3;
        this._emitPhase(3, 'shake_smear');
      }
      if (!this._chargePeakFired) {
        this._chargePeakFired = true;
        this._emit(EVENTS.WORLD_WIPE_CHARGE_PEAK, {
          originX: this._originX,
          originZ: this._originZ,
          toWorld: this._toWorld,
        });
        this._emit(EVENTS.CAMERA_SHAKE, {
          trauma: this._reduceShake ? 0.14 : 0.38,
          tier: 'medium',
        });
        this._emit(EVENTS.CAMERA_FOV_PUNCH, {
          deltaFov: this._reduceShake ? 2.2 : 5.5,
          durationSec: 0.34,
          attackSec: 0.06,
        });
      }
      MIRROR_WAVE_UNIFORMS.uMirrorChargeGlow.value = 1.0;
    }
    // -------------------------------------------------------------------------
    // Beat 4: 0.62 – 1.05s (Refracting Warp Sphere + Radial Ground Ripple Wave)
    // -------------------------------------------------------------------------
    else if (t < 1.05) {
      if (this._currentBeat < 4) {
        this._currentBeat = 4;
        this._emitPhase(4, 'wave_swap');
      }
    }
    // -------------------------------------------------------------------------
    // Beat 5: 1.05 – 1.25s (Cracked-Mirror Border Settle + Hero Squash-Land)
    // -------------------------------------------------------------------------
    else {
      if (this._currentBeat < 5) {
        this._currentBeat = 5;
        this._emitPhase(5, 'border_land');
      }
      if (!this._landBeatFired) {
        this._landBeatFired = true;
        const pPos = this._getPlayerPosition ? this._getPlayerPosition() : this._lastPlayerPos;
        this._emit(EVENTS.PLAYER_LAND, {
          x: pPos.x,
          y: pPos.y || 0,
          z: pPos.z,
          impactSpeed: 7.2,
          worldId: this._toWorld,
        });
        this._emit(EVENTS.VFX_SPAWN, {
          type: 'dust_ring',
          x: pPos.x,
          y: 0.05,
          z: pPos.z,
          scale: 1.15,
          count: 10,
        });
      }
    }

    // -------------------------------------------------------------------------
    // Continuous Radial Ground Ripple & Refracting Warp Sphere (0.50 – 1.05s)
    // -------------------------------------------------------------------------
    const waveStart = this._portalCfg.beats?.waveStartSec ?? 0.5;
    const waveEnd = 1.05;
    if (t >= waveStart && t <= waveEnd) {
      const waveT = clamp01((t - waveStart) / Math.max(0.05, waveEnd - waveStart));
      const radius = easeOutQuart(waveT) * (this._portalCfg.waveMaxRadius || 28.0);

      MIRROR_WAVE_UNIFORMS.uMirrorWaveActive.value = 1.0;
      MIRROR_WAVE_UNIFORMS.uMirrorWaveRadius.value = radius;
      MIRROR_WAVE_UNIFORMS.uMirrorChargeGlow.value = 1.0 - smoothstep(0.0, 0.35, waveT);

      const blendCurve = smoothstep(0.18, 0.72, waveT);
      MIRROR_WAVE_UNIFORMS.uWorldBlend.value = enteringMirror ? blendCurve : 1.0 - blendCurve;

      this._updateLocalWaveVfx(waveT, radius);
      this._syncExternalShaders(waveT, radius, true, enteringMirror);

      this._wavePayload.t01 = waveT;
      this._wavePayload.radius = radius;
      this._wavePayload.originX = this._originX;
      this._wavePayload.originZ = this._originZ;
      this._wavePayload.toWorld = this._toWorld;
      this._emit(EVENTS.WORLD_WAVE_PROGRESS, this._wavePayload);
    } else if (t > waveEnd) {
      MIRROR_WAVE_UNIFORMS.uMirrorWaveActive.value = 0.0;
      MIRROR_WAVE_UNIFORMS.uMirrorChargeGlow.value = 0.0;
      MIRROR_WAVE_UNIFORMS.uWorldBlend.value = enteringMirror ? 1.0 : 0.0;
      this._hideLocalVfx();
      this._syncExternalShaders(1.0, this._portalCfg.waveMaxRadius || 28.0, false, enteringMirror);
    }

    // Exact 0.72s Dimension Swap Peak (zero-hitch root toggle + collider swap)
    if (!this._swappedInFlight && t >= swapPeakSec) {
      this._swappedInFlight = true;
      this._activeWorld = this._toWorld;

      if (this._collisionSystem) {
        this._collisionSystem.setActiveWorld(this._toWorld);
      }
      if (this._onWorldSwap) {
        this._onWorldSwap(this._toWorld);
      }

      this._emit(EVENTS.WORLD_SWAPPED, { worldId: this._toWorld });
    }

    // Exact 0.82s Cracked-Mirror Border Beat milestone (CameraDirector emits CAMERA_MIRROR_BORDER_SNAP)
    if (!this._borderSnapFired && t >= borderSnapSec) {
      this._borderSnapFired = true;
    }

    // Complete Transition at 1.25s
    if (t >= total) {
      this._finishTransition();
    }
  }

  fixedUpdate(_fixedDt) {
    // Portal FSM advances on unscaled realDt in update().
  }

  /**
   * Prepare local warp/ripple meshes for shader pre-warming during loading screen.
   */
  setPrewarmVisible(visible) {
    if (!this._enableLocalVfx || !this._warpSphere || !this._groundRipple) return;
    if (visible) {
      this._warpSphere.visible = true;
      this._warpSphere.scale.setScalar(0.01);
      this._warpSphere.material.uniforms.uOpacity.value = 0.01;
      this._groundRipple.visible = true;
      this._groundRipple.scale.setScalar(0.01);
      this._groundRipple.material.uniforms.uOpacity.value = 0.01;
    } else if (!this._isTransitioning) {
      this._hideLocalVfx();
    }
  }

  reset() {
    this._orbCooldown = 0.0;
    this._bossArenaLocked = false;
    this.setWorldImmediate(WORLD_IDS.LIGHT_SANCTUARY);
  }

  dispose() {
    for (let i = 0; i < this._unsubs.length; i++) {
      this._unsubs[i]();
    }
    this._unsubs.length = 0;

    if (this._vfxGroup.parent) {
      this._vfxGroup.parent.remove(this._vfxGroup);
    }
    if (this._warpSphere) {
      this._warpSphere.geometry.dispose();
      this._warpSphere.material.dispose();
      this._warpSphere = null;
    }
    if (this._groundRipple) {
      this._groundRipple.geometry.dispose();
      this._groundRipple.material.dispose();
      this._groundRipple = null;
    }
  }

  _finishTransition() {
    const fromWorld = this._fromWorld;
    const toWorld = this._toWorld;
    const trigger = this._trigger;
    const enteringMirror = toWorld === WORLD_IDS.SHADOW_MIRROR;

    this._isTransitioning = false;
    this._currentBeat = 0;
    this._elapsed = 0.0;
    this._activeWorld = toWorld;

    MIRROR_WAVE_UNIFORMS.uWorldBlend.value = enteringMirror ? 1.0 : 0.0;
    MIRROR_WAVE_UNIFORMS.uMirrorWaveActive.value = 0.0;
    MIRROR_WAVE_UNIFORMS.uMirrorWaveRadius.value = -10.0;
    MIRROR_WAVE_UNIFORMS.uMirrorChargeGlow.value = 0.0;
    this._hideLocalVfx();

    this._emit(EVENTS.CAMERA_MODE, { mode: 'EXPLORE' });
    this._emit(EVENTS.GAME_MODE_CHANGED, { prev: GAME_MODES.PORTAL, next: GAME_MODES.PLAYING });
    this._emit(EVENTS.WORLD_TRANSITION_END, { worldId: toWorld, fromWorld, trigger });

    if (this._onTransitionComplete) {
      this._onTransitionComplete(fromWorld, toWorld, trigger);
    }
  }

  _updateLocalWaveVfx(waveT, radius) {
    if (!this._enableLocalVfx || !this._warpSphere || !this._groundRipple) return;

    const minR = this._portalCfg.warpBubbleMinRadius ?? 0.25;
    const maxR = this._portalCfg.warpBubbleMaxRadius ?? 5.6;
    const sphereT = clamp01(waveT / 0.85);
    const sphereRadius = minR + easeOutCubic(sphereT) * (maxR - minR);
    const maxAlpha = this._reduceFlash ? 0.42 : 0.78;
    const sphereOpacity = sphereT < 1.0 ? Math.sin(sphereT * Math.PI) * maxAlpha : 0.0;

    this._warpSphere.visible = sphereOpacity > 0.005;
    this._warpSphere.position.set(this._originX, this._originY, this._originZ);
    this._warpSphere.scale.setScalar(sphereRadius);
    this._warpSphere.rotation.y += 0.025;
    this._warpSphere.material.uniforms.uOpacity.value = sphereOpacity;

    const ringFade = (1.0 - smoothstep(0.68, 1.0, waveT)) * (this._reduceFlash ? 0.58 : 0.94);
    const ringScale = Math.max(0.4, radius / 0.86);
    this._groundRipple.visible = ringFade > 0.005;
    this._groundRipple.position.set(this._originX, 0.08, this._originZ);
    this._groundRipple.scale.set(ringScale, 1.0, ringScale);
    this._groundRipple.material.uniforms.uOpacity.value = ringFade;
  }

  _hideLocalVfx() {
    if (this._warpSphere) {
      this._warpSphere.visible = false;
      this._warpSphere.material.uniforms.uOpacity.value = 0.0;
    }
    if (this._groundRipple) {
      this._groundRipple.visible = false;
      this._groundRipple.material.uniforms.uOpacity.value = 0.0;
    }
  }

  _syncExternalShaders(waveT, radius, active, enteringMirror) {
    if (this._portalShader) {
      if (typeof this._portalShader.setWave === 'function') {
        this._portalShader.setWave(this._originX, this._originZ, radius, active ? 1 : 0, enteringMirror ? 1 : 0, waveT);
      } else if (typeof this._portalShader.updateWave === 'function') {
        this._portalShader.updateWave({
          originX: this._originX,
          originZ: this._originZ,
          radius,
          active,
          t01: waveT,
          toWorld: this._toWorld,
        });
      }
    }

    if (this._materialEnhancer) {
      if (typeof this._materialEnhancer.setMirrorWave === 'function') {
        this._materialEnhancer.setMirrorWave({
          originX: this._originX,
          originY: this._originY,
          originZ: this._originZ,
          radius,
          active: active ? 1.0 : 0.0,
          targetState: enteringMirror ? 1.0 : 0.0,
          chargeGlow: MIRROR_WAVE_UNIFORMS.uMirrorChargeGlow.value,
        });
      }
      if (typeof this._materialEnhancer.setWorldBlend === 'function') {
        this._materialEnhancer.setWorldBlend(MIRROR_WAVE_UNIFORMS.uWorldBlend.value);
      }
    }
  }

  _bindEvents() {
    if (!this._bus) return;

    this._unsubs.push(
      this._bus.on(EVENTS.PORTAL_REQUEST, (payload) => {
        this.requestTransition(payload || {});
      }),
      this._bus.on(EVENTS.INPUT_ACTION, (payload) => {
        if (!payload || payload.phase === 'release') return;
        if (payload.action === 'mirror') {
          this.requestTransition({ trigger: 'mirror_orb' });
        }
      }),
      this._bus.on(EVENTS.PLAYER_MOVED, (payload) => {
        if (!payload) return;
        this._lastPlayerPos.x = payload.x;
        this._lastPlayerPos.y = payload.y || 0;
        this._lastPlayerPos.z = payload.z;
      }),
      this._bus.on(EVENTS.BOSS_SPAWNED, () => {
        this._bossArenaLocked = true;
      }),
      this._bus.on(EVENTS.BOSS_DEFEATED, () => {
        this._bossArenaLocked = false;
      }),
      this._bus.on(EVENTS.SETTINGS_CHANGED, (settings) => {
        if (!settings) return;
        if (typeof settings.reduceFlash === 'boolean') {
          this._reduceFlash = settings.reduceFlash;
          MIRROR_WAVE_UNIFORMS.uReduceFlash.value = settings.reduceFlash ? 1.0 : 0.0;
        }
        if (typeof settings.reduceShake === 'boolean') {
          this._reduceShake = settings.reduceShake;
        }
      })
    );
  }

  _emitPhase(beat, phase) {
    this._phasePayload.beat = beat;
    this._phasePayload.phase = phase;
    this._phasePayload.x = this._originX;
    this._phasePayload.y = this._originY;
    this._phasePayload.z = this._originZ;
    this._phasePayload.targetWorld = this._toWorld;
    this._emit(EVENTS.PLAYER_PORTAL_SHIFT_PHASE, this._phasePayload);
  }

  _emit(event, payload) {
    if (this._bus) {
      this._bus.emit(event, payload);
    }
  }
}

export default PortalController;
