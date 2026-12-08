/**
 * Full 14-state+ skeletal & procedural Animation FSM driving `THREE.AnimationMixer`
 * + `ProceduralSpringLayer` with exact crossfade durations (`0.04–0.15 s`),
 * continuous 1D Idle/Walk/Run blend tree with stride phase-locking & speed-scaled
 * `timeScale`, `LoopOnce` + `clampWhenFinished` one-shot actions, post-mixer
 * `Spine2`/`Neck`/`Head` zero-GC look-at, phase-locked L/R heel-strike tracking,
 * `EVENTS.ANIM_STATE_CHANGED` emission, and `RuntimeBridge` telemetry.
 */

import * as THREE from 'three';
import { EVENTS } from '../core/EventBus.js';
import { LOCOMOTION_CONFIG } from '../data/gameConfig.js';
import { buildBoneMap, buildClipMap } from './ClipMerger.js';
import { ProceduralSpringLayer } from './ProceduralSpringLayer.js';

const DEG2RAD = Math.PI / 180;

export const ANIM_STATES = Object.freeze({
  IDLE: 'Idle',
  COMBAT_IDLE: 'CombatIdle',
  WALK: 'Walk',
  RUN: 'Run',
  DASH: 'Dash',
  JUMP_START: 'JumpStart',
  JUMP_AIR: 'JumpAir',
  LAND: 'Land',
  LIGHT_ATTACK_1: 'LightAttack1',
  LIGHT_ATTACK_2: 'LightAttack2',
  LIGHT_ATTACK_3: 'LightAttack3',
  SPELL_CAST: 'SpellCast',
  SPELL_CHARGED: 'SpellCharged',
  MIRROR_CHANNEL: 'MirrorChannel',
  INTERACT: 'Interact',
  HIT_REACT: 'HitReact',
  DEATH: 'Death',
  VICTORY: 'Victory',
});

/** States that run continuous 1D grounded locomotion blending (Idle/CombatIdle <-> Walk <-> Run). */
const LOCOMOTION_STATES = new Set([
  ANIM_STATES.IDLE,
  ANIM_STATES.COMBAT_IDLE,
  ANIM_STATES.WALK,
  ANIM_STATES.RUN,
]);

/** States that play as `THREE.LoopOnce` with `clampWhenFinished = true`. */
const ONE_SHOT_STATES = new Set([
  ANIM_STATES.DASH,
  ANIM_STATES.JUMP_START,
  ANIM_STATES.LAND,
  ANIM_STATES.LIGHT_ATTACK_1,
  ANIM_STATES.LIGHT_ATTACK_2,
  ANIM_STATES.LIGHT_ATTACK_3,
  ANIM_STATES.SPELL_CAST,
  ANIM_STATES.SPELL_CHARGED,
  ANIM_STATES.MIRROR_CHANNEL,
  ANIM_STATES.INTERACT,
  ANIM_STATES.HIT_REACT,
  ANIM_STATES.DEATH,
  ANIM_STATES.VICTORY,
]);

/** Fallback clip resolution chain when a specific state clip is missing from a GLB. */
const CLIP_FALLBACK_CHAIN = Object.freeze({
  CombatIdle: ['CombatIdle', 'Idle'],
  Idle: ['Idle', 'CombatIdle'],
  Walk: ['Walk', 'Run'],
  Run: ['Run', 'Walk'],
  Dash: ['Dash'],
  JumpStart: ['JumpStart', 'Jump'],
  JumpAir: ['JumpAir', 'Jump'],
  Land: ['Land'],
  LightAttack1: ['LightAttack1', 'Attack1'],
  LightAttack2: ['LightAttack2', 'LightAttack1', 'Attack1'],
  LightAttack3: ['LightAttack3', 'LightAttack1', 'Attack1'],
  SpellCast: ['SpellCast', 'SpellCharged'],
  SpellCharged: ['SpellCharged', 'SpellCast'],
  MirrorChannel: ['MirrorChannel', 'SpellCharged', 'SpellCast'],
  Interact: ['Interact', 'Wave', 'Talk', 'Idle'],
  HitReact: ['HitReact'],
  Death: ['Death'],
  Victory: ['Victory', 'VictoryCheer'],
});

/** Per-state post-mixer head/spine look-at weight target (`02-character-locomotion.md` §3.6). */
const LOOK_AT_STATE_WEIGHT = Object.freeze({
  Idle: 1.0,
  CombatIdle: 1.0,
  Walk: 1.0,
  Run: 1.0,
  Interact: 1.0,
  SpellCast: 0.9,
  SpellCharged: 0.95,
  MirrorChannel: 0.35,
  JumpStart: 0.4,
  JumpAir: 0.4,
  Land: 0.4,
  Dash: 0.0,
  LightAttack1: 0.0,
  LightAttack2: 0.0,
  LightAttack3: 0.0,
  HitReact: 0.0,
  Death: 0.0,
  Victory: 0.35,
});

/** Default nominal state durations (seconds) used for procedural timing & one-shot scaling. */
const DEFAULT_STATE_DURATION_SEC = Object.freeze({
  Dash: 0.24,
  JumpStart: 0.085,
  Land: 0.13,
  LightAttack1: 0.42,
  LightAttack2: 0.45,
  LightAttack3: 0.68,
  SpellCast: 0.38,
  SpellCharged: 0.56,
  MirrorChannel: 1.25,
  Interact: 0.42,
  HitReact: 0.3,
  Death: 1.2,
  Victory: 1.4,
});

function normalizeStateAlias(stateName) {
  if (stateName === 'SprintDash') return ANIM_STATES.DASH;
  return stateName || ANIM_STATES.IDLE;
}

export class AnimationController {
  /**
   * @param {object} [options]
   * @param {string} [options.id='hero'] Identifier reported in `EVENTS.ANIM_STATE_CHANGED` and telemetry
   * @param {THREE.Object3D | null} [options.model=null] Cloned character mesh root bound to `AnimationMixer`
   * @param {THREE.AnimationClip[] | Map<string, THREE.AnimationClip> | Record<string, any> | null} [options.clips=null]
   * @param {import('../core/EventBus.js').EventBus | null} [options.bus=null]
   * @param {object} [options.config=LOCOMOTION_CONFIG]
   * @param {THREE.Object3D | null} [options.squashPivot=null]
   * @param {THREE.Object3D | null} [options.leanPivot=null]
   * @param {THREE.Object3D | null} [options.animPivot=null]
   * @param {ProceduralSpringLayer | null} [options.springLayer=null]
   * @param {readonly string[] | null} [options.canonicalNames=null]
   */
  constructor({
    id = 'hero',
    model = null,
    clips = null,
    bus = null,
    config = LOCOMOTION_CONFIG,
    squashPivot = null,
    leanPivot = null,
    animPivot = null,
    springLayer = null,
    canonicalNames = null,
  } = {}) {
    this.id = id;
    this._bus = bus;
    this._config = config || LOCOMOTION_CONFIG;
    this._canonicalNames = canonicalNames;

    this.springLayer =
      springLayer ||
      new ProceduralSpringLayer({
        squashPivot,
        leanPivot,
        animPivot,
        config: this._config,
      });

    // Mixer, bone map & clip/action registries
    /** @type {THREE.Object3D | null} */
    this.model = null;
    /** @type {THREE.AnimationMixer | null} */
    this.mixer = null;
    /** @type {ReturnType<typeof buildBoneMap> | null} */
    this.boneMap = null;
    /** @type {Map<string, THREE.AnimationClip>} */
    this.clips = new Map();
    /** @type {Map<string, THREE.AnimationAction>} */
    this.actions = new Map();

    this._boneCount = 0;
    this._hasSkeletalClips = false;

    // FSM state
    this._state = ANIM_STATES.IDLE;
    this._prevState = ANIM_STATES.IDLE;
    this._subMode = '';
    this._stateTime = 0;
    this._stateDuration = 0.4;
    this._isCombatStance = false;

    /** @type {THREE.AnimationAction | null} */
    this._activeAction = null;
    this._activeClipName = '';
    this._activeWeight = 0;

    // 1D grounded locomotion blend weights
    this._wIdle = 1;
    this._wWalk = 0;
    this._wRun = 0;
    this._locoBlendActive = false;

    // Phase-locked footstep tracking
    const phases = this._config.footstepPhases || [0.08, 0.58];
    this._leftFootPhase = phases[0] ?? 0.08;
    this._rightFootPhase = phases[1] ?? 0.58;
    this._prevStridePhaseU = -1;
    this._footstepCooldownSec = 0;

    // Post-mixer Look-At state & zero-GC scratch objects (§3.6)
    const lookCfg = this._config.lookAt || LOCOMOTION_CONFIG.lookAt;
    this._maxHeadYawRad = (lookCfg.maxHeadYawDeg ?? 48) * DEG2RAD;
    this._maxHeadPitchRad = (lookCfg.maxHeadPitchDeg ?? 22) * DEG2RAD;
    this._maxSpineYawRad = (lookCfg.maxSpineYawDeg ?? 18) * DEG2RAD;
    this._spineRatio = lookCfg.spineWeightRatio ?? 0.3;
    this._neckRatio = lookCfg.neckWeightRatio ?? 0.35;
    this._headRatio = lookCfg.headWeightRatio ?? 0.65;
    this._cutoffBehindRad = (lookCfg.cutoffBehindDeg ?? 115) * DEG2RAD;
    this._lookSmoothRate = lookCfg.smoothRate ?? 11.0;

    this._lookWeight = 0;
    this._lookYaw = 0;
    this._lookPitch = 0;
    this._headWorldPos = new THREE.Vector3();
    this._dirVec = new THREE.Vector3();
    this._rootInvQuat = new THREE.Quaternion();
    this._lookEuler = new THREE.Euler(0, 0, 0, 'YXZ');
    this._lookQuat = new THREE.Quaternion();
    this._footWorldPos = new THREE.Vector3();

    // Reusable zero-GC EventBus & Telemetry payloads
    this._stateEventPayload = {
      entityId: this.id,
      prev: ANIM_STATES.IDLE,
      next: ANIM_STATES.IDLE,
      subMode: '',
    };
    this._telemetryOut = {
      id: this.id,
      time: 0,
      activeClip: 'Idle',
      weight: 0,
      boneCount: 0,
      state: ANIM_STATES.IDLE,
      hasSkeletalClips: false,
    };

    if (model) {
      this.bindModel(model, clips);
    }
  }

  get state() {
    return this._state;
  }

  get subMode() {
    return this._subMode;
  }

  get stateTime() {
    return this._stateTime;
  }

  get boneCount() {
    return this._boneCount;
  }

  get hasSkeletalClips() {
    return this._hasSkeletalClips;
  }

  get activeClipName() {
    return this._activeClipName || this._state;
  }

  /**
   * Bind (or hot-swap) a Three.js character model & clip bundle onto this controller.
   * Safe to call with unrigged fallback meshes (`clips = []`).
   *
   * @param {THREE.Object3D} model
   * @param {THREE.AnimationClip[] | Map<string, THREE.AnimationClip> | Record<string, any> | null} [clips=null]
   */
  bindModel(model, clips = null) {
    if (this.mixer && this.model) {
      this.mixer.stopAllAction();
      this.mixer.uncacheRoot(this.model);
    }

    this.model = model;
    this.clips.clear();
    this.actions.clear();
    this._activeAction = null;
    this._activeClipName = '';
    this._activeWeight = 0;
    this._locoBlendActive = false;

    if (!model) {
      this.mixer = null;
      this.boneMap = null;
      this._boneCount = 0;
      this._hasSkeletalClips = false;
      return;
    }

    // Prevent SkinnedMeshes from disappearing when animations swing limbs outside bind AABB
    model.traverse((node) => {
      if (node.isSkinnedMesh) {
        node.frustumCulled = false;
      }
    });

    this.boneMap = buildBoneMap(model);
    this._boneCount = this.boneMap.boneCount;
    this.springLayer.setAuxBones(this.boneMap.auxBones);

    this.mixer = new THREE.AnimationMixer(model);

    const clipMap = buildClipMap(model, clips, {
      canonicalNames: this._canonicalNames,
      stripRootMotionXZ: true,
      preserveHipY: true,
      dropBoneScaleTracks: true,
      dropUnmatchedTracks: true,
      sliceJumpSubclips: true,
    });

    for (const [key, clip] of clipMap.entries()) {
      this.clips.set(key, clip);
      const action = this.mixer.clipAction(clip);
      if (ONE_SHOT_STATES.has(key)) {
        action.setLoop(THREE.LoopOnce, 1);
        action.clampWhenFinished = true;
      } else {
        action.setLoop(THREE.LoopRepeat, Infinity);
        action.clampWhenFinished = false;
      }
      this.actions.set(key, action);
    }

    this._hasSkeletalClips = this.clips.size > 0 && this._boneCount > 0;

    // Seed initial Idle state cleanly
    this.setState(this._isCombatStance ? ANIM_STATES.COMBAT_IDLE : ANIM_STATES.IDLE, {
      force: true,
      crossfadeSec: 0,
      silent: true,
    });
  }

  /**
   * Toggle Sanctuary relaxed stance (`Idle`) vs Shadowfell combat stance (`CombatIdle`).
   * @param {boolean} enabled
   */
  setCombatStance(enabled) {
    const next = Boolean(enabled);
    if (this._isCombatStance === next) return;
    this._isCombatStance = next;
    if (this._state === ANIM_STATES.IDLE && next) {
      this.setState(ANIM_STATES.COMBAT_IDLE);
    } else if (this._state === ANIM_STATES.COMBAT_IDLE && !next) {
      this.setState(ANIM_STATES.IDLE);
    }
  }

  /**
   * Check whether a real skeletal clip exists for the given state (directly or via alias).
   * @param {string} stateName
   * @returns {boolean}
   */
  hasClipForState(stateName) {
    return this._resolveActionForState(stateName) !== null;
  }

  /**
   * Transition the FSM to `nextState` with exact crossfade durations (`0.04–0.15 s`),
   * automatic spring impulses, and `EVENTS.ANIM_STATE_CHANGED` emission.
   *
   * @param {string} rawNextState
   * @param {object} [options]
   * @param {boolean} [options.force=false] Re-trigger even if already in `nextState`
   * @param {number | null} [options.crossfadeSec=null] Optional explicit fade override
   * @param {number | null} [options.durationSec=null] Expected duration for one-shot time-scaling
   * @param {number} [options.timeScale=1.0] Explicit playback rate multiplier
   * @param {string} [options.subMode=''] Optional subMode ('dialogue' | 'portal' | 'standard')
   * @param {boolean} [options.silent=false] Suppress `ANIM_STATE_CHANGED` event
   * @param {boolean} [options.skipSpringImpulse=false]
   * @returns {boolean} True if state transitioned
   */
  setState(
    rawNextState,
    {
      force = false,
      crossfadeSec = null,
      durationSec = null,
      timeScale = 1.0,
      subMode = '',
      silent = false,
      skipSpringImpulse = false,
    } = {}
  ) {
    const nextState = normalizeStateAlias(rawNextState);
    if (!force && nextState === this._state && subMode === this._subMode) {
      return false;
    }

    const prevState = this._state;
    this._prevState = prevState;
    this._state = nextState;
    this._subMode = subMode || '';
    this._stateTime = 0;
    this._stateDuration =
      durationSec && durationSec > 0
        ? durationSec
        : DEFAULT_STATE_DURATION_SEC[nextState] || 0.4;

    const fadeSec =
      crossfadeSec !== null && Number.isFinite(crossfadeSec)
        ? Math.max(0, crossfadeSec)
        : this._resolveCrossfadeSec(prevState, nextState);

    // Apply skeletal transition on AnimationMixer
    if (this.mixer) {
      if (LOCOMOTION_STATES.has(nextState)) {
        this._enterLocomotionBlend(nextState, fadeSec);
      } else {
        this._enterOneShotOrSpecialState(nextState, fadeSec, timeScale);
      }
    }

    // Trigger synchronized additive spring impulse (always runs!)
    if (!skipSpringImpulse) {
      this._triggerStateSpringImpulse(prevState, nextState, subMode);
    }

    if (!silent && this._bus) {
      this._stateEventPayload.entityId = this.id;
      this._stateEventPayload.prev = prevState;
      this._stateEventPayload.next = nextState;
      this._stateEventPayload.subMode = this._subMode;
      this._bus.emit(EVENTS.ANIM_STATE_CHANGED, this._stateEventPayload);
    }

    return true;
  }

  /**
   * Advance `AnimationMixer`, 1D locomotion blend tree, post-mixer `Head`/`Neck`/`Spine2`
   * look-at, auxiliary bone springs, and `ProceduralSpringLayer`.
   *
   * @param {number} realDt Unscaled real delta time (seconds)
   * @param {number} scaledDt Hitstop-scaled simulation delta time (seconds)
   * @param {object} [motionCtx]
   * @param {number} [motionCtx.vx=0]
   * @param {number} [motionCtx.vy=0]
   * @param {number} [motionCtx.vz=0]
   * @param {number} [motionCtx.planarSpeed=0]
   * @param {number} [motionCtx.yaw=0]
   * @param {boolean} [motionCtx.grounded=true]
   * @param {boolean} [motionCtx.isCharging=false]
   * @param {number} [motionCtx.charge01=0]
   * @param {THREE.Vector3 | null} [motionCtx.lookAtTarget=null]
   * @param {THREE.Object3D | null} [motionCtx.rootObject=null]
   */
  update(realDt, scaledDt, motionCtx = null) {
    const dt = Math.min(Math.max(scaledDt, 0), 0.05);
    const safeRealDt = Math.min(Math.max(realDt, 0), 0.05);

    this._stateTime += dt;
    if (this._footstepCooldownSec > 0) {
      this._footstepCooldownSec = Math.max(0, this._footstepCooldownSec - dt);
    }

    const planarSpeed = motionCtx
      ? (motionCtx.planarSpeed ?? Math.hypot(motionCtx.vx || 0, motionCtx.vz || 0))
      : 0;

    // 1. Update continuous 1D Idle/Walk/Run blend weights & speed-scaled timeScale
    if (this.mixer && LOCOMOTION_STATES.has(this._state)) {
      this._updateLocomotionBlendTree(dt, planarSpeed);
    }

    // 2. Advance THREE.AnimationMixer in scaled game time (pauses crisply on hitstop!)
    if (this.mixer) {
      this.mixer.update(dt);
    }

    // 3. Post-mixer Head/Neck/Spine2 look-at + Tier-A auxiliary cloak/hat bone springs
    if (this.boneMap && this._boneCount > 0) {
      this.applyLookAt(
        dt > 0 ? dt : safeRealDt * 0.25,
        motionCtx ? motionCtx.lookAtTarget : null,
        (motionCtx && motionCtx.rootObject) || this.model
      );
      this.springLayer.applyAuxBoneSprings();
    }

    // 4. Update active clip/weight telemetry snapshot
    this._syncActiveClipMetrics();

    // 5. Update additive 2nd-order ProceduralSpringLayer (always runs, full fallback if no clip!)
    const hasActiveClip = this._activeAction !== null && this._activeWeight > 0.05;
    this.springLayer.update(dt, {
      state: this._state,
      stateTime: this._stateTime,
      stateDuration: this._stateDuration,
      hasActiveClip,
      vx: motionCtx ? motionCtx.vx || 0 : 0,
      vy: motionCtx ? motionCtx.vy || 0 : 0,
      vz: motionCtx ? motionCtx.vz || 0 : 0,
      planarSpeed,
      yaw: motionCtx ? motionCtx.yaw || 0 : 0,
      grounded: motionCtx ? motionCtx.grounded !== false : true,
      isCharging: motionCtx ? Boolean(motionCtx.isCharging) : false,
      charge01: motionCtx ? motionCtx.charge01 || 0 : 0,
      subMode: this._subMode,
      isCombatStance: this._isCombatStance,
    });
  }

  /**
   * Post-mixer zero-GC `Spine2`/`Neck`/`Head` look-at pass (`02-character-locomotion.md` §3.6).
   * Call immediately AFTER `mixer.update(dt)` (already invoked automatically inside `update()`).
   *
   * @param {number} dt
   * @param {THREE.Vector3 | null} targetWorldPos
   * @param {THREE.Object3D | null} rootObject
   */
  applyLookAt(dt, targetWorldPos, rootObject) {
    if (!this.boneMap || (!this.boneMap.headBone && !this.boneMap.neckBone)) return;

    const headBone = this.boneMap.headBone || this.boneMap.neckBone;
    const neckBone = this.boneMap.neckBone;
    const spine2Bone = this.boneMap.spine2Bone;

    const stateMask = LOOK_AT_STATE_WEIGHT[this._state] ?? 0.0;
    let desiredWeight = targetWorldPos ? stateMask : 0.0;
    let desiredYaw = 0;
    let desiredPitch = 0;

    if (targetWorldPos && desiredWeight > 0.001 && rootObject) {
      headBone.getWorldPosition(this._headWorldPos);
      this._dirVec.subVectors(targetWorldPos, this._headWorldPos);
      const distSq = this._dirVec.lengthSq();

      if (distSq > 0.04) {
        // Transform direction into character root local space (+Z forward, +Y up, +X left)
        rootObject.getWorldQuaternion(this._rootInvQuat).invert();
        this._dirVec.applyQuaternion(this._rootInvQuat);

        const horiz = Math.hypot(this._dirVec.x, this._dirVec.z);
        const relYaw = Math.atan2(this._dirVec.x, this._dirVec.z);
        const relPitch = -Math.atan2(this._dirVec.y, Math.max(horiz, 1e-4));

        // Attenuate smoothly to 0 when target is behind hero (> 115°) — no exorcist neck twists!
        const absYaw = Math.abs(relYaw);
        if (absYaw > this._cutoffBehindRad) {
          desiredWeight = 0;
        } else if (absYaw > this._maxHeadYawRad) {
          const span = Math.max(0.01, this._cutoffBehindRad - this._maxHeadYawRad);
          desiredWeight *= 1.0 - (absYaw - this._maxHeadYawRad) / span;
        }

        desiredYaw = THREE.MathUtils.clamp(relYaw, -this._maxHeadYawRad, this._maxHeadYawRad);
        desiredPitch = THREE.MathUtils.clamp(relPitch, -this._maxHeadPitchRad, this._maxHeadPitchRad);
      } else {
        desiredWeight = 0;
      }
    }

    const wAlpha = 1.0 - Math.exp(-10.0 * dt);
    const aAlpha = 1.0 - Math.exp(-this._lookSmoothRate * dt);
    this._lookWeight += (desiredWeight - this._lookWeight) * wAlpha;
    this._lookYaw += (desiredYaw - this._lookYaw) * aAlpha;
    this._lookPitch += (desiredPitch - this._lookPitch) * aAlpha;

    if (this._lookWeight < 0.005) {
      this._lookWeight = 0;
      return;
    }

    const effYaw = this._lookYaw * this._lookWeight;
    const effPitch = this._lookPitch * this._lookWeight;

    if (spine2Bone) {
      const spineYaw = THREE.MathUtils.clamp(
        effYaw * this._spineRatio,
        -this._maxSpineYawRad,
        this._maxSpineYawRad
      );
      this._lookEuler.set(0, spineYaw, 0, 'YXZ');
      this._lookQuat.setFromEuler(this._lookEuler);
      spine2Bone.quaternion.multiply(this._lookQuat);
    }

    if (neckBone && neckBone !== headBone) {
      this._lookEuler.set(effPitch * this._neckRatio, effYaw * this._neckRatio, 0, 'YXZ');
      this._lookQuat.setFromEuler(this._lookEuler);
      neckBone.quaternion.multiply(this._lookQuat);

      this._lookEuler.set(effPitch * this._headRatio, effYaw * this._headRatio, 0, 'YXZ');
      this._lookQuat.setFromEuler(this._lookEuler);
      headBone.quaternion.multiply(this._lookQuat);
    } else if (headBone) {
      this._lookEuler.set(effPitch, effYaw, 0, 'YXZ');
      this._lookQuat.setFromEuler(this._lookEuler);
      headBone.quaternion.multiply(this._lookQuat);
    }
  }

  /**
   * Phase-locked L/R heel-strike footstep detector (`02-character-locomotion.md` §4.1).
   * Writes world foot coordinates into `out` and returns `true` when a heel strike triggers.
   *
   * @param {number} planarSpeed
   * @param {boolean} grounded
   * @param {THREE.Vector3} rootPos
   * @param {number} rootYaw
   * @param {{ x: number, y: number, z: number, foot: 'L' | 'R', intensity: 'walk' | 'run' | 'sprint' }} out
   * @returns {boolean}
   */
  pollFootstep(planarSpeed, grounded, rootPos, rootYaw, out) {
    if (!grounded || planarSpeed < 0.45 || !LOCOMOTION_STATES.has(this._state)) {
      this._prevStridePhaseU = -1;
      return false;
    }

    if (this._footstepCooldownSec > 0) {
      return false;
    }

    const walkAction = this.actions.get(ANIM_STATES.WALK) || null;
    const runAction = this.actions.get(ANIM_STATES.RUN) || null;
    const strideAction =
      runAction && this._wRun >= this._wWalk && this._wRun > 0.2
        ? runAction
        : walkAction && this._wWalk > 0.2
          ? walkAction
          : null;

    /** @type {'L' | 'R' | null} */
    let firedFoot = null;

    if (strideAction) {
      const dur = strideAction.getClip().duration;
      if (dur > 0.05) {
        const u = ((strideAction.time % dur) + dur) % dur / dur;
        const prevU = this._prevStridePhaseU;
        this._prevStridePhaseU = u;

        if (prevU >= 0) {
          if (this._crossedPhase(prevU, u, this._leftFootPhase)) {
            firedFoot = 'L';
          } else if (this._crossedPhase(prevU, u, this._rightFootPhase)) {
            firedFoot = 'R';
          }
        }
      }
    } else {
      // Rig-free fallback stride trigger
      firedFoot = this.springLayer.consumeFallbackFootstep();
    }

    if (!firedFoot) return false;

    this._footstepCooldownSec = 0.14;

    const footBone =
      firedFoot === 'L'
        ? this.boneMap && this.boneMap.leftFootBone
        : this.boneMap && this.boneMap.rightFootBone;

    if (footBone) {
      footBone.getWorldPosition(this._footWorldPos);
      out.x = this._footWorldPos.x;
      out.y = Math.max(0.03, Math.min(rootPos.y + 0.06, this._footWorldPos.y));
      out.z = this._footWorldPos.z;
    } else {
      // Right-handed +X is hero left (`left = (cos(yaw), -sin(yaw))`)
      const sideSign = firedFoot === 'L' ? 0.18 : -0.18;
      out.x = rootPos.x + Math.cos(rootYaw) * sideSign;
      out.y = rootPos.y + 0.04;
      out.z = rootPos.z - Math.sin(rootYaw) * sideSign;
    }

    out.foot = firedFoot;
    const runThresh = this._config.blendThresholds?.walkToRunSpeed ?? 3.1;
    const sprintThresh = (this._config.runSpeed ?? 5.6) + 0.6;
    out.intensity =
      planarSpeed >= sprintThresh ? 'sprint' : planarSpeed >= runThresh ? 'run' : 'walk';

    return true;
  }

  /**
   * Zero-GC telemetry snapshot matching `RuntimeBridge` (`window.__QA__.getState().mixers`).
   * @param {object} [out]
   * @returns {{ id: string, time: number, activeClip: string, weight: number, boneCount: number, state: string, hasSkeletalClips: boolean }}
   */
  getTelemetry(out = this._telemetryOut) {
    out.id = this.id;
    out.time = this.mixer ? Number(this.mixer.time.toFixed(4)) : 0;
    out.activeClip = this._activeClipName || this._state;
    out.weight = Number(this._activeWeight.toFixed(3));
    out.boneCount = this._boneCount;
    out.state = this._state;
    out.hasSkeletalClips = this._hasSkeletalClips;
    return out;
  }

  /**
   * Hard-reset mixer actions, weights, spring layer, and look-at cleanly (e.g. Replay Reset).
   */
  reset() {
    this._state = this._isCombatStance ? ANIM_STATES.COMBAT_IDLE : ANIM_STATES.IDLE;
    this._prevState = this._state;
    this._subMode = '';
    this._stateTime = 0;
    this._wIdle = 1;
    this._wWalk = 0;
    this._wRun = 0;
    this._locoBlendActive = false;
    this._prevStridePhaseU = -1;
    this._footstepCooldownSec = 0;
    this._lookWeight = 0;
    this._lookYaw = 0;
    this._lookPitch = 0;

    if (this.mixer) {
      this.mixer.stopAllAction();
      this.mixer.time = 0;
    }

    this.springLayer.reset();

    if (this.mixer) {
      this.setState(this._state, { force: true, crossfadeSec: 0, silent: true, skipSpringImpulse: true });
    }
  }

  /**
   * Stop all mixer actions and release cached animation bindings cleanly.
   */
  dispose() {
    if (this.mixer) {
      this.mixer.stopAllAction();
      if (this.model) {
        this.mixer.uncacheRoot(this.model);
      }
      this.mixer = null;
    }
    this.actions.clear();
    this.clips.clear();
    this._activeAction = null;
    this.model = null;
    this.boneMap = null;
  }

  // --- Internal Skeletal Blend & Crossfade Helpers ---

  _resolveActionForState(stateName) {
    const direct = this.actions.get(stateName);
    if (direct) return direct;

    const chain = CLIP_FALLBACK_CHAIN[stateName];
    if (chain) {
      for (let i = 0; i < chain.length; i++) {
        const hit = this.actions.get(chain[i]);
        if (hit) return hit;
      }
    }
    return null;
  }

  _resolveCrossfadeSec(fromState, toState) {
    const cf = this._config.crossfadeMs || LOCOMOTION_CONFIG.crossfadeMs;
    let ms = 90;

    if (toState === ANIM_STATES.HIT_REACT) ms = cf.toHitReact ?? 40;
    else if (toState === ANIM_STATES.DASH) ms = cf.toDash ?? 45;
    else if (toState === ANIM_STATES.LAND) ms = cf.airToLand ?? 45;
    else if (toState === ANIM_STATES.JUMP_START) ms = cf.toJumpStart ?? 50;
    else if (toState === ANIM_STATES.JUMP_AIR) {
      ms = fromState === ANIM_STATES.JUMP_START ? (cf.jumpStartToAir ?? 70) : (cf.toFall ?? 100);
    } else if (
      toState === ANIM_STATES.LIGHT_ATTACK_1 ||
      toState === ANIM_STATES.LIGHT_ATTACK_2 ||
      toState === ANIM_STATES.LIGHT_ATTACK_3
    ) {
      const fromAttack =
        fromState === ANIM_STATES.LIGHT_ATTACK_1 || fromState === ANIM_STATES.LIGHT_ATTACK_2;
      ms = fromAttack ? (cf.comboChain ?? 60) : (cf.toAttack ?? 55);
    } else if (toState === ANIM_STATES.SPELL_CAST || toState === ANIM_STATES.SPELL_CHARGED) {
      ms = cf.toSpell ?? 65;
    } else if (toState === ANIM_STATES.MIRROR_CHANNEL || toState === ANIM_STATES.INTERACT) {
      ms = cf.toInteract ?? 90;
    } else if (toState === ANIM_STATES.DEATH) {
      ms = cf.toDeath ?? 80;
    } else if (toState === ANIM_STATES.VICTORY) {
      ms = cf.toVictory ?? 150;
    } else if (LOCOMOTION_STATES.has(toState)) {
      if (fromState === ANIM_STATES.DASH) {
        ms =
          toState === ANIM_STATES.IDLE || toState === ANIM_STATES.COMBAT_IDLE
            ? (cf.fromDashToIdle ?? 110)
            : (cf.fromDashToMove ?? 90);
      } else if (fromState === ANIM_STATES.LAND) {
        ms =
          toState === ANIM_STATES.IDLE || toState === ANIM_STATES.COMBAT_IDLE
            ? (cf.landToIdle ?? 90)
            : (cf.landToMove ?? 70);
      } else if (fromState === ANIM_STATES.LIGHT_ATTACK_3) {
        ms = cf.fromFinisher ?? 130;
      } else if (fromState === ANIM_STATES.LIGHT_ATTACK_1 || fromState === ANIM_STATES.LIGHT_ATTACK_2) {
        ms = cf.fromAttack ?? 110;
      } else if (fromState === ANIM_STATES.SPELL_CAST || fromState === ANIM_STATES.SPELL_CHARGED) {
        ms = cf.fromSpell ?? 120;
      } else if (fromState === ANIM_STATES.HIT_REACT) {
        ms = cf.fromHitReact ?? 110;
      } else if (fromState === ANIM_STATES.INTERACT || fromState === ANIM_STATES.MIRROR_CHANNEL) {
        ms = cf.fromInteract ?? 120;
      } else if (fromState === ANIM_STATES.WALK && toState === ANIM_STATES.RUN) {
        ms = cf.walkToRun ?? 120;
      } else if (fromState === ANIM_STATES.RUN && toState === ANIM_STATES.WALK) {
        ms = cf.runToWalk ?? 140;
      } else if (fromState === ANIM_STATES.RUN && (toState === ANIM_STATES.IDLE || toState === ANIM_STATES.COMBAT_IDLE)) {
        ms = cf.runToIdle ?? 110;
      } else if (fromState === ANIM_STATES.WALK && (toState === ANIM_STATES.IDLE || toState === ANIM_STATES.COMBAT_IDLE)) {
        ms = cf.walkToIdle ?? 130;
      } else {
        ms = cf.idleToWalk ?? 110;
      }
    }

    // Clamp cleanly into canonical 0.04–0.15s crossfade window
    return THREE.MathUtils.clamp(ms * 0.001, 0.04, 0.15);
  }

  _getIdleAction() {
    if (this._isCombatStance && this.actions.has(ANIM_STATES.COMBAT_IDLE)) {
      return this.actions.get(ANIM_STATES.COMBAT_IDLE);
    }
    return this.actions.get(ANIM_STATES.IDLE) || this.actions.get(ANIM_STATES.COMBAT_IDLE) || null;
  }

  _enterLocomotionBlend(nextState, fadeSec) {
    const idleAction = this._getIdleAction();
    const walkAction = this.actions.get(ANIM_STATES.WALK) || null;
    const runAction = this.actions.get(ANIM_STATES.RUN) || null;
    const otherIdle =
      this._isCombatStance
        ? this.actions.get(ANIM_STATES.IDLE)
        : this.actions.get(ANIM_STATES.COMBAT_IDLE);

    // Fade out any non-locomotion one-shot action cleanly
    for (const [key, action] of this.actions.entries()) {
      if (action === idleAction || action === walkAction || action === runAction) continue;
      if (action.isRunning() || action.getEffectiveWeight() > 0.001) {
        if (fadeSec > 0) {
          action.fadeOut(fadeSec);
        } else {
          action.stop();
        }
      }
    }
    if (otherIdle && otherIdle !== idleAction && otherIdle.isRunning()) {
      if (fadeSec > 0) otherIdle.fadeOut(fadeSec);
      else otherIdle.stop();
    }

    // Seed target blend weights cleanly when re-entering locomotion from a one-shot
    if (!this._locoBlendActive || fadeSec === 0) {
      this._wIdle =
        nextState === ANIM_STATES.IDLE || nextState === ANIM_STATES.COMBAT_IDLE ? 1 : 0;
      this._wWalk = nextState === ANIM_STATES.WALK ? 1 : 0;
      this._wRun = nextState === ANIM_STATES.RUN ? 1 : 0;

      if (idleAction) {
        idleAction.enabled = true;
        idleAction.setEffectiveTimeScale(1.0);
        if (!idleAction.isRunning()) idleAction.reset().play();
        if (fadeSec > 0 && this._wIdle > 0) {
          idleAction.setEffectiveWeight(1).fadeIn(fadeSec);
        } else {
          idleAction.setEffectiveWeight(this._wIdle);
        }
      }
      if (walkAction) {
        walkAction.enabled = true;
        if (!walkAction.isRunning()) walkAction.reset().play();
        if (fadeSec > 0 && this._wWalk > 0) {
          walkAction.setEffectiveWeight(1).fadeIn(fadeSec);
        } else {
          walkAction.setEffectiveWeight(this._wWalk);
        }
      }
      if (runAction) {
        runAction.enabled = true;
        if (!runAction.isRunning()) runAction.reset().play();
        if (fadeSec > 0 && this._wRun > 0) {
          runAction.setEffectiveWeight(1).fadeIn(fadeSec);
        } else {
          runAction.setEffectiveWeight(this._wRun);
        }
      }
    }

    this._locoBlendActive = true;
    this._activeAction =
      nextState === ANIM_STATES.RUN
        ? runAction || walkAction || idleAction
        : nextState === ANIM_STATES.WALK
          ? walkAction || runAction || idleAction
          : idleAction;
  }

  _updateLocomotionBlendTree(dt, planarSpeed) {
    const idleAction = this._getIdleAction();
    const walkAction = this.actions.get(ANIM_STATES.WALK) || null;
    const runAction = this.actions.get(ANIM_STATES.RUN) || null;

    if (!idleAction && !walkAction && !runAction) {
      this._activeAction = null;
      return;
    }

    const bt = this._config.blendThresholds || LOCOMOTION_CONFIG.blendThresholds;
    const vWalk = bt.walkNominalSpeed ?? 2.4;
    const vRun = bt.runNominalSpeed ?? 5.4;
    const smoothRate = bt.weightSmoothRate ?? 14.0;
    const walkScaleRange = bt.walkTimeScaleRange || [0.65, 1.45];
    const runScaleRange = bt.runTimeScaleRange || [0.72, 1.55];

    let tIdle = 0;
    let tWalk = 0;
    let tRun = 0;

    if (planarSpeed < 0.08) {
      tIdle = 1;
    } else if (planarSpeed <= vWalk) {
      const u = THREE.MathUtils.smoothstep(planarSpeed, 0.08, vWalk);
      tIdle = 1.0 - u;
      tWalk = u;
    } else {
      const u = THREE.MathUtils.smoothstep(planarSpeed, vWalk, vRun);
      tWalk = 1.0 - u;
      tRun = u;
    }

    // Graceful single-clip adaptation if Walk or Run is absent
    if (!walkAction && runAction) {
      tRun += tWalk;
      tWalk = 0;
    } else if (!runAction && walkAction) {
      tWalk += tRun;
      tRun = 0;
    }

    const alpha = 1.0 - Math.exp(-smoothRate * dt);
    this._wIdle += (tIdle - this._wIdle) * alpha;
    this._wWalk += (tWalk - this._wWalk) * alpha;
    this._wRun += (tRun - this._wRun) * alpha;

    if (idleAction) {
      if (!idleAction.isRunning() && this._wIdle > 0.005) idleAction.play();
      idleAction.enabled = true;
      idleAction.setEffectiveWeight(this._wIdle);
      idleAction.setEffectiveTimeScale(1.0);
    }

    if (walkAction) {
      if (!walkAction.isRunning() && this._wWalk > 0.005) walkAction.play();
      walkAction.enabled = true;
      walkAction.setEffectiveWeight(this._wWalk);
      // Never freeze timeScale=0 mid-stride when idle clip is absent!
      walkAction.setEffectiveTimeScale(
        THREE.MathUtils.clamp(planarSpeed / vWalk, walkScaleRange[0], walkScaleRange[1])
      );
    }

    if (runAction) {
      if (!runAction.isRunning() && this._wRun > 0.005) runAction.play();
      runAction.enabled = true;
      runAction.setEffectiveWeight(this._wRun);
      runAction.setEffectiveTimeScale(
        THREE.MathUtils.clamp(planarSpeed / vRun, runScaleRange[0], runScaleRange[1])
      );
    }

    // Phase-lock Walk & Run when blending simultaneously so left foot always matches left foot
    if (walkAction && runAction && this._wWalk > 0.05 && this._wRun > 0.05) {
      const runDur = runAction.getClip().duration;
      const walkDur = walkAction.getClip().duration;
      if (runDur > 0.05 && walkDur > 0.05) {
        if (this._wRun >= this._wWalk) {
          walkAction.time = ((runAction.time % runDur) / runDur) * walkDur;
        } else {
          runAction.time = ((walkAction.time % walkDur) / walkDur) * runDur;
        }
      }
    }

    // Track dominant action for telemetry
    let best = null;
    let bestW = -1;
    if (idleAction && this._wIdle > bestW) {
      best = idleAction;
      bestW = this._wIdle;
    }
    if (walkAction && this._wWalk > bestW) {
      best = walkAction;
      bestW = this._wWalk;
    }
    if (runAction && this._wRun > bestW) {
      best = runAction;
      bestW = this._wRun;
    }
    this._activeAction = best;
  }

  _enterOneShotOrSpecialState(nextState, fadeSec, explicitTimeScale) {
    this._locoBlendActive = false;

    const nextAction = this._resolveActionForState(nextState);

    // Fade out all other running actions cleanly
    for (const action of this.actions.values()) {
      if (action === nextAction) continue;
      if (action.isRunning() || action.getEffectiveWeight() > 0.001) {
        if (fadeSec > 0) {
          action.fadeOut(fadeSec);
        } else {
          action.stop();
        }
      }
    }

    if (!nextAction) {
      this._activeAction = null;
      return;
    }

    const isOneShot = ONE_SHOT_STATES.has(nextState);
    if (isOneShot) {
      nextAction.setLoop(THREE.LoopOnce, 1);
      nextAction.clampWhenFinished = true;
    } else {
      nextAction.setLoop(THREE.LoopRepeat, Infinity);
      nextAction.clampWhenFinished = false;
    }

    // Auto-fit fast combat/dash one-shot clips gracefully if clip is much longer than gameplay window
    let ts = explicitTimeScale;
    if (
      ts === 1.0 &&
      (nextState === ANIM_STATES.DASH ||
        nextState === ANIM_STATES.LIGHT_ATTACK_1 ||
        nextState === ANIM_STATES.LIGHT_ATTACK_2 ||
        nextState === ANIM_STATES.LIGHT_ATTACK_3 ||
        nextState === ANIM_STATES.SPELL_CAST ||
        nextState === ANIM_STATES.HIT_REACT)
    ) {
      const clipDur = nextAction.getClip().duration;
      if (clipDur > 0.1 && this._stateDuration > 0.08) {
        ts = THREE.MathUtils.clamp(clipDur / this._stateDuration, 0.85, 2.2);
      }
    }

    nextAction.enabled = true;
    nextAction.reset();
    nextAction.setEffectiveTimeScale(ts);
    nextAction.setEffectiveWeight(1.0);
    nextAction.play();
    if (fadeSec > 0) {
      nextAction.fadeIn(fadeSec);
    }

    this._activeAction = nextAction;
  }

  _triggerStateSpringImpulse(prevState, nextState, subMode) {
    switch (nextState) {
      case ANIM_STATES.JUMP_START:
        this.springLayer.triggerJumpTakeoff();
        break;
      case ANIM_STATES.DASH:
        this.springLayer.triggerDash();
        break;
      case ANIM_STATES.LIGHT_ATTACK_1:
        this.springLayer.triggerAttack(1, 'windup');
        break;
      case ANIM_STATES.LIGHT_ATTACK_2:
        this.springLayer.triggerAttack(2, 'windup');
        break;
      case ANIM_STATES.LIGHT_ATTACK_3:
        this.springLayer.triggerAttack(3, 'windup');
        break;
      case ANIM_STATES.SPELL_CAST:
        this.springLayer.triggerSpellRelease(false);
        break;
      case ANIM_STATES.SPELL_CHARGED:
        this.springLayer.triggerSpellCharge();
        break;
      case ANIM_STATES.MIRROR_CHANNEL:
        this.springLayer.setPortalBeat(1);
        break;
      case ANIM_STATES.INTERACT:
        if (subMode === 'dialogue') {
          this.springLayer.setDialogueBounce(true);
        } else {
          this.springLayer.triggerInteract();
        }
        break;
      case ANIM_STATES.HIT_REACT:
        this.springLayer.triggerHitRecoil();
        break;
      case ANIM_STATES.VICTORY:
        this.springLayer.triggerVictoryHop();
        break;
      case ANIM_STATES.IDLE:
      case ANIM_STATES.COMBAT_IDLE:
        if (prevState === ANIM_STATES.RUN) {
          this.springLayer.triggerStopPlant();
        }
        if (prevState === ANIM_STATES.MIRROR_CHANNEL) {
          this.springLayer.setPortalBeat(0);
        }
        if (prevState === ANIM_STATES.INTERACT) {
          this.springLayer.setDialogueBounce(false);
        }
        break;
      default:
        if (prevState === ANIM_STATES.MIRROR_CHANNEL) {
          this.springLayer.setPortalBeat(0);
        }
        break;
    }
  }

  _syncActiveClipMetrics() {
    if (this._activeAction) {
      const clip = this._activeAction.getClip();
      this._activeClipName = clip ? clip.name : this._state;
      this._activeWeight = this._activeAction.getEffectiveWeight();
    } else {
      this._activeClipName = this._state;
      this._activeWeight = 0;
    }
  }

  _crossedPhase(prevU, currU, target) {
    if (currU >= prevU) {
      return prevU < target && currU >= target;
    }
    // Wrapped around 1.0 -> 0.0
    return prevU < target || currU >= target;
  }
}

export default AnimationController;
