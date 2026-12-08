/**
 * Additive 2nd-order spring-damper polish layer (`k = 320, ζ = 0.42`) driving
 * volume-preserving squash-and-stretch (`sXZ = 1 / Math.sqrt(sY)`), right-handed
 * turn banking (`±15°`), forward/backward pitch lean, dialogue bounce, 5-beat
 * Mirror Shift tremble/rebound, secondary sway springs, and a complete lively
 * rig-free procedural synthesizer whenever any skeletal clip is absent.
 *
 * Operates exclusively on `squashPivot` and `leanPivot` (or a single `animPivot`)
 * so it NEVER fights skeletal bone matrices or root physics. Zero hot-loop GC.
 */

import * as THREE from 'three';
import { LOCOMOTION_CONFIG } from '../data/gameConfig.js';

const DEG2RAD = Math.PI / 180;
const TWO_PI = Math.PI * 2;

/**
 * Signed shortest angular delta from `fromRad` to `toRad` in `[-PI, PI]`.
 * @param {number} fromRad
 * @param {number} toRad
 * @returns {number}
 */
export function shortestAngleDelta(fromRad, toRad) {
  let d = (toRad - fromRad) % TWO_PI;
  if (d > Math.PI) d -= TWO_PI;
  else if (d < -Math.PI) d += TWO_PI;
  return d;
}

/**
 * 2nd-order underdamped harmonic oscillator for volume-preserving squash & stretch.
 * Default constants (`k = 320 s^-2, ζ = 0.42 -> c = 15.03 s^-1`) give ~23% single
 * elastic overshoot and settle cleanly back to exact `(1, 1, 1)` with zero drift.
 */
export class SquashSpring {
  /**
   * @param {number} [stiffness=320]
   * @param {number} [dampingRatio=0.42]
   * @param {number} [minScaleY=0.62]
   * @param {number} [maxScaleY=1.42]
   */
  constructor(
    stiffness = LOCOMOTION_CONFIG.squashSpring.stiffness,
    dampingRatio = LOCOMOTION_CONFIG.squashSpring.dampingRatio,
    minScaleY = LOCOMOTION_CONFIG.squashSpring.minScaleY,
    maxScaleY = LOCOMOTION_CONFIG.squashSpring.maxScaleY
  ) {
    this.k = stiffness;
    this.dampingRatio = dampingRatio;
    this.c = 2.0 * dampingRatio * Math.sqrt(stiffness);
    this.minScaleY = minScaleY;
    this.maxScaleY = maxScaleY;

    this.s = 0; // vertical displacement from rest scale 1.0
    this.v = 0; // velocity (1/s)
    this.target = 0; // sustained target offset
    this.dashStretch = 0; // extra Z-axis forward smear elongation
    this.dashStretchTarget = 0;

    this.scaleX = 1;
    this.scaleY = 1;
    this.scaleZ = 1;
  }

  /**
   * Inject an instantaneous squash/stretch offset and velocity impulse.
   * @param {number} deltaScaleY
   * @param {number} [deltaVelY=0]
   * @param {number | null} [dashStretch=null]
   */
  impulse(deltaScaleY, deltaVelY = 0, dashStretch = null) {
    this.s = THREE.MathUtils.clamp(this.s + deltaScaleY, -0.36, 0.4);
    this.v = THREE.MathUtils.clamp(this.v + deltaVelY, -14.0, 14.0);
    if (dashStretch !== null && Number.isFinite(dashStretch)) {
      this.dashStretch = THREE.MathUtils.clamp(dashStretch, -0.15, 0.4);
    }
  }

  /**
   * Set sustained spring equilibrium offsets (e.g. airborne rise stretch or charge crouch).
   * @param {number} [targetY=0]
   * @param {number} [dashStretchTarget=0]
   */
  setTarget(targetY = 0, dashStretchTarget = 0) {
    this.target = THREE.MathUtils.clamp(targetY, -0.3, 0.3);
    this.dashStretchTarget = THREE.MathUtils.clamp(dashStretchTarget, -0.12, 0.35);
  }

  /**
   * Sub-stepped 2nd-order spring update (`<= 1/120 s` step size for unconditional stability).
   * Applies volume-preserving scale `(sX, sY, sZ)` to `pivot` if supplied.
   *
   * @param {number} dt
   * @param {THREE.Object3D | null} [pivot=null]
   * @param {number} [extraBreathY=0]
   */
  update(dt, pivot = null, extraBreathY = 0) {
    if (dt > 0) {
      const clampedDt = Math.min(dt, 0.05);
      const steps = clampedDt > 1 / 90 ? Math.min(4, Math.ceil(clampedDt * 120)) : 1;
      const h = clampedDt / steps;

      for (let i = 0; i < steps; i++) {
        const a = -this.k * (this.s - this.target) - this.c * this.v;
        this.v += a * h;
        this.s += this.v * h;
      }

      // Exponential settle for forward dash smear elongation
      const dashAlpha = 1.0 - Math.exp(-15.0 * clampedDt);
      this.dashStretch += (this.dashStretchTarget - this.dashStretch) * dashAlpha;
      if (Math.abs(this.dashStretchTarget) < 1e-4 && Math.abs(this.dashStretch) < 0.002) {
        this.dashStretch = 0;
      }
    }

    // Crisp rest snap: never leave residual scale drift
    if (Math.abs(this.target) < 1e-4 && Math.abs(this.s) < 0.002 && Math.abs(this.v) < 0.005) {
      this.s = 0;
      this.v = 0;
    }

    const sy = THREE.MathUtils.clamp(1.0 + this.s + extraBreathY, this.minScaleY, this.maxScaleY);
    const sxz = 1.0 / Math.sqrt(sy);
    const stretchFactor = Math.max(0.65, 1.0 + this.dashStretch);
    const sz = sxz * stretchFactor;
    const sx = sxz / Math.sqrt(stretchFactor);

    this.scaleX = sx;
    this.scaleY = sy;
    this.scaleZ = sz;

    if (pivot) {
      pivot.scale.set(sx, sy, sz);
    }
  }

  /**
   * Snap immediately to exact rest `(1, 1, 1)` with zero velocity.
   * @param {THREE.Object3D | null} [pivot=null]
   */
  reset(pivot = null) {
    this.s = 0;
    this.v = 0;
    this.target = 0;
    this.dashStretch = 0;
    this.dashStretchTarget = 0;
    this.scaleX = 1;
    this.scaleY = 1;
    this.scaleZ = 1;
    if (pivot) {
      pivot.scale.set(1, 1, 1);
    }
  }
}

/**
 * Per-state banking/pitch attenuation multipliers (0 = suppress lean, 1 = full).
 */
const STATE_LEAN_SCALE = Object.freeze({
  Idle: 0.2,
  CombatIdle: 0.25,
  Walk: 0.85,
  Run: 1.0,
  Dash: 1.0,
  SprintDash: 1.0,
  JumpStart: 0.45,
  JumpAir: 0.35,
  Land: 0.45,
  LightAttack1: 0.2,
  LightAttack2: 0.2,
  LightAttack3: 0.15,
  SpellCast: 0.35,
  SpellCharged: 0.3,
  MirrorChannel: 0.0,
  Interact: 0.0,
  HitReact: 0.0,
  Death: 0.0,
  Victory: 0.0,
});

export class ProceduralSpringLayer {
  /**
   * @param {object} [options]
   * @param {THREE.Object3D | null} [options.squashPivot=null]
   * @param {THREE.Object3D | null} [options.leanPivot=null]
   * @param {THREE.Object3D | null} [options.animPivot=null] Fallback unified pivot if separate pivots omitted
   * @param {object} [options.config=LOCOMOTION_CONFIG]
   * @param {THREE.Bone[]} [options.auxBones=[]] Optional cloak/hat/tail bones for Tier-A secondary spring
   */
  constructor({
    squashPivot = null,
    leanPivot = null,
    animPivot = null,
    config = LOCOMOTION_CONFIG,
    auxBones = [],
  } = {}) {
    this.squashPivot = squashPivot || animPivot || null;
    this.leanPivot = leanPivot || animPivot || squashPivot || null;
    this._config = config || LOCOMOTION_CONFIG;

    const sqCfg = this._config.squashSpring || LOCOMOTION_CONFIG.squashSpring;
    const bankCfg = this._config.banking || LOCOMOTION_CONFIG.banking;
    const secCfg = this._config.secondarySpring || LOCOMOTION_CONFIG.secondarySpring;
    const idleCfg = this._config.idleFidget || LOCOMOTION_CONFIG.idleFidget;

    this.spring = new SquashSpring(
      sqCfg.stiffness,
      sqCfg.dampingRatio,
      sqCfg.minScaleY,
      sqCfg.maxScaleY
    );

    this._dashStretchPreset = sqCfg.dashStretchZ ?? 0.26;
    this._maxRollRad = (bankCfg.maxRollDeg ?? 15.0) * DEG2RAD;
    this._omegaGain = bankCfg.omegaGain ?? 0.032;
    this._omegaSmoothRate = bankCfg.omegaSmoothRate ?? 16.0;
    this._steadyPitchRad = (bankCfg.steadyPitchDeg ?? 10.5) * DEG2RAD;
    this._accelPitchGain = bankCfg.accelPitchGain ?? 0.0045;
    this._minPitchRad = (bankCfg.minPitchDeg ?? -9.0) * DEG2RAD;
    this._maxPitchRad = (bankCfg.maxPitchDeg ?? 16.0) * DEG2RAD;
    this._leanSmoothRate = bankCfg.leanSmoothRate ?? 15.0;
    this._runSpeedRef = this._config.runSpeed ?? 5.6;

    this._breathFreq = idleCfg.breathFreqRad ?? 2.4;
    this._breathAmp = idleCfg.breathScaleAmp ?? 0.018;
    this._fidgetMinSec = idleCfg.minIntervalSec ?? 4.5;
    this._fidgetMaxSec = idleCfg.maxIntervalSec ?? 7.5;

    // Banking & lean state
    this._prevYaw = 0;
    this._hasPrevKinematics = false;
    this._prevVx = 0;
    this._prevVz = 0;
    this._smoothedOmega = 0;
    this._bankRoll = 0;
    this._pitchLean = 0;
    this._twistY = 0;
    this._bounceY = 0;
    this._shakeX = 0;
    this._shakeZ = 0;

    // Living idle / fidget / dialogue state
    this._clockSec = 0;
    this._idleElapsedSec = 0;
    this._nextFidgetSec = 5.2;
    this._fidgetActiveTimer = 0;
    this._dialogueBounceActive = false;
    this._portalBeat = 0;
    this._hitRecoilDir = 1;

    // Fallback stride phase & footstep edge detector (for rig-free / missing-clip mode)
    this._fallbackStridePhase = 0;
    this._fallbackFootIndex = 0; // 0 = L, 1 = R
    this._pendingFallbackFoot = null; // 'L' | 'R' | null

    // Tier-B secondary sway uniform vector (x: lateral, y: vertical lag, z: backward billow, w: wind phase)
    this.secondarySway = new THREE.Vector4(0, 0, 0, 0);
    this._secK = secCfg.shaderStiffness ?? 110.0;
    this._secC = 2.0 * (secCfg.shaderDampingRatio ?? 0.45) * Math.sqrt(this._secK);
    this._secVelX = 0;
    this._secVelY = 0;
    this._secVelZ = 0;
    this._flutterHz = secCfg.flutterHz ?? 2.8;

    // Tier-A optional auxiliary bone spring chains (cape/hat/tail/scarf)
    /** @type {Array<{ bone: THREE.Bone, restQuat: THREE.Quaternion, pitch: number, pitchV: number, roll: number, rollV: number }>} */
    this._auxChains = [];
    this._boneK = secCfg.boneStiffness ?? 140.0;
    this._boneC = 2.0 * (secCfg.boneDampingRatio ?? 0.48) * Math.sqrt(this._boneK);
    this._auxEuler = new THREE.Euler(0, 0, 0, 'XYZ');
    this._auxDeltaQuat = new THREE.Quaternion();
    this.setAuxBones(auxBones);
  }

  /**
   * Bind or rebind pivots after model setup.
   * @param {THREE.Object3D | null} squashPivot
   * @param {THREE.Object3D | null} [leanPivot]
   */
  setPivots(squashPivot, leanPivot = null) {
    this.squashPivot = squashPivot || null;
    this.leanPivot = leanPivot || squashPivot || null;
  }

  /**
   * Register auxiliary cloak/hat/tail bones for Tier-A spring follow-through.
   * @param {THREE.Bone[]} auxBones
   */
  setAuxBones(auxBones) {
    this._auxChains.length = 0;
    if (!Array.isArray(auxBones)) return;
    for (let i = 0; i < auxBones.length; i++) {
      const bone = auxBones[i];
      if (!bone || !bone.isBone) continue;
      this._auxChains.push({
        bone,
        restQuat: bone.quaternion.clone(),
        pitch: 0,
        pitchV: 0,
        roll: 0,
        rollV: 0,
      });
    }
  }

  /**
   * Toggle cheerful conversational bounce (Acornia Trait #14 during NPC dialogue).
   * @param {boolean} active
   */
  setDialogueBounce(active) {
    const next = Boolean(active);
    if (next && !this._dialogueBounceActive) {
      this.spring.impulse(0.08, 2.2, 0);
    }
    this._dialogueBounceActive = next;
  }

  /**
   * Set active 5-beat Mirror-World Rift Shift beat (`1..5`, or `0` when inactive).
   * @param {number} beat
   */
  setPortalBeat(beat) {
    if (beat === this._portalBeat) return;
    this._portalBeat = beat;
    if (beat === 1) {
      this.spring.impulse(0.06, 2.0, 0);
      this.spring.setTarget(0.05, 0);
    } else if (beat === 2) {
      this.spring.impulse(-0.16, -2.5, 0);
      this.spring.setTarget(-0.14, 0);
    } else if (beat === 3) {
      this.spring.impulse(-0.24, 6.2, 0.14);
      this.spring.setTarget(0.0, 0);
    } else if (beat === 4) {
      this.spring.impulse(0.08, 1.8, 0);
      this.spring.setTarget(0.0, 0);
    } else if (beat === 5) {
      this.spring.impulse(-0.1, -1.8, 0);
      this.spring.setTarget(0.0, 0);
    } else {
      this.spring.setTarget(0, 0);
    }
  }

  // --- Canonical Event-Driven Squash & Stretch Impulse Triggers (§3.5) ---

  triggerJumpTakeoff() {
    this.spring.impulse(-0.1, 6.8, 0);
    this.spring.setTarget(0.1, 0);
  }

  /**
   * Velocity-scaled landing pancake squash (`0.72-0.86 Y` -> elastic overshoot).
   * @param {number} [impactSpeed=8]
   */
  triggerLand(impactSpeed = 8.0) {
    const absVy = Math.abs(impactSpeed);
    if (absVy <= 6.0) {
      this.spring.impulse(-0.14, -2.4, 0);
    } else {
      const squashAmt = THREE.MathUtils.clamp(absVy * 0.022, 0.16, 0.28);
      this.spring.impulse(-squashAmt, -4.2, 0);
    }
    this.spring.setTarget(0, 0);
  }

  triggerDash() {
    this.spring.impulse(-0.16, -1.8, this._dashStretchPreset);
    this.spring.setTarget(-0.14, this._dashStretchPreset * 0.75);
  }

  triggerStopPlant() {
    this.spring.impulse(-0.07, -1.6, 0);
  }

  /**
   * Trigger attack anticipation/release impulse (`step` 1..3, `phase`: 'windup'|'active'|'slam').
   * @param {1 | 2 | 3} step
   * @param {'windup' | 'active' | 'slam'} [phase='windup']
   */
  triggerAttack(step = 1, phase = 'windup') {
    if (step === 3) {
      if (phase === 'windup') {
        this.spring.impulse(-0.18, -2.2, 0);
      } else if (phase === 'slam') {
        this.spring.impulse(-0.22, -4.5, 0.08);
      } else {
        this.spring.impulse(0.14, 5.5, 0.12);
      }
      return;
    }

    if (phase === 'windup') {
      this.spring.impulse(-0.08, -1.2, 0);
    } else {
      this.spring.impulse(0.09, 3.2, 0.08);
    }
  }

  triggerSpellCharge() {
    this.spring.impulse(-0.14, -1.8, 0);
    this.spring.setTarget(-0.12, 0);
  }

  triggerSpellRelease(isCharged = false) {
    this.spring.setTarget(0, 0);
    if (isCharged) {
      this.spring.impulse(0.18, 5.8, 0.2);
    } else {
      this.spring.impulse(0.14, 4.8, 0.15);
    }
  }

  triggerHitRecoil(lateralSign = 1) {
    this._hitRecoilDir = lateralSign >= 0 ? 1 : -1;
    this.spring.setTarget(0, 0);
    this.spring.impulse(-0.24, -5.0, 0);
  }

  triggerInteract() {
    this.spring.impulse(0.1, 2.6, 0);
  }

  triggerVictoryHop() {
    this.spring.impulse(0.12, 3.8, 0);
  }

  /**
   * Consume a rig-free fallback footstep event (`'L' | 'R' | null`) generated when
   * no skeletal Walk/Run clip is driving stride phase.
   * @returns {'L' | 'R' | null}
   */
  consumeFallbackFootstep() {
    const f = this._pendingFallbackFoot;
    this._pendingFallbackFoot = null;
    return f;
  }

  /**
   * Advance the spring-damper, right-handed banking/lean, secondary sway, and
   * rig-free procedural pose fallback (when `hasActiveClip === false`).
   *
   * @param {number} dt Scaled delta time (seconds)
   * @param {object} ctx
   * @param {string} ctx.state Canonical animation state name
   * @param {number} [ctx.stateTime=0] Elapsed seconds in current state
   * @param {number} [ctx.stateDuration=0.4] Nominal duration of one-shot state (seconds)
   * @param {boolean} [ctx.hasActiveClip=true] Whether skeletal AnimationMixer plays a real clip for this state
   * @param {number} [ctx.vx=0] World X velocity
   * @param {number} [ctx.vy=0] World Y velocity
   * @param {number} [ctx.vz=0] World Z velocity
   * @param {number} [ctx.planarSpeed=0] Horizontal speed (m/s)
   * @param {number} [ctx.yaw=0] Character root facing yaw (rad)
   * @param {boolean} [ctx.grounded=true]
   * @param {boolean} [ctx.isCharging=false] True while holding charged spell
   * @param {number} [ctx.charge01=0] 0..1 charge progress
   * @param {string} [ctx.subMode=''] Optional subMode ('dialogue' | 'portal' | 'standard')
   * @param {boolean} [ctx.isCombatStance=false] True in Shadowfell Mirror / combat
   */
  update(dt, ctx) {
    if (!ctx) return;
    const safeDt = Math.min(Math.max(dt, 0), 0.05);
    this._clockSec += safeDt;

    const state = ctx.state || 'Idle';
    const stateTime = ctx.stateTime || 0;
    const stateDuration = Math.max(ctx.stateDuration || 0.35, 0.05);
    const hasClip = ctx.hasActiveClip !== false;
    const vx = ctx.vx || 0;
    const vy = ctx.vy || 0;
    const vz = ctx.vz || 0;
    const planarSpeed = ctx.planarSpeed ?? Math.hypot(vx, vz);
    const yaw = ctx.yaw || 0;
    const grounded = ctx.grounded !== false;
    const isCharging = Boolean(ctx.isCharging);
    const charge01 = ctx.charge01 || 0;
    const subMode = ctx.subMode || '';
    const isCombatStance = Boolean(ctx.isCombatStance);

    const speedNorm = THREE.MathUtils.clamp(planarSpeed / this._runSpeedRef, 0.0, 1.35);

    // 1. Signed Yaw Rate & Forward Acceleration (Right-Handed +Y Up, +Z Forward)
    let rawOmega = 0;
    let accelFwd = 0;
    const fwdX = Math.sin(yaw);
    const fwdZ = Math.cos(yaw);

    if (this._hasPrevKinematics && safeDt > 1e-4) {
      const dYaw = shortestAngleDelta(this._prevYaw, yaw);
      rawOmega = THREE.MathUtils.clamp(dYaw / safeDt, -14.0, 14.0);
      const dvx = vx - this._prevVx;
      const dvz = vz - this._prevVz;
      accelFwd = (dvx * fwdX + dvz * fwdZ) / Math.max(safeDt, 1 / 120);
    }
    this._prevYaw = yaw;
    this._prevVx = vx;
    this._prevVz = vz;
    this._hasPrevKinematics = true;

    const omegaAlpha = 1.0 - Math.exp(-this._omegaSmoothRate * safeDt);
    this._smoothedOmega += (rawOmega - this._smoothedOmega) * omegaAlpha;

    // 2. Right-Handed Turn Banking (±15° Z roll) & Acceleration/Velocity Pitch Lean (+X forward)
    const leanScale = STATE_LEAN_SCALE[state] ?? 0.5;
    const baseBankRad =
      THREE.MathUtils.clamp(
        -this._smoothedOmega * this._omegaGain * speedNorm,
        -this._maxRollRad,
        this._maxRollRad
      ) * leanScale;

    const steadyLeanRad = this._steadyPitchRad * Math.pow(speedNorm, 1.15);
    const accelKickRad = THREE.MathUtils.clamp(accelFwd * this._accelPitchGain, -0.14, 0.1);
    const basePitchRad =
      THREE.MathUtils.clamp(steadyLeanRad + accelKickRad, this._minPitchRad, this._maxPitchRad) *
      leanScale;

    // 3. Dynamic Sustained Squash Targets (Airborne arc, Dash crouch, Spell charge, Combat crouch)
    let targetSquash = 0;
    let targetDashStretch = 0;
    if (state === 'JumpAir' || state === 'JumpStart') {
      if (vy > 3.5) {
        targetSquash = 0.1; // tall upward rise stretch
      } else if (Math.abs(vy) <= 2.2) {
        targetSquash = 0.02; // buoyant apex hang
      } else if (vy < -6.0) {
        targetSquash = 0.12; // fast-fall stretch building landing anticipation
      }
    } else if (state === 'Dash' || state === 'SprintDash') {
      const dashT = THREE.MathUtils.clamp(stateTime / stateDuration, 0, 1);
      targetSquash = dashT < 0.75 ? -0.14 : 0;
      targetDashStretch = dashT < 0.7 ? this._dashStretchPreset * (1.0 - dashT * 0.5) : 0;
    } else if (isCharging || (state === 'SpellCharged' && stateTime < 0.25)) {
      targetSquash = -0.1 - 0.06 * charge01;
    } else if (state === 'MirrorChannel' && this._portalBeat === 2) {
      targetSquash = -0.14;
    } else if (state === 'CombatIdle' && !hasClip) {
      targetSquash = -0.04;
    }
    this.spring.setTarget(targetSquash, targetDashStretch);

    // 4. Living Idle Breathing & Periodic Curious Fidget (runs even when rigged!)
    let extraBreathY = 0;
    let additiveBounceY = 0;
    let additivePitch = 0;
    let additiveRoll = 0;
    let additiveTwist = 0;
    let shakeX = 0;
    let shakeZ = 0;

    const isIdleState = state === 'Idle' || state === 'CombatIdle';
    if (isIdleState) {
      const freq = state === 'CombatIdle' ? this._breathFreq * 1.35 : this._breathFreq;
      const amp = hasClip ? this._breathAmp : this._breathAmp * 1.4;
      extraBreathY = Math.sin(this._clockSec * freq) * amp;

      this._idleElapsedSec += safeDt;
      if (this._idleElapsedSec >= this._nextFidgetSec && !this._dialogueBounceActive) {
        this._idleElapsedSec = 0;
        // Deterministic pseudo-random interval in [minIntervalSec, maxIntervalSec]
        const frac = 0.5 + 0.5 * Math.sin(this._clockSec * 1.73 + 0.9);
        this._nextFidgetSec = this._fidgetMinSec + frac * (this._fidgetMaxSec - this._fidgetMinSec);
        this._fidgetActiveTimer = 0.42;
        this.spring.impulse(0.045, 1.4, 0);
      }
      if (this._fidgetActiveTimer > 0) {
        this._fidgetActiveTimer = Math.max(0, this._fidgetActiveTimer - safeDt);
        const fU = 1.0 - this._fidgetActiveTimer / 0.42;
        additiveRoll += Math.sin(fU * TWO_PI) * 0.055;
        additiveBounceY += Math.sin(fU * Math.PI) * 0.035;
      }
    } else {
      this._idleElapsedSec = 0;
    }

    // Dialogue rhythmic bounce (Acornia Trait #14 — always layered!)
    if (this._dialogueBounceActive || (state === 'Interact' && subMode === 'dialogue')) {
      const dWave = Math.abs(Math.sin(this._clockSec * 4.8));
      additiveBounceY += dWave * 0.042;
      extraBreathY += (dWave - 0.5) * 0.04;
      additivePitch += 0.04 * Math.sin(this._clockSec * 4.8);
    }

    // Spell charge suction tremble (Acornia Trait #6 — always layered!)
    if (isCharging) {
      const vib = 0.012 + 0.016 * charge01;
      shakeX += Math.sin(this._clockSec * 44.0) * vib;
      shakeZ += Math.cos(this._clockSec * 52.0) * vib;
      additivePitch -= 0.08 * (0.4 + 0.6 * charge01);
    }

    // 5-Beat Mirror Rift Shift procedural emphasis (Acornia Trait #4 — always layered!)
    if (state === 'MirrorChannel' || (state === 'Interact' && subMode === 'portal')) {
      if (this._portalBeat === 1) {
        additivePitch -= 0.14;
      } else if (this._portalBeat === 2) {
        // 38 Hz micro-tremble charge!
        shakeX += Math.sin(this._clockSec * TWO_PI * 38.0) * 0.022;
        shakeZ += Math.cos(this._clockSec * TWO_PI * 33.0) * 0.018;
        additivePitch += 0.1;
      } else if (this._portalBeat === 3) {
        additivePitch -= 0.12 * Math.exp(-stateTime * 4.0);
      }
    }

    // Subtle airborne pitch modulation even when rigged
    if (state === 'JumpAir' || state === 'JumpStart') {
      const airPitch =
        vy > 1.0
          ? -0.08 * THREE.MathUtils.clamp(vy / 11.8, 0, 1)
          : 0.14 * THREE.MathUtils.clamp(-vy / 14.0, 0, 1);
      additivePitch += hasClip ? airPitch * 0.55 : airPitch;
    }

    // 5. Complete Lively Rig-Free Procedural Fallback (whenever a clip is missing!)
    let targetPitch = basePitchRad + additivePitch;
    let targetRoll = baseBankRad + additiveRoll;
    let targetTwist = additiveTwist;
    let targetBounceY = additiveBounceY;

    if (!hasClip) {
      const normT = THREE.MathUtils.clamp(stateTime / stateDuration, 0, 1);

      switch (state) {
        case 'Idle': {
          targetBounceY += (0.5 + 0.5 * Math.sin(this._clockSec * this._breathFreq)) * 0.024;
          targetRoll += Math.sin(this._clockSec * 1.2) * 0.028;
          break;
        }
        case 'CombatIdle': {
          targetBounceY += Math.abs(Math.sin(this._clockSec * 3.6)) * 0.032;
          targetPitch += 0.09;
          targetTwist += Math.sin(this._clockSec * 1.8) * 0.06;
          break;
        }
        case 'Walk':
        case 'Run': {
          const prevPhase = this._fallbackStridePhase;
          const strideRate = 7.2 + speedNorm * 6.8;
          this._fallbackStridePhase += safeDt * strideRate;
          if (grounded && planarSpeed > 0.45) {
            const prevStep = Math.floor(prevPhase / Math.PI);
            const currStep = Math.floor(this._fallbackStridePhase / Math.PI);
            if (currStep > prevStep) {
              this._pendingFallbackFoot = this._fallbackFootIndex === 0 ? 'L' : 'R';
              this._fallbackFootIndex = 1 - this._fallbackFootIndex;
            }
          }
          const sinP = Math.sin(this._fallbackStridePhase);
          const absSin = Math.abs(sinP);
          targetBounceY += absSin * (0.08 + 0.085 * speedNorm);
          targetRoll += sinP * 0.11 * Math.max(0.35, speedNorm);
          extraBreathY += (absSin - 0.5) * 0.08 * speedNorm;
          break;
        }
        case 'Dash':
        case 'SprintDash': {
          // Crisp forward aerodynamic tuck + dynamic roll arc
          targetPitch = 0.42 + Math.sin(normT * Math.PI) * 0.25;
          targetBounceY += Math.sin(normT * Math.PI) * 0.12;
          break;
        }
        case 'JumpStart':
        case 'JumpAir':
        case 'Land': {
          // Handled smoothly by squash spring + airborne pitch above
          if (state === 'Land') {
            targetPitch += 0.12 * (1.0 - normT);
          }
          break;
        }
        case 'LightAttack1': {
          // 3-phase torso slash: -35° wind-up -> +55° snap -> settle
          if (normT < 0.25) {
            const u = normT / 0.25;
            targetTwist = THREE.MathUtils.lerp(0, -0.62, u);
            targetPitch = -0.1 * u;
          } else if (normT < 0.52) {
            const u = (normT - 0.25) / 0.27;
            targetTwist = THREE.MathUtils.lerp(-0.62, 0.96, u);
            targetPitch = THREE.MathUtils.lerp(-0.1, 0.22, u);
            targetRoll = -0.14 * Math.sin(u * Math.PI);
          } else {
            const u = (normT - 0.52) / 0.48;
            targetTwist = THREE.MathUtils.lerp(0.96, 0, u);
            targetPitch = THREE.MathUtils.lerp(0.22, 0, u);
          }
          break;
        }
        case 'LightAttack2': {
          // Backhand counter-slash: +40° -> -60°
          if (normT < 0.24) {
            const u = normT / 0.24;
            targetTwist = THREE.MathUtils.lerp(0, 0.7, u);
            targetRoll = 0.12 * u;
          } else if (normT < 0.52) {
            const u = (normT - 0.24) / 0.28;
            targetTwist = THREE.MathUtils.lerp(0.7, -1.05, u);
            targetPitch = 0.2 * Math.sin(u * Math.PI);
            targetRoll = 0.18 * Math.sin(u * Math.PI);
          } else {
            const u = (normT - 0.52) / 0.48;
            targetTwist = THREE.MathUtils.lerp(-1.05, 0, u);
          }
          break;
        }
        case 'LightAttack3': {
          // Heavy heroic finisher: crouch coil -> 360° upward spin-cleave + micro-hop -> slam
          if (normT < 0.3) {
            const u = normT / 0.3;
            targetPitch = -0.22 * u;
            targetTwist = -0.45 * u;
          } else if (normT < 0.6) {
            const u = (normT - 0.3) / 0.3;
            targetTwist = -0.45 + u * (TWO_PI + 0.45);
            targetBounceY += Math.sin(u * Math.PI) * 0.24;
            targetPitch = THREE.MathUtils.lerp(-0.22, 0.32, u);
          } else {
            const u = (normT - 0.6) / 0.4;
            targetTwist = 0;
            targetPitch = THREE.MathUtils.lerp(0.32, 0, u);
          }
          break;
        }
        case 'SpellCast':
        case 'SpellCharged': {
          // Gather inhale -> explosive forward snap -> spring settle
          if (normT < 0.3) {
            const u = normT / 0.3;
            targetPitch = -0.14 * u;
            shakeX += Math.sin(this._clockSec * 46.0) * 0.015;
          } else if (normT < 0.55) {
            const u = (normT - 0.3) / 0.25;
            targetPitch = THREE.MathUtils.lerp(-0.14, 0.26, u);
          } else {
            const u = (normT - 0.55) / 0.45;
            targetPitch = THREE.MathUtils.lerp(0.26, 0, u);
          }
          break;
        }
        case 'MirrorChannel': {
          // 5-beat proud relic raise -> crouched tremble -> recoil burst -> settle
          if (normT < 0.22) {
            targetPitch = -0.18;
            targetBounceY += 0.04;
          } else if (normT < 0.45) {
            targetPitch = 0.12;
          } else if (normT < 0.78) {
            const u = (normT - 0.45) / 0.33;
            targetPitch = -0.22 * (1.0 - u);
            targetBounceY += Math.sin(u * Math.PI) * 0.14;
          }
          break;
        }
        case 'Interact': {
          if (subMode !== 'dialogue') {
            targetBounceY += Math.abs(Math.sin(normT * TWO_PI)) * 0.11;
            targetPitch += Math.sin(normT * Math.PI) * 0.16;
          }
          break;
        }
        case 'HitReact': {
          const decay = Math.exp(-normT * 3.8);
          targetPitch = -0.34 * decay;
          targetRoll = 0.22 * this._hitRecoilDir * decay;
          shakeX += Math.sin(this._clockSec * 58.0) * 0.025 * decay;
          break;
        }
        case 'Death': {
          const collapse = THREE.MathUtils.smoothstep(normT, 0.0, 0.7);
          targetPitch = -1.35 * collapse;
          targetRoll = 0.25 * collapse;
          targetBounceY = -0.28 * collapse;
          break;
        }
        case 'Victory': {
          const hop = Math.abs(Math.sin(this._clockSec * 6.8));
          targetBounceY += hop * 0.32;
          targetRoll += Math.sin(this._clockSec * 3.4) * 0.14;
          extraBreathY += (hop - 0.5) * 0.12;
          break;
        }
        default: {
          if (isCombatStance) {
            targetPitch += 0.06;
          }
          break;
        }
      }
    } else if (state === 'Victory') {
      // Celebratory buoyant bounce layered lightly even on top of Victory clip!
      const hop = Math.abs(Math.sin(this._clockSec * 5.6));
      targetBounceY += hop * 0.08;
    }

    // 6. Smooth critically-damped transform application onto pivots
    const leanAlpha = 1.0 - Math.exp(-this._leanSmoothRate * safeDt);
    const snapFast = !hasClip && (state === 'LightAttack1' || state === 'LightAttack2' || state === 'LightAttack3' || state === 'HitReact' || state === 'Dash');
    const rotAlpha = snapFast ? 1.0 - Math.exp(-26.0 * safeDt) : leanAlpha;

    this._bankRoll += (targetRoll - this._bankRoll) * rotAlpha;
    this._pitchLean += (targetPitch - this._pitchLean) * rotAlpha;
    this._twistY += (targetTwist - this._twistY) * rotAlpha;
    this._bounceY += (targetBounceY - this._bounceY) * rotAlpha;
    this._shakeX = shakeX;
    this._shakeZ = shakeZ;

    // 7. Update 2nd-order SquashSpring onto squashPivot
    this.spring.update(safeDt, this.squashPivot, extraBreathY);

    // 8. Apply banking, pitch lean, twist, bounce & tremble onto leanPivot
    if (this.leanPivot) {
      this.leanPivot.position.set(this._shakeX, this._bounceY, this._shakeZ);
      this.leanPivot.rotation.set(this._pitchLean, this._twistY, this._bankRoll);
    }

    // 9. Update Tier-B Secondary Sway Vector4 (for cloak/hat vertex shader) + Tier-A Aux Bones
    this._updateSecondarySprings(safeDt, vx, vy, vz, fwdX, fwdZ, speedNorm);
  }

  /**
   * Apply Tier-A auxiliary bone spring follow-through (call AFTER `mixer.update`!).
   */
  applyAuxBoneSprings() {
    if (this._auxChains.length === 0) return;
    for (let i = 0; i < this._auxChains.length; i++) {
      const ch = this._auxChains[i];
      this._auxEuler.set(ch.pitch, 0, ch.roll, 'XYZ');
      this._auxDeltaQuat.setFromEuler(this._auxEuler);
      ch.bone.quaternion.multiply(this._auxDeltaQuat);
    }
  }

  /**
   * Hard reset all springs, leans, and pivot transforms to exact neutral rest.
   */
  reset() {
    this.spring.reset(this.squashPivot);
    this._hasPrevKinematics = false;
    this._prevYaw = 0;
    this._prevVx = 0;
    this._prevVz = 0;
    this._smoothedOmega = 0;
    this._bankRoll = 0;
    this._pitchLean = 0;
    this._twistY = 0;
    this._bounceY = 0;
    this._shakeX = 0;
    this._shakeZ = 0;
    this._idleElapsedSec = 0;
    this._fidgetActiveTimer = 0;
    this._dialogueBounceActive = false;
    this._portalBeat = 0;
    this._fallbackStridePhase = 0;
    this._fallbackFootIndex = 0;
    this._pendingFallbackFoot = null;

    this.secondarySway.set(0, 0, 0, 0);
    this._secVelX = 0;
    this._secVelY = 0;
    this._secVelZ = 0;

    for (let i = 0; i < this._auxChains.length; i++) {
      const ch = this._auxChains[i];
      ch.pitch = 0;
      ch.pitchV = 0;
      ch.roll = 0;
      ch.rollV = 0;
    }

    if (this.leanPivot) {
      this.leanPivot.position.set(0, 0, 0);
      this.leanPivot.rotation.set(0, 0, 0);
    }
  }

  _updateSecondarySprings(dt, vx, vy, vz, fwdX, fwdZ, speedNorm) {
    if (dt <= 0) return;

    // Project velocity into hero local space (+Z forward, +X left)
    const leftX = fwdZ;
    const leftZ = -fwdX;
    const localFwd = vx * fwdX + vz * fwdZ;
    const localLeft = vx * leftX + vz * leftZ;

    // Negated inertia targets (moving forward sweeps cloak backward, falling lifts hem up)
    const tgtX = THREE.MathUtils.clamp(-localLeft * 0.025 - this._smoothedOmega * 0.02, -0.14, 0.14);
    const tgtY = THREE.MathUtils.clamp(-vy * 0.015, -0.12, 0.14);
    const tgtZ = THREE.MathUtils.clamp(-localFwd * 0.025, -0.14, 0.14);

    // 2nd-order shader sway spring
    const ax = -this._secK * (this.secondarySway.x - tgtX) - this._secC * this._secVelX;
    const ay = -this._secK * (this.secondarySway.y - tgtY) - this._secC * this._secVelY;
    const az = -this._secK * (this.secondarySway.z - tgtZ) - this._secC * this._secVelZ;

    this._secVelX += ax * dt;
    this._secVelY += ay * dt;
    this._secVelZ += az * dt;

    this.secondarySway.x = THREE.MathUtils.clamp(this.secondarySway.x + this._secVelX * dt, -0.18, 0.18);
    this.secondarySway.y = THREE.MathUtils.clamp(this.secondarySway.y + this._secVelY * dt, -0.18, 0.18);
    this.secondarySway.z = THREE.MathUtils.clamp(this.secondarySway.z + this._secVelZ * dt, -0.18, 0.18);
    this.secondarySway.w = (this._clockSec * this._flutterHz * TWO_PI) % 600.0;

    // Tier-A auxiliary bone spring chains
    if (this._auxChains.length > 0) {
      const targetPitch = THREE.MathUtils.clamp(-localFwd * 0.05 - vy * 0.028, -0.48, 0.32);
      const targetRoll = THREE.MathUtils.clamp(-this._smoothedOmega * 0.035 - localLeft * 0.04, -0.32, 0.32);
      const flutter = Math.sin(this._clockSec * this._flutterHz * TWO_PI) * 0.035 * (0.25 + speedNorm);

      for (let i = 0; i < this._auxChains.length; i++) {
        const ch = this._auxChains[i];
        const ap = -this._boneK * (ch.pitch - (targetPitch + flutter)) - this._boneC * ch.pitchV;
        const ar = -this._boneK * (ch.roll - targetRoll) - this._boneC * ch.rollV;
        ch.pitchV += ap * dt;
        ch.rollV += ar * dt;
        ch.pitch = THREE.MathUtils.clamp(ch.pitch + ch.pitchV * dt, -0.55, 0.4);
        ch.roll = THREE.MathUtils.clamp(ch.roll + ch.rollV * dt, -0.4, 0.4);
      }
    }
  }
}

export default ProceduralSpringLayer;
