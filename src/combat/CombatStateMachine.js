/**
 * Exact 3-phase Player Combat Finite State Machine (Anticipation -> Active -> Recovery)
 * implementing *Acornia: Mirror Worlds* Traits #6, #7, #12:
 *
 * - 3-hit Melee Staff/Sword Combo:
 *     LightAttack1 (420 ms) -> LightAttack2 (450 ms) -> LightAttack3 (680 ms heavy finisher)
 *     with 150 ms sim-clock ActionBuffer chaining & early dodge/move cancel windows.
 * - Quick Arcane Bolt (SpellCast, 380 ms) & Charged Fireball (SpellCharged, Acornia
 *     charge-suction-and-launch cadence with 220..750 ms hold, strafe-while-charging & recoil).
 * - Dodge Roll (Dash, 440 ms with 240 ms i-frames [50..290 ms], afterimage trail beats,
 *     counter-attack cancel & Perfect Dodge tracking).
 * - D20 Critical Spell Strike (d20 trigger -> opens D20Modal -> sky-beam crit nova on result).
 */

import { ActionBuffer, INTENTS } from '../core/InputManager.js';
import { COMBAT_CONFIG, LOCOMOTION_CONFIG } from '../data/gameConfig.js';

export const COMBAT_STATES = Object.freeze({
  IDLE: 'IDLE',
  MELEE_1: 'MELEE_1',
  MELEE_2: 'MELEE_2',
  MELEE_3: 'MELEE_3',
  SPELL_CHARGE: 'SPELL_CHARGE',
  SPELL_QUICK: 'SPELL_QUICK',
  SPELL_CHARGED: 'SPELL_CHARGED',
  DODGE_ROLL: 'DODGE_ROLL',
  D20_CRIT: 'D20_CRIT',
  HIT_REACT: 'HIT_REACT',
  DEAD: 'DEAD',
});

export const COMBAT_PHASES = Object.freeze({
  NONE: 'NONE',
  ANTICIPATION: 'ANTICIPATION',
  ACTIVE: 'ACTIVE',
  RECOVERY: 'RECOVERY',
});

export const COMBAT_BUFFER_WINDOW_SEC = 0.15; // 150 ms ActionBuffer per spec
export const D20_BUFFER_WINDOW_SEC = 0.2;

const AFTERIMAGE_TIMES_MS = Object.freeze([70, 140, 210]);

// Easing helpers (zero allocations)
function easeInCubic(t) {
  return t * t * t;
}
function easeOutExpo(t) {
  return t >= 1 ? 1 : 1 - Math.pow(2, -10 * t);
}
function easeOutQuart(t) {
  const inv = 1 - t;
  return 1 - inv * inv * inv * inv;
}
function easeOutBack(t) {
  const c1 = 1.70158;
  const c3 = c1 + 1;
  const x = t - 1;
  return 1 + c3 * x * x * x + c1 * x * x;
}
function lerp(a, b, t) {
  return a + (b - a) * t;
}
function clamp01(v) {
  return v <= 0 ? 0 : v >= 1 ? 1 : v;
}

export class CombatStateMachine {
  /**
   * @param {object} [options]
   * @param {import('../core/InputManager.js').InputManager | null} [options.input=null]
   * @param {typeof COMBAT_CONFIG} [options.config=COMBAT_CONFIG]
   * @param {object} [options.callbacks]
   */
  constructor({
    input = null,
    config = COMBAT_CONFIG,
    callbacks = {},
  } = {}) {
    this._input = input;
    this._config = config;
    this._actions = config.playerActions;
    this._cb = callbacks;

    // Dedicated 150 ms sim-clock ActionBuffer (supports direct queueAction + QA tests)
    this.actionBuffer = new ActionBuffer(COMBAT_BUFFER_WINDOW_SEC);

    this._state = COMBAT_STATES.IDLE;
    this._phase = COMBAT_PHASES.NONE;
    this._elapsedMs = 0;
    this._stateDurationMs = 0;

    // Action tracking flags
    this._activeFired = false;
    this._comboQueued = false;
    this._fullChargeSignaled = false;
    this._chargeMs = 0;
    this._charge01 = 0;
    this._releaseCharge01 = 0;
    this._comboStep = 0;

    // Dodge tracking
    this._dodgeCooldownSec = 0;
    this._spellCooldownSec = 0;
    this._dodgeDirX = 0;
    this._dodgeDirZ = -1;
    this._afterimageIdx = 0;
    this._perfectDodgeUsed = false;

    // Locked heading & magnetism for current combat action
    this._actionYaw = Math.PI;
    this._actionDirX = 0;
    this._actionDirZ = -1;
    this._actionMaxLunge = Infinity;

    // D20 Critical Spell Strike sub-state
    this._awaitingD20Result = false;
    this._d20Result = null;
    this._d20PostResolveMs = 0;
    this._d20Detonated = false;

    // QA auto-combo chaining count (allows triggerAttackCombo() to execute full 1->2->3)
    this._autoComboRemaining = 0;

    // Hit react tracking
    this._hitReactMs = LOCOMOTION_CONFIG.timingsMs.hitReact.total;
    this._hitStunMs = LOCOMOTION_CONFIG.timingsMs.hitReact.stunLock;

    // Reusable zero-GC pose descriptor
    this._pose = {
      state: COMBAT_STATES.IDLE,
      phase: COMBAT_PHASES.NONE,
      clip: 'CombatIdle',
      clipTimeScale: 1.0,
      elapsedMs: 0,
      durationMs: 0,
      progress01: 0,
      offsetY: 0,
      rotX: 0,
      rotY: 0,
      rotZ: 0,
      scaleX: 1,
      scaleY: 1,
      scaleZ: 1,
      moveSpeedMult: 1.0,
      velocityX: 0,
      velocityZ: 0,
      isVelocityOverride: false,
      isInvulnerable: false,
      isSuperArmor: false,
      bypassesEnemyBodies: false,
      charge01: 0,
      yaw: Math.PI,
    };

    // Reusable cooldown snapshot
    this._cooldownOut = {
      spell01: 0,
      dash01: 0,
      comboStep: 0,
    };
  }

  get state() {
    return this._state;
  }

  get phase() {
    return this._phase;
  }

  get elapsedMs() {
    return this._elapsedMs;
  }

  get comboStep() {
    return this._comboStep;
  }

  get charge01() {
    return this._charge01;
  }

  get isChargingSpell() {
    return this._state === COMBAT_STATES.SPELL_CHARGE;
  }

  get isAwaitingD20Result() {
    return this._awaitingD20Result;
  }

  get isDead() {
    return this._state === COMBAT_STATES.DEAD;
  }

  get isActionLocked() {
    return (
      this._state !== COMBAT_STATES.IDLE &&
      this._state !== COMBAT_STATES.SPELL_CHARGE
    );
  }

  get actionYaw() {
    return this._actionYaw;
  }

  get actionDirX() {
    return this._actionDirX;
  }

  get actionDirZ() {
    return this._actionDirZ;
  }

  get dodgeCooldownSec() {
    return this._dodgeCooldownSec;
  }

  get spellCooldownSec() {
    return this._spellCooldownSec;
  }

  /**
   * True during Dodge Roll i-frames (`50–290 ms` = `240 ms` window) or D20 Crit levitate/detonation (`0–1450 ms`).
   * @returns {boolean}
   */
  isInvulnerable() {
    if (this._state === COMBAT_STATES.DODGE_ROLL) {
      const cfg = this._actions.dodgeRoll;
      return this._elapsedMs >= cfg.iFrameStartMs && this._elapsedMs <= cfg.iFrameEndMs;
    }
    if (this._state === COMBAT_STATES.D20_CRIT) {
      if (this._awaitingD20Result) return true;
      const cfg = this._actions.d20CritStrike;
      return this._d20PostResolveMs <= cfg.activeMs + 70;
    }
    return false;
  }

  /**
   * True when currently in Dodge Roll i-frame window (for Perfect Dodge checks).
   * @returns {boolean}
   */
  isInDodgeIFrames() {
    if (this._state !== COMBAT_STATES.DODGE_ROLL) return false;
    const cfg = this._actions.dodgeRoll;
    return this._elapsedMs >= cfg.iFrameStartMs && this._elapsedMs <= cfg.iFrameEndMs;
  }

  /**
   * True when the player has super-armor (ignores flinch/HitReact interrupts).
   * @returns {boolean}
   */
  hasSuperArmor() {
    return (
      this._state === COMBAT_STATES.D20_CRIT ||
      this._state === COMBAT_STATES.DODGE_ROLL ||
      (this._state === COMBAT_STATES.MELEE_3 && this._phase === COMBAT_PHASES.ACTIVE)
    );
  }

  /**
   * Attempt to claim the per-roll Perfect Dodge bonus (rate-limited to once per roll).
   * @returns {boolean} True if Perfect Dodge was freshly triggered
   */
  claimPerfectDodge() {
    if (!this.isInDodgeIFrames() || this._perfectDodgeUsed) {
      return false;
    }
    this._perfectDodgeUsed = true;
    return true;
  }

  /**
   * Queue an action into the 150 ms sim-clock ActionBuffer (for programmatic/QA calls or tests).
   * @param {'attack'|'spell'|'dash'|'d20'} action
   */
  queueAction(action) {
    this.actionBuffer.press(action);
  }

  /**
   * Clear buffered combat inputs (mandatory on portal shift, modal open, death, reset).
   */
  clearBuffer() {
    this.actionBuffer.clear();
    if (this._input) {
      this._input.clearBuffer(INTENTS.ATTACK);
      this._input.clearBuffer(INTENTS.SPELL);
      this._input.clearBuffer(INTENTS.DASH);
      this._input.clearBuffer(INTENTS.D20);
    }
    this._comboQueued = false;
    this._autoComboRemaining = 0;
  }

  /**
   * Programmatically start a full or partial melee combo (used by deterministic QA `triggerAttackCombo()`).
   * @param {number} [hits=3] Number of combo hits to chain (1..3)
   */
  triggerMeleeCombo(hits = 3) {
    if (this._state === COMBAT_STATES.DEAD) return false;
    const count = Math.max(1, Math.min(3, Math.round(hits)));
    this._autoComboRemaining = Math.max(this._autoComboRemaining, count - 1);
    this.queueAction(INTENTS.ATTACK);
    if (this._state === COMBAT_STATES.IDLE) {
      this._tryStartActionFromIdle();
    }
    return true;
  }

  /**
   * Programmatically fire Quick Arcane Bolt or Charged Fireball (used by QA `triggerSpellCast()`).
   * @param {{ charged?: boolean, charge01?: number }} [opts]
   */
  triggerSpell({ charged = false, charge01 = 1.0 } = {}) {
    if (this._state === COMBAT_STATES.DEAD) return false;
    if (charged) {
      const cfg = this._actions.spellCharged;
      const mana = this._getMana();
      if (mana < cfg.manaCost) {
        this._cb.onLowMana?.(cfg.manaCost);
        return false;
      }
      this._chargeMs = cfg.fullChargeMs * clamp01(charge01);
      this._charge01 = clamp01(charge01);
      this._releaseCharge01 = this._charge01;
      this._consumeMana(cfg.manaCost);
      this._lockHeading('spell');
      this._enterState(COMBAT_STATES.SPELL_CHARGED);
      return true;
    }

    const qCfg = this._actions.spellQuick;
    if (this._getMana() < qCfg.manaCost) {
      this._cb.onLowMana?.(qCfg.manaCost);
      return false;
    }
    this._consumeMana(qCfg.manaCost);
    this._lockHeading('spell');
    this._enterState(COMBAT_STATES.SPELL_QUICK);
    return true;
  }

  /**
   * Programmatically trigger Dodge Roll (`440 ms`, `240 ms` i-frames).
   * @param {number} [dirX]
   * @param {number} [dirZ]
   */
  triggerDodge(dirX, dirZ) {
    if (this._state === COMBAT_STATES.DEAD) return false;
    if (this._dodgeCooldownSec > 0 && this._state !== COMBAT_STATES.IDLE) {
      this.queueAction(INTENTS.DASH);
      return false;
    }
    this._startDodge(dirX, dirZ);
    return true;
  }

  /**
   * Initiate D20 Critical Spell Strike (Phase 1 Anticipation -> opens D20Modal).
   * @param {{ bypassMeter?: boolean }} [opts]
   */
  triggerD20Crit({ bypassMeter = false } = {}) {
    if (this._state === COMBAT_STATES.DEAD) return false;
    if (!bypassMeter && !this._canUseD20()) return false;

    this._consumeD20Meter();
    this._lockHeading('d20');
    this._awaitingD20Result = true;
    this._d20Result = null;
    this._d20PostResolveMs = 0;
    this._d20Detonated = false;
    this._enterState(COMBAT_STATES.D20_CRIT);
    this._cb.onD20Request?.({
      yaw: this._actionYaw,
      dirX: this._actionDirX,
      dirZ: this._actionDirZ,
    });
    return true;
  }

  /**
   * Resolve a pending (or freshly forced) D20 Critical Spell Strike roll result and
   * advance immediately into the Active sky-beam crit nova detonation!
   *
   * @param {object} rollResult `{ roll, total?, tierIndex?, isNat20?, isCrit?, multiplier? }`
   */
  resolveD20Result(rollResult) {
    if (this._state === COMBAT_STATES.DEAD) return false;

    if (this._state !== COMBAT_STATES.D20_CRIT) {
      this._lockHeading('d20');
      this._enterState(COMBAT_STATES.D20_CRIT);
    }

    this._awaitingD20Result = false;
    this._d20Result = rollResult;
    this._d20PostResolveMs = 0;
    this._d20Detonated = true;

    this._setPhase(COMBAT_PHASES.ACTIVE);
    this._activeFired = true;
    this._cb.onActionFire?.(COMBAT_STATES.D20_CRIT, {
      yaw: this._actionYaw,
      dirX: this._actionDirX,
      dirZ: this._actionDirZ,
      d20Result: rollResult,
    });
    return true;
  }

  /**
   * Interrupt current action on taking damage (ignored if invulnerable or super-armored).
   */
  triggerHitReact() {
    if (this._state === COMBAT_STATES.DEAD) return false;
    if (this.isInvulnerable() || this.hasSuperArmor()) return false;
    this._autoComboRemaining = 0;
    this._comboQueued = false;
    this._enterState(COMBAT_STATES.HIT_REACT);
    return true;
  }

  /**
   * Transition to DEAD terminal state and clear all buffers/charges.
   */
  triggerDeath() {
    this.clearBuffer();
    this._awaitingD20Result = false;
    this._chargeMs = 0;
    this._charge01 = 0;
    this._enterState(COMBAT_STATES.DEAD);
  }

  /**
   * Cancel active combat state cleanly (e.g., on Portal transition or Dialogue start).
   */
  cancelToIdle() {
    if (this._state === COMBAT_STATES.DEAD) return;
    this.clearBuffer();
    this._awaitingD20Result = false;
    this._chargeMs = 0;
    this._charge01 = 0;
    if (this._state !== COMBAT_STATES.IDLE) {
      this._enterState(COMBAT_STATES.IDLE);
    }
  }

  /**
   * Advance combat FSM by one fixed simulation step (`simDt`, scaled by hitstop).
   *
   * @param {number} simDt Simulation delta in seconds
   * @param {{ moveX?: number, moveZ?: number, moveMag?: number, allowCombat?: boolean }} [ctx]
   */
  fixedUpdate(simDt, ctx = {}) {
    if (simDt <= 0) return;

    this.actionBuffer.advanceSimTime(simDt);

    // Tick cooldowns
    if (this._dodgeCooldownSec > 0) {
      this._dodgeCooldownSec = Math.max(0, this._dodgeCooldownSec - simDt);
    }
    if (this._spellCooldownSec > 0) {
      this._spellCooldownSec = Math.max(0, this._spellCooldownSec - simDt);
    }

    if (this._state === COMBAT_STATES.DEAD) {
      return;
    }

    const allowCombat = ctx.allowCombat !== false;
    const moveMag = ctx.moveMag || 0;
    const moveX = ctx.moveX || 0;
    const moveZ = ctx.moveZ || 0;

    if (!allowCombat) {
      if (this._state !== COMBAT_STATES.IDLE && this._state !== COMBAT_STATES.D20_CRIT) {
        this.cancelToIdle();
      }
      return;
    }

    const dtMs = simDt * 1000;

    if (this._state === COMBAT_STATES.IDLE) {
      this._tryStartActionFromIdle(moveX, moveZ, moveMag);
      return;
    }

    this._elapsedMs += dtMs;

    switch (this._state) {
      case COMBAT_STATES.MELEE_1:
        this._updateMelee(this._actions.melee1, COMBAT_STATES.MELEE_2, moveX, moveZ, moveMag);
        break;
      case COMBAT_STATES.MELEE_2:
        this._updateMelee(this._actions.melee2, COMBAT_STATES.MELEE_3, moveX, moveZ, moveMag);
        break;
      case COMBAT_STATES.MELEE_3:
        this._updateMelee(this._actions.melee3, null, moveX, moveZ, moveMag);
        break;
      case COMBAT_STATES.SPELL_CHARGE:
        this._updateSpellCharge(dtMs, moveX, moveZ, moveMag);
        break;
      case COMBAT_STATES.SPELL_QUICK:
        this._updateSpellQuick(moveX, moveZ, moveMag);
        break;
      case COMBAT_STATES.SPELL_CHARGED:
        this._updateSpellCharged(moveX, moveZ, moveMag);
        break;
      case COMBAT_STATES.DODGE_ROLL:
        this._updateDodgeRoll(moveX, moveZ, moveMag);
        break;
      case COMBAT_STATES.D20_CRIT:
        this._updateD20Crit(dtMs, moveX, moveZ, moveMag);
        break;
      case COMBAT_STATES.HIT_REACT:
        this._updateHitReact(moveX, moveZ, moveMag);
        break;
      default:
        this._enterState(COMBAT_STATES.IDLE);
        break;
    }
  }

  /**
   * Compute zero-GC procedural pose & velocity overlay for the current frame.
   * Mirrors `03-combat-boss-animation.md` Section 3 curves so both Meshy rigged clips
   * and rig-free fallbacks exhibit unmistakable Acornia 3-phase silhouettes.
   *
   * @param {typeof this._pose} [out]
   * @returns {typeof this._pose}
   */
  getProceduralPose(out = this._pose) {
    out.state = this._state;
    out.phase = this._phase;
    out.elapsedMs = this._elapsedMs;
    out.durationMs = this._stateDurationMs;
    out.progress01 = this._stateDurationMs > 0 ? clamp01(this._elapsedMs / this._stateDurationMs) : 0;
    out.offsetY = 0;
    out.rotX = 0;
    out.rotY = 0;
    out.rotZ = 0;
    out.scaleX = 1;
    out.scaleY = 1;
    out.scaleZ = 1;
    out.moveSpeedMult = 1.0;
    out.velocityX = 0;
    out.velocityZ = 0;
    out.isVelocityOverride = false;
    out.isInvulnerable = this.isInvulnerable();
    out.isSuperArmor = this.hasSuperArmor();
    out.bypassesEnemyBodies = this._state === COMBAT_STATES.DODGE_ROLL && this._phase === COMBAT_PHASES.ACTIVE;
    out.charge01 = this._charge01;
    out.yaw = this._actionYaw;
    out.clip = 'CombatIdle';
    out.clipTimeScale = 1.0;

    const t = this._elapsedMs;

    switch (this._state) {
      case COMBAT_STATES.MELEE_1: {
        const cfg = this._actions.melee1;
        out.clip = cfg.clip;
        out.clipTimeScale = 1.35;
        out.moveSpeedMult = 0.0;
        if (t < cfg.anticipationMs) {
          const u = easeInCubic(clamp01(t / cfg.anticipationMs));
          out.rotY = lerp(0, 0.49, u);
          out.scaleX = lerp(1, 1.12, u);
          out.scaleY = lerp(1, 0.86, u);
          out.scaleZ = lerp(1, 1.12, u);
        } else if (t < cfg.anticipationMs + cfg.activeMs) {
          const u = easeOutExpo(clamp01((t - cfg.anticipationMs) / cfg.activeMs));
          out.rotY = lerp(0.49, -0.78, u);
          out.rotX = lerp(0, 0.24, u);
          out.scaleX = lerp(1.12, 0.9, u);
          out.scaleY = lerp(0.86, 1.14, u);
          out.scaleZ = lerp(1.12, 1.18, u);
          const lungeSpeed = Math.min(5.5, this._actionMaxLunge / (cfg.activeMs * 0.001));
          out.velocityX = this._actionDirX * lungeSpeed;
          out.velocityZ = this._actionDirZ * lungeSpeed;
          out.isVelocityOverride = true;
        } else {
          const u = easeOutBack(clamp01((t - cfg.anticipationMs - cfg.activeMs) / cfg.recoveryMs));
          out.rotY = lerp(-0.78, 0, clamp01(u));
          out.rotX = lerp(0.24, 0, clamp01(u));
          out.scaleX = lerp(0.9, 1, clamp01(u));
          out.scaleY = lerp(1.14, 1, clamp01(u));
          out.scaleZ = lerp(1.18, 1, clamp01(u));
        }
        break;
      }

      case COMBAT_STATES.MELEE_2: {
        const cfg = this._actions.melee2;
        out.clip = cfg.clip;
        out.clipTimeScale = 1.3;
        out.moveSpeedMult = 0.0;
        if (t < cfg.anticipationMs) {
          const u = easeInCubic(clamp01(t / cfg.anticipationMs));
          out.rotY = lerp(0, -0.59, u);
          out.rotZ = lerp(0, 0.12, u);
          out.scaleX = lerp(1, 1.14, u);
          out.scaleY = lerp(1, 0.84, u);
          out.scaleZ = lerp(1, 1.14, u);
        } else if (t < cfg.anticipationMs + cfg.activeMs) {
          const u = easeOutExpo(clamp01((t - cfg.anticipationMs) / cfg.activeMs));
          out.rotY = lerp(-0.59, 0.85, u);
          out.rotZ = lerp(0.12, -0.1, u);
          out.scaleX = lerp(1.14, 0.88, u);
          out.scaleY = lerp(0.84, 1.16, u);
          out.scaleZ = lerp(1.14, 1.2, u);
          const lungeSpeed = Math.min(6.2, this._actionMaxLunge / (cfg.activeMs * 0.001));
          out.velocityX = this._actionDirX * lungeSpeed;
          out.velocityZ = this._actionDirZ * lungeSpeed;
          out.isVelocityOverride = true;
        } else {
          const u = easeOutBack(clamp01((t - cfg.anticipationMs - cfg.activeMs) / cfg.recoveryMs));
          out.rotY = lerp(0.85, 0, clamp01(u));
          out.rotZ = lerp(-0.1, 0, clamp01(u));
          out.scaleX = lerp(0.88, 1, clamp01(u));
          out.scaleY = lerp(1.16, 1, clamp01(u));
          out.scaleZ = lerp(1.2, 1, clamp01(u));
        }
        break;
      }

      case COMBAT_STATES.MELEE_3: {
        const cfg = this._actions.melee3;
        out.clip = cfg.clip;
        out.clipTimeScale = 1.05;
        out.moveSpeedMult = 0.0;
        if (t < cfg.anticipationMs) {
          const u = clamp01(t / cfg.anticipationMs);
          const e = easeInCubic(u);
          out.offsetY = Math.sin(u * Math.PI) * 0.28;
          out.rotX = lerp(0, -0.26, e);
          out.scaleX = lerp(1, 0.86, e);
          out.scaleY = lerp(1, 1.24, e);
          out.scaleZ = lerp(1, 0.86, e);
        } else if (t < cfg.anticipationMs + cfg.activeMs) {
          const u = easeOutQuart(clamp01((t - cfg.anticipationMs) / cfg.activeMs));
          out.offsetY = 0;
          out.rotX = lerp(-0.26, 0.35, u);
          out.scaleX = lerp(0.86, 1.26, u);
          out.scaleY = lerp(1.24, 0.72, u);
          out.scaleZ = lerp(0.86, 1.26, u);
          const lungeSpeed = Math.min(6.8, this._actionMaxLunge / (cfg.activeMs * 0.001));
          out.velocityX = this._actionDirX * lungeSpeed * (1 - u * 0.5);
          out.velocityZ = this._actionDirZ * lungeSpeed * (1 - u * 0.5);
          out.isVelocityOverride = true;
        } else {
          const u = easeOutBack(clamp01((t - cfg.anticipationMs - cfg.activeMs) / cfg.recoveryMs));
          out.rotX = lerp(0.35, 0, clamp01(u));
          out.scaleX = lerp(1.26, 1, clamp01(u));
          out.scaleY = lerp(0.72, 1, clamp01(u));
          out.scaleZ = lerp(1.26, 1, clamp01(u));
        }
        break;
      }

      case COMBAT_STATES.SPELL_CHARGE: {
        out.clip = this._actions.spellCharged.clip;
        out.clipTimeScale = 0.45;
        out.moveSpeedMult = 0.45; // Strafe while charging!
        const c = this._charge01;
        out.rotX = lerp(-0.14, -0.24, c);
        const tremble = c >= 0.85 ? Math.sin(t * 0.05) * 0.022 : 0;
        out.scaleX = lerp(1.16, 1.24, c) + tremble;
        out.scaleY = lerp(0.84, 0.76, c) - tremble;
        out.scaleZ = lerp(1.16, 1.24, c) + tremble;
        break;
      }

      case COMBAT_STATES.SPELL_QUICK: {
        const cfg = this._actions.spellQuick;
        out.clip = cfg.clip;
        out.clipTimeScale = 1.55;
        out.moveSpeedMult = 0.18;
        if (t < cfg.anticipationMs) {
          const u = clamp01(t / cfg.anticipationMs);
          out.rotX = lerp(0, -0.21, u * u);
          out.scaleX = lerp(1, 1.18, u);
          out.scaleY = lerp(1, 0.82, u);
          out.scaleZ = lerp(1, 1.18, u);
        } else if (t < cfg.anticipationMs + cfg.activeMs) {
          const u = easeOutExpo(clamp01((t - cfg.anticipationMs) / cfg.activeMs));
          out.rotX = lerp(-0.21, 0.28, u);
          out.scaleX = lerp(1.18, 0.84, u);
          out.scaleY = lerp(0.82, 1.1, u);
          out.scaleZ = lerp(1.18, 1.28, u);
          const recoil = cfg.recoilSpeed * (1 - u);
          out.velocityX = this._actionDirX * recoil;
          out.velocityZ = this._actionDirZ * recoil;
          out.isVelocityOverride = true;
        } else {
          const u = easeOutBack(clamp01((t - cfg.anticipationMs - cfg.activeMs) / cfg.recoveryMs));
          out.rotX = lerp(0.28, 0, clamp01(u));
          out.scaleX = lerp(0.84, 1, clamp01(u));
          out.scaleY = lerp(1.1, 1, clamp01(u));
          out.scaleZ = lerp(1.28, 1, clamp01(u));
        }
        break;
      }

      case COMBAT_STATES.SPELL_CHARGED: {
        const cfg = this._actions.spellCharged;
        out.clip = cfg.clip;
        out.clipTimeScale = 1.4;
        out.moveSpeedMult = 0.0;
        if (t < cfg.activeMs) {
          const u = easeOutQuart(clamp01(t / cfg.activeMs));
          out.rotX = lerp(-0.24, 0.34, u);
          out.scaleX = lerp(1.24, 0.78, u);
          out.scaleY = lerp(0.76, 1.12, u);
          out.scaleZ = lerp(1.24, 1.38, u);
          const recoil = cfg.recoilSpeed * (1 - u * 0.75);
          out.velocityX = this._actionDirX * recoil;
          out.velocityZ = this._actionDirZ * recoil;
          out.isVelocityOverride = true;
        } else {
          const u = easeOutBack(clamp01((t - cfg.activeMs) / cfg.recoveryMs));
          out.rotX = lerp(0.34, 0, clamp01(u));
          out.scaleX = lerp(0.78, 1, clamp01(u));
          out.scaleY = lerp(1.12, 1, clamp01(u));
          out.scaleZ = lerp(1.38, 1, clamp01(u));
        }
        break;
      }

      case COMBAT_STATES.DODGE_ROLL: {
        const cfg = this._actions.dodgeRoll;
        out.clip = cfg.clip;
        out.clipTimeScale = 1.45;
        out.moveSpeedMult = 0.0;
        if (t < cfg.anticipationMs) {
          const u = clamp01(t / cfg.anticipationMs);
          out.scaleX = lerp(1, 1.22, u);
          out.scaleY = lerp(1, 0.72, u);
          out.scaleZ = lerp(1, 1.18, u);
        } else if (t <= cfg.iFrameEndMs) {
          const u = clamp01((t - cfg.iFrameStartMs) / (cfg.iFrameEndMs - cfg.iFrameStartMs));
          const speed = cfg.peakSpeed * (1 - 0.55 * u * u);
          out.velocityX = this._dodgeDirX * speed;
          out.velocityZ = this._dodgeDirZ * speed;
          out.isVelocityOverride = true;
          out.offsetY = Math.sin(u * Math.PI) * 0.28;
          out.rotX = u * Math.PI * 2;
          out.scaleX = 0.84;
          out.scaleY = 0.78;
          out.scaleZ = 1.38;
        } else {
          const u = clamp01((t - cfg.iFrameEndMs) / cfg.recoveryMs);
          const e = easeOutBack(u);
          const dampSpeed = cfg.peakSpeed * 0.3 * Math.exp(-10 * u);
          out.velocityX = this._dodgeDirX * dampSpeed;
          out.velocityZ = this._dodgeDirZ * dampSpeed;
          out.isVelocityOverride = true;
          out.scaleX = lerp(1.16, 1, clamp01(e));
          out.scaleY = lerp(0.84, 1, clamp01(e));
          out.scaleZ = lerp(1.16, 1, clamp01(e));
        }
        break;
      }

      case COMBAT_STATES.D20_CRIT: {
        const cfg = this._actions.d20CritStrike;
        out.clip = cfg.clip;
        out.moveSpeedMult = 0.0;
        if (this._awaitingD20Result) {
          out.clipTimeScale = 0.45;
          const u = clamp01(this._elapsedMs / 450);
          out.offsetY = lerp(0, 0.55, easeOutQuart(u));
          out.scaleX = lerp(1, 0.9, u);
          out.scaleY = lerp(1, 1.18, u);
          out.scaleZ = lerp(1, 0.9, u);
        } else if (this._d20PostResolveMs < cfg.activeMs) {
          out.clipTimeScale = 1.6;
          const u = easeOutQuart(clamp01(this._d20PostResolveMs / 85));
          out.offsetY = lerp(0.55, 0, u);
          out.rotX = lerp(-0.2, 0.36, u);
          out.scaleX = lerp(0.9, 1.32, u);
          out.scaleY = lerp(1.18, 0.68, u);
          out.scaleZ = lerp(0.9, 1.32, u);
        } else {
          out.clipTimeScale = 1.0;
          const u = easeOutBack(clamp01((this._d20PostResolveMs - cfg.activeMs) / cfg.recoveryMs));
          out.rotX = lerp(0.36, 0, clamp01(u));
          out.scaleX = lerp(1.32, 1, clamp01(u));
          out.scaleY = lerp(0.68, 1, clamp01(u));
          out.scaleZ = lerp(1.32, 1, clamp01(u));
        }
        break;
      }

      case COMBAT_STATES.HIT_REACT: {
        out.clip = 'HitReact';
        out.clipTimeScale = 1.0;
        out.moveSpeedMult = 0.0;
        const u = clamp01(t / this._hitReactMs);
        out.rotX = lerp(-0.25, 0, u);
        out.scaleX = lerp(1.2, 1, u);
        out.scaleY = lerp(0.8, 1, u);
        out.scaleZ = lerp(1.2, 1, u);
        break;
      }

      case COMBAT_STATES.DEAD: {
        out.clip = 'Death';
        out.clipTimeScale = 1.0;
        out.moveSpeedMult = 0.0;
        break;
      }

      default:
        break;
    }

    return out;
  }

  /**
   * Read normalized cooldown ratios (`0 = ready, 1 = just triggered`) into `out`.
   * @param {typeof this._cooldownOut} [out]
   */
  getCooldowns(out = this._cooldownOut) {
    const spellMax = this._actions.spellQuick.cooldownMs * 0.001;
    const dashMax = this._actions.dodgeRoll.cooldownMs * 0.001;
    out.spell01 = spellMax > 0 ? clamp01(this._spellCooldownSec / spellMax) : 0;
    out.dash01 = dashMax > 0 ? clamp01(this._dodgeCooldownSec / dashMax) : 0;
    out.comboStep = this._comboStep;
    return out;
  }

  reset() {
    this.clearBuffer();
    this._state = COMBAT_STATES.IDLE;
    this._phase = COMBAT_PHASES.NONE;
    this._elapsedMs = 0;
    this._stateDurationMs = 0;
    this._activeFired = false;
    this._comboQueued = false;
    this._fullChargeSignaled = false;
    this._chargeMs = 0;
    this._charge01 = 0;
    this._releaseCharge01 = 0;
    this._comboStep = 0;
    this._dodgeCooldownSec = 0;
    this._spellCooldownSec = 0;
    this._afterimageIdx = 0;
    this._perfectDodgeUsed = false;
    this._awaitingD20Result = false;
    this._d20Result = null;
    this._d20PostResolveMs = 0;
    this._d20Detonated = false;
    this._autoComboRemaining = 0;
  }

  // --------------------------------------------------------------------------
  // Internal State Handlers
  // --------------------------------------------------------------------------

  _tryStartActionFromIdle(moveX = 0, moveZ = 0, moveMag = 0) {
    // Fixed priority order: dodge > d20 > spell > melee
    if (this._dodgeCooldownSec <= 0 && this._consumeAction(INTENTS.DASH, COMBAT_BUFFER_WINDOW_SEC)) {
      this._startDodge(moveMag > 0.1 ? moveX : undefined, moveMag > 0.1 ? moveZ : undefined);
      return true;
    }

    if (this._canUseD20() && this._consumeAction(INTENTS.D20, D20_BUFFER_WINDOW_SEC)) {
      this.triggerD20Crit();
      return true;
    }

    if (this._spellCooldownSec <= 0 && this._consumeAction(INTENTS.SPELL, COMBAT_BUFFER_WINDOW_SEC)) {
      return this._startSpellIntent();
    }

    if (this._consumeAction(INTENTS.ATTACK, COMBAT_BUFFER_WINDOW_SEC)) {
      this._lockHeading('melee');
      this._enterState(COMBAT_STATES.MELEE_1);
      return true;
    }

    return false;
  }

  _startSpellIntent() {
    const qCfg = this._actions.spellQuick;
    if (this._getMana() < qCfg.manaCost) {
      this._cb.onLowMana?.(qCfg.manaCost);
      return false;
    }

    this._lockHeading('spell');

    // If spell input is still held, enter Acornia charge-suction state (tap <220ms flows cleanly into SPELL_QUICK!)
    const isHeld = this._isSpellHeld();
    if (isHeld) {
      if (this._input) {
        this._input.consumeRelease(INTENTS.SPELL);
      }
      this._chargeMs = 0;
      this._charge01 = 0;
      this._fullChargeSignaled = false;
      this._enterState(COMBAT_STATES.SPELL_CHARGE);
      this._cb.onChargeStart?.({
        yaw: this._actionYaw,
        dirX: this._actionDirX,
        dirZ: this._actionDirZ,
      });
    } else {
      this._consumeMana(qCfg.manaCost);
      this._enterState(COMBAT_STATES.SPELL_QUICK);
    }
    return true;
  }

  _startDodge(dirX, dirZ) {
    this._autoComboRemaining = 0;
    this._comboQueued = false;
    this._perfectDodgeUsed = false;
    this._afterimageIdx = 0;

    if (Number.isFinite(dirX) && Number.isFinite(dirZ) && (dirX !== 0 || dirZ !== 0)) {
      const len = Math.hypot(dirX, dirZ);
      this._dodgeDirX = dirX / len;
      this._dodgeDirZ = dirZ / len;
      this._actionYaw = Math.atan2(this._dodgeDirX, this._dodgeDirZ);
    } else {
      this._lockHeading('dodge');
      this._dodgeDirX = this._actionDirX;
      this._dodgeDirZ = this._actionDirZ;
    }

    this._actionDirX = this._dodgeDirX;
    this._actionDirZ = this._dodgeDirZ;
    this._dodgeCooldownSec = this._actions.dodgeRoll.cooldownMs * 0.001;
    this._enterState(COMBAT_STATES.DODGE_ROLL);
  }

  _updateMelee(cfg, nextComboState, moveX, moveZ, moveMag) {
    const t = this._elapsedMs;
    const activeEnd = cfg.anticipationMs + cfg.activeMs;

    // 1. Phase transitions
    if (t >= cfg.anticipationMs && !this._activeFired) {
      this._activeFired = true;
      this._setPhase(COMBAT_PHASES.ACTIVE);
      this._cb.onActionFire?.(this._state, {
        yaw: this._actionYaw,
        dirX: this._actionDirX,
        dirZ: this._actionDirZ,
        comboStep: this._comboStep,
        actionCfg: cfg,
      });
    } else if (t >= activeEnd && this._phase === COMBAT_PHASES.ACTIVE) {
      this._setPhase(COMBAT_PHASES.RECOVERY);
    }

    // 2. Dodge cancel window (defensive priority!)
    if (t >= cfg.dodgeCancelMs && this._dodgeCooldownSec <= 0) {
      if (this._consumeAction(INTENTS.DASH, COMBAT_BUFFER_WINDOW_SEC)) {
        this._startDodge(moveMag > 0.1 ? moveX : undefined, moveMag > 0.1 ? moveZ : undefined);
        return;
      }
    }

    // 3. Buffered melee combo chaining (LightAttack1 -> LightAttack2 -> LightAttack3)
    if (nextComboState && t >= cfg.comboLinkStartMs && t <= cfg.comboLinkEndMs) {
      if (!this._comboQueued) {
        if (this._autoComboRemaining > 0) {
          this._autoComboRemaining -= 1;
          this._comboQueued = true;
        } else if (this._consumeAction(INTENTS.ATTACK, COMBAT_BUFFER_WINDOW_SEC)) {
          this._comboQueued = true;
        }
      }
      if (this._comboQueued && t >= cfg.comboFireAtMs) {
        this._lockHeading('melee');
        this._enterState(nextComboState);
        return;
      }
    }

    // 4. Early move / spell / d20 cancel near end of recovery
    if (t >= cfg.moveCancelMs) {
      if (this._canUseD20() && this._consumeAction(INTENTS.D20, D20_BUFFER_WINDOW_SEC)) {
        this.triggerD20Crit();
        return;
      }
      if (this._spellCooldownSec <= 0 && this._consumeAction(INTENTS.SPELL, COMBAT_BUFFER_WINDOW_SEC)) {
        if (this._startSpellIntent()) return;
      }
      if (moveMag > 0.25 && !this._comboQueued) {
        this._enterState(COMBAT_STATES.IDLE);
        return;
      }
    }

    // 5. Complete state
    if (t >= cfg.totalMs) {
      this._enterState(COMBAT_STATES.IDLE);
    }
  }

  _updateSpellCharge(dtMs, moveX, moveZ, moveMag) {
    // Dodge cancels charge immediately at any point
    if (this._dodgeCooldownSec <= 0 && this._consumeAction(INTENTS.DASH, COMBAT_BUFFER_WINDOW_SEC)) {
      this._chargeMs = 0;
      this._charge01 = 0;
      this._startDodge(moveMag > 0.1 ? moveX : undefined, moveMag > 0.1 ? moveZ : undefined);
      return;
    }

    const chargedCfg = this._actions.spellCharged;
    const quickCfg = this._actions.spellQuick;

    // Continually track live aim heading while strafing/charging
    this._lockHeading('spell');

    this._chargeMs += dtMs;
    this._charge01 = clamp01(this._chargeMs / chargedCfg.fullChargeMs);

    if (!this._fullChargeSignaled && this._chargeMs >= chargedCfg.fullChargeMs) {
      this._fullChargeSignaled = true;
      this._cb.onFullCharge?.({
        yaw: this._actionYaw,
        dirX: this._actionDirX,
        dirZ: this._actionDirZ,
      });
    }

    // Always drain release edge without short-circuiting so subsequent charges never see a stale release
    const releaseEdge = this._input ? this._input.consumeRelease(INTENTS.SPELL) : false;
    const released = !this._isSpellHeld() || releaseEdge;
    if (!released) {
      return;
    }

    // Released! Decide Charged Fireball vs Quick Arcane Bolt
    const mana = this._getMana();
    if (this._chargeMs >= chargedCfg.minHoldMs && mana >= chargedCfg.manaCost) {
      this._releaseCharge01 = this._charge01;
      this._consumeMana(chargedCfg.manaCost);
      this._spellCooldownSec = quickCfg.cooldownMs * 0.001;
      this._enterState(COMBAT_STATES.SPELL_CHARGED);
      return;
    }

    // Quick tap (< 220 ms) or mana between 8..21 -> Quick Arcane Bolt (total 380 ms preserved!)
    if (mana >= quickCfg.manaCost) {
      const carriedMs = Math.min(this._chargeMs, quickCfg.anticipationMs);
      this._consumeMana(quickCfg.manaCost);
      this._chargeMs = 0;
      this._charge01 = 0;
      this._enterState(COMBAT_STATES.SPELL_QUICK);
      this._elapsedMs = carriedMs;
      if (this._elapsedMs >= quickCfg.anticipationMs && !this._activeFired) {
        this._activeFired = true;
        this._spellCooldownSec = quickCfg.cooldownMs * 0.001;
        this._setPhase(COMBAT_PHASES.ACTIVE);
        this._cb.onActionFire?.(COMBAT_STATES.SPELL_QUICK, {
          yaw: this._actionYaw,
          dirX: this._actionDirX,
          dirZ: this._actionDirZ,
          actionCfg: quickCfg,
        });
      }
    } else {
      this._cb.onLowMana?.(quickCfg.manaCost);
      this._enterState(COMBAT_STATES.IDLE);
    }
  }

  _updateSpellQuick(moveX, moveZ, moveMag) {
    const cfg = this._actions.spellQuick;
    const t = this._elapsedMs;
    const activeEnd = cfg.anticipationMs + cfg.activeMs;

    if (t >= cfg.anticipationMs && !this._activeFired) {
      this._activeFired = true;
      this._spellCooldownSec = cfg.cooldownMs * 0.001;
      this._setPhase(COMBAT_PHASES.ACTIVE);
      this._cb.onActionFire?.(COMBAT_STATES.SPELL_QUICK, {
        yaw: this._actionYaw,
        dirX: this._actionDirX,
        dirZ: this._actionDirZ,
        actionCfg: cfg,
      });
    } else if (t >= activeEnd && this._phase === COMBAT_PHASES.ACTIVE) {
      this._setPhase(COMBAT_PHASES.RECOVERY);
    }

    if (t >= 165 && this._dodgeCooldownSec <= 0) {
      if (this._consumeAction(INTENTS.DASH, COMBAT_BUFFER_WINDOW_SEC)) {
        this._startDodge(moveMag > 0.1 ? moveX : undefined, moveMag > 0.1 ? moveZ : undefined);
        return;
      }
    }

    // Rapid-fire spell chain / move cancel at >= 280 ms
    if (t >= 280) {
      if (this._spellCooldownSec <= 0 && this._consumeAction(INTENTS.SPELL, COMBAT_BUFFER_WINDOW_SEC)) {
        if (this._startSpellIntent()) return;
      }
      if (this._consumeAction(INTENTS.ATTACK, COMBAT_BUFFER_WINDOW_SEC)) {
        this._lockHeading('melee');
        this._enterState(COMBAT_STATES.MELEE_1);
        return;
      }
      if (moveMag > 0.25) {
        this._enterState(COMBAT_STATES.IDLE);
        return;
      }
    }

    if (t >= cfg.totalMs) {
      this._enterState(COMBAT_STATES.IDLE);
    }
  }

  _updateSpellCharged(moveX, moveZ, moveMag) {
    const cfg = this._actions.spellCharged;
    const t = this._elapsedMs;

    // Fires immediately on entering SPELL_CHARGED (post-release Active 0..130 ms)
    if (!this._activeFired) {
      this._activeFired = true;
      this._setPhase(COMBAT_PHASES.ACTIVE);
      this._cb.onActionFire?.(COMBAT_STATES.SPELL_CHARGED, {
        yaw: this._actionYaw,
        dirX: this._actionDirX,
        dirZ: this._actionDirZ,
        charge01: this._releaseCharge01,
        actionCfg: cfg,
      });
    } else if (t >= cfg.activeMs && this._phase === COMBAT_PHASES.ACTIVE) {
      this._setPhase(COMBAT_PHASES.RECOVERY);
    }

    if (t >= 180 && this._dodgeCooldownSec <= 0) {
      if (this._consumeAction(INTENTS.DASH, COMBAT_BUFFER_WINDOW_SEC)) {
        this._startDodge(moveMag > 0.1 ? moveX : undefined, moveMag > 0.1 ? moveZ : undefined);
        return;
      }
    }

    if (t >= 420 && moveMag > 0.25) {
      this._enterState(COMBAT_STATES.IDLE);
      return;
    }

    if (t >= cfg.totalPostReleaseMs) {
      this._chargeMs = 0;
      this._charge01 = 0;
      this._enterState(COMBAT_STATES.IDLE);
    }
  }

  _updateDodgeRoll(moveX, moveZ, moveMag) {
    const cfg = this._actions.dodgeRoll;
    const t = this._elapsedMs;

    if (t >= cfg.iFrameStartMs && !this._activeFired) {
      this._activeFired = true;
      this._setPhase(COMBAT_PHASES.ACTIVE);
      this._cb.onActionFire?.(COMBAT_STATES.DODGE_ROLL, {
        yaw: this._actionYaw,
        dirX: this._dodgeDirX,
        dirZ: this._dodgeDirZ,
        actionCfg: cfg,
      });
    } else if (t > cfg.iFrameEndMs && this._phase === COMBAT_PHASES.ACTIVE) {
      this._setPhase(COMBAT_PHASES.RECOVERY);
    }

    // Emit 3 translucent afterimage ghost snapshots (70 ms, 140 ms, 210 ms)
    while (
      this._afterimageIdx < AFTERIMAGE_TIMES_MS.length &&
      t >= AFTERIMAGE_TIMES_MS[this._afterimageIdx]
    ) {
      this._cb.onDodgeAfterimage?.(this._afterimageIdx, {
        yaw: this._actionYaw,
        dirX: this._dodgeDirX,
        dirZ: this._dodgeDirZ,
      });
      this._afterimageIdx += 1;
    }

    // Early counter-attack cancel at >= 310 ms (roll -> instant-fire kiting!)
    if (t >= cfg.counterCancelMs) {
      if (this._canUseD20() && this._consumeAction(INTENTS.D20, D20_BUFFER_WINDOW_SEC)) {
        this.triggerD20Crit();
        return;
      }
      if (this._spellCooldownSec <= 0 && this._consumeAction(INTENTS.SPELL, COMBAT_BUFFER_WINDOW_SEC)) {
        if (this._startSpellIntent()) return;
      }
      if (this._consumeAction(INTENTS.ATTACK, COMBAT_BUFFER_WINDOW_SEC)) {
        this._lockHeading('melee');
        this._enterState(COMBAT_STATES.MELEE_1);
        return;
      }
    }

    if (t >= 350 && moveMag > 0.25) {
      this._enterState(COMBAT_STATES.IDLE);
      return;
    }

    if (t >= cfg.totalMs) {
      this._enterState(COMBAT_STATES.IDLE);
    }
  }

  _updateD20Crit(dtMs, moveX, moveZ, moveMag) {
    // Stay in dramatic levitating anticipation while D20Modal spins/awaits roll
    if (this._awaitingD20Result) {
      return;
    }

    const cfg = this._actions.d20CritStrike;
    this._d20PostResolveMs += dtMs;

    if (this._d20PostResolveMs >= cfg.activeMs && this._phase === COMBAT_PHASES.ACTIVE) {
      this._setPhase(COMBAT_PHASES.RECOVERY);
    }

    // Move/dodge cancel late in recovery
    if (this._d20PostResolveMs >= cfg.activeMs + cfg.recoveryMs * 0.55) {
      if (this._dodgeCooldownSec <= 0 && this._consumeAction(INTENTS.DASH, COMBAT_BUFFER_WINDOW_SEC)) {
        this._startDodge(moveMag > 0.1 ? moveX : undefined, moveMag > 0.1 ? moveZ : undefined);
        return;
      }
      if (moveMag > 0.25) {
        this._enterState(COMBAT_STATES.IDLE);
        return;
      }
    }

    if (this._d20PostResolveMs >= cfg.activeMs + cfg.recoveryMs) {
      this._enterState(COMBAT_STATES.IDLE);
    }
  }

  _updateHitReact(moveX, moveZ, moveMag) {
    const t = this._elapsedMs;
    if (t >= this._hitStunMs && this._phase !== COMBAT_PHASES.RECOVERY) {
      this._setPhase(COMBAT_PHASES.RECOVERY);
    }
    if (t >= this._hitStunMs && this._dodgeCooldownSec <= 0) {
      if (this._consumeAction(INTENTS.DASH, COMBAT_BUFFER_WINDOW_SEC)) {
        this._startDodge(moveMag > 0.1 ? moveX : undefined, moveMag > 0.1 ? moveZ : undefined);
        return;
      }
    }
    if (t >= this._hitReactMs) {
      this._enterState(COMBAT_STATES.IDLE);
    }
  }

  _enterState(nextState) {
    const prevState = this._state;
    const prevPhase = this._phase;

    this._state = nextState;
    this._elapsedMs = 0;
    this._activeFired = false;
    this._comboQueued = false;

    let nextPhase = COMBAT_PHASES.ANTICIPATION;
    let durationMs = 0;

    switch (nextState) {
      case COMBAT_STATES.IDLE:
        nextPhase = COMBAT_PHASES.NONE;
        durationMs = 0;
        this._comboStep = 0;
        this._chargeMs = 0;
        this._charge01 = 0;
        break;
      case COMBAT_STATES.MELEE_1:
        durationMs = this._actions.melee1.totalMs;
        this._comboStep = 1;
        break;
      case COMBAT_STATES.MELEE_2:
        durationMs = this._actions.melee2.totalMs;
        this._comboStep = 2;
        break;
      case COMBAT_STATES.MELEE_3:
        durationMs = this._actions.melee3.totalMs;
        this._comboStep = 3;
        break;
      case COMBAT_STATES.SPELL_CHARGE:
        durationMs = this._actions.spellCharged.fullChargeMs;
        break;
      case COMBAT_STATES.SPELL_QUICK:
        durationMs = this._actions.spellQuick.totalMs;
        break;
      case COMBAT_STATES.SPELL_CHARGED:
        nextPhase = COMBAT_PHASES.ACTIVE;
        durationMs = this._actions.spellCharged.totalPostReleaseMs;
        break;
      case COMBAT_STATES.DODGE_ROLL:
        durationMs = this._actions.dodgeRoll.totalMs;
        break;
      case COMBAT_STATES.D20_CRIT:
        durationMs = this._actions.d20CritStrike.totalMs;
        break;
      case COMBAT_STATES.HIT_REACT:
        nextPhase = COMBAT_PHASES.ACTIVE;
        durationMs = this._hitReactMs;
        this._comboStep = 0;
        break;
      case COMBAT_STATES.DEAD:
        nextPhase = COMBAT_PHASES.NONE;
        durationMs = 0;
        this._comboStep = 0;
        break;
      default:
        nextPhase = COMBAT_PHASES.NONE;
        break;
    }

    this._phase = nextPhase;
    this._stateDurationMs = durationMs;

    this._cb.onStateEnter?.(nextState, prevState, {
      phase: nextPhase,
      comboStep: this._comboStep,
      yaw: this._actionYaw,
      dirX: this._actionDirX,
      dirZ: this._actionDirZ,
    });

    if (nextPhase !== prevPhase) {
      this._cb.onPhaseChange?.(nextState, nextPhase, prevPhase);
    }

    // Immediate post-release fire for SPELL_CHARGED
    if (nextState === COMBAT_STATES.SPELL_CHARGED) {
      this._activeFired = true;
      this._cb.onActionFire?.(COMBAT_STATES.SPELL_CHARGED, {
        yaw: this._actionYaw,
        dirX: this._actionDirX,
        dirZ: this._actionDirZ,
        charge01: this._releaseCharge01,
        actionCfg: this._actions.spellCharged,
      });
    }
  }

  _setPhase(nextPhase) {
    if (this._phase === nextPhase) return;
    const prev = this._phase;
    this._phase = nextPhase;
    this._cb.onPhaseChange?.(this._state, nextPhase, prev);
  }

  _consumeAction(action, windowSec) {
    if (this.actionBuffer.consume(action, windowSec)) {
      if (this._input) this._input.clearBuffer(action);
      return true;
    }
    if (this._input && this._input.consumeAction(action, windowSec)) {
      return true;
    }
    return false;
  }

  _isSpellHeld() {
    return this._input ? this._input.isActionHeld(INTENTS.SPELL) : false;
  }

  _getMana() {
    return typeof this._cb.getMana === 'function' ? this._cb.getMana() : COMBAT_CONFIG.playerStats.maxMana;
  }

  _consumeMana(amount) {
    if (typeof this._cb.consumeMana === 'function') {
      this._cb.consumeMana(amount);
    }
  }

  _canUseD20() {
    return typeof this._cb.canUseD20 === 'function' ? Boolean(this._cb.canUseD20()) : false;
  }

  _consumeD20Meter() {
    if (typeof this._cb.consumeD20Meter === 'function') {
      this._cb.consumeD20Meter();
    }
  }

  _lockHeading(kind) {
    if (typeof this._cb.resolveHeading === 'function') {
      const h = this._cb.resolveHeading(kind);
      if (h) {
        this._actionYaw = h.yaw;
        this._actionDirX = h.dirX;
        this._actionDirZ = h.dirZ;
        this._actionMaxLunge = Number.isFinite(h.maxLungeDist) ? h.maxLungeDist : Infinity;
        return;
      }
    }
    this._actionDirX = Math.sin(this._actionYaw);
    this._actionDirZ = Math.cos(this._actionYaw);
    this._actionMaxLunge = Infinity;
  }
}
