/**
 * 7-Mode Diorama Camera Director & Unscaled-Time Trauma Shake (`src/camera/CameraDirector.js`)
 *
 * Implements *Acornia: Mirror Worlds* Traits #1, #4, #9, #10, #12:
 * - Elevated 3/4 telephoto toy-box diorama framing:
 *     Light Explore  (0, 7.6, 9.6), ~38.4° pitch, 41° vFOV
 *     Mirror Explore (0, 8.4, 9.8), ~40.6° pitch, 42° vFOV
 * - Hybrid responsive FOV & portrait distance pull-back curve (36°–52° vFOV, +14% max pull-back)
 * - Exact closed-form critically-damped springs (`smoothDampVec3` / `smoothDampScalar`), 100% FPS-independent
 * - Radial deadzone (`0.45 m` Explore / `0.25 m` Combat), asymmetric velocity look-ahead + combat aim bias,
 *   and C^1 `tanh` soft arena confinement
 * - 7-Mode Priority Camera Director (+ Victory Orbit & declarative CinematicSequence):
 *     1. EXPLORE
 *     2. DIALOGUE (front-3/4 ±18° Hero+Sage two-shot above Art-Nouveau card)
 *     3. COMBAT_ARENA (hero-anchored weighted centroid + dynamic 13.72–16.70 m pull-back + shield-shatter framing)
 *     4. PORTAL_TRANSITION (5-beat 1.25 s dolly-in + +8° Dutch roll + FOV punch synced to world swap)
 *     5. BOSS_REVEAL (tight Voronoi-shield low-angle push-in -> arena pull-back)
 *     6. D20_CRIT (`combat_crit` hitstop snap-zoom + `chest_roll` sunburst blur & rising relic crane)
 *     7. CHEST_VICTORY_DOLLY / VICTORY_ORBIT (dramatic vine-chest shatter dolly -> smooth zero-snap azimuth orbit)
 * - Unscaled-time (`realDt`) quadratic `trauma²` 3-octave summed-sine shake + camera-local roll +
 *   critically-damped directional hit-kick recoil spring (stays alive during hitstop; respects `reduceShake`)
 * - Zero-slingshot `snapTo(pos)`, post-camera zero-GC `projectWorldToScreen(worldPos, out)`, and `getTelemetry()`
 */

import * as THREE from 'three';
import { EVENTS } from '../core/EventBus.js';
import {
  AUDIO_CONFIG,
  CAMERA_CONFIG,
  GAME_MODES,
  PORTAL_CONFIG,
  WORLD_IDS,
  WORLD_LAYOUT,
} from '../data/gameConfig.js';

const DEG2RAD = Math.PI / 180;
const RAD2DEG = 180 / Math.PI;

export const CAMERA_MODES = Object.freeze({
  EXPLORE: 'EXPLORE',
  DIALOGUE: 'DIALOGUE',
  COMBAT_ARENA: 'COMBAT_ARENA',
  PORTAL_TRANSITION: 'PORTAL_TRANSITION',
  BOSS_REVEAL: 'BOSS_REVEAL',
  D20_CRIT: 'D20_CRIT',
  CHEST_VICTORY_DOLLY: 'CHEST_VICTORY_DOLLY',
  VICTORY_ORBIT: 'VICTORY_ORBIT',
});

const MODE_ALIASES = Object.freeze({
  EXPLORE: CAMERA_MODES.EXPLORE,
  explore: CAMERA_MODES.EXPLORE,
  DIALOGUE: CAMERA_MODES.DIALOGUE,
  dialogue: CAMERA_MODES.DIALOGUE,
  COMBAT_ARENA: CAMERA_MODES.COMBAT_ARENA,
  combat: CAMERA_MODES.COMBAT_ARENA,
  combat_arena: CAMERA_MODES.COMBAT_ARENA,
  PORTAL_TRANSITION: CAMERA_MODES.PORTAL_TRANSITION,
  portal: CAMERA_MODES.PORTAL_TRANSITION,
  portal_transition: CAMERA_MODES.PORTAL_TRANSITION,
  BOSS_REVEAL: CAMERA_MODES.BOSS_REVEAL,
  boss_reveal: CAMERA_MODES.BOSS_REVEAL,
  boss_intro: CAMERA_MODES.BOSS_REVEAL,
  BOSS_INTRO: CAMERA_MODES.BOSS_REVEAL,
  D20_CRIT: CAMERA_MODES.D20_CRIT,
  d20: CAMERA_MODES.D20_CRIT,
  d20_crit: CAMERA_MODES.D20_CRIT,
  crit: CAMERA_MODES.D20_CRIT,
  CHEST_VICTORY_DOLLY: CAMERA_MODES.CHEST_VICTORY_DOLLY,
  chest_victory_dolly: CAMERA_MODES.CHEST_VICTORY_DOLLY,
  chest_dolly: CAMERA_MODES.CHEST_VICTORY_DOLLY,
  chest_unlock: CAMERA_MODES.CHEST_VICTORY_DOLLY,
  VICTORY_ORBIT: CAMERA_MODES.VICTORY_ORBIT,
  victory_orbit: CAMERA_MODES.VICTORY_ORBIT,
  victory: CAMERA_MODES.VICTORY_ORBIT,
});

function clamp(v, lo, hi) {
  return v < lo ? lo : v > hi ? hi : v;
}

function lerp(a, b, t) {
  return a + (b - a) * t;
}

function smoothstep(edge0, edge1, x) {
  if (edge0 === edge1) return x < edge0 ? 0 : 1;
  const t = clamp((x - edge0) / (edge1 - edge0), 0, 1);
  return t * t * (3 - 2 * t);
}

function easeOutCubic(t) {
  const u = 1 - clamp(t, 0, 1);
  return 1 - u * u * u;
}

function easeInQuad(t) {
  const u = clamp(t, 0, 1);
  return u * u;
}

function easeOutQuint(t) {
  const u = 1 - clamp(t, 0, 1);
  return 1 - u * u * u * u * u;
}

function normalizeMode(mode) {
  if (!mode) return CAMERA_MODES.EXPLORE;
  return MODE_ALIASES[mode] || MODE_ALIASES[String(mode).toUpperCase()] || CAMERA_MODES.EXPLORE;
}

function isMirrorWorld(worldId) {
  return worldId === WORLD_IDS.SHADOW_MIRROR || worldId === 'mirror';
}

function copyPosLike(src, dst, fallbackY = 0) {
  if (!src) return false;
  if (typeof src.x === 'number' && typeof src.z === 'number') {
    dst.set(src.x, typeof src.y === 'number' ? src.y : fallbackY, src.z);
    return true;
  }
  if (src.position && typeof src.position.x === 'number') {
    dst.set(src.position.x, src.position.y || fallbackY, src.position.z);
    return true;
  }
  if (Array.isArray(src) && src.length >= 3) {
    dst.set(src[0], src[1], src[2]);
    return true;
  }
  return false;
}

/**
 * Exact closed-form critically-damped scalar spring (zero overshoot, 100% FPS-independent).
 * Mutates `velRef.v` in place; zero heap allocations.
 *
 * @param {number} current
 * @param {number} target
 * @param {{ v: number }} velRef
 * @param {number} smoothTime
 * @param {number} dt
 * @param {number} [maxSpeed=Infinity]
 * @returns {number}
 */
export function smoothDampScalar(current, target, velRef, smoothTime, dt, maxSpeed = Infinity) {
  if (!Number.isFinite(dt) || dt <= 1e-6) return current;
  const tau = Math.max(0.0001, smoothTime);
  const omega = 2.0 / tau;
  const exp = Math.exp(-omega * dt);

  let delta = current - target;
  if (maxSpeed < Infinity) {
    const maxDelta = maxSpeed * tau;
    if (delta > maxDelta) delta = maxDelta;
    else if (delta < -maxDelta) delta = -maxDelta;
  }

  const clampedTarget = current - delta;
  const temp = (velRef.v + omega * delta) * dt;
  velRef.v = (velRef.v - omega * temp) * exp;

  let output = clampedTarget + (delta + temp) * exp;
  // Prevent overshoot on extreme dt spikes or high incoming velocity
  if ((target - current) * (output - target) > 0) {
    output = target;
    velRef.v = 0;
  }
  return output;
}

/**
 * Exact closed-form critically-damped Vector3 spring (mutates `current` & `velocity` in place).
 * Zero allocations, 100% FPS-independent, zero overshoot.
 *
 * @param {THREE.Vector3} current
 * @param {THREE.Vector3} target
 * @param {THREE.Vector3} velocity
 * @param {number} smoothTime
 * @param {number} dt
 * @param {number} [maxSpeed=Infinity]
 * @returns {THREE.Vector3}
 */
export function smoothDampVec3(current, target, velocity, smoothTime, dt, maxSpeed = Infinity) {
  if (!Number.isFinite(dt) || dt <= 1e-6) return current;
  const tau = Math.max(0.0001, smoothTime);
  const omega = 2.0 / tau;
  const exp = Math.exp(-omega * dt);

  const origMinusCurX = target.x - current.x;
  const origMinusCurY = target.y - current.y;
  const origMinusCurZ = target.z - current.z;

  let dx = -origMinusCurX;
  let dy = -origMinusCurY;
  let dz = -origMinusCurZ;

  if (maxSpeed < Infinity) {
    const maxDelta = maxSpeed * tau;
    const sqLen = dx * dx + dy * dy + dz * dz;
    if (sqLen > maxDelta * maxDelta) {
      const scale = maxDelta / Math.sqrt(sqLen);
      dx *= scale;
      dy *= scale;
      dz *= scale;
    }
  }

  const tx = current.x - dx;
  const ty = current.y - dy;
  const tz = current.z - dz;

  const tempX = (velocity.x + omega * dx) * dt;
  const tempY = (velocity.y + omega * dy) * dt;
  const tempZ = (velocity.z + omega * dz) * dt;

  velocity.x = (velocity.x - omega * tempX) * exp;
  velocity.y = (velocity.y - omega * tempY) * exp;
  velocity.z = (velocity.z - omega * tempZ) * exp;

  let outX = tx + (dx + tempX) * exp;
  let outY = ty + (dy + tempY) * exp;
  let outZ = tz + (dz + tempZ) * exp;

  const outMinusOrigX = outX - target.x;
  const outMinusOrigY = outY - target.y;
  const outMinusOrigZ = outZ - target.z;

  if (
    origMinusCurX * outMinusOrigX +
      origMinusCurY * outMinusOrigY +
      origMinusCurZ * outMinusOrigZ >
    0
  ) {
    outX = target.x;
    outY = target.y;
    outZ = target.z;
    velocity.x = 0;
    velocity.y = 0;
    velocity.z = 0;
  }

  current.x = outX;
  current.y = outY;
  current.z = outZ;
  return current;
}

/**
 * Bounded Hybrid Horizontal-Preserving FOV & Portrait Pull-Back Curve (`36°–52°`, `+14%` max pull-back).
 * Zero allocations.
 *
 * @param {number} aspect
 * @param {number} baseVerticalFovDeg
 * @param {{ vFov: number, distMult: number }} out
 * @param {object} [lensCfg=CAMERA_CONFIG.responsiveLens]
 * @returns {{ vFov: number, distMult: number }}
 */
export function computeResponsiveLens(
  aspect,
  baseVerticalFovDeg,
  out,
  lensCfg = CAMERA_CONFIG.responsiveLens
) {
  const safeAspect = clamp(Number.isFinite(aspect) && aspect > 0 ? aspect : 16 / 9, 0.35, 3.5);
  const narrowStart = lensCfg.narrowAspectStart ?? 1.35;
  const narrowFull = lensCfg.narrowAspectFull ?? 0.55;
  const targetMinHFov = lensCfg.targetMinHFovDeg ?? 36.0;
  const maxPortraitVFov = lensCfg.maxPortraitVFovDeg ?? 52.0;
  const ultraStart = lensCfg.ultrawideAspectStart ?? 2.0;
  const ultraFull = lensCfg.ultrawideAspectFull ?? 2.5;
  const pullbackMax = lensCfg.portraitDistPullbackMax ?? 0.14;

  let vFov = baseVerticalFovDeg;

  if (safeAspect < narrowStart) {
    const targetHalfHRad = (targetMinHFov * Math.PI) / 360.0;
    const neededVRad = 2.0 * Math.atan(Math.tan(targetHalfHRad) / safeAspect);
    const neededVDeg = neededVRad * RAD2DEG;
    const t = smoothstep(narrowStart, narrowFull, safeAspect);
    const upperCap = Math.max(maxPortraitVFov, baseVerticalFovDeg);
    vFov = clamp(baseVerticalFovDeg + (neededVDeg - baseVerticalFovDeg) * t, baseVerticalFovDeg, upperCap);
  } else if (safeAspect > ultraStart) {
    const t = smoothstep(ultraStart, ultraFull, safeAspect);
    const lowerCap = Math.min(36.0, baseVerticalFovDeg);
    vFov = clamp(baseVerticalFovDeg - t * 2.0, lowerCap, baseVerticalFovDeg);
  }

  const distMult = 1.0 + pullbackMax * smoothstep(1.05, 0.45, safeAspect);

  out.vFov = vFov;
  out.distMult = distMult;
  return out;
}

/**
 * Zero-GC world-to-screen projection helper called by DiegeticOverlay AFTER CameraDirector.update().
 * Writes `{ x, y, visible, onScreen, ndcX, ndcY, ndcZ }` into preallocated `out`.
 *
 * @param {THREE.Camera} camera
 * @param {{ x: number, y: number, z: number }} worldPos
 * @param {number} viewportW
 * @param {number} viewportH
 * @param {THREE.Vector3} scratchVec3
 * @param {object} out
 * @returns {object}
 */
export function projectWorldToScreen(camera, worldPos, viewportW, viewportH, scratchVec3, out) {
  scratchVec3.set(worldPos.x, worldPos.y || 0, worldPos.z).project(camera);
  out.ndcX = scratchVec3.x;
  out.ndcY = scratchVec3.y;
  out.ndcZ = scratchVec3.z;
  out.visible = scratchVec3.z >= -1 && scratchVec3.z <= 1;
  out.onScreen =
    out.visible &&
    scratchVec3.x >= -1.05 &&
    scratchVec3.x <= 1.05 &&
    scratchVec3.y >= -1.05 &&
    scratchVec3.y <= 1.05;
  out.x = (scratchVec3.x * 0.5 + 0.5) * viewportW;
  out.y = (-scratchVec3.y * 0.5 + 0.5) * viewportH;
  return out;
}

/**
 * Smooth 3-octave incommensurate summed-sine noise (zero Math.random static buzz, zero allocs).
 */
function layeredNoise(t, seed) {
  return (
    0.55 * Math.sin(t + seed) +
    0.30 * Math.sin(t * 2.31 + seed * 1.73) +
    0.15 * Math.sin(t * 4.17 + seed * 2.91)
  );
}

/**
 * Unscaled-time quadratic `trauma²` camera shake + camera-local roll +
 * critically-damped directional hit-kick spring (zero steady-state GC).
 */
export class CameraShake {
  /**
   * @param {object} [cfg=CAMERA_CONFIG.shake]
   */
  constructor(cfg = CAMERA_CONFIG.shake) {
    const c = cfg || CAMERA_CONFIG.shake;
    this.trauma = 0;
    this.decayRate = c.decayRate ?? 1.65;
    this.noiseFreq = c.noiseFreq ?? 26.0;
    const maxOff = c.maxLocalOffset || [0.36, 0.28, 0.1];
    this.maxLocalOffset = new THREE.Vector3(maxOff[0], maxOff[1], maxOff[2]);
    this.maxRollRad = c.maxRollRad ?? 0.042;
    this.kickSmoothTime = c.kickSmoothTime ?? 0.075;
    this.kickMaxMag = c.kickMaxMag ?? 0.34;
    this.reducedMotionTraumaScale = c.reducedMotionTraumaScale ?? 0.38;

    // Accessibility controls
    this.shakeIntensity = c.defaultIntensity ?? AUDIO_CONFIG.defaultSettings.shakeIntensity ?? 0.85;
    this.reduceShake = Boolean(AUDIO_CONFIG.defaultSettings.reduceShake);

    // Pre-allocated scratch (zero hot-loop GC)
    this._time = 0;
    this._kickOffset = new THREE.Vector3();
    this._kickVel = new THREE.Vector3();
    this._camRight = new THREE.Vector3();
    this._camUp = new THREE.Vector3();
    this._camForward = new THREE.Vector3();
    this._worldShake = new THREE.Vector3();
  }

  get reduceCameraMotion() {
    return this.reduceShake;
  }

  set reduceCameraMotion(val) {
    this.reduceShake = Boolean(val);
  }

  addTrauma(amount) {
    if (!Number.isFinite(amount) || amount <= 0) return;
    this.trauma = Math.min(1.0, this.trauma + amount);
  }

  /**
   * Ensure trauma is at least `floorVal` (used for sustained portal charge tremor).
   */
  setTraumaFloor(floorVal) {
    if (!Number.isFinite(floorVal) || floorVal <= 0) return;
    const clamped = Math.min(1.0, floorVal);
    if (this.trauma < clamped) this.trauma = clamped;
  }

  addDirectionalKick(dirX, dirY, dirZ, strength = 0.2) {
    if (!Number.isFinite(strength) || strength <= 0) return;
    const lenSq = dirX * dirX + dirY * dirY + dirZ * dirZ;
    if (lenSq < 1e-8) return;
    const scale = this.shakeIntensity * (this.reduceShake ? 0.35 : 1.0);
    if (scale <= 1e-5) return;
    const impulse = (strength * scale * 22.0) / Math.sqrt(lenSq);
    this._kickVel.x += dirX * impulse;
    this._kickVel.y += dirY * impulse;
    this._kickVel.z += dirZ * impulse;
  }

  addDirectionalKickVec3(dirVec3, strength = 0.2) {
    if (!dirVec3) return;
    this.addDirectionalKick(dirVec3.x, dirVec3.y || 0, dirVec3.z, strength);
  }

  reset() {
    this.trauma = 0;
    this._kickOffset.set(0, 0, 0);
    this._kickVel.set(0, 0, 0);
  }

  /**
   * Apply post-follow shake & directional kick using UNSCALED `realDt` so shake remains
   * vivid during combat hitstop freezes.
   *
   * @param {THREE.Camera} camera
   * @param {number} realDt
   * @param {number} [extraRollRad=0]
   */
  applyToCamera(camera, realDt, extraRollRad = 0) {
    const dt = Number.isFinite(realDt) && realDt > 0 ? Math.min(realDt, 0.1) : 0;
    this._time += dt * this.noiseFreq;
    if (this._time > 10000) this._time -= 10000;

    // 1. Decay trauma linearly in unscaled real time
    if (this.trauma > 0 && dt > 0) {
      this.trauma = Math.max(0, this.trauma - this.decayRate * dt);
    }

    // 2. Integrate directional impact kick spring back to (0, 0, 0) in real time
    if (dt > 0 && (this._kickOffset.lengthSq() > 1e-10 || this._kickVel.lengthSq() > 1e-10)) {
      const omega = 2.0 / Math.max(0.005, this.kickSmoothTime);
      const exp = Math.exp(-omega * dt);
      const tx = (this._kickVel.x + omega * this._kickOffset.x) * dt;
      const ty = (this._kickVel.y + omega * this._kickOffset.y) * dt;
      const tz = (this._kickVel.z + omega * this._kickOffset.z) * dt;
      this._kickVel.set(
        (this._kickVel.x - omega * tx) * exp,
        (this._kickVel.y - omega * ty) * exp,
        (this._kickVel.z - omega * tz) * exp
      );
      this._kickOffset.set(
        (this._kickOffset.x + tx) * exp,
        (this._kickOffset.y + ty) * exp,
        (this._kickOffset.z + tz) * exp
      );
      const maxSq = this.kickMaxMag * this.kickMaxMag;
      if (this._kickOffset.lengthSq() > maxSq) {
        this._kickOffset.setLength(this.kickMaxMag);
      }
      if (this._kickOffset.lengthSq() < 1e-8 && this._kickVel.lengthSq() < 1e-8) {
        this._kickOffset.set(0, 0, 0);
        this._kickVel.set(0, 0, 0);
      }
    }

    const motionScale =
      clamp(this.shakeIntensity, 0, 1.5) * (this.reduceShake ? this.reducedMotionTraumaScale : 1.0);
    const shake = this.trauma * this.trauma * motionScale;

    camera.updateMatrixWorld();
    this._camRight.setFromMatrixColumn(camera.matrixWorld, 0);
    this._camUp.setFromMatrixColumn(camera.matrixWorld, 1);
    this._camForward.setFromMatrixColumn(camera.matrixWorld, 2);

    this._worldShake.copy(this._kickOffset);
    let rollRad = this.reduceShake ? 0 : extraRollRad;

    if (shake > 1e-4) {
      const nx = layeredNoise(this._time, 1.3) * this.maxLocalOffset.x * shake;
      const ny = layeredNoise(this._time, 4.7) * this.maxLocalOffset.y * shake;
      const nz = layeredNoise(this._time, 8.9) * this.maxLocalOffset.z * shake;

      this._worldShake.addScaledVector(this._camRight, nx);
      this._worldShake.addScaledVector(this._camUp, ny);
      this._worldShake.addScaledVector(this._camForward, nz);

      if (!this.reduceShake) {
        rollRad += layeredNoise(this._time * 0.85, 13.1) * this.maxRollRad * shake;
      }
    }

    if (this._worldShake.lengthSq() > 1e-10) {
      camera.position.add(this._worldShake);
    }
    if (Math.abs(rollRad) > 1e-5) {
      camera.rotateZ(rollRad);
    }
  }
}

export class CameraDirector {
  /**
   * @param {object} [options]
   * @param {THREE.PerspectiveCamera} [options.camera]
   * @param {import('../core/EventBus.js').EventBus | null} [options.bus=null]
   * @param {object} [options.config=CAMERA_CONFIG]
   * @param {import('./OcclusionFader.js').OcclusionFader | null} [options.occlusionFader=null]
   * @param {number} [options.viewportWidth=1280]
   * @param {number} [options.viewportHeight=720]
   * @param {any} [options.target=null] Optional hero Object3D, pos object, or getter fn
   * @param {() => any} [options.getBoss=null] Optional combat boss getter
   * @param {() => Array<any>} [options.getEnemies=null] Optional combat enemies getter
   */
  constructor({
    camera = null,
    bus = null,
    config = CAMERA_CONFIG,
    occlusionFader = null,
    viewportWidth = typeof window !== 'undefined' ? window.innerWidth || 1280 : 1280,
    viewportHeight = typeof window !== 'undefined' ? window.innerHeight || 720 : 720,
    target = null,
    getBoss = null,
    getEnemies = null,
  } = {}) {
    this._cfg = config || CAMERA_CONFIG;
    this._bus = bus;
    this._occlusionFader = occlusionFader;
    this._target = target;
    this._getBoss = getBoss;
    this._getEnemies = getEnemies;

    this._viewportW = Math.max(1, viewportWidth);
    this._viewportH = Math.max(1, viewportHeight);
    this._aspect = this._viewportW / this._viewportH;

    // Create or configure PerspectiveCamera with tight 480:1 clip plane ratio (near 0.25, far 120)
    if (camera) {
      this.camera = camera;
      this.camera.near = this._cfg.near ?? 0.25;
      this.camera.far = this._cfg.far ?? 120.0;
      this.camera.aspect = this._aspect;
      this.camera.updateProjectionMatrix();
    } else {
      this.camera = new THREE.PerspectiveCamera(
        this._cfg.modes.EXPLORE.light.fov,
        this._aspect,
        this._cfg.near ?? 0.25,
        this._cfg.far ?? 120.0
      );
    }

    this._shake = new CameraShake(this._cfg.shake);

    // Accessibility / user settings
    this._reduceShake = Boolean(AUDIO_CONFIG.defaultSettings.reduceShake);
    this._shakeIntensity = AUDIO_CONFIG.defaultSettings.shakeIntensity ?? 0.85;

    // Active world & director FSM state
    this._activeWorld = WORLD_IDS.LIGHT_SANCTUARY;
    this._mode = CAMERA_MODES.EXPLORE;
    this._returnMode = CAMERA_MODES.EXPLORE;
    this._inCombatArena = false;
    this._realTime = 0;

    // Spring-tracked camera state
    this._currentPos = new THREE.Vector3();
    this._currentLook = new THREE.Vector3();
    this._posVel = new THREE.Vector3();
    this._lookVel = new THREE.Vector3();
    this._desiredPos = new THREE.Vector3();
    this._desiredLook = new THREE.Vector3();

    this._currentFov = this._cfg.modes.EXPLORE.light.fov;
    this._desiredFov = this._currentFov;
    this._fovVel = { v: 0 };

    this._currentRollRad = 0;
    this._desiredRollRad = 0;
    this._rollVel = { v: 0 };

    // Additive FOV pulse envelope (independent of mode base FOV)
    this._fovPulse = {
      active: false,
      elapsed: 0,
      peak: 0,
      attackSec: 0.05,
      decaySec: 0.2,
      value: 0,
    };

    // Deadzone + asymmetric look-ahead + combat aim bias
    this._anchorXZ = { x: WORLD_LAYOUT.playerSpawn.x, z: WORLD_LAYOUT.playerSpawn.z };
    this._smoothedLead = new THREE.Vector3();
    this._targetLead = new THREE.Vector3();
    this._aimDirXZ = { x: 0, z: -1, active: false, strength: 0 };

    // Cached entity state (populated by frameContext, providers, OR EventBus)
    this._heroPos = new THREE.Vector3(
      WORLD_LAYOUT.playerSpawn.x,
      WORLD_LAYOUT.playerSpawn.y,
      WORLD_LAYOUT.playerSpawn.z
    );
    this._heroVel = new THREE.Vector3();
    this._bossPos = new THREE.Vector3(
      WORLD_LAYOUT.mirror.bossSpawn.x,
      0,
      WORLD_LAYOUT.mirror.bossSpawn.z
    );
    this._bossActive = false;
    /** @type {Map<string, { x: number, y: number, z: number }>} */
    this._trackedEnemies = new Map();

    // Dialogue mode state
    this._dialogueNpcPos = new THREE.Vector3(
      WORLD_LAYOUT.light.sageNpc.x,
      0,
      WORLD_LAYOUT.light.sageNpc.z
    );
    this._dialogueElapsed = 0;

    // Combat Arena mode state
    this._arenaCenter = new THREE.Vector3(0, 0, -2.5);
    this._arenaRadius = WORLD_LAYOUT.mirrorArenaCombatRadius;
    this._arenaDistCurrent = this._cfg.modes.COMBAT_ARENA.minDist;
    this._arenaDistVel = { v: 0 };
    this._shieldShatterBeat = {
      active: false,
      elapsed: 0,
      durationSec: 0.55,
      releaseAtSec: 0.095,
      released: false,
      bossPos: new THREE.Vector3(),
    };

    // Portal Transition 5-beat state
    this._portal = {
      elapsed: 0,
      durationSec: PORTAL_CONFIG.totalDurationSec,
      fromWorld: WORLD_IDS.LIGHT_SANCTUARY,
      toWorld: WORLD_IDS.SHADOW_MIRROR,
      origin: new THREE.Vector3(),
      startDist: 12.24,
      startPitchRad: 38.4 * DEG2RAD,
      startFov: 41.0,
      waveStartFired: false,
      swapPeakFired: false,
      borderSnapFired: false,
    };

    // Boss Reveal state
    this._bossReveal = {
      elapsed: 0,
      targetPos: new THREE.Vector3(
        WORLD_LAYOUT.mirror.bossSpawn.x,
        0,
        WORLD_LAYOUT.mirror.bossSpawn.z
      ),
      roarFired: false,
    };

    // D20 Crit & Chest Reveal state
    this._d20Crit = {
      subMode: 'combat_crit', // 'combat_crit' | 'chest_roll'
      stage: 'suspense', // 'suspense' | 'impact' | 'wiggle' | 'burst'
      elapsed: 0,
      targetPos: new THREE.Vector3(),
      strikeSign: 1,
      impactFired: false,
      burstFired: false,
      blurActive: false,
      transitionToVictory: false,
    };

    // Chest Victory Dolly state
    this._chestDolly = {
      elapsed: 0,
      targetPos: new THREE.Vector3(
        WORLD_LAYOUT.mirror.relicChest.x,
        0,
        WORLD_LAYOUT.mirror.relicChest.z
      ),
      crackFired: false,
      shatterFired: false,
      lastVineEventTime: -10,
      transitionToVictoryOrbit: false,
    };

    // Victory Orbit state
    this._victoryOrbit = {
      focusPos: new THREE.Vector3(),
      angle: 0,
      elapsed: 0,
    };

    // Reusable declarative CinematicSequence runner
    this._sequence = {
      active: false,
      shots: null,
      shotIndex: 0,
      shotElapsed: 0,
      onComplete: null,
      eventFlags: [],
      prevReturnMode: CAMERA_MODES.EXPLORE,
    };

    // Pre-allocated scratch structs (zero steady-state GC)
    this._lensOut = { vFov: 41.0, distMult: 1.0 };
    this._boundsScratch = { x: 0, z: 0 };
    this._tmpVecA = new THREE.Vector3();
    this._tmpVecB = new THREE.Vector3();
    this._projScratch = new THREE.Vector3();
    this._projOut = { x: 0, y: 0, visible: false, onScreen: false, ndcX: 0, ndcY: 0, ndcZ: 0 };
    this._telemetry = {
      mode: this._mode,
      fov: this._currentFov,
      trauma: 0,
      pos: { x: 0, y: 0, z: 0 },
      dutchRollDeg: 0,
    };

    this._unsubs = [];
    if (this._bus) {
      this._bindEvents();
    }

    // Initialize cleanly at hero spawn with zero velocity
    this.snapTo(WORLD_LAYOUT.playerSpawn, WORLD_IDS.LIGHT_SANCTUARY);
  }

  get mode() {
    return this._mode;
  }

  get activeWorld() {
    return this._activeWorld;
  }

  get shake() {
    return this._shake;
  }

  // ==========================================================================
  // Public Injection, Viewport & Control Helpers
  // ==========================================================================

  setTarget(target) {
    this._target = target;
  }

  setCombatProviders({ getBoss = null, getEnemies = null } = {}) {
    if (getBoss !== null) this._getBoss = getBoss;
    if (getEnemies !== null) this._getEnemies = getEnemies;
  }

  setOcclusionFader(occlusionFader) {
    this._occlusionFader = occlusionFader;
    if (this._occlusionFader) {
      this._occlusionFader.setActiveWorld(this._activeWorld);
    }
  }

  /**
   * Update viewport dimensions and aspect ratio (call from SceneManager.handleResize).
   * CameraDirector owns `camera.fov` so resizes never overwrite active FOV pulses or modes.
   */
  setViewport(width, height) {
    this._viewportW = Math.max(1, width || 1280);
    this._viewportH = Math.max(1, height || 720);
    this._aspect = this._viewportW / this._viewportH;
    this.camera.aspect = this._aspect;

    // Re-evaluate responsive base FOV immediately so resize frames stay accurate
    computeResponsiveLens(this._aspect, this._getModeBaseFov(), this._lensOut, this._cfg.responsiveLens);
    const clampedFov = clamp(
      this._lensOut.vFov + this._fovPulse.value,
      this._cfg.fovClamp[0],
      this._cfg.fovClamp[1]
    );
    this._desiredFov = this._lensOut.vFov;
    this._currentFov = this._lensOut.vFov;
    this.camera.fov = clampedFov;
    this.camera.updateProjectionMatrix();
  }

  handleResize(width, height) {
    this.setViewport(width, height);
  }

  setSettings({ shakeIntensity, reduceShake, reduceCameraMotion } = {}) {
    if (typeof shakeIntensity === 'number' && Number.isFinite(shakeIntensity)) {
      this._shakeIntensity = clamp(shakeIntensity, 0, 1.5);
      this._shake.shakeIntensity = this._shakeIntensity;
    }
    const reduced =
      typeof reduceShake === 'boolean'
        ? reduceShake
        : typeof reduceCameraMotion === 'boolean'
          ? reduceCameraMotion
          : undefined;
    if (typeof reduced === 'boolean') {
      this._reduceShake = reduced;
      this._shake.reduceShake = reduced;
      if (reduced) {
        this._desiredRollRad = 0;
        this._currentRollRad = 0;
        this._rollVel.v = 0;
      }
    }
  }

  addTrauma(amount) {
    this._shake.addTrauma(amount);
  }

  addDirectionalKick(dirX, dirY, dirZ, strength = 0.2) {
    this._shake.addDirectionalKick(dirX, dirY, dirZ, strength);
  }

  /**
   * Trigger an additive attack-decay FOV pulse that composes cleanly atop active mode springs.
   */
  addFovPulse(deltaFov, attackSec = 0.05, decaySec = 0.22) {
    if (!Number.isFinite(deltaFov) || Math.abs(deltaFov) < 1e-3) return;
    let peak = deltaFov;
    if (this._reduceShake) {
      peak = clamp(peak * 0.2, -2.5, 2.5);
    }
    const p = this._fovPulse;
    // Allow larger magnitude pulses to override smaller tail decays cleanly
    if (!p.active || Math.abs(peak) >= Math.abs(p.value) * 0.85) {
      p.active = true;
      p.elapsed = 0;
      p.peak = peak;
      p.attackSec = Math.max(0.01, attackSec);
      p.decaySec = Math.max(0.04, decaySec);
    }
  }

  /**
   * Hard-cut helper (zero slingshot on initial spawn, teleport, or replay reset).
   * Zeros every spring velocity and snaps position, lookAt, FOV, and occlusion immediately.
   *
   * @param {{ x: number, y?: number, z: number }} [pos]
   * @param {string | null} [worldId=null]
   */
  snapTo(pos = WORLD_LAYOUT.playerSpawn, worldId = null) {
    if (worldId) {
      this._activeWorld = isMirrorWorld(worldId) ? WORLD_IDS.SHADOW_MIRROR : WORLD_IDS.LIGHT_SANCTUARY;
      if (this._occlusionFader) {
        this._occlusionFader.setActiveWorld(this._activeWorld);
      }
    }

    const px = pos && typeof pos.x === 'number' ? pos.x : WORLD_LAYOUT.playerSpawn.x;
    const py = pos && typeof pos.y === 'number' ? pos.y : 0;
    const pz = pos && typeof pos.z === 'number' ? pos.z : WORLD_LAYOUT.playerSpawn.z;

    this._heroPos.set(px, py, pz);
    this._heroVel.set(0, 0, 0);
    this._anchorXZ.x = px;
    this._anchorXZ.z = pz;
    this._smoothedLead.set(0, 0, 0);
    this._targetLead.set(0, 0, 0);
    this._aimDirXZ.active = false;
    this._aimDirXZ.strength = 0;

    // Clear all mode/cinematic states & velocities
    this._mode = CAMERA_MODES.EXPLORE;
    this._returnMode = CAMERA_MODES.EXPLORE;
    this._inCombatArena = false;
    this._sequence.active = false;
    this._shieldShatterBeat.active = false;
    this._fovPulse.active = false;
    this._fovPulse.value = 0;
    this._setBackgroundBlur(false, 0);

    this._posVel.set(0, 0, 0);
    this._lookVel.set(0, 0, 0);
    this._fovVel.v = 0;
    this._rollVel.v = 0;
    this._arenaDistVel.v = 0;
    this._arenaDistCurrent = this._cfg.modes.COMBAT_ARENA.minDist;
    this._currentRollRad = 0;
    this._desiredRollRad = 0;
    this._shake.reset();

    // Compute exact static Explore framing for the snapped coordinates
    const exploreCfg = this._cfg.modes.EXPLORE;
    const preset = isMirrorWorld(this._activeWorld) ? exploreCfg.mirror : exploreCfg.light;
    computeResponsiveLens(this._aspect, preset.fov, this._lensOut, this._cfg.responsiveLens);

    const worldRadius = this._getWorldRadius();
    this._boundsScratch.x = px;
    this._boundsScratch.z = pz;
    this._applySoftBounds(this._boundsScratch, worldRadius);

    const xSway = this._reduceShake
      ? 0
      : clamp(this._boundsScratch.x / Math.max(1, worldRadius), -1, 1) * (exploreCfg.xSwayMax ?? 0.65);

    this._desiredLook.set(this._boundsScratch.x, py + preset.lookAtY, this._boundsScratch.z);
    this._desiredPos.set(
      this._boundsScratch.x + preset.offset[0] * this._lensOut.distMult + xSway,
      py + preset.offset[1] * this._lensOut.distMult,
      this._boundsScratch.z + preset.offset[2] * this._lensOut.distMult
    );
    this._desiredFov = this._lensOut.vFov;

    this._currentPos.copy(this._desiredPos);
    this._currentLook.copy(this._desiredLook);
    this._currentFov = this._desiredFov;

    this.camera.position.copy(this._currentPos);
    this.camera.up.set(0, 1, 0);
    this.camera.lookAt(this._currentLook);
    this.camera.fov = clamp(this._currentFov, this._cfg.fovClamp[0], this._cfg.fovClamp[1]);
    this.camera.updateProjectionMatrix();
    this.camera.updateMatrixWorld(true);

    if (this._occlusionFader) {
      this._occlusionFader.restoreAll();
      this._occlusionFader.forceCheck(this.camera.position, this._heroPos);
    }
  }

  /**
   * Explicit mode switch respecting priority rules (unless `options.force === true`).
   */
  setMode(nextModeRaw, options = {}) {
    const nextMode = normalizeMode(nextModeRaw);
    const force = Boolean(options.force);
    const curPrio = this._getModePriority(this._mode);
    const nextPrio = this._getModePriority(nextMode);

    if (!force && this._mode === CAMERA_MODES.VICTORY_ORBIT && nextMode !== CAMERA_MODES.VICTORY_ORBIT) {
      return false;
    }
    if (!force && nextPrio < curPrio && nextMode !== CAMERA_MODES.EXPLORE && nextMode !== CAMERA_MODES.COMBAT_ARENA) {
      return false;
    }

    switch (nextMode) {
      case CAMERA_MODES.DIALOGUE:
        this.enterDialogue(options.targetPos || options.npcPos || null);
        return true;
      case CAMERA_MODES.COMBAT_ARENA:
        this.enterCombatArena(options);
        return true;
      case CAMERA_MODES.PORTAL_TRANSITION:
        this.startPortalTransition(options);
        return true;
      case CAMERA_MODES.BOSS_REVEAL:
        this.startBossReveal(options.targetPos || options.bossPos || null);
        return true;
      case CAMERA_MODES.D20_CRIT:
        this.startD20Crit(options);
        return true;
      case CAMERA_MODES.CHEST_VICTORY_DOLLY:
        this.startChestVictoryDolly(options.targetPos || options.chestPos || null, options);
        return true;
      case CAMERA_MODES.VICTORY_ORBIT:
        this.enterVictoryOrbit(options.targetPos || options.focusPos || null);
        return true;
      case CAMERA_MODES.EXPLORE:
      default:
        this._sequence.active = false;
        this._setBackgroundBlur(false, 0);
        this._mode = CAMERA_MODES.EXPLORE;
        this._returnMode = CAMERA_MODES.EXPLORE;
        this._inCombatArena = false;
        return true;
    }
  }

  enterDialogue(npcPos = null) {
    if (this._mode === CAMERA_MODES.VICTORY_ORBIT) return;
    if (this._mode === CAMERA_MODES.EXPLORE || this._mode === CAMERA_MODES.COMBAT_ARENA) {
      this._returnMode = this._mode;
    }
    if (!copyPosLike(npcPos, this._dialogueNpcPos, 0)) {
      this._dialogueNpcPos.set(WORLD_LAYOUT.light.sageNpc.x, 0, WORLD_LAYOUT.light.sageNpc.z);
    }
    this._dialogueElapsed = 0;
    this._mode = CAMERA_MODES.DIALOGUE;
  }

  exitDialogue() {
    if (this._mode === CAMERA_MODES.DIALOGUE) {
      this._mode = this._inCombatArena ? CAMERA_MODES.COMBAT_ARENA : CAMERA_MODES.EXPLORE;
    }
  }

  enterCombatArena({ centerX, centerZ, center, radius, hasBoss = false, playIntro = false, bossPos = null } = {}) {
    if (center) {
      copyPosLike(center, this._arenaCenter, 0);
    } else if (typeof centerX === 'number' && typeof centerZ === 'number') {
      this._arenaCenter.set(centerX, 0, centerZ);
    } else {
      this._arenaCenter.set(WORLD_LAYOUT.centerDais.x, 0, WORLD_LAYOUT.centerDais.z);
    }
    if (typeof radius === 'number' && radius > 2) {
      this._arenaRadius = radius;
    } else {
      this._arenaRadius = WORLD_LAYOUT.mirrorArenaCombatRadius;
    }
    this._inCombatArena = true;
    this._returnMode = CAMERA_MODES.COMBAT_ARENA;

    if (playIntro && hasBoss) {
      this.startBossReveal(bossPos || this._bossPos);
    } else if (this._getModePriority(this._mode) <= this._getModePriority(CAMERA_MODES.COMBAT_ARENA)) {
      this._mode = CAMERA_MODES.COMBAT_ARENA;
    }
  }

  exitCombatArena() {
    this._inCombatArena = false;
    this._returnMode = CAMERA_MODES.EXPLORE;
    if (this._mode === CAMERA_MODES.COMBAT_ARENA) {
      this._mode = CAMERA_MODES.EXPLORE;
    }
  }

  startPortalTransition({
    fromWorld = this._activeWorld,
    toWorld = null,
    originX,
    originZ,
    origin = null,
    durationSec = PORTAL_CONFIG.totalDurationSec,
  } = {}) {
    const resolvedTo =
      toWorld ||
      (isMirrorWorld(fromWorld) ? WORLD_IDS.LIGHT_SANCTUARY : WORLD_IDS.SHADOW_MIRROR);

    const p = this._portal;
    p.elapsed = 0;
    p.durationSec = Math.max(0.6, durationSec || PORTAL_CONFIG.totalDurationSec);
    p.fromWorld = fromWorld;
    p.toWorld = resolvedTo;
    p.waveStartFired = false;
    p.swapPeakFired = false;
    p.borderSnapFired = false;

    if (origin) {
      copyPosLike(origin, p.origin, 0);
    } else if (typeof originX === 'number' && typeof originZ === 'number') {
      p.origin.set(originX, 0, originZ);
    } else {
      p.origin.copy(this._heroPos);
    }

    // Measure current distance & pitch so Beat 1 starts continuously from current pose
    const dx = this._currentPos.x - this._currentLook.x;
    const dy = this._currentPos.y - this._currentLook.y;
    const dz = this._currentPos.z - this._currentLook.z;
    const horiz = Math.max(0.1, Math.hypot(dx, dz));
    p.startDist = Math.max(6.0, Math.hypot(horiz, dy));
    p.startPitchRad = Math.atan2(Math.max(0.5, dy), horiz);
    p.startFov = this._currentFov;

    this._setBackgroundBlur(false, 0);
    this._sequence.active = false;
    this._mode = CAMERA_MODES.PORTAL_TRANSITION;
  }

  startBossReveal(bossPos = null) {
    if (this._mode === CAMERA_MODES.VICTORY_ORBIT) return;
    if (!copyPosLike(bossPos, this._bossReveal.targetPos, 0)) {
      this._bossReveal.targetPos.copy(this._bossPos);
    }
    this._bossReveal.elapsed = 0;
    this._bossReveal.roarFired = false;
    this._inCombatArena = true;
    this._returnMode = CAMERA_MODES.COMBAT_ARENA;
    this._mode = CAMERA_MODES.BOSS_REVEAL;
  }

  startD20Crit({
    subMode = 'combat_crit',
    stage = null,
    targetPos = null,
    strikeSign = 1,
    transitionToVictory = false,
  } = {}) {
    if (this._mode === CAMERA_MODES.VICTORY_ORBIT) return;
    if (this._mode === CAMERA_MODES.EXPLORE || this._mode === CAMERA_MODES.COMBAT_ARENA) {
      this._returnMode = this._mode;
    }

    const d = this._d20Crit;
    d.subMode = subMode === 'chest_roll' ? 'chest_roll' : 'combat_crit';
    d.elapsed = 0;
    d.impactFired = false;
    d.burstFired = false;
    d.strikeSign = strikeSign < 0 ? -1 : 1;
    d.transitionToVictory = Boolean(transitionToVictory);

    if (!copyPosLike(targetPos, d.targetPos, 0)) {
      if (d.subMode === 'chest_roll') {
        d.targetPos.set(WORLD_LAYOUT.mirror.relicChest.x, 0, WORLD_LAYOUT.mirror.relicChest.z);
      } else if (this._bossActive) {
        d.targetPos.copy(this._bossPos);
      } else {
        d.targetPos.copy(this._heroPos);
      }
    }

    if (d.subMode === 'chest_roll') {
      d.stage = stage || 'suspense';
      if (d.stage === 'suspense') {
        this._setBackgroundBlur(true, 6);
      } else {
        this._setBackgroundBlur(false, 0);
      }
    } else {
      d.stage = stage || 'impact';
      if (d.stage === 'suspense') {
        this._setBackgroundBlur(true, 4);
      } else {
        this._setBackgroundBlur(false, 0);
      }
    }

    this._mode = CAMERA_MODES.D20_CRIT;
  }

  startChestVictoryDolly(chestPos = null, { transitionToVictoryOrbit = false } = {}) {
    if (this._mode === CAMERA_MODES.VICTORY_ORBIT) return;
    if (!copyPosLike(chestPos, this._chestDolly.targetPos, 0)) {
      this._chestDolly.targetPos.set(
        WORLD_LAYOUT.mirror.relicChest.x,
        0,
        WORLD_LAYOUT.mirror.relicChest.z
      );
    }
    this._chestDolly.elapsed = 0;
    this._chestDolly.crackFired = false;
    this._chestDolly.shatterFired = false;
    this._chestDolly.transitionToVictoryOrbit = Boolean(transitionToVictoryOrbit);
    this._inCombatArena = false;
    this._returnMode = CAMERA_MODES.EXPLORE;
    this._setBackgroundBlur(false, 0);
    this._mode = CAMERA_MODES.CHEST_VICTORY_DOLLY;
  }

  enterVictoryOrbit(focusPos = null) {
    const v = this._victoryOrbit;
    if (!copyPosLike(focusPos, v.focusPos, 0)) {
      v.focusPos.copy(this._heroPos);
    }
    // Zero-snap azimuth derived directly from the camera's exact current world position!
    const dx = this._currentPos.x - v.focusPos.x;
    const dz = this._currentPos.z - v.focusPos.z;
    v.angle = Math.hypot(dx, dz) > 0.05 ? Math.atan2(dx, dz) : 0;
    v.elapsed = 0;
    this._sequence.active = false;
    this._setBackgroundBlur(false, 0);
    this._mode = CAMERA_MODES.VICTORY_ORBIT;
  }

  /**
   * Reusable declarative shot track (e.g. WaveSpawnReveal or custom beats).
   * Each shot: `{ lookTarget, offset, fov, holdSec, transitionSec, trauma, fovPulse, events }`.
   */
  playSequence(shots, onComplete = null) {
    if (!Array.isArray(shots) || shots.length === 0) return;
    const s = this._sequence;
    s.active = true;
    s.shots = shots;
    s.shotIndex = 0;
    s.shotElapsed = 0;
    s.onComplete = onComplete;
    s.eventFlags.length = 0;
    s.prevReturnMode = this._inCombatArena ? CAMERA_MODES.COMBAT_ARENA : CAMERA_MODES.EXPLORE;
  }

  skipSequence() {
    if (!this._sequence.active) return;
    const cb = this._sequence.onComplete;
    this._sequence.active = false;
    this._sequence.shots = null;
    this._sequence.onComplete = null;
    if (typeof cb === 'function') cb();
  }

  // ==========================================================================
  // Uniform Lifecycle Methods (fixedUpdate, update, reset, dispose)
  // ==========================================================================

  fixedUpdate(_fixedDt) {
    // Camera runs strictly in presentation update() after movement & collision resolution.
  }

  /**
   * Main per-frame camera update. Call strictly AFTER player/enemy movement & collision
   * and BEFORE DiegeticOverlay.update() and renderer.render().
   *
   * Supports both Wave-1 uniform lifecycle signature `update(realDt, scaledDt, alpha)` AND
   * `update(realDt, scaledDt, frameContext)` (or `update(realDt, scaledDt, alpha, frameContext)`).
   *
   * @param {number} realDt Unscaled real delta time (seconds)
   * @param {number} [scaledDt=realDt] Hitstop-scaled simulation delta time (seconds)
   * @param {object | number | null} [ctxOrAlpha=null] Optional frameContext object or render alpha
   * @param {object | null} [maybeCtx=null] Optional frameContext when 3rd arg is alpha
   */
  update(realDt, scaledDt = realDt, ctxOrAlpha = null, maybeCtx = null) {
    const rDt = Number.isFinite(realDt) && realDt > 0 ? Math.min(realDt, 0.1) : 0;
    const sDt = Number.isFinite(scaledDt) && scaledDt >= 0 ? Math.min(scaledDt, 0.1) : rDt;
    const frameCtx =
      ctxOrAlpha && typeof ctxOrAlpha === 'object'
        ? ctxOrAlpha
        : maybeCtx && typeof maybeCtx === 'object'
          ? maybeCtx
          : null;

    this._realTime += rDt;

    // 1. Sync latest Hero / Aim / Boss state (zero allocations)
    this._syncContext(frameCtx);

    // 2. Evaluate active sequence or priority mode to populate _desiredPos, _desiredLook, _desiredFov, _desiredRollRad
    let posSmoothTime = this._cfg.modes.EXPLORE.posSmoothTime;
    let lookSmoothTime = this._cfg.modes.EXPLORE.lookSmoothTime;
    let fovSmoothTime = this._cfg.modes.EXPLORE.fovSmoothTime;
    let rollSmoothTime = this._cfg.modes.EXPLORE.rollSmoothTime;
    let springDt = sDt;

    if (this._sequence.active) {
      springDt = rDt;
      const times = this._updateSequence(rDt);
      posSmoothTime = times.pos;
      lookSmoothTime = times.look;
      fovSmoothTime = times.fov;
      rollSmoothTime = times.roll;
    } else {
      switch (this._mode) {
        case CAMERA_MODES.DIALOGUE: {
          springDt = rDt;
          const cfg = this._cfg.modes.DIALOGUE;
          this._updateDialogue(rDt);
          posSmoothTime = cfg.posSmoothTime;
          lookSmoothTime = cfg.lookSmoothTime;
          fovSmoothTime = cfg.fovSmoothTime;
          rollSmoothTime = cfg.rollSmoothTime;
          break;
        }
        case CAMERA_MODES.COMBAT_ARENA: {
          springDt = this._shieldShatterBeat.active ? rDt : sDt;
          const cfg = this._cfg.modes.COMBAT_ARENA;
          this._updateCombatArena(sDt, rDt, frameCtx);
          posSmoothTime = this._shieldShatterBeat.active ? 0.11 : cfg.posSmoothTime;
          lookSmoothTime = this._shieldShatterBeat.active ? 0.10 : cfg.lookSmoothTime;
          fovSmoothTime = cfg.fovSmoothTime;
          rollSmoothTime = cfg.rollSmoothTime;
          break;
        }
        case CAMERA_MODES.PORTAL_TRANSITION: {
          springDt = rDt;
          const cfg = this._cfg.modes.PORTAL_TRANSITION;
          const phaseTimes = this._updatePortalTransition(rDt);
          posSmoothTime = phaseTimes.pos;
          lookSmoothTime = cfg.lookSmoothTime;
          fovSmoothTime = phaseTimes.fov;
          rollSmoothTime = cfg.rollSmoothTime;
          break;
        }
        case CAMERA_MODES.BOSS_REVEAL: {
          springDt = rDt;
          this._updateBossReveal(rDt);
          posSmoothTime = 0.20;
          lookSmoothTime = 0.16;
          fovSmoothTime = 0.16;
          rollSmoothTime = 0.16;
          break;
        }
        case CAMERA_MODES.D20_CRIT: {
          springDt = rDt;
          const times = this._updateD20Crit(rDt);
          posSmoothTime = times.pos;
          lookSmoothTime = times.look;
          fovSmoothTime = times.fov;
          rollSmoothTime = 0.10;
          break;
        }
        case CAMERA_MODES.CHEST_VICTORY_DOLLY: {
          springDt = rDt;
          this._updateChestVictoryDolly(rDt);
          posSmoothTime = 0.22;
          lookSmoothTime = 0.16;
          fovSmoothTime = 0.18;
          rollSmoothTime = 0.18;
          break;
        }
        case CAMERA_MODES.VICTORY_ORBIT: {
          springDt = rDt;
          const cfg = this._cfg.modes.VICTORY_ORBIT;
          this._updateVictoryOrbit(rDt);
          posSmoothTime = cfg.posSmoothTime;
          lookSmoothTime = cfg.lookSmoothTime;
          fovSmoothTime = 0.30;
          rollSmoothTime = 0.25;
          break;
        }
        case CAMERA_MODES.EXPLORE:
        default: {
          springDt = sDt;
          const cfg = this._cfg.modes.EXPLORE;
          this._updateExplore(sDt);
          posSmoothTime = cfg.posSmoothTime;
          lookSmoothTime = cfg.lookSmoothTime;
          fovSmoothTime = cfg.fovSmoothTime;
          rollSmoothTime = cfg.rollSmoothTime;
          break;
        }
      }
    }

    // Enforce accessibility roll clamp
    if (this._reduceShake) {
      this._desiredRollRad = 0;
    }

    // 3. Integrate exact closed-form critically-damped springs (zero overshoot, FPS-independent)
    smoothDampVec3(this._currentPos, this._desiredPos, this._posVel, posSmoothTime, springDt);
    smoothDampVec3(this._currentLook, this._desiredLook, this._lookVel, lookSmoothTime, springDt);
    this._currentFov = smoothDampScalar(
      this._currentFov,
      this._desiredFov,
      this._fovVel,
      fovSmoothTime,
      rDt
    );
    this._currentRollRad = smoothDampScalar(
      this._currentRollRad,
      this._desiredRollRad,
      this._rollVel,
      rollSmoothTime,
      rDt
    );

    // 4. Advance additive FOV pulse envelope (realDt) & update projection matrix only when dirty
    this._updateFovPulse(rDt);
    const fovFinal = clamp(
      this._currentFov + this._fovPulse.value,
      this._cfg.fovClamp[0],
      this._cfg.fovClamp[1]
    );
    if (Math.abs(this.camera.fov - fovFinal) > 0.015) {
      this.camera.fov = fovFinal;
      this.camera.updateProjectionMatrix();
    }

    // 5. Commit base camera transform from springs
    this.camera.position.copy(this._currentPos);
    this.camera.up.set(0, 1, 0);
    this.camera.lookAt(this._currentLook);

    // 6. Post-follow unscaled-time trauma² shake, directional kick & Dutch roll
    this._shake.applyToCamera(this.camera, rDt, this._currentRollRad);

    // 7. Refresh world matrix immediately so DiegeticOverlay has ZERO 1-frame UI lag
    this.camera.updateMatrixWorld();

    // 8. Run foreground OcclusionFader (10 Hz check + 60fps smooth alpha damping)
    if (this._occlusionFader) {
      this._occlusionFader.update(rDt, this.camera.position, this._heroPos);
    }
  }

  /**
   * Post-camera zero-GC world-to-screen projection for DiegeticOverlay.
   *
   * @param {{ x: number, y: number, z: number }} worldPos
   * @param {object} [out=this._projOut]
   * @returns {{ x: number, y: number, visible: boolean, onScreen: boolean, ndcX: number, ndcY: number, ndcZ: number }}
   */
  projectWorldToScreen(worldPos, out = this._projOut) {
    return projectWorldToScreen(
      this.camera,
      worldPos,
      this._viewportW,
      this._viewportH,
      this._projScratch,
      out
    );
  }

  /**
   * Zero-GC runtime telemetry snapshot for RuntimeBridge (`window.__QA__`).
   * @param {object} [out=this._telemetry]
   * @returns {{ mode: string, fov: number, trauma: number, pos: { x: number, y: number, z: number }, dutchRollDeg: number }}
   */
  getTelemetry(out = this._telemetry) {
    out.mode = this._mode;
    out.fov = Number(this.camera.fov.toFixed(2));
    out.trauma = Number(this._shake.trauma.toFixed(3));
    out.pos.x = Number(this.camera.position.x.toFixed(3));
    out.pos.y = Number(this.camera.position.y.toFixed(3));
    out.pos.z = Number(this.camera.position.z.toFixed(3));
    out.dutchRollDeg = Number((this._currentRollRad * RAD2DEG).toFixed(2));
    return out;
  }

  /**
   * Reset all camera state cleanly for replay (`Tekrar Oyna`).
   */
  reset() {
    this._bossActive = false;
    this._trackedEnemies.clear();
    this._inCombatArena = false;
    this._shieldShatterBeat.active = false;
    this.snapTo(WORLD_LAYOUT.playerSpawn, WORLD_IDS.LIGHT_SANCTUARY);
    if (this._occlusionFader) {
      this._occlusionFader.reset();
    }
  }

  /**
   * Unsubscribe from EventBus and release resources.
   */
  dispose() {
    for (let i = 0; i < this._unsubs.length; i++) {
      this._unsubs[i]();
    }
    this._unsubs.length = 0;
    this._trackedEnemies.clear();
    this._setBackgroundBlur(false, 0);
  }

  // ==========================================================================
  // Internal Mode Updaters (Zero Heap Allocations)
  // ==========================================================================

  _updateExplore(simDt) {
    const cfg = this._cfg.modes.EXPLORE;
    const preset = isMirrorWorld(this._activeWorld) ? cfg.mirror : cfg.light;

    this._updateDeadzoneAndLead(simDt, cfg.deadzoneRadius, cfg.maxLookAhead);

    const worldRadius = this._getWorldRadius();
    this._boundsScratch.x = this._anchorXZ.x;
    this._boundsScratch.z = this._anchorXZ.z;
    this._applySoftBounds(this._boundsScratch, worldRadius);

    computeResponsiveLens(this._aspect, preset.fov, this._lensOut, this._cfg.responsiveLens);

    const leadFrac = this._cfg.lookAhead.posLeadFraction ?? 0.62;
    const xSway = this._reduceShake
      ? 0
      : clamp(this._boundsScratch.x / Math.max(1, worldRadius), -1, 1) * (cfg.xSwayMax ?? 0.65);

    const baseY = this._heroPos.y * 0.45;
    this._desiredLook.set(
      this._boundsScratch.x + this._smoothedLead.x,
      baseY + preset.lookAtY,
      this._boundsScratch.z + this._smoothedLead.z
    );
    this._desiredPos.set(
      this._boundsScratch.x + this._smoothedLead.x * leadFrac + preset.offset[0] * this._lensOut.distMult + xSway,
      baseY + preset.offset[1] * this._lensOut.distMult,
      this._boundsScratch.z + this._smoothedLead.z * leadFrac + preset.offset[2] * this._lensOut.distMult
    );
    this._desiredFov = this._lensOut.vFov;
    this._desiredRollRad = 0;
  }

  _updateDialogue(realDt) {
    const cfg = this._cfg.modes.DIALOGUE;
    this._dialogueElapsed += realDt;

    const midX = lerp(this._heroPos.x, this._dialogueNpcPos.x, 0.52);
    const midY = lerp(this._heroPos.y, this._dialogueNpcPos.y, 0.52);
    const midZ = lerp(this._heroPos.z, this._dialogueNpcPos.z, 0.52);

    // Choose ±18° yaw side that opens BOTH Hero & NPC faces cleanly to the lens
    const ux = this._dialogueNpcPos.x - this._heroPos.x;
    const side = ux >= 0 ? 1 : -1;
    const yawRad = (cfg.yawOffsetDeg ?? 18.0) * DEG2RAD;
    const r = cfg.horizRadius ?? 7.4;
    const offX = side * Math.sin(yawRad) * r;
    const offZ = Math.cos(yawRad) * r;
    const offY = cfg.offsetY ?? 4.6;

    computeResponsiveLens(this._aspect, cfg.fov, this._lensOut, this._cfg.responsiveLens);

    // Subtle living figure-8 lens breathing (disabled when reduceShake)
    let breathX = 0;
    let breathY = 0;
    if (!this._reduceShake) {
      breathX = Math.sin(this._dialogueElapsed * 0.55) * 0.045;
      breathY = Math.sin(this._dialogueElapsed * 1.1) * 0.025;
    }

    // Lower lookAtY so both characters frame cleanly above the bottom Art-Nouveau card
    const isPortrait = this._aspect < 1.0;
    const lookY = isPortrait ? cfg.lookAtYPortrait : cfg.lookAtYDesktop;

    this._desiredLook.set(midX, midY + lookY, midZ);
    this._desiredPos.set(
      midX + offX * this._lensOut.distMult + breathX,
      midY + offY * this._lensOut.distMult + breathY,
      midZ + offZ * this._lensOut.distMult
    );
    this._desiredFov = this._lensOut.vFov;
    this._desiredRollRad = 0;
  }

  _updateCombatArena(simDt, realDt, frameCtx) {
    const cfg = this._cfg.modes.COMBAT_ARENA;
    this._updateDeadzoneAndLead(simDt, cfg.deadzoneRadius, cfg.maxLookAhead);

    // 1. Collect weighted group centroid guaranteeing Hero anchor >= 54%
    const heroW = cfg.heroWeight ?? 1.0;
    let otherSumX = 0;
    let otherSumZ = 0;
    let otherW = 0;

    // Resolve boss position
    let hasBoss = false;
    const bossRef = (frameCtx && frameCtx.boss) || (this._getBoss ? this._getBoss() : null);
    if (bossRef && bossRef.alive !== false && (bossRef.hp === undefined || bossRef.hp > 0)) {
      if (copyPosLike(bossRef.pos || bossRef.position || bossRef, this._tmpVecA, 0)) {
        this._bossPos.copy(this._tmpVecA);
        this._bossActive = true;
        hasBoss = true;
      }
    } else if (this._bossActive) {
      hasBoss = true;
    }

    if (hasBoss) {
      const bdx = this._bossPos.x - this._heroPos.x;
      const bdz = this._bossPos.z - this._heroPos.z;
      if (bdx * bdx + bdz * bdz <= 18.0 * 18.0) {
        const bw = cfg.bossWeight ?? 0.65;
        otherSumX += this._bossPos.x * bw;
        otherSumZ += this._bossPos.z * bw;
        otherW += bw;
      }
      // Subtle circular-arena gravity anchor during boss fights
      const aw = cfg.arenaCenterWeight ?? 0.18;
      otherSumX += this._arenaCenter.x * aw;
      otherSumZ += this._arenaCenter.z * aw;
      otherW += aw;
    }

    // Living minions within 14 m (capped total weight <= minionWeightCap)
    const enemiesList = (frameCtx && frameCtx.enemies) || (this._getEnemies ? this._getEnemies() : null);
    const mwRaw = cfg.minionWeight ?? 0.25;
    const mwCap = cfg.minionWeightCap ?? 0.85;
    let mSumX = 0;
    let mSumZ = 0;
    let mCount = 0;

    if (Array.isArray(enemiesList)) {
      for (let i = 0; i < enemiesList.length; i++) {
        const e = enemiesList[i];
        if (!e || e.alive === false || (typeof e.hp === 'number' && e.hp <= 0)) continue;
        const ep = e.pos || e.position || e;
        if (typeof ep.x !== 'number' || typeof ep.z !== 'number') continue;
        const dx = ep.x - this._heroPos.x;
        const dz = ep.z - this._heroPos.z;
        if (dx * dx + dz * dz <= 14.0 * 14.0) {
          mSumX += ep.x;
          mSumZ += ep.z;
          mCount += 1;
        }
      }
    } else if (this._trackedEnemies.size > 0) {
      for (const ep of this._trackedEnemies.values()) {
        const dx = ep.x - this._heroPos.x;
        const dz = ep.z - this._heroPos.z;
        if (dx * dx + dz * dz <= 14.0 * 14.0) {
          mSumX += ep.x;
          mSumZ += ep.z;
          mCount += 1;
        }
      }
    }

    if (mCount > 0) {
      const mTotalW = Math.min(mwCap, mCount * mwRaw);
      otherSumX += (mSumX / mCount) * mTotalW;
      otherSumZ += (mSumZ / mCount) * mTotalW;
      otherW += mTotalW;
    }

    // Cap non-hero total weight to 0.85 * heroW so hero weight is ALWAYS >= 54%
    const maxOtherW = heroW * 0.85;
    if (otherW > maxOtherW && otherW > 1e-5) {
      const scale = maxOtherW / otherW;
      otherSumX *= scale;
      otherSumZ *= scale;
      otherW = maxOtherW;
    }

    const totalW = heroW + otherW;
    let cx = (this._anchorXZ.x * heroW + otherSumX) / totalW;
    let cz = (this._anchorXZ.z * heroW + otherSumZ) / totalW;

    // 2. Dynamic frustum pull-back (13.72 m -> 16.70 m) keeping Hero + Boss + minions framed
    let maxR = Math.hypot(this._heroPos.x - cx, this._heroPos.z - cz);
    if (hasBoss) {
      const br = Math.hypot(this._bossPos.x - cx, this._bossPos.z - cz) + 1.4;
      if (br > maxR) maxR = br;
    }
    if (Array.isArray(enemiesList)) {
      for (let i = 0; i < enemiesList.length; i++) {
        const e = enemiesList[i];
        if (!e || e.alive === false || (typeof e.hp === 'number' && e.hp <= 0)) continue;
        const ep = e.pos || e.position || e;
        if (typeof ep.x !== 'number' || typeof ep.z !== 'number') continue;
        const distHero = Math.hypot(ep.x - this._heroPos.x, ep.z - this._heroPos.z);
        if (distHero <= 15.0) {
          const er = Math.hypot(ep.x - cx, ep.z - cz) + 0.8;
          if (er > maxR) maxR = er;
        }
      }
    } else if (this._trackedEnemies.size > 0) {
      for (const ep of this._trackedEnemies.values()) {
        const distHero = Math.hypot(ep.x - this._heroPos.x, ep.z - this._heroPos.z);
        if (distHero <= 15.0) {
          const er = Math.hypot(ep.x - cx, ep.z - cz) + 0.8;
          if (er > maxR) maxR = er;
        }
      }
    }

    const rGroup = clamp(maxR, 3.2, 11.0);
    const pad = cfg.frustumPadding ?? 1.28;
    const midFovRad = ((cfg.minFov + cfg.maxFov) * 0.5) * DEG2RAD;
    const tanHalfV = Math.tan(midFovRad * 0.5);
    const tanHalfH = tanHalfV * clamp(this._aspect, 0.45, 2.5);
    const dReq = Math.max(
      cfg.minDist,
      (rGroup * pad) / Math.max(0.15, tanHalfV),
      (rGroup * pad) / Math.max(0.15, tanHalfH)
    );
    const targetDist = clamp(dReq, cfg.minDist, cfg.maxDist);

    // Dedicated critically-damped scalar spring on arena zoom distance (prevents jolts on kills)
    this._arenaDistCurrent = smoothDampScalar(
      this._arenaDistCurrent,
      targetDist,
      this._arenaDistVel,
      cfg.distSmoothTime ?? 0.42,
      simDt > 0 ? simDt : realDt
    );

    const tZoom = clamp(
      (this._arenaDistCurrent - cfg.minDist) / Math.max(0.01, cfg.maxDist - cfg.minDist),
      0,
      1
    );

    let offY = lerp(cfg.minOffset[1], cfg.maxOffset[1], tZoom);
    let offZ = lerp(cfg.minOffset[2], cfg.maxOffset[2], tZoom);
    let baseFov = lerp(cfg.minFov, cfg.maxFov, tZoom);

    // 3. Shield-Shatter climax framing beat (Trait #9: 95 ms hitstop squeeze -> explosive release!)
    const sb = this._shieldShatterBeat;
    if (sb.active) {
      sb.elapsed += realDt;
      if (sb.elapsed < sb.releaseAtSec) {
        // Pull focus 35% toward Boss dais with -16% distance squeeze & -4° FOV
        cx = lerp(cx, sb.bossPos.x, 0.35);
        cz = lerp(cz, sb.bossPos.z, 0.35);
        offY *= 0.84;
        offZ *= 0.84;
        baseFov -= this._reduceShake ? 1.5 : 4.0;
      } else {
        if (!sb.released) {
          sb.released = true;
          const pulse = this._cfg.fovPulses.shieldShatter;
          this.addFovPulse(pulse.deltaFov, pulse.attackSec, pulse.decaySec);
          this._shake.addTrauma(0.76);
          const rx = this._heroPos.x - sb.bossPos.x;
          const rz = this._heroPos.z - sb.bossPos.z;
          const rLen = Math.hypot(rx, rz);
          if (rLen > 0.05) {
            this._shake.addDirectionalKick(rx / rLen, 0.2, rz / rLen, 0.32);
          } else {
            this._shake.addDirectionalKick(0, 0.3, 1, 0.32);
          }
        }
        const backT = easeOutCubic((sb.elapsed - sb.releaseAtSec) / Math.max(0.05, sb.durationSec - sb.releaseAtSec));
        cx = lerp(lerp(cx, sb.bossPos.x, 0.35), cx, backT);
        cz = lerp(lerp(cz, sb.bossPos.z, 0.35), cz, backT);
        if (sb.elapsed >= sb.durationSec) {
          sb.active = false;
        }
      }
    }

    // Soft confinement inside circular Mirror Arena
    this._boundsScratch.x = cx;
    this._boundsScratch.z = cz;
    this._applySoftBounds(this._boundsScratch, Math.max(this._arenaRadius, this._getWorldRadius()));

    computeResponsiveLens(this._aspect, baseFov, this._lensOut, this._cfg.responsiveLens);

    const combatLeadScale = 0.6;
    const leadX = this._smoothedLead.x * combatLeadScale;
    const leadZ = this._smoothedLead.z * combatLeadScale;
    const posLeadFrac = this._cfg.lookAhead.posLeadFraction ?? 0.62;

    this._desiredLook.set(
      this._boundsScratch.x + leadX,
      this._heroPos.y * 0.3 + cfg.lookAtY,
      this._boundsScratch.z + leadZ
    );
    this._desiredPos.set(
      this._boundsScratch.x + leadX * posLeadFrac,
      this._heroPos.y * 0.3 + offY * this._lensOut.distMult,
      this._boundsScratch.z + leadZ * posLeadFrac + offZ * this._lensOut.distMult
    );
    this._desiredFov = this._lensOut.vFov;
    this._desiredRollRad = 0;
  }

  _updatePortalTransition(realDt) {
    const p = this._portal;
    const cfg = this._cfg.modes.PORTAL_TRANSITION;
    const beats = PORTAL_CONFIG.beats;
    const exploreCfg = this._cfg.modes.EXPLORE;
    const targetPreset = isMirrorWorld(p.toWorld) ? exploreCfg.mirror : exploreCfg.light;
    const targetDist = Math.hypot(targetPreset.offset[1], targetPreset.offset[2]);
    const targetPitchRad = Math.atan2(targetPreset.offset[1], targetPreset.offset[2]);
    const targetBaseFov = targetPreset.fov;

    p.elapsed += realDt;
    const t = p.elapsed;
    const scale = p.durationSec / PORTAL_CONFIG.totalDurationSec;

    const t1 = beats.raiseEndSec * scale;      // 0.25 s
    const t2 = beats.chargeEndSec * scale;     // 0.50 s
    const tWave = beats.waveStartSec * scale;  // 0.50 s
    const tSwap = beats.swapPeakSec * scale;   // 0.72 s
    const tBorder = beats.borderSnapSec * scale; // 0.82 s
    const tWaveEnd = 0.90 * scale;             // 0.90 s
    const t4End = 1.05 * scale;                // 1.05 s

    const chargeDist = Math.hypot(cfg.chargeOffset[1], cfg.chargeOffset[2]); // 8.43 m
    const chargePitchRad = Math.atan2(cfg.chargeOffset[1], cfg.chargeOffset[2]); // ~33.9°
    const dutchRad = this._reduceShake ? 0 : (cfg.dutchRollDeg ?? 8.0) * DEG2RAD;
    const reboundRad = this._reduceShake ? 0 : (cfg.reboundRollDeg ?? -2.5) * DEG2RAD;
    const chargeFov = this._reduceShake ? targetBaseFov - 1.5 : cfg.chargeFov;
    const punchFov = this._reduceShake ? targetBaseFov + 3.0 : cfg.punchFov;

    let dist = targetDist;
    let pitchRad = targetPitchRad;
    let baseFov = targetBaseFov;
    let rollRad = 0;
    let posSmooth = cfg.posSmoothTime;
    let fovSmooth = cfg.fovPunchSmoothTime;

    if (t < t1) {
      // Beat 1 (0.00 -> 0.25s): Artifact Raise — Dolly-In + +8° Dutch Roll
      const u = easeOutCubic(t / Math.max(0.01, t1));
      dist = lerp(p.startDist, 9.8, u);
      pitchRad = lerp(p.startPitchRad, 35.0 * DEG2RAD, u);
      baseFov = lerp(p.startFov, this._reduceShake ? targetBaseFov - 1.0 : 37.0, u);
      rollRad = lerp(0, dutchRad, u);
      fovSmooth = 0.12;
    } else if (t < t2) {
      // Beat 2 (0.25 -> 0.50s): Charge Shake & Rim Flare
      const u = easeInQuad((t - t1) / Math.max(0.01, t2 - t1));
      dist = lerp(9.8, chargeDist, u);
      pitchRad = lerp(35.0 * DEG2RAD, chargePitchRad, u);
      baseFov = lerp(this._reduceShake ? targetBaseFov - 1.0 : 37.0, chargeFov, u);
      rollRad = dutchRad;
      this._shake.setTraumaFloor(0.28 * u);
      fovSmooth = 0.10;
    } else if (t < tWaveEnd) {
      // Beat 3 (0.50 -> 0.90s): Refracting Warp Bubble + Radial Ground Ripple + FOV Kick (+11°)
      if (!p.waveStartFired && t >= tWave) {
        p.waveStartFired = true;
        this._shake.addTrauma(0.55);
        this._shake.addDirectionalKick(0, -0.4, 1.0, 0.22);
        if (this._bus) {
          this._bus.emit(EVENTS.CAMERA_PORTAL_WAVE_START, {
            toWorld: p.toWorld,
            originX: p.origin.x,
            originZ: p.origin.z,
          });
        }
      }
      if (!p.swapPeakFired && t >= tSwap) {
        p.swapPeakFired = true;
        this._activeWorld = p.toWorld;
        if (this._occlusionFader) {
          this._occlusionFader.setActiveWorld(p.toWorld);
        }
        if (this._bus) {
          this._bus.emit(EVENTS.CAMERA_PORTAL_SWAP_PEAK, { toWorld: p.toWorld });
        }
      }
      if (!p.borderSnapFired && t >= tBorder) {
        p.borderSnapFired = true;
        if (this._bus) {
          this._bus.emit(EVENTS.CAMERA_MIRROR_BORDER_SNAP, {
            enteringMirror: isMirrorWorld(p.toWorld),
          });
        }
      }

      const u = easeOutQuint((t - t2) / Math.max(0.01, tWaveEnd - t2));
      dist = lerp(chargeDist, 11.4, u);
      pitchRad = lerp(chargePitchRad, 39.2 * DEG2RAD, u);
      baseFov = lerp(chargeFov, punchFov, u);
      rollRad = lerp(dutchRad, reboundRad, u);
      fovSmooth = cfg.fovPunchSmoothTime;
    } else if (t < t4End) {
      // Beat 4 (0.90 -> 1.05s): Cracked-Mirror Border Snap & Recovery
      if (!p.borderSnapFired) {
        p.borderSnapFired = true;
        if (this._bus) {
          this._bus.emit(EVENTS.CAMERA_MIRROR_BORDER_SNAP, {
            enteringMirror: isMirrorWorld(p.toWorld),
          });
        }
      }
      const u = easeOutCubic((t - tWaveEnd) / Math.max(0.01, t4End - tWaveEnd));
      dist = lerp(11.4, targetDist, u);
      pitchRad = lerp(39.2 * DEG2RAD, targetPitchRad, u);
      baseFov = lerp(punchFov, targetBaseFov + (this._reduceShake ? 0.5 : 2.0), u);
      rollRad = lerp(reboundRad, 0, u);
      posSmooth = cfg.settleSmoothTime;
      fovSmooth = 0.18;
    } else {
      // Beat 5 (1.05 -> 1.25s): Camera Settle & Smooth Velocity Handoff
      const u = easeOutCubic((t - t4End) / Math.max(0.01, p.durationSec - t4End));
      dist = targetDist;
      pitchRad = targetPitchRad;
      baseFov = lerp(targetBaseFov + (this._reduceShake ? 0.5 : 2.0), targetBaseFov, u);
      rollRad = 0;
      posSmooth = cfg.settleSmoothTime;
      fovSmooth = 0.24;
    }

    computeResponsiveLens(this._aspect, baseFov, this._lensOut, this._cfg.responsiveLens);

    const effDist = dist * this._lensOut.distMult;
    const offY = Math.sin(pitchRad) * effDist;
    const offZ = Math.cos(pitchRad) * effDist;

    // Anchor on hero (blending slightly with portal origin)
    const fx = lerp(this._heroPos.x, p.origin.x, 0.25);
    const fz = lerp(this._heroPos.z, p.origin.z, 0.25);
    this._desiredLook.set(fx, this._heroPos.y * 0.4 + cfg.lookAtY, fz);
    this._desiredPos.set(fx, this._heroPos.y * 0.4 + offY, fz + offZ);
    this._desiredFov = this._lensOut.vFov;
    this._desiredRollRad = rollRad;

    if (t >= p.durationSec) {
      // Ensure all 3 beats fired even on large frame skips
      if (!p.waveStartFired && this._bus) {
        p.waveStartFired = true;
        this._bus.emit(EVENTS.CAMERA_PORTAL_WAVE_START, {
          toWorld: p.toWorld,
          originX: p.origin.x,
          originZ: p.origin.z,
        });
      }
      if (!p.swapPeakFired) {
        p.swapPeakFired = true;
        this._activeWorld = p.toWorld;
        if (this._occlusionFader) this._occlusionFader.setActiveWorld(p.toWorld);
        if (this._bus) this._bus.emit(EVENTS.CAMERA_PORTAL_SWAP_PEAK, { toWorld: p.toWorld });
      }
      if (!p.borderSnapFired && this._bus) {
        p.borderSnapFired = true;
        this._bus.emit(EVENTS.CAMERA_MIRROR_BORDER_SNAP, {
          enteringMirror: isMirrorWorld(p.toWorld),
        });
      }
      this._anchorXZ.x = this._heroPos.x;
      this._anchorXZ.z = this._heroPos.z;
      this._mode = this._inCombatArena ? CAMERA_MODES.COMBAT_ARENA : CAMERA_MODES.EXPLORE;
    }

    return { pos: posSmooth, fov: fovSmooth };
  }

  _updateBossReveal(realDt) {
    const br = this._bossReveal;
    const cfg = this._cfg.modes.BOSS_REVEAL;
    br.elapsed += realDt;

    const holdEnd = cfg.glideSec + cfg.holdSec;

    if (br.elapsed >= 0.55 && !br.roarFired) {
      br.roarFired = true;
      this._shake.addTrauma(0.36);
      this.addFovPulse(4.0, 0.08, 0.32);
    }

    if (br.elapsed < holdEnd) {
      // Tight low-angle telephoto push-in framing Boss inside glowing coral Voronoi shield
      computeResponsiveLens(this._aspect, cfg.fov, this._lensOut, this._cfg.responsiveLens);
      this._desiredLook.set(br.targetPos.x, br.targetPos.y + cfg.lookAtY, br.targetPos.z);
      this._desiredPos.set(
        br.targetPos.x + cfg.offset[0] * this._lensOut.distMult,
        br.targetPos.y + cfg.offset[1] * this._lensOut.distMult,
        br.targetPos.z + cfg.offset[2] * this._lensOut.distMult
      );
      this._desiredFov = this._lensOut.vFov;
      this._desiredRollRad = 0;
    } else if (br.elapsed < cfg.totalSec) {
      // Smooth spring release back out into full Combat Arena framing
      this._updateCombatArena(realDt, realDt, null);
    } else {
      this._mode = this._inCombatArena ? CAMERA_MODES.COMBAT_ARENA : CAMERA_MODES.EXPLORE;
    }
  }

  _updateD20Crit(realDt) {
    const d = this._d20Crit;
    const cfg = this._cfg.modes.D20_CRIT;
    d.elapsed += realDt;

    if (d.subMode === 'chest_roll') {
      // Sub-Mode B: Chest D20 Sunburst Modal + Wiggle + Golden God-Ray Burst & Rising Relic Crane
      const cx = d.targetPos.x;
      const cy = d.targetPos.y;
      const cz = d.targetPos.z;
      const midX = lerp(this._heroPos.x, cx, 0.65);
      const midZ = lerp(this._heroPos.z, cz, 0.65);

      if (d.stage === 'suspense') {
        computeResponsiveLens(this._aspect, cfg.chestFov, this._lensOut, this._cfg.responsiveLens);
        this._desiredLook.set(midX, cy + cfg.chestLookAtStartY, midZ);
        this._desiredPos.set(
          midX + cfg.chestOffset[0] * this._lensOut.distMult,
          cy + cfg.chestOffset[1] * this._lensOut.distMult,
          midZ + cfg.chestOffset[2] * this._lensOut.distMult
        );
        this._desiredFov = this._lensOut.vFov;
        this._desiredRollRad = 0;
        return { pos: 0.28, look: 0.22, fov: 0.24 };
      }

      // Stage 2: Anticipation Wiggle (0.00 -> 0.32s)
      if (d.elapsed < 0.32) {
        const u = easeInQuad(d.elapsed / 0.32);
        const pull = lerp(1.0, 0.90, u);
        computeResponsiveLens(
          this._aspect,
          lerp(cfg.chestFov, cfg.chestFov - 2.0, u),
          this._lensOut,
          this._cfg.responsiveLens
        );
        this._shake.setTraumaFloor(0.18 * u);
        this._desiredLook.set(cx, cy + cfg.chestLookAtStartY, cz);
        this._desiredPos.set(
          cx + cfg.chestOffset[0] * pull * this._lensOut.distMult,
          cy + cfg.chestOffset[1] * pull * this._lensOut.distMult,
          cz + cfg.chestOffset[2] * pull * this._lensOut.distMult
        );
        this._desiredFov = this._lensOut.vFov;
        this._desiredRollRad = 0;
        return { pos: 0.16, look: 0.14, fov: 0.14 };
      }

      // Stage 3: Magic Burst, God-Ray Pillar & Rising Relic Crane (0.32 -> 2.15s)
      if (!d.burstFired) {
        d.burstFired = true;
        this._shake.addTrauma(0.45);
        this.addFovPulse(5.0, 0.06, 0.35);
        this._shake.addDirectionalKick(0, 1, 0, 0.16);
      }

      const craneT = easeOutCubic((d.elapsed - 0.32) / 1.63);
      const yawRad = lerp(-5.0, 9.0, craneT) * DEG2RAD;
      const horizR = Math.hypot(cfg.chestOffset[0], cfg.chestOffset[2]) * this._lensOut.distMult;
      const lookY = lerp(cfg.chestLookAtStartY, cfg.chestLookAtEndY, craneT);

      computeResponsiveLens(this._aspect, cfg.chestFov, this._lensOut, this._cfg.responsiveLens);
      this._desiredLook.set(cx, cy + lookY, cz);
      this._desiredPos.set(
        cx + Math.sin(yawRad) * horizR,
        cy + lerp(cfg.chestOffset[1], cfg.chestOffset[1] + 0.55, craneT) * this._lensOut.distMult,
        cz + Math.cos(yawRad) * horizR
      );
      this._desiredFov = this._lensOut.vFov;
      this._desiredRollRad = 0;

      if (d.elapsed >= 2.15) {
        if (d.transitionToVictory) {
          this.enterVictoryOrbit(d.targetPos);
        } else {
          this._mode = CAMERA_MODES.EXPLORE;
        }
      }
      return { pos: 0.26, look: 0.22, fov: 0.22 };
    }

    // Sub-Mode A: `combat_crit` (Natural 20 Crit / Boss Phase Break)
    const midX = lerp(this._heroPos.x, d.targetPos.x, 0.55);
    const midY = lerp(this._heroPos.y, d.targetPos.y, 0.55);
    const midZ = lerp(this._heroPos.z, d.targetPos.z, 0.55);

    if (d.stage === 'suspense') {
      // Holding focused framing while D20 boss_crit modal spins
      computeResponsiveLens(this._aspect, cfg.combatFovSqueeze + 2.0, this._lensOut, this._cfg.responsiveLens);
      this._desiredLook.set(midX, midY + 1.15, midZ);
      this._desiredPos.set(
        midX + d.strikeSign * cfg.combatOffset[0] * this._lensOut.distMult,
        midY + cfg.combatOffset[1] * this._lensOut.distMult,
        midZ + cfg.combatOffset[2] * this._lensOut.distMult
      );
      this._desiredFov = this._lensOut.vFov;
      this._desiredRollRad = this._reduceShake ? 0 : d.strikeSign * 2.0 * DEG2RAD;
      return { pos: 0.16, look: 0.14, fov: 0.14 };
    }

    // Impact timeline (0.95 s total):
    // 0.00 -> 0.14 s: Freeze Snap-Zoom during 110 ms hitstop
    // 0.14 -> 0.42 s: Impact Release (FOV whip + trauma 0.82 + directional smash)
    // 0.42 -> 0.95 s: Spring Return to CombatArena / Explore
    if (d.elapsed < 0.14) {
      computeResponsiveLens(this._aspect, cfg.combatFovSqueeze, this._lensOut, this._cfg.responsiveLens);
      this._desiredLook.set(midX, midY + 1.15, midZ);
      this._desiredPos.set(
        midX + d.strikeSign * cfg.combatOffset[0] * this._lensOut.distMult,
        midY + cfg.combatOffset[1] * this._lensOut.distMult,
        midZ + cfg.combatOffset[2] * this._lensOut.distMult
      );
      this._desiredFov = this._lensOut.vFov;
      this._desiredRollRad = this._reduceShake
        ? 0
        : d.strikeSign * (cfg.combatDutchRollDeg ?? 3.5) * DEG2RAD;
      return { pos: cfg.posSmoothTime, look: 0.08, fov: 0.06 };
    }

    if (d.elapsed < 0.42) {
      if (!d.impactFired) {
        d.impactFired = true;
        this._shake.addTrauma(0.82);
        const dx = d.targetPos.x - this._heroPos.x;
        const dz = d.targetPos.z - this._heroPos.z;
        const len = Math.hypot(dx, dz);
        if (len > 0.05) {
          this._shake.addDirectionalKick(dx / len, 0.15, dz / len, 0.34);
        } else {
          this._shake.addDirectionalKick(d.strikeSign, 0.15, -0.5, 0.34);
        }
      }
      computeResponsiveLens(this._aspect, cfg.combatFovRelease, this._lensOut, this._cfg.responsiveLens);
      this._desiredLook.set(midX, midY + 1.15, midZ);
      this._desiredPos.set(
        midX + d.strikeSign * cfg.combatOffset[0] * 1.08 * this._lensOut.distMult,
        midY + cfg.combatOffset[1] * 1.08 * this._lensOut.distMult,
        midZ + cfg.combatOffset[2] * 1.08 * this._lensOut.distMult
      );
      this._desiredFov = this._lensOut.vFov;
      this._desiredRollRad = 0;
      return { pos: 0.14, look: 0.12, fov: 0.07 };
    }

    if (d.elapsed < cfg.combatTotalSec) {
      if (this._inCombatArena) {
        this._updateCombatArena(realDt, realDt, null);
      } else {
        this._updateExplore(realDt);
      }
      this._desiredRollRad = 0;
      return { pos: cfg.recoverSmoothTime, look: 0.20, fov: 0.22 };
    }

    this._mode = this._inCombatArena ? CAMERA_MODES.COMBAT_ARENA : CAMERA_MODES.EXPLORE;
    return { pos: cfg.recoverSmoothTime, look: 0.20, fov: 0.22 };
  }

  _updateChestVictoryDolly(realDt) {
    const cd = this._chestDolly;
    const cfg = this._cfg.modes.CHEST_VICTORY_DOLLY;
    cd.elapsed += realDt;

    const holdEnd = cfg.glideSec + cfg.holdSec; // 1.30 s

    // Beat A (0.55 s): white crack-lines spiderweb dark thorny vines
    if (!cd.crackFired && cd.elapsed >= cfg.vineCrackAtSec) {
      cd.crackFired = true;
      cd.lastVineEventTime = this._realTime;
      this._shake.addTrauma(0.22);
      if (this._bus) {
        this._bus.emit(EVENTS.CAMERA_CHEST_VINE_CRACK, {
          x: cd.targetPos.x,
          y: cd.targetPos.y,
          z: cd.targetPos.z,
        });
      }
    }

    // Beat B (0.90 s): vines shatter in crimson smoke + chest squash-pops + golden god-ray
    if (!cd.shatterFired && cd.elapsed >= cfg.vineShatterAtSec) {
      cd.shatterFired = true;
      cd.lastVineEventTime = this._realTime;
      this._shake.addTrauma(0.48);
      const pulse = this._cfg.fovPulses.vineShatter;
      this.addFovPulse(pulse.deltaFov, pulse.attackSec, pulse.decaySec);
      this._shake.addDirectionalKick(0, 1, 0, 0.14);
      if (this._bus) {
        this._bus.emit(EVENTS.CAMERA_CHEST_VINE_SHATTER, {
          x: cd.targetPos.x,
          y: cd.targetPos.y,
          z: cd.targetPos.z,
        });
      }
    }

    if (cd.elapsed < holdEnd) {
      computeResponsiveLens(this._aspect, cfg.fov, this._lensOut, this._cfg.responsiveLens);
      this._desiredLook.set(cd.targetPos.x, cd.targetPos.y + cfg.lookAtY, cd.targetPos.z);
      this._desiredPos.set(
        cd.targetPos.x + cfg.offset[0] * this._lensOut.distMult,
        cd.targetPos.y + cfg.offset[1] * this._lensOut.distMult,
        cd.targetPos.z + cfg.offset[2] * this._lensOut.distMult
      );
      this._desiredFov = this._lensOut.vFov;
      this._desiredRollRad = 0;
    } else if (cd.transitionToVictoryOrbit) {
      this.enterVictoryOrbit(cd.targetPos);
    } else if (cd.elapsed < cfg.totalSec) {
      this._updateExplore(realDt);
    } else {
      this._mode = CAMERA_MODES.EXPLORE;
    }
  }

  _updateVictoryOrbit(realDt) {
    const v = this._victoryOrbit;
    const cfg = this._cfg.modes.VICTORY_ORBIT;
    v.elapsed += realDt;

    // Smooth ease-in angular ramp (0 -> 0.24 rad/s over 1.2 s) so orbit entry feels weightless
    const ramp = easeInQuad(v.elapsed / 1.2);
    const maxSpeed = this._reduceShake ? cfg.reducedOrbitSpeedRad : cfg.orbitSpeedRad;
    v.angle += maxSpeed * ramp * realDt;

    computeResponsiveLens(this._aspect, cfg.fov, this._lensOut, this._cfg.responsiveLens);
    const radius = cfg.orbitRadius * this._lensOut.distMult;
    const bobY = this._reduceShake ? 0 : Math.sin(v.elapsed * cfg.bobFreq) * cfg.bobAmp;
    const isPortrait = this._aspect < 1.0;
    const lookY = isPortrait ? cfg.lookAtYPortrait : cfg.lookAtYDesktop;

    this._desiredLook.set(v.focusPos.x, v.focusPos.y + lookY, v.focusPos.z);
    this._desiredPos.set(
      v.focusPos.x + Math.sin(v.angle) * radius,
      v.focusPos.y + cfg.orbitHeight + bobY,
      v.focusPos.z + Math.cos(v.angle) * radius
    );
    this._desiredFov = this._lensOut.vFov;
    this._desiredRollRad = 0;
  }

  _updateSequence(realDt) {
    const s = this._sequence;
    const shot = s.shots[s.shotIndex];
    if (!shot) {
      this.skipSequence();
      return { pos: 0.22, look: 0.16, fov: 0.18, roll: 0.18 };
    }

    s.shotElapsed += realDt;

    if (Array.isArray(shot.events)) {
      for (let i = 0; i < shot.events.length; i++) {
        if (!s.eventFlags[i] && s.shotElapsed >= (shot.events[i].atSec || 0)) {
          s.eventFlags[i] = true;
          const ev = shot.events[i];
          if (ev.trauma) this._shake.addTrauma(ev.trauma);
          if (ev.fovPulse) {
            this.addFovPulse(ev.fovPulse.deltaFov, ev.fovPulse.attackSec, ev.fovPulse.decaySec);
          }
          if (this._bus && ev.event) {
            this._bus.emit(ev.event, ev.payload);
          }
        }
      }
    }

    const baseFov = shot.fov ?? 38.0;
    computeResponsiveLens(this._aspect, baseFov, this._lensOut, this._cfg.responsiveLens);

    if (copyPosLike(shot.lookTarget, this._tmpVecA, 1.0)) {
      this._desiredLook.copy(this._tmpVecA);
    } else {
      this._desiredLook.set(this._heroPos.x, this._heroPos.y + 1.1, this._heroPos.z);
    }

    const off = shot.offset || [0, 5.5, 7.8];
    this._desiredPos.set(
      this._desiredLook.x + off[0] * this._lensOut.distMult,
      this._desiredLook.y + off[1] * this._lensOut.distMult,
      this._desiredLook.z + off[2] * this._lensOut.distMult
    );
    this._desiredFov = this._lensOut.vFov;
    this._desiredRollRad = this._reduceShake ? 0 : (shot.rollDeg || 0) * DEG2RAD;

    const shotDur = (shot.transitionSec ?? 0.4) + (shot.holdSec ?? 0.5);
    if (s.shotElapsed >= shotDur) {
      s.shotIndex += 1;
      s.shotElapsed = 0;
      s.eventFlags.length = 0;
      if (s.shotIndex >= s.shots.length) {
        const cb = s.onComplete;
        s.active = false;
        s.shots = null;
        s.onComplete = null;
        if (typeof cb === 'function') cb();
      }
    }

    return {
      pos: shot.posSmoothTime ?? 0.22,
      look: shot.lookSmoothTime ?? 0.16,
      fov: shot.fovSmoothTime ?? 0.18,
      roll: 0.16,
    };
  }

  // ==========================================================================
  // Deadzone, Asymmetric Look-Ahead, Soft Bounds & FOV Pulse Helpers
  // ==========================================================================

  _updateDeadzoneAndLead(simDt, deadzoneRadius, maxLookAhead) {
    // 1. Radial XZ deadzone
    const dx = this._heroPos.x - this._anchorXZ.x;
    const dz = this._heroPos.z - this._anchorXZ.z;
    const distSq = dx * dx + dz * dz;
    if (distSq > deadzoneRadius * deadzoneRadius) {
      const dist = Math.sqrt(distSq);
      const overflow = (dist - deadzoneRadius) / dist;
      this._anchorXZ.x += dx * overflow;
      this._anchorXZ.z += dz * overflow;
    }

    // 2. Velocity look-ahead + combat aim bias
    const la = this._cfg.lookAhead;
    const vx = this._heroVel.x;
    const vz = this._heroVel.z;
    const speed = Math.hypot(vx, vz);

    let tx = 0;
    let tz = 0;
    if (speed > la.minSpeed) {
      const speed01 = clamp(speed / 5.6, 0, 1);
      const mag = speed01 * maxLookAhead;
      tx = (vx / speed) * mag;
      tz = (vz / speed) * mag;
    }

    if (this._aimDirXZ.active && this._aimDirXZ.strength > 0.01) {
      const aimMag = (la.aimBiasDist ?? 0.75) * this._aimDirXZ.strength;
      tx += this._aimDirXZ.x * aimMag;
      tz += this._aimDirXZ.z * aimMag;
    }

    const totalLenSq = tx * tx + tz * tz;
    const clampLen = la.totalClamp ?? 1.65;
    if (totalLenSq > clampLen * clampLen) {
      const scale = clampLen / Math.sqrt(totalLenSq);
      tx *= scale;
      tz *= scale;
    }

    this._targetLead.set(tx, 0, tz);

    // 3. Asymmetric exponential easing (faster forward accel, gentler decel/flip -> zero whip)
    if (simDt > 0) {
      const dot = this._smoothedLead.x * tx + this._smoothedLead.z * tz;
      const curLenSq = this._smoothedLead.x * this._smoothedLead.x + this._smoothedLead.z * this._smoothedLead.z;
      const accelerating = dot >= 0 && totalLenSq > curLenSq;
      const rate = accelerating ? la.accelRate : la.decelRate;
      const alpha = 1.0 - Math.exp(-rate * simDt);
      this._smoothedLead.x += (tx - this._smoothedLead.x) * alpha;
      this._smoothedLead.z += (tz - this._smoothedLead.z) * alpha;
    }
  }

  /**
   * C^1 continuous `tanh` radial boundary cushion preventing void peeking without hard snaps.
   */
  _applySoftBounds(xzOut, worldRadius) {
    const sb = this._cfg.softBounds;
    const rSoft = Math.max(1.0, worldRadius - (sb.softMargin ?? 3.6));
    const rMax = Math.max(rSoft + 0.5, worldRadius - (sb.hardMargin ?? 1.4));
    const r = Math.hypot(xzOut.x, xzOut.z);
    if (r > rSoft && r > 1e-5) {
      const span = rMax - rSoft;
      const rClamped = rSoft + span * Math.tanh((r - rSoft) / span);
      const scale = rClamped / r;
      xzOut.x *= scale;
      xzOut.z *= scale;
    }
  }

  _updateFovPulse(realDt) {
    const p = this._fovPulse;
    if (!p.active) {
      p.value = 0;
      return;
    }
    p.elapsed += realDt;
    if (p.elapsed < p.attackSec) {
      const u = easeOutCubic(p.elapsed / p.attackSec);
      p.value = p.peak * u;
    } else {
      const decayElapsed = p.elapsed - p.attackSec;
      if (decayElapsed >= p.decaySec) {
        p.active = false;
        p.value = 0;
      } else {
        const u = 1.0 - easeOutCubic(decayElapsed / p.decaySec);
        p.value = p.peak * u;
      }
    }
  }

  _syncContext(frameCtx) {
    // Prefer explicit frameContext, then injected target getter/Object3D, else EventBus cache
    if (frameCtx) {
      if (frameCtx.heroPos) {
        copyPosLike(frameCtx.heroPos, this._heroPos, 0);
      } else if (frameCtx.playerPos) {
        copyPosLike(frameCtx.playerPos, this._heroPos, 0);
      }
      if (frameCtx.heroVel) {
        this._heroVel.set(frameCtx.heroVel.x || 0, frameCtx.heroVel.y || 0, frameCtx.heroVel.z || 0);
      } else if (frameCtx.playerVel) {
        this._heroVel.set(frameCtx.playerVel.x || 0, frameCtx.playerVel.y || 0, frameCtx.playerVel.z || 0);
      }
      if (frameCtx.aimDirXZ) {
        const ax = frameCtx.aimDirXZ.x || 0;
        const az = frameCtx.aimDirXZ.z || 0;
        const len = Math.hypot(ax, az);
        if (len > 0.05) {
          this._aimDirXZ.x = ax / len;
          this._aimDirXZ.z = az / len;
          this._aimDirXZ.active = true;
          this._aimDirXZ.strength = clamp(frameCtx.aimStrength ?? 1.0, 0, 1);
        } else {
          this._aimDirXZ.active = false;
        }
      }
      return;
    }

    if (this._target) {
      const t = typeof this._target === 'function' ? this._target() : this._target;
      if (t) {
        if (t.position) {
          this._heroPos.copy(t.position);
        } else if (typeof t.x === 'number' && typeof t.z === 'number') {
          this._heroPos.set(t.x, t.y || 0, t.z);
        }
        if (t.velocity) {
          this._heroVel.set(t.velocity.x || 0, t.velocity.y || 0, t.velocity.z || 0);
        } else if (typeof t.vx === 'number' && typeof t.vz === 'number') {
          this._heroVel.set(t.vx, t.vy || 0, t.vz);
        }
      }
    }
  }

  _getWorldRadius() {
    return isMirrorWorld(this._activeWorld) ? WORLD_LAYOUT.mirrorRadius : WORLD_LAYOUT.lightRadius;
  }

  _getModePriority(mode) {
    const m = this._cfg.modes[mode];
    return m ? m.priority : 1;
  }

  _getModeBaseFov() {
    const m = this._cfg.modes;
    switch (this._mode) {
      case CAMERA_MODES.DIALOGUE:
        return m.DIALOGUE.fov;
      case CAMERA_MODES.COMBAT_ARENA:
        return m.COMBAT_ARENA.minFov;
      case CAMERA_MODES.PORTAL_TRANSITION:
        return isMirrorWorld(this._portal.toWorld) ? m.EXPLORE.mirror.fov : m.EXPLORE.light.fov;
      case CAMERA_MODES.BOSS_REVEAL:
        return m.BOSS_REVEAL.fov;
      case CAMERA_MODES.D20_CRIT:
        return this._d20Crit.subMode === 'chest_roll' ? m.D20_CRIT.chestFov : m.D20_CRIT.combatFovSqueeze;
      case CAMERA_MODES.CHEST_VICTORY_DOLLY:
        return m.CHEST_VICTORY_DOLLY.fov;
      case CAMERA_MODES.VICTORY_ORBIT:
        return m.VICTORY_ORBIT.fov;
      case CAMERA_MODES.EXPLORE:
      default:
        return isMirrorWorld(this._activeWorld) ? m.EXPLORE.mirror.fov : m.EXPLORE.light.fov;
    }
  }

  _setBackgroundBlur(active, radiusPx = 0) {
    const next = Boolean(active);
    if (this._d20Crit.blurActive === next && !next) return;
    this._d20Crit.blurActive = next;
    if (this._bus) {
      this._bus.emit(EVENTS.CAMERA_BACKGROUND_BLUR, { active: next, radiusPx: next ? radiusPx : 0 });
    }
  }

  // ==========================================================================
  // EventBus Wiring (Frozen Canonical EVENTS)
  // ==========================================================================

  _bindEvents() {
    const on = (event, fn) => {
      this._unsubs.push(this._bus.on(event, fn, this));
    };

    on(EVENTS.PLAYER_MOVED, (p) => {
      if (!p) return;
      this._heroPos.set(p.x, p.y || 0, p.z);
      this._heroVel.set(p.vx || 0, 0, p.vz || 0);
    });

    on(EVENTS.COMBAT_AIM_UPDATE, (p) => {
      if (!p) return;
      if (p.lockedPos && typeof p.lockedPos.x === 'number') {
        const dx = p.lockedPos.x - this._heroPos.x;
        const dz = p.lockedPos.z - this._heroPos.z;
        const len = Math.hypot(dx, dz);
        if (len > 0.05) {
          this._aimDirXZ.x = dx / len;
          this._aimDirXZ.z = dz / len;
          this._aimDirXZ.active = true;
          this._aimDirXZ.strength = p.charging ? 1.0 : 0.7;
          return;
        }
      }
      if (p.charging && typeof p.yaw === 'number') {
        this._aimDirXZ.x = Math.sin(p.yaw);
        this._aimDirXZ.z = Math.cos(p.yaw);
        this._aimDirXZ.active = true;
        this._aimDirXZ.strength = 0.55 + 0.45 * clamp(p.charge01 || 0, 0, 1);
      } else {
        this._aimDirXZ.active = false;
        this._aimDirXZ.strength = 0;
      }
    });

    on(EVENTS.WORLD_TRANSITION_START, (p) => {
      this.startPortalTransition(p || {});
    });

    on(EVENTS.WORLD_SWAPPED, (p) => {
      if (!p || !p.worldId) return;
      this._activeWorld = isMirrorWorld(p.worldId)
        ? WORLD_IDS.SHADOW_MIRROR
        : WORLD_IDS.LIGHT_SANCTUARY;
      if (this._occlusionFader) {
        this._occlusionFader.setActiveWorld(this._activeWorld);
      }
      if (!isMirrorWorld(this._activeWorld)) {
        this._inCombatArena = false;
        this._bossActive = false;
        this._trackedEnemies.clear();
      }
    });

    on(EVENTS.WORLD_TRANSITION_END, (p) => {
      if (p && p.worldId) {
        this._activeWorld = isMirrorWorld(p.worldId)
          ? WORLD_IDS.SHADOW_MIRROR
          : WORLD_IDS.LIGHT_SANCTUARY;
        if (this._occlusionFader) {
          this._occlusionFader.setActiveWorld(this._activeWorld);
        }
      }
      if (this._mode === CAMERA_MODES.PORTAL_TRANSITION && this._portal.elapsed >= 0.9) {
        this._mode = this._inCombatArena ? CAMERA_MODES.COMBAT_ARENA : CAMERA_MODES.EXPLORE;
      }
    });

    on(EVENTS.DIALOGUE_OPEN, (p) => {
      let npcPos = p && p.npcPos ? p.npcPos : null;
      if (!npcPos && p && p.speakerId === 'tavern_stall') {
        npcPos = WORLD_LAYOUT.light.tavernStall;
      } else if (!npcPos) {
        npcPos = WORLD_LAYOUT.light.sageNpc;
      }
      this.enterDialogue(npcPos);
    });

    on(EVENTS.DIALOGUE_CLOSED, () => {
      this.exitDialogue();
    });

    on(EVENTS.COMBAT_ARENA_ENTER, (p) => {
      this.enterCombatArena(p || {});
    });

    on(EVENTS.COMBAT_ARENA_CLEAR, (p) => {
      this.exitCombatArena();
      if (p && typeof p.chestX === 'number' && typeof p.chestZ === 'number') {
        if (this._mode !== CAMERA_MODES.CHEST_VICTORY_DOLLY && this._mode !== CAMERA_MODES.VICTORY_ORBIT) {
          this._tmpVecB.set(p.chestX, 0, p.chestZ);
          this.startChestVictoryDolly(this._tmpVecB);
        }
      }
    });

    on(EVENTS.PLAYER_DASH, (p) => {
      const pulse = this._cfg.fovPulses.dash;
      this.addFovPulse(pulse.deltaFov, pulse.attackSec, pulse.decaySec);
      this._shake.addTrauma(0.14);
      if (p && typeof p.dirX === 'number' && typeof p.dirZ === 'number') {
        this._shake.addDirectionalKick(-p.dirX, 0, -p.dirZ, 0.08);
      }
    });

    on(EVENTS.COMBAT_SPELL_CAST, (p) => {
      if (p && p.casterId && p.casterId !== 'player' && p.casterId !== 'hero') return;
      const pulse = this._cfg.fovPulses.spellCast;
      const charged = Boolean(p && p.isCharged);
      this.addFovPulse(charged ? pulse.deltaFov * 1.4 : pulse.deltaFov, pulse.attackSec, pulse.decaySec);
      this._shake.addTrauma(charged ? 0.30 : 0.20);
      if (p && typeof p.dirX === 'number' && typeof p.dirZ === 'number') {
        this._shake.addDirectionalKick(-p.dirX, 0, -p.dirZ, charged ? 0.14 : 0.08);
      }
    });

    on(EVENTS.COMBAT_HIT, (p) => {
      if (!p) return;
      const tier = p.tier || 'small';
      const trauma = tier === 'large' ? 0.82 : tier === 'medium' ? 0.44 : 0.22;
      const kickMag = tier === 'large' ? 0.34 : tier === 'medium' ? 0.22 : 0.12;
      this._shake.addTrauma(trauma);

      if (typeof p.dirX === 'number' && typeof p.dirZ === 'number') {
        this._shake.addDirectionalKick(p.dirX, 0, p.dirZ, kickMag);
      }

      if (tier === 'large' || p.isCrit) {
        const pulse = this._cfg.fovPulses.d20Crit;
        this.addFovPulse(pulse.deltaFov, pulse.attackSec, pulse.decaySec);
        if (p.isCrit && (p.d20Roll === 20 || tier === 'large')) {
          this._tmpVecB.set(p.x ?? this._heroPos.x, p.y ?? 0, p.z ?? this._heroPos.z);
          this.startD20Crit({
            subMode: 'combat_crit',
            stage: 'impact',
            targetPos: this._tmpVecB,
            strikeSign: (p.dirX || 1) >= 0 ? 1 : -1,
          });
        }
      } else if (tier === 'medium') {
        const pulse = this._cfg.fovPulses.meleeFinisher;
        this.addFovPulse(pulse.deltaFov, pulse.attackSec, pulse.decaySec);
      } else {
        const pulse = this._cfg.fovPulses.meleeLight;
        this.addFovPulse(pulse.deltaFov, pulse.attackSec, pulse.decaySec);
      }
    });

    on(EVENTS.COMBAT_D20_CRIT_START, (p) => {
      this._tmpVecB.set(
        p && typeof p.x === 'number' ? p.x : this._bossActive ? this._bossPos.x : this._heroPos.x,
        p && typeof p.y === 'number' ? p.y : 0,
        p && typeof p.z === 'number' ? p.z : this._bossActive ? this._bossPos.z : this._heroPos.z
      );
      this.startD20Crit({
        subMode: 'combat_crit',
        stage: 'impact',
        targetPos: this._tmpVecB,
        strikeSign: this._tmpVecB.x >= this._heroPos.x ? 1 : -1,
      });
    });

    on(EVENTS.COMBAT_D20_CRIT_IMPACT, (p) => {
      const pulse = this._cfg.fovPulses.d20Crit;
      this.addFovPulse(pulse.deltaFov, pulse.attackSec, pulse.decaySec);
      this._shake.addTrauma(0.82);
      if (p && typeof p.x === 'number' && typeof p.z === 'number') {
        this._shake.addDirectionalKick(p.x - this._heroPos.x, 0.25, p.z - this._heroPos.z, 0.34);
      }
    });

    on(EVENTS.PLAYER_DAMAGED, (p) => {
      const pulse = this._cfg.fovPulses.playerHurt;
      this.addFovPulse(pulse.deltaFov, pulse.attackSec, pulse.decaySec);
      this._shake.addTrauma(0.48);
      if (p && typeof p.sourceX === 'number' && typeof p.sourceZ === 'number') {
        this._shake.addDirectionalKick(
          this._heroPos.x - p.sourceX,
          0,
          this._heroPos.z - p.sourceZ,
          0.24
        );
      }
    });

    on(EVENTS.ENEMY_SPAWNED, (p) => {
      if (!p || !p.id) return;
      let entry = this._trackedEnemies.get(p.id);
      if (!entry) {
        entry = { x: p.x || 0, y: p.y || 0, z: p.z || 0 };
        this._trackedEnemies.set(p.id, entry);
      } else {
        entry.x = p.x || 0;
        entry.y = p.y || 0;
        entry.z = p.z || 0;
      }
    });

    on(EVENTS.ENEMY_HP_CHANGED, (p) => {
      if (!p || !p.id) return;
      const entry = this._trackedEnemies.get(p.id);
      if (entry && typeof p.x === 'number' && typeof p.z === 'number') {
        entry.x = p.x;
        entry.y = p.y || 0;
        entry.z = p.z;
      }
    });

    on(EVENTS.ENEMY_DIED, (p) => {
      if (p && p.id) this._trackedEnemies.delete(p.id);
      this._shake.addTrauma(p && p.isElite ? 0.36 : 0.28);
      this._shake.addDirectionalKick(0, 1, 0, 0.12);
    });

    on(EVENTS.BOSS_SPAWNED, (p) => {
      if (p && typeof p.x === 'number' && typeof p.z === 'number') {
        this._bossPos.set(p.x, p.y || 0, p.z);
      } else {
        this._bossPos.set(WORLD_LAYOUT.mirror.bossSpawn.x, 0, WORLD_LAYOUT.mirror.bossSpawn.z);
      }
      this._bossActive = true;
      this.enterCombatArena({
        centerX: this._bossPos.x,
        centerZ: this._bossPos.z,
        radius: WORLD_LAYOUT.mirrorArenaCombatRadius,
        hasBoss: true,
        playIntro: true,
        bossPos: this._bossPos,
      });
    });

    on(EVENTS.BOSS_SHIELD_CRACK, (p) => {
      const stage = p && p.stage ? p.stage : 1;
      const trauma = stage >= 2 ? 0.38 : 0.28;
      this._shake.addTrauma(trauma);
      const pulse = this._cfg.fovPulses.shieldCrack;
      this.addFovPulse(pulse.deltaFov, pulse.attackSec, pulse.decaySec);
      if (p && typeof p.x === 'number' && typeof p.z === 'number') {
        this._bossPos.set(p.x, p.y || 0, p.z);
        this._shake.addDirectionalKick(this._heroPos.x - p.x, 0.1, this._heroPos.z - p.z, 0.18);
      }
    });

    on(EVENTS.BOSS_SHIELD_SHATTERED, (p) => {
      if (p && typeof p.x === 'number' && typeof p.z === 'number') {
        this._bossPos.set(p.x, p.y || 0, p.z);
      }
      const sb = this._shieldShatterBeat;
      sb.active = true;
      sb.elapsed = 0;
      sb.released = false;
      sb.bossPos.copy(this._bossPos);
      // Immediate subtle shudder before shatter burst release at 95 ms
      this._shake.addTrauma(0.32);
    });

    on(EVENTS.BOSS_PHASE_CHANGED, (p) => {
      if (p && typeof p.x === 'number' && typeof p.z === 'number') {
        this._bossPos.set(p.x, p.y || 0, p.z);
      }
      this._shake.addTrauma(0.58);
      this.addFovPulse(4.8, 0.06, 0.34);
      this._shake.addDirectionalKick(0, -1, 0, 0.26);
    });

    on(EVENTS.BOSS_ROAR, () => {
      this._shake.addTrauma(0.56);
      this.addFovPulse(4.2, 0.06, 0.30);
      this._shake.addDirectionalKick(0, 0.2, 1, 0.22);
    });

    on(EVENTS.BOSS_SLAM, () => {
      this._shake.addTrauma(0.62);
      this.addFovPulse(5.0, 0.05, 0.32);
      this._shake.addDirectionalKick(0, -1, 0, 0.30);
    });

    on(EVENTS.BOSS_DEFEATED, (p) => {
      this._bossActive = false;
      this._shieldShatterBeat.active = false;
      this._inCombatArena = false;
      const cx = p && typeof p.chestX === 'number' ? p.chestX : WORLD_LAYOUT.mirror.relicChest.x;
      const cz = p && typeof p.chestZ === 'number' ? p.chestZ : WORLD_LAYOUT.mirror.relicChest.z;
      this._tmpVecB.set(cx, 0, cz);
      this.startChestVictoryDolly(this._tmpVecB);
    });

    on(EVENTS.CHEST_VINES_CRACK, () => {
      if (this._realTime - this._chestDolly.lastVineEventTime > 0.4) {
        this._shake.addTrauma(0.22);
      }
    });

    on(EVENTS.CHEST_VINES_SHATTER, () => {
      if (this._realTime - this._chestDolly.lastVineEventTime > 0.4) {
        this._shake.addTrauma(0.48);
        const pulse = this._cfg.fovPulses.vineShatter;
        this.addFovPulse(pulse.deltaFov, pulse.attackSec, pulse.decaySec);
      }
    });

    on(EVENTS.D20_REQUEST, (p) => {
      const reason = p && p.reason ? p.reason : 'chest';
      if (reason === 'chest') {
        this.startD20Crit({
          subMode: 'chest_roll',
          stage: 'suspense',
          targetPos: (p && p.chestPos) || WORLD_LAYOUT.mirror.relicChest,
        });
      } else if (reason === 'boss_crit') {
        this.startD20Crit({
          subMode: 'combat_crit',
          stage: 'suspense',
          targetPos: this._bossActive ? this._bossPos : this._heroPos,
        });
      }
    });

    on(EVENTS.D20_RESULT, (p) => {
      this._setBackgroundBlur(false, 0);
      if (!p) return;
      if (p.isNat20 || p.isCrit) {
        this._shake.addTrauma(0.45);
        this.addFovPulse(5.0, 0.05, 0.32);
      }
      if (p.reason === 'boss_crit') {
        this.startD20Crit({
          subMode: 'combat_crit',
          stage: 'impact',
          targetPos: this._bossActive ? this._bossPos : this._heroPos,
          strikeSign: this._bossPos.x >= this._heroPos.x ? 1 : -1,
        });
      }
    });

    on(EVENTS.CHEST_OPEN_START, (p) => {
      this._setBackgroundBlur(false, 0);
      this._tmpVecB.set(
        p && typeof p.x === 'number' ? p.x : WORLD_LAYOUT.mirror.relicChest.x,
        p && typeof p.y === 'number' ? p.y : 0,
        p && typeof p.z === 'number' ? p.z : WORLD_LAYOUT.mirror.relicChest.z
      );
      this.startD20Crit({
        subMode: 'chest_roll',
        stage: 'wiggle',
        targetPos: this._tmpVecB,
      });
    });

    on(EVENTS.CHEST_OPEN_COMPLETE, () => {
      if (this._mode === CAMERA_MODES.D20_CRIT && this._d20Crit.subMode === 'chest_roll') {
        this._mode = CAMERA_MODES.EXPLORE;
      }
    });

    on(EVENTS.UI_VICTORY_OPEN, () => {
      this.enterVictoryOrbit(this._heroPos);
    });

    on(EVENTS.GAME_MODE_CHANGED, (p) => {
      if (!p) return;
      if (p.next === GAME_MODES.VICTORY && this._mode !== CAMERA_MODES.VICTORY_ORBIT) {
        this.enterVictoryOrbit(this._heroPos);
      } else if (p.prev === GAME_MODES.DEFEAT && p.next === GAME_MODES.PLAYING) {
        this.snapTo(this._heroPos, this._activeWorld);
      }
    });

    on(EVENTS.CAMERA_MODE, (p) => {
      if (!p || !p.mode) return;
      this.setMode(p.mode, p);
    });

    on(EVENTS.CAMERA_SHAKE, (p) => {
      if (!p) return;
      let trauma = p.trauma;
      if (typeof trauma !== 'number') {
        trauma = p.tier === 'large' ? 0.82 : p.tier === 'medium' ? 0.44 : 0.22;
      }
      this._shake.addTrauma(trauma);
      if (
        typeof p.dirX === 'number' ||
        typeof p.dirY === 'number' ||
        typeof p.dirZ === 'number'
      ) {
        this._shake.addDirectionalKick(
          p.dirX || 0,
          p.dirY || 0,
          p.dirZ || 0,
          p.kickStrength ?? 0.2
        );
      }
    });

    on(EVENTS.CAMERA_FOV_PUNCH, (p) => {
      if (!p || typeof p.deltaFov !== 'number') return;
      const attack = p.attackSec ?? 0.05;
      const decay = Math.max(0.06, (p.durationSec ?? 0.25) - attack);
      this.addFovPulse(p.deltaFov, attack, decay);
    });

    on(EVENTS.SETTINGS_CHANGED, (p) => {
      if (p) this.setSettings(p);
    });

    on(EVENTS.GAME_RESET, () => {
      this.reset();
    });
  }
}

export default CameraDirector;
