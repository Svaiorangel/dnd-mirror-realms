/**
 * Central Combat Coordinator for *D&D: Ayna Diyarları — Gölge Kulesi*.
 *
 * Orchestrates:
 * - 3-phase player combat FSM (3-hit melee combo, Quick Arcane Bolt & Charged Fireball,
 *   240 ms i-frame Dodge Roll + Perfect Dodge, and D20 Critical Spell Strike).
 * - Melee arc hitboxes & per-swing deduplication, soft auto-aim & melee target magnetism.
 * - Zero-GC pooled ProjectileManager with swept XZ line-segment CCD.
 * - Enemy & Boss hurtboxes, **Boss Voronoi energy barrier damage vs direct Boss HP damage**,
 *   destructible crate hits, directional knockback, and solid-white hit-flash triggers
 *   (with WCAG 2.3.1 <= 3 Hz ceiling & `reduceFlash` accessibility support).
 * - Monotonic HitstopManager dispatch (35 ms light, 65 ms heavy, 95 ms shield shatter, 110 ms D20 crit).
 * - D20 charge accumulation, combo tracking, player HP/Mana regen & defeat handling.
 * - Deterministic QA helpers: `triggerAttackCombo()`, `triggerSpellCast()`, `applyD20Crit(rollResult)`.
 */

import * as THREE from 'three';
import { EVENTS } from '../core/EventBus.js';
import { HitstopManager } from '../core/HitstopManager.js';
import {
  COMBAT_CONFIG,
  D20_CONFIG,
  GAME_MODES,
  LOCOMOTION_CONFIG,
  PALETTES,
  UI_TEXT_TR,
  WORLD_IDS,
  WORLD_LAYOUT,
} from '../data/gameConfig.js';
import {
  DAMAGE_KINDS,
  calculateDamage,
  calculateShieldedBossDamage,
  createPlayerStatBlock,
  getD20Tier,
} from './DamageMath.js';
import {
  COMBAT_PHASES,
  COMBAT_STATES,
  CombatStateMachine,
} from './CombatStateMachine.js';
import {
  PROJECTILE_TEAMS,
  PROJECTILE_TYPES,
  ProjectileManager,
} from './ProjectileManager.js';

const DEG2RAD = Math.PI / 180;
const _tmpFlashColor = new THREE.Color();
const _tmpRecoilColor = new THREE.Color();

function readX(obj) {
  if (!obj) return 0;
  if (obj.position && Number.isFinite(obj.position.x)) return obj.position.x;
  return Number.isFinite(obj.x) ? obj.x : 0;
}

function readY(obj) {
  if (!obj) return 0;
  if (obj.position && Number.isFinite(obj.position.y)) return obj.position.y;
  return Number.isFinite(obj.y) ? obj.y : 0;
}

function readZ(obj) {
  if (!obj) return 0;
  if (obj.position && Number.isFinite(obj.position.z)) return obj.position.z;
  return Number.isFinite(obj.z) ? obj.z : 0;
}

function readYaw(obj) {
  if (!obj) return Math.PI;
  if (Number.isFinite(obj.aimYaw)) return obj.aimYaw;
  if (Number.isFinite(obj.yaw)) return obj.yaw;
  if (Number.isFinite(obj.facingYaw)) return obj.facingYaw;
  if (obj.rotation && Number.isFinite(obj.rotation.y)) return obj.rotation.y;
  return Math.PI;
}

function collectMeshFlashUniforms(target) {
  if (!target) return null;
  if (Array.isArray(target)) return target;
  if (target.uHitFlash) return [target];
  const root = target.root || target.mesh || target.group || target;
  if (root.userData?.stylizedHandles) return root.userData.stylizedHandles;
  if (root.userData?.stylizedUniforms) return [root.userData.stylizedUniforms];
  if (root.userData?.combatUniforms) return [root.userData.combatUniforms];

  if (typeof root.traverse === 'function') {
    const out = [];
    root.traverse((node) => {
      if (!node.isMesh || !node.material) return;
      const mats = Array.isArray(node.material) ? node.material : [node.material];
      for (let i = 0; i < mats.length; i++) {
        const u = mats[i]?.userData?.stylizedUniforms || mats[i]?.userData?.combatUniforms;
        if (u && u.uHitFlash) out.push(u);
      }
    });
    if (out.length > 0) {
      root.userData = root.userData || {};
      root.userData.stylizedHandles = out;
      return out;
    }
  }
  return null;
}

export class CombatSystem {
  /**
   * @param {object} [options]
   * @param {import('../core/EventBus.js').EventBus | null} [options.bus=null]
   * @param {import('../core/HitstopManager.js').HitstopManager | null} [options.hitstop=null]
   * @param {import('../core/InputManager.js').InputManager | null} [options.input=null]
   * @param {THREE.Scene | THREE.Group | null} [options.scene=null]
   * @param {object} [options.config]
   * @param {any} [options.player=null]
   * @param {any} [options.enemyManager=null]
   * @param {any} [options.bossController=null]
   * @param {any} [options.collisionSystem=null]
   * @param {any} [options.interactiveProps=null]
   * @param {any} [options.dualWorldManager=null]
   * @param {any} [options.materialEnhancer=null]
   * @param {ProjectileManager | null} [options.projectileManager=null]
   * @param {object} [options.adapters] Optional explicit integration callbacks for Wave-2 wiring
   */
  constructor({
    bus = null,
    hitstop = null,
    input = null,
    scene = null,
    config = null,
    player = null,
    enemyManager = null,
    bossController = null,
    collisionSystem = null,
    interactiveProps = null,
    dualWorldManager = null,
    materialEnhancer = null,
    projectileManager = null,
    adapters = {},
  } = {}) {
    this._bus = bus;
    this._hitstop = hitstop || new HitstopManager({ bus });
    this._input = input;
    this._scene = scene;
    this._combatConfig = config?.COMBAT_CONFIG || config?.playerActions ? (config.COMBAT_CONFIG || config) : COMBAT_CONFIG;

    // External subsystem bindings (also updatable post-construct via bindSystems)
    this._player = player;
    this._enemyManager = enemyManager;
    this._bossController = bossController;
    this._collisionSystem = collisionSystem;
    this._interactiveProps = interactiveProps;
    this._dualWorldManager = dualWorldManager;
    this._materialEnhancer = materialEnhancer;
    this._adapters = { ...adapters };

    // Active dimension & game mode tracking
    this._activeWorld = WORLD_IDS.LIGHT_SANCTUARY;
    this._gameMode = GAME_MODES.PLAYING;
    this._reduceFlash = false;
    this._rng = Math.random;

    // Player RPG stats & vitals
    this.playerStats = createPlayerStatBlock();
    this._hp = this.playerStats.get('maxHp', COMBAT_CONFIG.playerStats.maxHp);
    this._mana = this.playerStats.get('maxMana', COMBAT_CONFIG.playerStats.maxMana);
    this._gold = 0;
    this._shards = 0;
    this._combo = 0;
    this._maxCombo = 0;
    this._comboTimerSec = 0;
    this._d20Meter = 0;
    this._postHitIFramesSec = 0;
    this._totalKills = 0;
    this._totalDamageDealt = 0;
    this._lastD20Roll = 0;
    this._manaEmitAccum = 0;
    this._intensityAccum = 0;
    this._lastIntensity01 = 0;
    this._lastCooldownHash = '';

    // Per-swing deduplication Set & fallback hit-flash/local-freeze trackers
    this._swingHitIds = new Set();
    this._melee3ShockwaveFired = false;
    this._realClockSec = 0;
    this._wcagCooldownSec = (COMBAT_CONFIG.hitFlash.wcagCooldownMs || 334) * 0.001;
    /** @type {Array<{ id: string, handles: any[], elapsed: number, holdSec: number, decaySec: number, peakStrength: number, peakHex: string, recoilHex: string }>} */
    this._fallbackFlashes = [];
    /** @type {Map<string, number>} */
    this._fallbackFlashCooldowns = new Map();
    /** @type {Map<string, number>} entityId -> remaining localFreezeSec (realDt) */
    this._localFreezeSec = new Map();

    // Pointer / soft auto-aim scratch
    this._aimState = {
      x: 0,
      z: 0,
      yaw: Math.PI,
      dirX: 0,
      dirZ: -1,
      charging: false,
      charge01: 0,
      lockedTargetId: null,
      lockedPos: null,
      maxLungeDist: Infinity,
    };
    this._pointerWorldPos = null;
    this._moveScratch = { x: 0, z: 0, magnitude: 0 };

    // Reusable zero-GC event & math payloads
    this._damageScratch = {};
    this._hitPayload = {
      attackerId: 'player',
      targetId: '',
      damage: 0,
      shieldDamage: 0,
      hitShield: false,
      isCrit: false,
      d20Roll: 0,
      tier: 'small',
      damageType: DAMAGE_KINDS.MELEE,
      x: 0,
      y: 0,
      z: 0,
      dirX: 0,
      dirZ: -1,
      knockback: 0,
    };
    this._statsPayload = {
      hp: this._hp,
      maxHp: this.maxHp,
      mana: this._mana,
      maxMana: this.maxMana,
      gold: 0,
      shards: 0,
      combo: 0,
      d20Charge01: 0,
    };
    this._cooldownPayload = {
      spell01: 0,
      dash01: 0,
      mirror01: 0,
      comboStep: 0,
    };
    this._vfxPayload = {
      type: '',
      x: 0,
      y: 0,
      z: 0,
      yaw: 0,
      colorHex: '#FFD84D',
      scale: 1,
      count: 12,
    };
    this._shakePayload = {
      trauma: 0,
      tier: 'small',
      dirX: 0,
      dirY: 0,
      dirZ: 0,
      kickStrength: 0,
    };
    this._fovPayload = {
      deltaFov: 0,
      durationSec: 0.2,
      attackSec: 0.04,
    };
    this._projQueryCtx = {
      collisionSystem: this._collisionSystem,
      enemies: null,
      boss: null,
      destructibles: null,
      player: null,
      onHitEnemy: (proj, enemy, hx, hz) => this._onProjectileHitEnemy(proj, enemy, hx, hz),
      onHitBoss: (proj, boss, hx, hz) => this._onProjectileHitBoss(proj, boss, hx, hz),
      onHitProp: (proj, prop, hx, hz) => this._onProjectileHitProp(proj, prop, hx, hz),
      onHitPlayer: (proj, hx, hz) => this._onProjectileHitPlayer(proj, hx, hz),
      onHitWorld: () => {},
      onAoeDetonate: (proj, cx, cz, directId) => this._onProjectileAoeDetonate(proj, cx, cz, directId),
    };

    // Subsystems owned by W4
    this.projectiles = projectileManager || new ProjectileManager({
      bus: this._bus,
      scene: this._scene,
      arenaRadius: WORLD_LAYOUT.lightRadius,
    });

    this.fsm = new CombatStateMachine({
      input: this._input,
      config: this._combatConfig,
      callbacks: {
        getMana: () => this._mana,
        consumeMana: (cost) => this._consumeMana(cost),
        canUseD20: () => this._d20Meter >= this._combatConfig.rpg.d20MeterMax,
        consumeD20Meter: () => {
          this._d20Meter = 0;
          this._emitPlayerStats();
        },
        resolveHeading: (kind) => this._resolveActionHeading(kind),
        onLowMana: () => this._emitLowManaToast(),
        onStateEnter: (next, prev, meta) => this._onFsmStateEnter(next, prev, meta),
        onPhaseChange: (state, phase, prevPhase) => this._onFsmPhaseChange(state, phase, prevPhase),
        onActionFire: (state, meta) => this._onFsmActionFire(state, meta),
        onChargeStart: (meta) => this._onSpellChargeStart(meta),
        onFullCharge: (meta) => this._onSpellFullCharge(meta),
        onDodgeAfterimage: (idx, meta) => this._onDodgeAfterimage(idx, meta),
        onD20Request: (meta) => this._onD20CritRequested(meta),
      },
    });

    // EventBus subscriptions
    this._unsubs = [];
    this._bindEvents();
  }

  // --------------------------------------------------------------------------
  // Getters & Dependency Binding
  // --------------------------------------------------------------------------

  get hp() {
    return this._hp;
  }

  get maxHp() {
    return Math.round(this.playerStats.get('maxHp', COMBAT_CONFIG.playerStats.maxHp));
  }

  get mana() {
    return this._mana;
  }

  get maxMana() {
    return Math.round(this.playerStats.get('maxMana', COMBAT_CONFIG.playerStats.maxMana));
  }

  get gold() {
    return this._gold;
  }

  get shards() {
    return this._shards;
  }

  get combo() {
    return this._combo;
  }

  get maxCombo() {
    return this._maxCombo;
  }

  get d20Meter() {
    return this._d20Meter;
  }

  get d20Charge01() {
    return Math.max(0, Math.min(1, this._d20Meter / this._combatConfig.rpg.d20MeterMax));
  }

  get hitstop() {
    return this._hitstop;
  }

  get isDefeated() {
    return this.fsm.isDead || this._hp <= 0;
  }

  /**
   * Wire or swap external subsystem references after construction (clean Wave-2 integration).
   */
  bindSystems({
    scene,
    player,
    enemyManager,
    bossController,
    collisionSystem,
    interactiveProps,
    dualWorldManager,
    materialEnhancer,
    adapters,
  } = {}) {
    if (scene !== undefined) {
      this._scene = scene;
      this.projectiles.attachToScene(scene);
    }
    if (player !== undefined) this._player = player;
    if (enemyManager !== undefined) this._enemyManager = enemyManager;
    if (bossController !== undefined) this._bossController = bossController;
    if (collisionSystem !== undefined) {
      this._collisionSystem = collisionSystem;
      this._projQueryCtx.collisionSystem = collisionSystem;
    }
    if (interactiveProps !== undefined) this._interactiveProps = interactiveProps;
    if (dualWorldManager !== undefined) this._dualWorldManager = dualWorldManager;
    if (materialEnhancer !== undefined) this._materialEnhancer = materialEnhancer;
    if (adapters) {
      Object.assign(this._adapters, adapters);
    }
  }

  /**
   * Set an optional world-space cursor aim point (from Camera raycast onto y=0.85 plane).
   * @param {{ x: number, z: number } | null} worldPos
   */
  setPointerWorldAim(worldPos) {
    this._pointerWorldPos = worldPos;
  }

  /**
   * Inject a deterministic RNG function for unit/QA tests (defaults to `Math.random`).
   * @param {() => number} rngFn
   */
  setRng(rngFn) {
    this._rng = typeof rngFn === 'function' ? rngFn : Math.random;
  }

  /**
   * True whenever player is invulnerable (Dodge Roll 240 ms i-frames, D20 Crit levitate, or post-hit i-frames).
   */
  isPlayerInvulnerable() {
    return (
      this.fsm.isInvulnerable() ||
      this._postHitIFramesSec > 0 ||
      Boolean(this._player?.isInvulnerable)
    );
  }

  /**
   * Remaining local entity freeze duration (seconds, unscaled real-time).
   * Animation mixers pass `dt = 0` while `> 0` to lock the impact silhouette pose.
   * @param {string} entityId
   * @returns {number}
   */
  getLocalFreezeSec(entityId) {
    return this._localFreezeSec.get(entityId) || 0;
  }

  // --------------------------------------------------------------------------
  // Fixed Simulation & Render Presentation Ticks
  // --------------------------------------------------------------------------

  /**
   * Fixed 60 Hz simulation step (driven by GameLoop with scaled `simDt`).
   * @param {number} fixedDt
   */
  fixedUpdate(fixedDt) {
    if (fixedDt <= 0) return;

    // 1. Tick RPG stat modifiers, post-hit i-frames, combo decay & passive mana regen
    this.playerStats.tickModifiers(fixedDt);

    if (this._postHitIFramesSec > 0) {
      this._postHitIFramesSec = Math.max(0, this._postHitIFramesSec - fixedDt);
    }

    if (this._combo > 0) {
      this._comboTimerSec -= fixedDt;
      if (this._comboTimerSec <= 0) {
        this._combo = 0;
        this._comboTimerSec = 0;
        this._bus?.emit(EVENTS.COMBAT_COMBO_CHANGED, { count: 0, timer01: 0 });
        this._emitPlayerStats();
      }
    }

    if (!this.isDefeated && this._mana < this.maxMana) {
      const regen = this._combatConfig.playerStats.manaRegenPerSec * fixedDt;
      this._mana = Math.min(this.maxMana, this._mana + regen);
      this._manaEmitAccum += fixedDt;
      if (this._manaEmitAccum >= 0.1 || this._mana >= this.maxMana) {
        this._manaEmitAccum = 0;
        this._emitPlayerStats();
      }
    }

    // 2. Gather movement intent & step CombatStateMachine
    const move = this._input ? this._input.getMoveVector(this._moveScratch) : this._moveScratch;
    const allowCombat =
      this._gameMode === GAME_MODES.PLAYING ||
      this._gameMode === GAME_MODES.D20;

    this.fsm.fixedUpdate(fixedDt, {
      moveX: move.x,
      moveZ: move.z,
      moveMag: move.magnitude,
      allowCombat,
    });

    // 3. Apply active combat pose/velocity overrides to player if player supports them
    const pose = this.fsm.getProceduralPose();
    this._applyPoseToPlayer(pose, fixedDt);

    // 4. Evaluate live melee arc hitboxes during ACTIVE melee frames
    if (
      this.fsm.phase === COMBAT_PHASES.ACTIVE &&
      (this.fsm.state === COMBAT_STATES.MELEE_1 ||
        this.fsm.state === COMBAT_STATES.MELEE_2 ||
        this.fsm.state === COMBAT_STATES.MELEE_3)
    ) {
      this._evaluateActiveMeleeHitbox(this.fsm.state);
    }

    // 5. Step pooled projectiles with swept XZ CCD
    this._projQueryCtx.collisionSystem = this._collisionSystem;
    this._projQueryCtx.enemies = this._getEnemies();
    this._projQueryCtx.boss = this._getBoss();
    this._projQueryCtx.destructibles = this._getDestructibles();
    this._projQueryCtx.player = this._player;
    this.projectiles.fixedUpdate(fixedDt, this._projQueryCtx);

    // 6. Emit aim updates while charging / combat targeting, cooldown updates & combat intensity
    this._updateAimTelemetry();
    this._emitCooldownsIfChanged();

    this._intensityAccum += fixedDt;
    if (this._intensityAccum >= 0.25) {
      this._intensityAccum = 0;
      this._emitCombatIntensity();
    }
  }

  /**
   * Render-frame presentation step: interpolates pooled projectiles, decays local entity
   * freeze timers & fallback solid-white hit-flashes strictly on unscaled `realDt`.
   *
   * @param {number} realDt
   * @param {number} [scaledDt=realDt]
   * @param {number} [alpha=1]
   */
  update(realDt, scaledDt = realDt, alpha = 1) {
    const rdt = Number.isFinite(realDt) && realDt > 0 ? realDt : 0;
    this._realClockSec += rdt;

    // Interpolate projectiles & emit trail VFX
    this.projectiles.update(rdt, scaledDt, alpha);

    // Decay per-entity local freeze timers on unscaled realDt
    if (this._localFreezeSec.size > 0 && rdt > 0) {
      for (const [id, rem] of this._localFreezeSec) {
        const next = rem - rdt;
        if (next <= 0) {
          this._localFreezeSec.delete(id);
        } else {
          this._localFreezeSec.set(id, next);
        }
      }
    }

    // Decay fallback solid-white hit-flashes on unscaled realDt
    if (this._fallbackFlashes.length > 0 && rdt > 0) {
      this._updateFallbackFlashes(rdt);
    }
  }

  // --------------------------------------------------------------------------
  // Public Combat APIs (Used by EnemyManager, BossController, World, & QA)
  // --------------------------------------------------------------------------

  /**
   * Spawn a pooled enemy or Boss Shadow Orb / Mirror Shard via ProjectileManager.
   * @param {object} opts
   */
  spawnEnemyProjectile(opts) {
    return this.projectiles.spawn({
      type: opts.type || PROJECTILE_TYPES.SHADOW_ORB,
      team: PROJECTILE_TEAMS.ENEMY,
      ...opts,
    });
  }

  /**
   * Trigger monotonic Hitstop using a named tier ('light'|'heavy'|'shieldShatter'|'d20Crit'|'small'|'medium'|'large')
   * or explicit duration in seconds.
   *
   * @param {string | number} tierOrSec
   * @param {number} [slowScale]
   * @returns {number} Monotonic hitstop token ID
   */
  triggerHitstop(tierOrSec, slowScale) {
    const hs = this._combatConfig.hitstopSec;
    const tiers = this._combatConfig.hitTiers;
    let durSec = 0;
    let scale = slowScale;

    if (typeof tierOrSec === 'number') {
      durSec = tierOrSec;
    } else if (tierOrSec === 'light' || tierOrSec === 'small') {
      durSec = hs.light; // 0.035 s
      scale = scale ?? tiers.small.slowScale;
    } else if (tierOrSec === 'heavy' || tierOrSec === 'medium') {
      durSec = hs.heavy; // 0.065 s
      scale = scale ?? tiers.medium.slowScale;
    } else if (tierOrSec === 'shieldShatter') {
      durSec = hs.shieldShatter; // 0.095 s
      scale = scale ?? 0.03;
    } else if (tierOrSec === 'd20Crit' || tierOrSec === 'large') {
      durSec = hs.d20Crit; // 0.110 s
      scale = scale ?? tiers.large.slowScale;
    }

    return durSec > 0 ? this._hitstop.trigger(durSec, scale) : this._hitstop.hitstopId;
  }

  /**
   * Apply incoming enemy or Boss damage to the Player.
   * Checks Dodge Roll i-frames (awarding Perfect Dodge!), D20 invuln, and post-hit i-frames.
   *
   * @param {number} rawAmount
   * @param {object} [meta]
   * @param {string} [meta.attackerId='enemy']
   * @param {number} [meta.sourceX=0]
   * @param {number} [meta.sourceZ=0]
   * @param {string} [meta.tier='small']
   * @param {number} [meta.knockbackSpeed]
   * @param {boolean} [meta.bypassIFrames=false]
   * @returns {{ damaged: boolean, perfectDodge: boolean, damage: number, hp: number, dead: boolean }}
   */
  applyPlayerDamage(rawAmount, meta = {}) {
    if (this.isDefeated) {
      return { damaged: false, perfectDodge: false, damage: 0, hp: 0, dead: true };
    }

    const px = readX(this._player);
    const py = readY(this._player);
    const pz = readZ(this._player);

    // 1. Dodge Roll 240 ms i-frame check -> Perfect Dodge ("Kusursuz Kaçış!")
    if (!meta.bypassIFrames && this.fsm.isInDodgeIFrames()) {
      const triggered = this.fsm.claimPerfectDodge();
      if (triggered) {
        const manaGain = this._combatConfig.rpg.perfectDodgeManaGain; // +15
        const meterGain = this._combatConfig.rpg.perfectDodgeMeterGain; // +20
        this._mana = Math.min(this.maxMana, this._mana + manaGain);
        this._addD20Meter(meterGain);
        this._hitstop.trigger(0.03, 0.25); // Brief 30 ms shimmer
        this._bus?.emit(EVENTS.COMBAT_PERFECT_DODGE, {
          x: px,
          y: py + 0.8,
          z: pz,
          manaGain,
          chargeGain: meterGain,
        });
        this._bus?.emit(EVENTS.UI_TOAST, {
          messageTr: UI_TEXT_TR.combat.perfectDodge,
          icon: '✨',
          durationMs: 1400,
        });
        this._emitPlayerStats();
      }
      return { damaged: false, perfectDodge: triggered, damage: 0, hp: this._hp, dead: false };
    }

    // 2. General invulnerability / post-hit i-frames
    if (!meta.bypassIFrames && this.isPlayerInvulnerable()) {
      return { damaged: false, perfectDodge: false, damage: 0, hp: this._hp, dead: false };
    }

    // 3. Ratio armor defense calculation (rounded ONCE!)
    const dmgRes = calculateDamage(
      {
        baseDamage: rawAmount,
        defenderStats: this.playerStats,
        damageKind: DAMAGE_KINDS.ENEMY,
        variance: this._combatConfig.rpg.damageVariance,
        rng: this._rng,
      },
      this._damageScratch
    );

    const amount = dmgRes.hpDamage;
    this._hp = Math.max(0, this._hp - amount);
    this._postHitIFramesSec = this._combatConfig.playerStats.postHitIFramesSec;

    const sx = Number.isFinite(meta.sourceX) ? meta.sourceX : px;
    const sz = Number.isFinite(meta.sourceZ) ? meta.sourceZ : pz;
    let dx = px - sx;
    let dz = pz - sz;
    const len = Math.hypot(dx, dz);
    if (len > 1e-5) {
      dx /= len;
      dz /= len;
    } else {
      dx = -Math.sin(readYaw(this._player));
      dz = -Math.cos(readYaw(this._player));
    }

    const tier = meta.tier || (amount >= 14 ? 'medium' : 'small');
    const tierCfg = this._combatConfig.hitTiers[tier] || this._combatConfig.hitTiers.small;
    const kbResist = this.playerStats.get('knockbackResistance', 0.15);
    const kbSpeed = (meta.knockbackSpeed ?? tierCfg.knockbackSpeed) * (1 - kbResist);

    this._applyKnockbackToTarget(this._player, dx, dz, kbSpeed, tierCfg.knockbackDrag);

    // Emit unified hit & player-damaged events
    this._emitCombatHit({
      attackerId: meta.attackerId || 'enemy',
      targetId: 'player',
      damage: amount,
      shieldDamage: 0,
      hitShield: false,
      isCrit: false,
      d20Roll: 0,
      tier,
      damageType: DAMAGE_KINDS.ENEMY,
      x: px,
      y: py + 0.9,
      z: pz,
      dirX: dx,
      dirZ: dz,
      knockback: kbSpeed,
    });

    this._triggerTargetHitFlash(this._player, 'player', tier, false);
    this._localFreezeSec.set('player', tierCfg.hitstopSec);

    this._bus?.emit(EVENTS.PLAYER_DAMAGED, {
      amount,
      hp: this._hp,
      maxHp: this.maxHp,
      sourceX: sx,
      sourceZ: sz,
    });
    this._emitCameraFeedback(tier, dx, dz, 'playerHurt');
    this._emitPlayerStats();

    if (this._hp <= 0) {
      this._handlePlayerDefeat(px, py, pz);
      return { damaged: true, perfectDodge: false, damage: amount, hp: 0, dead: true };
    }

    this.fsm.triggerHitReact();
    return { damaged: true, perfectDodge: false, damage: amount, hp: this._hp, dead: false };
  }

  /**
   * Convenience hitbox query for EnemyManager & BossController (circle, cone, or line)
   * testing overlap against the Player and routing through `applyPlayerDamage` (with Perfect Dodge!).
   *
   * @param {object} hitbox
   * @param {'circle'|'cone'|'line'} hitbox.shape
   * @param {number} hitbox.x
   * @param {number} hitbox.z
   * @param {number} [hitbox.yaw=0]
   * @param {number} [hitbox.radius=2.0]
   * @param {number} [hitbox.length=4.0]
   * @param {number} [hitbox.width=1.1]
   * @param {number} [hitbox.angleRad=1.4]
   * @param {number} hitbox.damage
   * @param {string} [hitbox.attackerId='enemy']
   * @param {'small'|'medium'|'large'} [hitbox.tier='small']
   */
  checkEnemyHitboxOnPlayer(hitbox) {
    if (!this._player || !hitbox || this.isDefeated) {
      return { hit: false, damaged: false, perfectDodge: false };
    }
    const px = readX(this._player);
    const pz = readZ(this._player);
    const pr = this._player.radius ?? this._player.colliderRadius ?? LOCOMOTION_CONFIG.colliderRadius;

    const dx = px - hitbox.x;
    const dz = pz - hitbox.z;
    const dist = Math.hypot(dx, dz);
    let overlaps = false;

    if (hitbox.shape === 'circle') {
      overlaps = dist <= (hitbox.radius || 2.0) + pr;
    } else if (hitbox.shape === 'cone') {
      const len = hitbox.length || hitbox.radius || 8.0;
      if (dist <= len + pr) {
        if (dist <= pr + 0.35) {
          overlaps = true;
        } else {
          const fx = Math.sin(hitbox.yaw || 0);
          const fz = Math.cos(hitbox.yaw || 0);
          const dot = (dx * fx + dz * fz) / dist;
          const halfRad = (hitbox.angleRad || Math.PI * 0.45) * 0.5;
          overlaps = dot >= Math.cos(halfRad);
        }
      }
    } else if (hitbox.shape === 'line') {
      const fx = Math.sin(hitbox.yaw || 0);
      const fz = Math.cos(hitbox.yaw || 0);
      const along = dx * fx + dz * fz;
      const maxLen = hitbox.length || 4.0;
      if (along >= -pr && along <= maxLen + pr) {
        const perp = Math.abs(dx * -fz + dz * fx);
        overlaps = perp <= (hitbox.width || 1.1) * 0.5 + pr;
      }
    }

    if (!overlaps) {
      return { hit: false, damaged: false, perfectDodge: false };
    }

    const res = this.applyPlayerDamage(hitbox.damage, {
      attackerId: hitbox.attackerId || 'enemy',
      sourceX: hitbox.x,
      sourceZ: hitbox.z,
      tier: hitbox.tier || 'small',
    });
    return { hit: true, ...res };
  }

  /**
   * Heal the Player and emit `PLAYER_HEALED` & `PLAYER_STATS_CHANGED`.
   * @param {number} amount
   * @returns {number} Actual HP restored
   */
  healPlayer(amount) {
    if (!Number.isFinite(amount) || amount <= 0 || this.isDefeated) return 0;
    const prev = this._hp;
    this._hp = Math.min(this.maxHp, Math.round(this._hp + amount));
    const delta = this._hp - prev;
    if (delta > 0) {
      this._bus?.emit(EVENTS.PLAYER_HEALED, {
        amount: delta,
        hp: this._hp,
        maxHp: this.maxHp,
      });
      this._emitPlayerStats();
    }
    return delta;
  }

  /**
   * Restore player Mana cleanly.
   * @param {number} amount
   */
  restoreMana(amount) {
    if (!Number.isFinite(amount) || amount <= 0) return 0;
    const prev = this._mana;
    this._mana = Math.min(this.maxMana, this._mana + amount);
    if (this._mana !== prev) {
      this._emitPlayerStats();
    }
    return this._mana - prev;
  }

  /**
   * Fully restore player HP & Mana (e.g., Tavern hearth rest or sanctuary respawn).
   */
  restoreFull() {
    const prevHp = this._hp;
    this._hp = this.maxHp;
    this._mana = this.maxMana;
    if (this.fsm.isDead) {
      this.fsm.reset();
    }
    if (this._hp > prevHp) {
      this._bus?.emit(EVENTS.PLAYER_HEALED, {
        amount: this._hp - prevHp,
        hp: this._hp,
        maxHp: this.maxHp,
      });
    }
    this._emitPlayerStats();
  }

  /**
   * Add charge to the player's D20 Critical Spell Strike meter (`0..100`).
   * @param {number} amount
   */
  grantD20Charge(amount) {
    this._addD20Meter(amount);
    this._emitPlayerStats();
  }

  // --------------------------------------------------------------------------
  // Deterministic QA Helpers (Exposed to RuntimeBridge / window.__QA__)
  // --------------------------------------------------------------------------

  /**
   * Deterministically execute the 3-hit melee combo (`LightAttack1 -> LightAttack2 -> LightAttack3`)
   * through the real 3-phase CombatStateMachine.
   * @param {number} [hits=3]
   */
  triggerAttackCombo(hits = 3) {
    return this.fsm.triggerMeleeCombo(hits);
  }

  /**
   * Deterministically cast a Quick Arcane Bolt (default) or Charged Fireball through the real FSM.
   * @param {{ charged?: boolean, charge01?: number, ensureMana?: boolean }} [opts]
   */
  triggerSpellCast({ charged = false, charge01 = 1.0, ensureMana = true } = {}) {
    if (ensureMana) {
      const needed = charged
        ? this._combatConfig.playerActions.spellCharged.manaCost
        : this._combatConfig.playerActions.spellQuick.manaCost;
      if (this._mana < needed) {
        this._mana = needed;
        this._emitPlayerStats();
      }
    }
    return this.fsm.triggerSpell({ charged, charge01 });
  }

  /**
   * Deterministically execute a 440 ms Dodge Roll (`240 ms` i-frames).
   * @param {number} [dirX]
   * @param {number} [dirZ]
   */
  triggerDodge(dirX, dirZ) {
    return this.fsm.triggerDodge(dirX, dirZ);
  }

  /**
   * Deterministically apply a D20 Critical Spell Strike result (accepts number `1..20` or
   * `EVENTS.D20_RESULT` payload), detonating the sky-beam crit nova with exact `DamageMath`
   * multiplier (`1–7: 1.25×`, `8–14: 1.6×`, `15–19: 2.2×`, **Nat 20: `3.5×` + instant Boss shield shatter**)
   * and `110 ms` hitstop!
   *
   * @param {number | { roll: number, total?: number, tierIndex?: number, isNat20?: boolean, isCrit?: boolean }} [rollResult=20]
   * @returns {{ roll: number, tierIndex: number, multiplier: number, isNat20: boolean, hits: Array<any> }}
   */
  applyD20Crit(rollResult = 20) {
    const rawRoll = typeof rollResult === 'number'
      ? rollResult
      : (rollResult && Number.isFinite(rollResult.roll) ? rollResult.roll : 20);
    const roll = Math.max(1, Math.min(20, Math.round(rawRoll)));
    const tier = getD20Tier(roll);

    const normalized = {
      reason: 'boss_crit',
      roll,
      total: (typeof rollResult === 'object' && rollResult && Number.isFinite(rollResult.total))
        ? rollResult.total
        : roll,
      tierIndex: tier.index,
      multiplier: tier.critMultiplier,
      isNat20: roll === 20,
      isCrit: true,
    };

    this._lastD20Roll = roll;
    this._d20Meter = 0;
    this._hitstop.clearBulletTime();

    this._lastD20Hits = [];
    this.fsm.resolveD20Result(normalized);
    this._emitPlayerStats();

    return {
      roll,
      tierIndex: tier.index,
      multiplier: tier.critMultiplier,
      isNat20: roll === 20,
      hits: this._lastD20Hits.slice(),
    };
  }

  /**
   * Read combat telemetry snapshot for `RuntimeBridge` (`window.__QA__`) and `window.__COMBAT_DEBUG__`.
   */
  getTelemetry() {
    return {
      state: this.fsm.state,
      phase: this.fsm.phase,
      elapsedMs: Number(this.fsm.elapsedMs.toFixed(1)),
      comboStep: this.fsm.comboStep,
      hp: this._hp,
      maxHp: this.maxHp,
      mana: Math.round(this._mana),
      maxMana: this.maxMana,
      gold: this._gold,
      shards: this._shards,
      combo: this._combo,
      maxCombo: this._maxCombo,
      d20Meter: Math.round(this._d20Meter),
      d20Charge01: Number(this.d20Charge01.toFixed(3)),
      isInvulnerable: this.isPlayerInvulnerable(),
      isChargingSpell: this.fsm.isChargingSpell,
      charge01: Number(this.fsm.charge01.toFixed(3)),
      activeProjectiles: this.projectiles.activeCount,
      totalProjectilesSpawned: this.projectiles.totalSpawned,
      totalProjectileImpacts: this.projectiles.totalImpacts,
      totalKills: this._totalKills,
      totalDamageDealt: this._totalDamageDealt,
      lastD20Roll: this._lastD20Roll,
      hitstop: this._hitstop.getSnapshot(),
      activeFallbackFlashes: this._fallbackFlashes.length,
    };
  }

  /**
   * Reset all player combat vitals, FSM, buffers, projectiles, hitstop & stats for clean replay.
   */
  reset() {
    this.playerStats.reset();
    this._hp = this.maxHp;
    this._mana = this.maxMana;
    this._gold = 0;
    this._shards = 0;
    this._combo = 0;
    this._maxCombo = 0;
    this._comboTimerSec = 0;
    this._d20Meter = 0;
    this._postHitIFramesSec = 0;
    this._totalKills = 0;
    this._totalDamageDealt = 0;
    this._lastD20Roll = 0;
    this._manaEmitAccum = 0;
    this._intensityAccum = 0;
    this._lastIntensity01 = 0;
    this._lastCooldownHash = '';
    this._gameMode = GAME_MODES.PLAYING;
    this._activeWorld = WORLD_IDS.LIGHT_SANCTUARY;

    this._swingHitIds.clear();
    this._melee3ShockwaveFired = false;
    this._localFreezeSec.clear();
    this._resetFallbackFlashes();

    this.fsm.reset();
    this.projectiles.reset();
    this.projectiles.setArenaRadius(WORLD_LAYOUT.lightRadius);
    this._hitstop.reset(true);
    this._emitPlayerStats();
  }

  dispose() {
    for (let i = 0; i < this._unsubs.length; i++) {
      this._unsubs[i]();
    }
    this._unsubs.length = 0;
    this._resetFallbackFlashes();
    this._localFreezeSec.clear();
    this.projectiles.dispose();
  }

  // --------------------------------------------------------------------------
  // FSM Callback Handlers
  // --------------------------------------------------------------------------

  _onFsmStateEnter(nextState, prevState, meta) {
    const px = readX(this._player);
    const py = readY(this._player);
    const pz = readZ(this._player);

    // Emit canonical combat start / dash events for AnimationController, VFX & Audio
    if (
      nextState === COMBAT_STATES.MELEE_1 ||
      nextState === COMBAT_STATES.MELEE_2 ||
      nextState === COMBAT_STATES.MELEE_3
    ) {
      this._swingHitIds.clear();
      this._melee3ShockwaveFired = false;
      this._bus?.emit(EVENTS.COMBAT_ATTACK_START, {
        attackerId: 'player',
        attackType: nextState,
        comboIndex: meta.comboStep,
        x: px,
        y: py,
        z: pz,
        yaw: meta.yaw,
      });
    } else if (nextState === COMBAT_STATES.DODGE_ROLL) {
      this._bus?.emit(EVENTS.PLAYER_DASH, {
        x: px,
        y: py,
        z: pz,
        dirX: meta.dirX,
        dirZ: meta.dirZ,
        worldId: this._activeWorld,
      });
      this._emitFovPulse('dash');
    } else if (nextState === COMBAT_STATES.IDLE && prevState === COMBAT_STATES.D20_CRIT) {
      this._hitstop.clearBulletTime();
    }

    // Notify AnimationController on player if present
    const pose = this.fsm.getProceduralPose();
    if (nextState !== COMBAT_STATES.IDLE) {
      this._syncPlayerAnimation(pose.clip, pose.clipTimeScale);
    }
  }

  _onFsmPhaseChange(state, phase) {
    if (phase === COMBAT_PHASES.ACTIVE &&
      (state === COMBAT_STATES.MELEE_1 || state === COMBAT_STATES.MELEE_2 || state === COMBAT_STATES.MELEE_3)
    ) {
      this._swingHitIds.clear();
    }
  }

  _onFsmActionFire(state, meta) {
    const px = readX(this._player);
    const py = readY(this._player);
    const pz = readZ(this._player);

    if (
      state === COMBAT_STATES.MELEE_1 ||
      state === COMBAT_STATES.MELEE_2 ||
      state === COMBAT_STATES.MELEE_3
    ) {
      const cfg = meta.actionCfg;
      this._bus?.emit(EVENTS.COMBAT_SWING_ACTIVE, {
        attackerId: 'player',
        attackType: state,
        comboIndex: meta.comboStep,
        x: px,
        y: py + 0.9,
        z: pz,
        yaw: meta.yaw,
        radius: cfg.range,
        arcRad: cfg.arcDeg * DEG2RAD,
      });
      if (state === COMBAT_STATES.MELEE_3) {
        this._emitFovPulse('meleeFinisher');
      } else {
        this._emitFovPulse('meleeLight');
      }
      return;
    }

    if (state === COMBAT_STATES.SPELL_QUICK) {
      const cfg = meta.actionCfg;
      const muzzleX = px + meta.dirX * 0.72;
      const muzzleY = py + 1.05;
      const muzzleZ = pz + meta.dirZ * 0.72;

      this.projectiles.spawn({
        type: PROJECTILE_TYPES.ARCANE_BOLT,
        team: PROJECTILE_TEAMS.PLAYER,
        ownerId: 'player',
        x: muzzleX,
        y: muzzleY,
        z: muzzleZ,
        dirX: meta.dirX,
        dirZ: meta.dirZ,
        speed: cfg.projectileSpeed,
        radius: cfg.projectileRadius,
        damage: cfg.damage,
        poiseDamage: cfg.poiseDamage,
        shieldMult: cfg.shieldMult,
        meterGain: cfg.meterGain,
        maxRange: cfg.maxRange,
        maxLifeSec: cfg.lifetimeSec,
        tier: cfg.tier,
      });

      this._bus?.emit(EVENTS.COMBAT_SPELL_CAST, {
        casterId: 'player',
        spellId: PROJECTILE_TYPES.ARCANE_BOLT,
        x: muzzleX,
        y: muzzleY,
        z: muzzleZ,
        dirX: meta.dirX,
        dirZ: meta.dirZ,
        isCrit: false,
        isCharged: false,
      });
      this._emitFovPulse('spellCast');
      return;
    }

    if (state === COMBAT_STATES.SPELL_CHARGED) {
      const cfg = meta.actionCfg;
      const chargeScale = 0.75 + 0.35 * (meta.charge01 ?? 1.0);
      const muzzleX = px + meta.dirX * 0.85;
      const muzzleY = py + 1.08;
      const muzzleZ = pz + meta.dirZ * 0.85;

      this.projectiles.spawn({
        type: PROJECTILE_TYPES.FIREBALL,
        team: PROJECTILE_TEAMS.PLAYER,
        ownerId: 'player',
        x: muzzleX,
        y: muzzleY,
        z: muzzleZ,
        dirX: meta.dirX,
        dirZ: meta.dirZ,
        speed: cfg.projectileSpeed,
        radius: cfg.projectileRadius,
        aoeRadius: cfg.aoeRadius,
        damage: Math.round(cfg.damage * (0.85 + 0.15 * (meta.charge01 ?? 1.0))),
        splashDamage: cfg.splashDamage,
        poiseDamage: cfg.poiseDamage,
        shieldMult: cfg.shieldMult,
        meterGain: cfg.meterGain,
        maxRange: cfg.maxRange,
        maxLifeSec: cfg.lifetimeSec,
        tier: cfg.tier,
        scale: chargeScale,
      });

      this._bus?.emit(EVENTS.COMBAT_SPELL_CAST, {
        casterId: 'player',
        spellId: PROJECTILE_TYPES.FIREBALL,
        x: muzzleX,
        y: muzzleY,
        z: muzzleZ,
        dirX: meta.dirX,
        dirZ: meta.dirZ,
        isCrit: false,
        isCharged: true,
      });
      this._emitCameraFeedback('medium', -meta.dirX, -meta.dirZ, 'meleeFinisher');
      return;
    }

    if (state === COMBAT_STATES.D20_CRIT && meta.d20Result) {
      this._executeD20CritNova(meta.d20Result);
    }
  }

  _onSpellChargeStart(meta) {
    const px = readX(this._player);
    const py = readY(this._player);
    const pz = readZ(this._player);
    this._bus?.emit(EVENTS.COMBAT_CHARGE_START, {
      casterId: 'player',
      x: px + meta.dirX * 0.55,
      y: py + 1.05,
      z: pz + meta.dirZ * 0.55,
      element: 'fire',
    });
  }

  _onSpellFullCharge(meta) {
    const px = readX(this._player);
    const py = readY(this._player);
    const pz = readZ(this._player);
    this._vfxPayload.type = 'charge_ready_ping';
    this._vfxPayload.x = px + meta.dirX * 0.6;
    this._vfxPayload.y = py + 1.1;
    this._vfxPayload.z = pz + meta.dirZ * 0.6;
    this._vfxPayload.yaw = meta.yaw;
    this._vfxPayload.colorHex = PALETTES.ui.critGold;
    this._vfxPayload.scale = 1.2;
    this._vfxPayload.count = 8;
    this._bus?.emit(EVENTS.VFX_SPAWN, this._vfxPayload);
  }

  _onDodgeAfterimage(idx, meta) {
    const px = readX(this._player);
    const py = readY(this._player);
    const pz = readZ(this._player);
    this._vfxPayload.type = 'dash_afterimage';
    this._vfxPayload.x = px;
    this._vfxPayload.y = py + 0.6;
    this._vfxPayload.z = pz;
    this._vfxPayload.yaw = meta.yaw;
    this._vfxPayload.colorHex = idx === 0 ? '#FFFFFF' : PALETTES.mirror.riftCyan;
    this._vfxPayload.scale = 1.0 - idx * 0.12;
    this._vfxPayload.count = 1;
    this._bus?.emit(EVENTS.VFX_SPAWN, this._vfxPayload);
  }

  _onD20CritRequested() {
    const cfg = this._combatConfig.playerActions.d20CritStrike;
    const d20Ctx = D20_CONFIG.contexts.boss_crit;
    const px = readX(this._player);
    const py = readY(this._player);
    const pz = readZ(this._player);

    // Bullet-time suspense during D20 spin
    this._hitstop.setBulletTime(cfg.bulletTimeScale);

    this._bus?.emit(EVENTS.CAMERA_MODE, {
      mode: 'D20_CRIT',
      subMode: 'combat',
      targetPos: { x: px, y: py + 0.9, z: pz },
    });

    this._bus?.emit(EVENTS.D20_REQUEST, {
      reason: 'boss_crit',
      dc: d20Ctx.dc,
      bonus: d20Ctx.modifier,
      modLabelTr: d20Ctx.modLabelTr,
      titleTr: d20Ctx.titleTr,
    });
  }

  // --------------------------------------------------------------------------
  // Melee Hitbox, Projectile Impact & D20 Crit Nova Resolution
  // --------------------------------------------------------------------------

  _evaluateActiveMeleeHitbox(state) {
    const cfg =
      state === COMBAT_STATES.MELEE_1
        ? this._combatConfig.playerActions.melee1
        : state === COMBAT_STATES.MELEE_2
          ? this._combatConfig.playerActions.melee2
          : this._combatConfig.playerActions.melee3;

    const px = readX(this._player);
    const py = readY(this._player);
    const pz = readZ(this._player);
    const dirX = this.fsm.actionDirX;
    const dirZ = this.fsm.actionDirZ;
    const halfArcCos = Math.cos(cfg.arcDeg * 0.5 * DEG2RAD);
    const isFinisher = state === COMBAT_STATES.MELEE_3;
    const shockwaveR = isFinisher ? (cfg.shockwaveRadius || cfg.range) : 0;

    // Emit Melee 3 heavy ground shockwave VFX once on impact frame
    if (isFinisher && !this._melee3ShockwaveFired && this.fsm.elapsedMs >= cfg.anticipationMs + 25) {
      this._melee3ShockwaveFired = true;
      this._vfxPayload.type = 'shockwave_ring';
      this._vfxPayload.x = px + dirX * 0.7;
      this._vfxPayload.y = 0.06;
      this._vfxPayload.z = pz + dirZ * 0.7;
      this._vfxPayload.yaw = this.fsm.actionYaw;
      this._vfxPayload.colorHex = PALETTES.ui.critGold;
      this._vfxPayload.scale = shockwaveR;
      this._vfxPayload.count = 16;
      this._bus?.emit(EVENTS.VFX_SPAWN, this._vfxPayload);
    }

    const hitOpts = {
      baseDamage: cfg.damage,
      poiseDamage: cfg.poiseDamage,
      shieldMult: cfg.shieldMult,
      meterGain: cfg.meterGain,
      tier: cfg.tier,
      damageKind: DAMAGE_KINDS.MELEE,
      originX: px,
      originZ: pz,
      isCrit: false,
      d20Roll: null,
    };

    // 1. Check active Enemies
    const enemies = this._getEnemies();
    if (enemies) {
      for (let i = 0; i < enemies.length; i++) {
        const enemy = enemies[i];
        if (!enemy || enemy.isDead || enemy.alive === false || enemy.hp <= 0) continue;
        const id = enemy.id ?? `enemy_${i}`;
        if (this._swingHitIds.has(id)) continue;

        const ex = readX(enemy);
        const ez = readZ(enemy);
        const er = enemy.colliderRadius ?? enemy.radius ?? 0.55;
        if (this._testMeleeArcOverlap(px, pz, dirX, dirZ, cfg.range, halfArcCos, shockwaveR, ex, ez, er)) {
          this._swingHitIds.add(id);
          this._resolveHitOnEnemy(enemy, hitOpts, ex, ez);
        }
      }
    }

    // 2. Check Boss (uses Voronoi shieldRadius while shield is active!)
    const boss = this._getBoss();
    if (boss && !boss.isDefeated && boss.alive !== false && (boss.hp === undefined || boss.hp > 0)) {
      const bossId = boss.id ?? COMBAT_CONFIG.boss.id;
      if (!this._swingHitIds.has(bossId)) {
        const bx = readX(boss);
        const bz = readZ(boss);
        const hasShield = Number.isFinite(boss.shieldHp) && boss.shieldHp > 0;
        const br = hasShield
          ? (boss.shieldRadius ?? COMBAT_CONFIG.boss.shieldRadius)
          : (boss.colliderRadius ?? boss.radius ?? COMBAT_CONFIG.boss.colliderRadius);
        if (this._testMeleeArcOverlap(px, pz, dirX, dirZ, cfg.range, halfArcCos, shockwaveR, bx, bz, br)) {
          this._swingHitIds.add(bossId);
          this._resolveHitOnBoss(boss, hitOpts, bx, bz);
        }
      }
    }

    // 3. Check Destructible Crates
    const destructibles = this._getDestructibles();
    if (destructibles) {
      for (let i = 0; i < destructibles.length; i++) {
        const prop = destructibles[i];
        if (!prop || prop.broken || prop.destroyed || prop.hp <= 0) continue;
        const pid = prop.id ?? `prop_${i}`;
        if (this._swingHitIds.has(pid)) continue;

        const cx = readX(prop);
        const cz = readZ(prop);
        const cr = prop.colliderRadius ?? prop.radius ?? 0.58;
        if (this._testMeleeArcOverlap(px, pz, dirX, dirZ, cfg.range, halfArcCos, shockwaveR, cx, cz, cr)) {
          this._swingHitIds.add(pid);
          this._resolveHitOnProp(prop, cfg.damage, px, pz, cx, cz);
        }
      }
    }
  }

  _testMeleeArcOverlap(px, pz, dirX, dirZ, range, halfArcCos, shockwaveR, tx, tz, tr) {
    const dx = tx - px;
    const dz = tz - pz;
    const dist = Math.hypot(dx, dz);

    // 360° ground shockwave on Melee 3 finisher
    if (shockwaveR > 0 && dist <= shockwaveR + tr) {
      return true;
    }

    if (dist > range + tr) return false;
    // Point-blank forgiveness so touching enemies are never whiffed
    if (dist <= tr + 0.55) return true;

    const dot = (dx * dirX + dz * dirZ) / dist;
    return dot >= halfArcCos;
  }

  _onProjectileHitEnemy(proj, enemy, hitX, hitZ) {
    this._resolveHitOnEnemy(
      enemy,
      {
        baseDamage: proj.damage,
        poiseDamage: proj.poiseDamage,
        shieldMult: proj.shieldMult,
        meterGain: proj.meterGain,
        tier: proj.tier,
        damageKind: DAMAGE_KINDS.SPELL,
        originX: hitX - proj.dirX,
        originZ: hitZ - proj.dirZ,
        isCrit: proj.isCrit,
        d20Roll: proj.d20Roll > 0 ? proj.d20Roll : null,
      },
      hitX,
      hitZ
    );
  }

  _onProjectileHitBoss(proj, boss, hitX, hitZ) {
    this._resolveHitOnBoss(
      boss,
      {
        baseDamage: proj.damage,
        poiseDamage: proj.poiseDamage,
        shieldMult: proj.shieldMult,
        meterGain: proj.meterGain,
        tier: proj.tier,
        damageKind: DAMAGE_KINDS.SPELL,
        originX: hitX - proj.dirX,
        originZ: hitZ - proj.dirZ,
        isCrit: proj.isCrit,
        d20Roll: proj.d20Roll > 0 ? proj.d20Roll : null,
      },
      hitX,
      hitZ
    );
  }

  _onProjectileHitProp(proj, prop, hitX, hitZ) {
    this._resolveHitOnProp(prop, proj.damage, hitX - proj.dirX, hitZ - proj.dirZ, hitX, hitZ);
  }

  _onProjectileHitPlayer(proj, hitX, hitZ) {
    const res = this.applyPlayerDamage(proj.damage, {
      attackerId: proj.ownerId || 'enemy',
      sourceX: hitX - proj.dirX,
      sourceZ: hitZ - proj.dirZ,
      tier: proj.tier || 'small',
    });
    if (!res.damaged && (res.perfectDodge || this.isPlayerInvulnerable())) {
      return { ignored: true };
    }
    return { ignored: false };
  }

  _onProjectileAoeDetonate(proj, cx, cz, directTargetId) {
    const aoeR = proj.aoeRadius;
    if (!aoeR || aoeR <= 0) return;

    const splashOpts = {
      baseDamage: proj.splashDamage || Math.round(proj.damage * 0.6),
      poiseDamage: Math.round(proj.poiseDamage * 0.7),
      shieldMult: proj.shieldMult,
      meterGain: Math.round(proj.meterGain * 0.4),
      tier: 'medium',
      damageKind: DAMAGE_KINDS.SPELL,
      originX: cx,
      originZ: cz,
      isCrit: proj.isCrit,
      d20Roll: proj.d20Roll > 0 ? proj.d20Roll : null,
    };

    // Splash enemies
    const enemies = this._getEnemies();
    if (enemies) {
      for (let i = 0; i < enemies.length; i++) {
        const enemy = enemies[i];
        if (!enemy || enemy.isDead || enemy.alive === false || enemy.hp <= 0) continue;
        if (directTargetId && enemy.id === directTargetId) continue;
        const ex = readX(enemy);
        const ez = readZ(enemy);
        const er = enemy.colliderRadius ?? enemy.radius ?? 0.55;
        if (Math.hypot(ex - cx, ez - cz) <= aoeR + er) {
          this._resolveHitOnEnemy(enemy, splashOpts, ex, ez);
        }
      }
    }

    // Splash Boss
    const boss = this._getBoss();
    if (boss && !boss.isDefeated && boss.alive !== false && (boss.hp === undefined || boss.hp > 0)) {
      const bossId = boss.id ?? COMBAT_CONFIG.boss.id;
      if (bossId !== directTargetId) {
        const bx = readX(boss);
        const bz = readZ(boss);
        const br = boss.shieldHp > 0
          ? (boss.shieldRadius ?? COMBAT_CONFIG.boss.shieldRadius)
          : (boss.colliderRadius ?? boss.radius ?? COMBAT_CONFIG.boss.colliderRadius);
        if (Math.hypot(bx - cx, bz - cz) <= aoeR + br) {
          this._resolveHitOnBoss(boss, splashOpts, bx, bz);
        }
      }
    }

    // Splash Destructibles
    const destructibles = this._getDestructibles();
    if (destructibles) {
      for (let i = 0; i < destructibles.length; i++) {
        const prop = destructibles[i];
        if (!prop || prop.broken || prop.destroyed || prop.hp <= 0) continue;
        if (directTargetId && prop.id === directTargetId) continue;
        const px = readX(prop);
        const pz = readZ(prop);
        const pr = prop.colliderRadius ?? prop.radius ?? 0.58;
        if (Math.hypot(px - cx, pz - cz) <= aoeR + pr) {
          this._resolveHitOnProp(prop, splashOpts.baseDamage, cx, cz, px, pz);
        }
      }
    }
  }

  _executeD20CritNova(d20Result) {
    const cfg = this._combatConfig.playerActions.d20CritStrike;
    const roll = Math.max(1, Math.min(20, Math.round(d20Result.roll || 20)));
    const tier = getD20Tier(roll);
    const isNat20 = roll === 20;

    const px = readX(this._player);
    const py = readY(this._player);
    const pz = readZ(this._player);
    const novaR = cfg.novaRadius; // 5.2 m

    this._lastD20Roll = roll;
    this._hitstop.clearBulletTime();

    // Emit start & impact events for CameraDirector, VFXManager, UIHud & CombatSFX
    this._bus?.emit(EVENTS.COMBAT_D20_CRIT_START, {
      rollValue: roll,
      tierIndex: tier.index,
      x: px,
      y: py,
      z: pz,
    });

    this._bus?.emit(EVENTS.COMBAT_D20_CRIT_IMPACT, {
      rollValue: roll,
      multiplier: tier.critMultiplier,
      x: px,
      y: py,
      z: pz,
      radius: novaR,
    });

    // Sky-Beam + Translucent White/Gold Fresnel Explosion Dome + Double Shockwave Ring
    this._vfxPayload.type = 'd20_sky_beam';
    this._vfxPayload.x = px;
    this._vfxPayload.y = 0;
    this._vfxPayload.z = pz;
    this._vfxPayload.yaw = this.fsm.actionYaw;
    this._vfxPayload.colorHex = tier.colorHex;
    this._vfxPayload.scale = novaR;
    this._vfxPayload.count = isNat20 ? 40 : 28;
    this._bus?.emit(EVENTS.VFX_SPAWN, this._vfxPayload);

    this._vfxPayload.type = 'explosion_dome';
    this._vfxPayload.y = 0.2;
    this._vfxPayload.colorHex = PALETTES.ui.critGold;
    this._vfxPayload.scale = novaR;
    this._vfxPayload.count = 32;
    this._bus?.emit(EVENTS.VFX_SPAWN, this._vfxPayload);

    this._vfxPayload.type = 'shockwave_ring';
    this._vfxPayload.y = 0.08;
    this._vfxPayload.scale = novaR;
    this._vfxPayload.count = 2;
    this._bus?.emit(EVENTS.VFX_SPAWN, this._vfxPayload);

    // Signature 110 ms D20 Crit Hitstop + Camera Trauma & FOV punch
    this.triggerHitstop('d20Crit');
    this._emitCameraFeedback('large', 0, 0, 'd20Crit');

    if (isNat20) {
      this._bus?.emit(EVENTS.UI_BANNER, {
        titleTr: UI_TEXT_TR.banners.nat20Title,
        subtitleTr: UI_TEXT_TR.banners.nat20Sub,
        tone: 'gold',
        durationMs: 2200,
      });
    }

    const hitOpts = {
      baseDamage: cfg.baseDamage,
      poiseDamage: cfg.poiseDamage,
      shieldMult: cfg.shieldMult,
      meterGain: 0,
      tier: 'large',
      damageKind: DAMAGE_KINDS.D20,
      originX: px,
      originZ: pz,
      isCrit: true,
      d20Roll: roll,
    };

    const hits = [];

    // 1. Hit all enemies in 5.2 m Nova radius
    const enemies = this._getEnemies();
    if (enemies) {
      for (let i = 0; i < enemies.length; i++) {
        const enemy = enemies[i];
        if (!enemy || enemy.isDead || enemy.alive === false || enemy.hp <= 0) continue;
        const ex = readX(enemy);
        const ez = readZ(enemy);
        const er = enemy.colliderRadius ?? enemy.radius ?? 0.55;
        if (Math.hypot(ex - px, ez - pz) <= novaR + er) {
          const rec = this._resolveHitOnEnemy(enemy, hitOpts, ex, ez);
          if (rec) hits.push(rec);
        }
      }
    }

    // 2. Hit Boss (Sky-Beam strikes Boss anywhere inside arena up to 14 m!)
    const boss = this._getBoss();
    if (boss && !boss.isDefeated && boss.alive !== false && (boss.hp === undefined || boss.hp > 0)) {
      const bx = readX(boss);
      const bz = readZ(boss);
      const br = boss.shieldHp > 0
        ? (boss.shieldRadius ?? COMBAT_CONFIG.boss.shieldRadius)
        : (boss.colliderRadius ?? boss.radius ?? COMBAT_CONFIG.boss.colliderRadius);
      if (Math.hypot(bx - px, bz - pz) <= Math.max(novaR + br, WORLD_LAYOUT.mirrorArenaCombatRadius + 2.0)) {
        // Spawn a targeted sky-beam directly onto Malakor too!
        this._vfxPayload.type = 'd20_sky_beam';
        this._vfxPayload.x = bx;
        this._vfxPayload.y = 0;
        this._vfxPayload.z = bz;
        this._vfxPayload.colorHex = tier.colorHex;
        this._vfxPayload.scale = 3.2;
        this._vfxPayload.count = 24;
        this._bus?.emit(EVENTS.VFX_SPAWN, this._vfxPayload);

        const rec = this._resolveHitOnBoss(boss, hitOpts, bx, bz);
        if (rec) hits.push(rec);
      }
    }

    // 3. Shatter destructible crates in Nova radius
    const destructibles = this._getDestructibles();
    if (destructibles) {
      for (let i = 0; i < destructibles.length; i++) {
        const prop = destructibles[i];
        if (!prop || prop.broken || prop.destroyed || prop.hp <= 0) continue;
        const cx = readX(prop);
        const cz = readZ(prop);
        if (Math.hypot(cx - px, cz - pz) <= novaR + 0.8) {
          this._resolveHitOnProp(prop, cfg.baseDamage * tier.critMultiplier, px, pz, cx, cz);
        }
      }
    }

    this._lastD20Hits = hits;
  }

  // --------------------------------------------------------------------------
  // Single-Source Damage Application (Enemy / Boss Shield+HP / Destructibles)
  // --------------------------------------------------------------------------

  _resolveHitOnEnemy(enemy, opts, hitX, hitZ) {
    const id = enemy.id ?? 'enemy';
    const ex = readX(enemy);
    const ey = readY(enemy);
    const ez = readZ(enemy);
    const isStaggered = Boolean(enemy.isStaggered || enemy.staggered);
    const enemyDef = Number.isFinite(enemy.defense)
      ? enemy.defense
      : (COMBAT_CONFIG.enemies[enemy.archetype]?.defense ?? 3);

    const dmg = calculateDamage(
      {
        baseDamage: opts.baseDamage,
        attackerStats: this.playerStats,
        defense: enemyDef,
        damageKind: opts.damageKind,
        variance: this._combatConfig.rpg.damageVariance,
        rng: this._rng,
        d20Roll: opts.d20Roll,
        isCrit: opts.isCrit,
        isStaggered,
        staggerMult: this._combatConfig.ai.staggerDamageMult,
      },
      this._damageScratch
    );

    const amount = dmg.hpDamage;
    let dx = ex - opts.originX;
    let dz = ez - opts.originZ;
    const dLen = Math.hypot(dx, dz);
    if (dLen > 1e-5) {
      dx /= dLen;
      dz /= dLen;
    } else {
      dx = this.fsm.actionDirX;
      dz = this.fsm.actionDirZ;
    }

    const tier = dmg.isCrit ? 'large' : (opts.tier || 'small');
    const tierCfg = this._combatConfig.hitTiers[tier] || this._combatConfig.hitTiers.small;
    const kbResist = Number.isFinite(enemy.knockbackResistance) ? enemy.knockbackResistance : 0;
    const kbSpeed = tierCfg.knockbackSpeed * (1 - kbResist);

    // Apply exact integer damage to EnemyManager or enemy target
    const hitInfo = {
      enemy,
      id,
      damage: amount,
      poiseDamage: opts.poiseDamage || 0,
      isCrit: dmg.isCrit,
      d20Roll: dmg.d20Roll,
      tier,
      dirX: dx,
      dirZ: dz,
      knockbackSpeed: kbSpeed,
      knockbackDrag: tierCfg.knockbackDrag,
      hitX: hitX ?? ex,
      hitZ: hitZ ?? ez,
    };

    const prevHp = Number.isFinite(enemy.hp) ? enemy.hp : 0;
    this._dispatchEnemyDamage(enemy, hitInfo);

    // Increment combo, D20 meter & damage totals
    this._onPlayerLandedHit(opts.meterGain || 0, amount);
    if (prevHp > 0 && (enemy.hp <= 0 || enemy.isDead)) {
      this._totalKills += 1;
    }

    // Hitstop, local freeze, directional knockback, solid-white hit-flash, camera shake
    this.triggerHitstop(tier);
    this._localFreezeSec.set(id, tierCfg.hitstopSec);
    this._applyKnockbackToTarget(enemy, dx, dz, kbSpeed, tierCfg.knockbackDrag);

    this._emitCombatHit({
      attackerId: 'player',
      targetId: id,
      damage: amount,
      shieldDamage: 0,
      hitShield: false,
      isCrit: dmg.isCrit,
      d20Roll: dmg.d20Roll,
      tier,
      damageType: opts.damageKind,
      x: hitX ?? ex,
      y: ey + (enemy.targetHeight ?? enemy.height ?? 1.2) * 0.65,
      z: hitZ ?? ez,
      dirX: dx,
      dirZ: dz,
      knockback: kbSpeed,
    });

    this._triggerTargetHitFlash(enemy, id, tier, dmg.isCrit);
    this._emitCameraFeedback(tier, dx, dz);

    return { targetId: id, targetType: 'enemy', damage: amount, isCrit: dmg.isCrit };
  }

  _resolveHitOnBoss(boss, opts, hitX, hitZ) {
    if (boss.isInvulnerable) {
      return null;
    }

    const id = boss.id ?? COMBAT_CONFIG.boss.id;
    const bx = readX(boss);
    const by = readY(boss);
    const bz = readZ(boss);
    const prevShieldHp = Number.isFinite(boss.shieldHp) ? Math.max(0, boss.shieldHp) : 0;
    const maxShieldHp = Number.isFinite(boss.maxShieldHp) ? boss.maxShieldHp : COMBAT_CONFIG.boss.p1ShieldMax;
    const isStaggered = Boolean(boss.isStaggered || boss.staggered);
    const bossDef = Number.isFinite(boss.defense) ? boss.defense : COMBAT_CONFIG.boss.defense;

    const dmg = calculateShieldedBossDamage(
      {
        baseDamage: opts.baseDamage,
        shieldHp: prevShieldHp,
        shieldMult: opts.shieldMult ?? 1.0,
        shieldDamageReduction: COMBAT_CONFIG.boss.p1ShieldDamageReduction,
        isStaggered,
        staggerMult: COMBAT_CONFIG.boss.staggerDamageMult,
        attackerStats: this.playerStats,
        defense: bossDef,
        damageKind: opts.damageKind,
        variance: this._combatConfig.rpg.damageVariance,
        rng: this._rng,
        d20Roll: opts.d20Roll,
        isCrit: opts.isCrit,
      },
      this._damageScratch
    );

    let dx = bx - opts.originX;
    let dz = bz - opts.originZ;
    const dLen = Math.hypot(dx, dz);
    if (dLen > 1e-5) {
      dx /= dLen;
      dz /= dLen;
    } else {
      dx = this.fsm.actionDirX;
      dz = this.fsm.actionDirZ;
    }

    const tier = (dmg.isCrit || dmg.shieldShattered) ? 'large' : (opts.tier || 'small');
    const tierCfg = this._combatConfig.hitTiers[tier] || this._combatConfig.hitTiers.small;
    const kbResist = isStaggered
      ? COMBAT_CONFIG.boss.knockbackResistanceStagger
      : (Number.isFinite(boss.knockbackResistance) ? boss.knockbackResistance : COMBAT_CONFIG.boss.knockbackResistanceP1);
    const kbSpeed = tierCfg.knockbackSpeed * (1 - kbResist);

    // Detect Voronoi barrier crack thresholds (66% -> stage 1, 33% -> stage 2)
    const nextShieldHp = Math.max(0, prevShieldHp - dmg.shieldDamage);
    const prevRatio = maxShieldHp > 0 ? prevShieldHp / maxShieldHp : 0;
    const nextRatio = maxShieldHp > 0 ? nextShieldHp / maxShieldHp : 0;
    const [t1, t2] = COMBAT_CONFIG.boss.shieldCrackThresholds;
    let crackStage = 0;
    if (dmg.hitShield && !dmg.shieldShattered) {
      if (prevRatio > t2 && nextRatio <= t2) crackStage = 2;
      else if (prevRatio > t1 && nextRatio <= t1) crackStage = 1;
    }

    const hitInfo = {
      boss,
      id,
      damage: dmg.damage,
      hpDamage: dmg.hpDamage,
      shieldDamage: dmg.shieldDamage,
      hitShield: dmg.hitShield,
      shieldShattered: dmg.shieldShattered,
      crackStage,
      poiseDamage: dmg.hitShield ? 0 : (opts.poiseDamage || 0),
      isCrit: dmg.isCrit,
      isNat20: dmg.isNat20,
      d20Roll: dmg.d20Roll,
      tier,
      dirX: dx,
      dirZ: dz,
      knockbackSpeed: kbSpeed,
      knockbackDrag: tierCfg.knockbackDrag,
      hitX: hitX ?? bx,
      hitZ: hitZ ?? bz,
    };

    const handledByController = this._dispatchBossDamage(boss, hitInfo);

    // If plain target / mock boss without its own controller event emission, emit shield events cleanly
    if (!handledByController && dmg.hitShield) {
      const cracked01 = maxShieldHp > 0 ? 1 - nextShieldHp / maxShieldHp : 1;
      this._bus?.emit(EVENTS.BOSS_SHIELD_CHANGED, {
        id,
        shieldHp: nextShieldHp,
        maxShieldHp,
        cracked01,
        x: bx,
        y: by + 1.3,
        z: bz,
      });
      if (crackStage > 0) {
        this._bus?.emit(EVENTS.BOSS_SHIELD_CRACK, {
          id,
          stage: crackStage,
          shieldHp: nextShieldHp,
          maxShieldHp,
          cracked01,
          x: bx,
          y: by + 1.3,
          z: bz,
        });
      }
      if (dmg.shieldShattered) {
        this._bus?.emit(EVENTS.BOSS_SHIELD_SHATTERED, {
          id,
          x: bx,
          y: by + 1.3,
          z: bz,
          staggerDurationSec: COMBAT_CONFIG.boss.staggerDurationMs * 0.001,
        });
      }
    }

    this._onPlayerLandedHit(opts.meterGain || 0, dmg.hpDamage + dmg.shieldDamage);

    // Exact monotonic Hitstop tiers: 95 ms shield shatter, 110 ms D20 crit, 65 ms heavy/crack, 35 ms light
    if (dmg.isCrit && opts.damageKind === DAMAGE_KINDS.D20) {
      this.triggerHitstop('d20Crit');
    } else if (dmg.shieldShattered) {
      this.triggerHitstop('shieldShatter');
      this._emitCameraFeedback('large', dx, dz, 'shieldShatter');
    } else if (crackStage > 0) {
      this.triggerHitstop('heavy');
      this._emitCameraFeedback('medium', dx, dz, 'shieldCrack');
    } else {
      this.triggerHitstop(tier);
      this._emitCameraFeedback(tier, dx, dz);
    }

    const freezeDur = dmg.shieldShattered
      ? this._combatConfig.hitstopSec.shieldShatter
      : tierCfg.hitstopSec;
    this._localFreezeSec.set(id, freezeDur);
    this._applyKnockbackToTarget(boss, dx, dz, kbSpeed, tierCfg.knockbackDrag);

    // Emit unified COMBAT_HIT with exact rounded integer matching actual HP/shield delta 100%
    this._emitCombatHit({
      attackerId: 'player',
      targetId: id,
      damage: dmg.damage,
      shieldDamage: dmg.shieldDamage,
      hitShield: dmg.hitShield,
      isCrit: dmg.isCrit,
      d20Roll: dmg.d20Roll,
      tier,
      damageType: opts.damageKind,
      x: hitX ?? bx,
      y: by + (boss.targetHeight ?? COMBAT_CONFIG.boss.targetHeight) * 0.55,
      z: hitZ ?? bz,
      dirX: dx,
      dirZ: dz,
      knockback: kbSpeed,
    });

    this._triggerTargetHitFlash(boss, id, tier, dmg.isCrit);

    return {
      targetId: id,
      targetType: 'boss',
      damage: dmg.damage,
      hpDamage: dmg.hpDamage,
      shieldDamage: dmg.shieldDamage,
      hitShield: dmg.hitShield,
      shieldShattered: dmg.shieldShattered,
      isCrit: dmg.isCrit,
    };
  }

  _resolveHitOnProp(prop, rawDamage, originX, originZ, hitX, hitZ) {
    const id = prop.id ?? 'destructible';
    const px = readX(prop);
    const py = readY(prop);
    const pz = readZ(prop);

    let dx = px - originX;
    let dz = pz - originZ;
    const len = Math.hypot(dx, dz);
    if (len > 1e-5) {
      dx /= len;
      dz /= len;
    } else {
      dx = this.fsm.actionDirX;
      dz = this.fsm.actionDirZ;
    }

    const dmgInt = Math.max(1, Math.round(rawDamage));

    // Dispatch to InteractiveProps / adapter / fallback direct HP update
    if (typeof this._adapters.damageProp === 'function') {
      this._adapters.damageProp(prop, dmgInt, dx, dz);
    } else if (typeof this._interactiveProps?.damageCrate === 'function') {
      this._interactiveProps.damageCrate(id, dmgInt, dx, dz);
    } else if (typeof this._interactiveProps?.damageProp === 'function') {
      this._interactiveProps.damageProp(id, dmgInt, dx, dz);
    } else if (typeof prop.takeDamage === 'function') {
      prop.takeDamage(dmgInt, dx, dz);
    } else if (Number.isFinite(prop.hp)) {
      prop.hp = Math.max(0, prop.hp - dmgInt);
      if (prop.hp <= 0) {
        prop.broken = true;
        this._bus?.emit(EVENTS.PROP_BROKEN, {
          id,
          x: px,
          y: py,
          z: pz,
          lootType: prop.lootType || 'gold',
        });
      }
    }

    this._bus?.emit(EVENTS.PROP_HIT, {
      id,
      damage: dmgInt,
      x: hitX ?? px,
      y: py + 0.5,
      z: hitZ ?? pz,
      dirX: dx,
      dirZ: dz,
    });

    this.triggerHitstop('light');
    this._triggerTargetHitFlash(prop, id, 'small', false);
    this._shakePayload.trauma = 0.14;
    this._shakePayload.tier = 'small';
    this._shakePayload.dirX = dx;
    this._shakePayload.dirY = 0;
    this._shakePayload.dirZ = dz;
    this._shakePayload.kickStrength = 0.12;
    this._bus?.emit(EVENTS.CAMERA_SHAKE, this._shakePayload);
  }

  // --------------------------------------------------------------------------
  // Soft Auto-Aim & Melee Target Magnetism (03-combat-boss-animation.md §2.3)
  // --------------------------------------------------------------------------

  _resolveActionHeading(kind) {
    const px = readX(this._player);
    const pz = readZ(this._player);
    const move = this._input ? this._input.getMoveVector(this._moveScratch) : this._moveScratch;
    const fallbackYaw = readYaw(this._player);
    const hasMove = move.magnitude > 0.15;

    let baseDirX = hasMove ? move.x : Math.sin(fallbackYaw);
    let baseDirZ = hasMove ? move.z : Math.cos(fallbackYaw);
    const bLen = Math.hypot(baseDirX, baseDirZ);
    if (bLen > 1e-5) {
      baseDirX /= bLen;
      baseDirZ /= bLen;
    }

    if (kind === 'dodge') {
      const yaw = Math.atan2(baseDirX, baseDirZ);
      this._aimState.yaw = yaw;
      this._aimState.dirX = baseDirX;
      this._aimState.dirZ = baseDirZ;
      this._aimState.maxLungeDist = Infinity;
      return this._aimState;
    }

    const aimCfg = this._combatConfig.aimAssist;
    const isMelee = kind === 'melee';
    const playerRadius = this._player?.radius ?? LOCOMOTION_CONFIG.colliderRadius;

    // Desktop mouse aim override for spells when pointerWorldPos is provided
    if (!isMelee && this._pointerWorldPos && this._input?.device !== 'touch') {
      const mx = this._pointerWorldPos.x - px;
      const mz = this._pointerWorldPos.z - pz;
      const mLen = Math.hypot(mx, mz);
      if (mLen > 0.25) {
        baseDirX = mx / mLen;
        baseDirZ = mz / mLen;
      }
    }

    const maxRange = isMelee ? aimCfg.meleeMagnetRange : aimCfg.spellAutoAimRange;
    const coneDeg = isMelee
      ? aimCfg.meleeMagnetConeDeg
      : (hasMove ? aimCfg.spellAutoAimConeDeg : aimCfg.spellIdleAutoAimConeDeg);
    const minDot = Math.cos(coneDeg * DEG2RAD);

    let bestTarget = null;
    let bestScore = -Infinity;
    let bestDx = baseDirX;
    let bestDz = baseDirZ;
    let bestDist = Infinity;
    let bestTargetRadius = 0.55;

    const considerCandidate = (cand, isBossCand) => {
      if (!cand || cand.isDead || cand.isDefeated || cand.alive === false) return;
      if (Number.isFinite(cand.hp) && cand.hp <= 0) return;

      const tx = readX(cand);
      const tz = readZ(cand);
      const dx = tx - px;
      const dz = tz - pz;
      const dist = Math.hypot(dx, dz);
      if (dist > maxRange || dist < 1e-4) return;

      const nx = dx / dist;
      const nz = dz / dist;
      const dot = nx * baseDirX + nz * baseDirZ;
      if (dot < minDot) return;

      const score = (1 - dist / maxRange) * 0.65 + ((dot + 1) * 0.5) * 0.35 + (isBossCand ? 0.08 : 0);
      if (score > bestScore) {
        bestScore = score;
        bestTarget = cand;
        bestDx = nx;
        bestDz = nz;
        bestDist = dist;
        bestTargetRadius = isBossCand
          ? (cand.shieldHp > 0 ? (cand.shieldRadius ?? COMBAT_CONFIG.boss.shieldRadius) : (cand.colliderRadius ?? COMBAT_CONFIG.boss.colliderRadius))
          : (cand.colliderRadius ?? cand.radius ?? 0.55);
      }
    };

    const enemies = this._getEnemies();
    if (enemies) {
      for (let i = 0; i < enemies.length; i++) {
        considerCandidate(enemies[i], false);
      }
    }
    const boss = this._getBoss();
    if (boss) {
      considerCandidate(boss, true);
    }

    const finalDirX = bestTarget ? bestDx : baseDirX;
    const finalDirZ = bestTarget ? bestDz : baseDirZ;
    const finalYaw = Math.atan2(finalDirX, finalDirZ);

    // Clamp melee lunge so player stops cleanly at `actorRadius + target.radius + 0.15 m` (zero mesh clipping!)
    const maxLungeDist = bestTarget && isMelee
      ? Math.max(0, bestDist - (playerRadius + bestTargetRadius + 0.15))
      : Infinity;

    this._aimState.x = px;
    this._aimState.z = pz;
    this._aimState.yaw = finalYaw;
    this._aimState.dirX = finalDirX;
    this._aimState.dirZ = finalDirZ;
    this._aimState.lockedTargetId = bestTarget ? (bestTarget.id ?? 'target') : null;
    this._aimState.lockedPos = bestTarget
      ? { x: readX(bestTarget), y: readY(bestTarget), z: readZ(bestTarget) }
      : null;
    this._aimState.maxLungeDist = maxLungeDist;

    // Snap player aim yaw cleanly when starting an action
    if (this._player) {
      if (typeof this._player.setAimYaw === 'function') {
        this._player.setAimYaw(finalYaw);
      } else if ('aimYaw' in this._player) {
        this._player.aimYaw = finalYaw;
      }
    }

    return this._aimState;
  }

  // --------------------------------------------------------------------------
  // Integration Dispatch Helpers & Fallback Hit-Flash
  // --------------------------------------------------------------------------

  _dispatchEnemyDamage(enemy, hitInfo) {
    if (typeof this._adapters.damageEnemy === 'function') {
      this._adapters.damageEnemy(enemy, hitInfo);
      return true;
    }
    if (typeof this._enemyManager?.applyCombatHit === 'function') {
      this._enemyManager.applyCombatHit(hitInfo.id, hitInfo);
      return true;
    }
    if (typeof this._enemyManager?.damageEnemy === 'function') {
      this._enemyManager.damageEnemy(hitInfo.id, hitInfo.damage, hitInfo);
      return true;
    }
    if (typeof enemy.takeDamage === 'function') {
      enemy.takeDamage(hitInfo.damage, hitInfo);
      return true;
    }

    // Fallback for plain mock objects / headless unit tests
    if (Number.isFinite(enemy.hp)) {
      enemy.hp = Math.max(0, enemy.hp - hitInfo.damage);
      this._bus?.emit(EVENTS.ENEMY_HP_CHANGED, {
        id: hitInfo.id,
        hp: enemy.hp,
        maxHp: enemy.maxHp ?? enemy.hp,
        x: readX(enemy),
        y: readY(enemy),
        z: readZ(enemy),
        isStaggered: Boolean(enemy.isStaggered),
      });
      if (enemy.hp <= 0) {
        enemy.isDead = true;
        enemy.alive = false;
        this._bus?.emit(EVENTS.ENEMY_DIED, {
          id: hitInfo.id,
          archetype: enemy.archetype || 'shadow_goblin',
          x: readX(enemy),
          y: readY(enemy),
          z: readZ(enemy),
        });
      }
    }
    return false;
  }

  _dispatchBossDamage(boss, hitInfo) {
    if (typeof this._adapters.damageBoss === 'function') {
      return Boolean(this._adapters.damageBoss(boss, hitInfo));
    }
    if (typeof this._bossController?.applyCombatHit === 'function') {
      this._bossController.applyCombatHit(hitInfo);
      return true;
    }
    if (typeof this._bossController?.takeDamage === 'function') {
      this._bossController.takeDamage(hitInfo.hpDamage, hitInfo);
      return true;
    }
    if (typeof boss.takeDamage === 'function') {
      boss.takeDamage(hitInfo.hpDamage, hitInfo);
      return true;
    }

    // Fallback for plain mock Boss / headless unit tests
    if (hitInfo.hitShield && Number.isFinite(boss.shieldHp)) {
      boss.shieldHp = Math.max(0, boss.shieldHp - hitInfo.shieldDamage);
      if (hitInfo.shieldShattered) {
        boss.isStaggered = true;
      }
    }
    if (Number.isFinite(boss.hp)) {
      boss.hp = Math.max(0, boss.hp - hitInfo.hpDamage);
      if (boss.hp <= 0) {
        boss.isDefeated = true;
        boss.alive = false;
      }
    }
    return false;
  }

  _applyKnockbackToTarget(target, dirX, dirZ, speed, drag = 12) {
    if (!target || speed <= 0.05) return;
    if (typeof this._adapters.applyKnockback === 'function') {
      this._adapters.applyKnockback(target, dirX * speed, dirZ * speed, drag);
      return;
    }
    if (typeof target.applyKnockback === 'function') {
      target.applyKnockback(dirX * speed, dirZ * speed, drag);
      return;
    }
    if (typeof target.applyImpulse === 'function') {
      target.applyImpulse(dirX * speed, dirZ * speed);
      return;
    }
    if (target.knockbackVel) {
      target.knockbackVel.x = dirX * speed;
      target.knockbackVel.z = dirZ * speed;
    } else if (target.velocity && typeof target.velocity.x === 'number') {
      target.velocity.x += dirX * speed;
      target.velocity.z += dirZ * speed;
    }
  }

  _applyPoseToPlayer(pose, fixedDt) {
    if (!this._player) return;

    if (typeof this._player.applyCombatPose === 'function') {
      this._player.applyCombatPose(pose, fixedDt);
      return;
    }

    if (pose.isVelocityOverride) {
      if (typeof this._player.setCombatVelocity === 'function') {
        this._player.setCombatVelocity(pose.velocityX, pose.velocityZ, pose.bypassesEnemyBodies);
      } else if (this._player.position && typeof this._player.position.x === 'number') {
        this._player.position.x += pose.velocityX * fixedDt;
        this._player.position.z += pose.velocityZ * fixedDt;
        if (this._collisionSystem) {
          this._collisionSystem.resolveCircle(
            this._player.position,
            this._player.radius ?? LOCOMOTION_CONFIG.colliderRadius
          );
        }
      }
    }
  }

  _syncPlayerAnimation(clip, timeScale = 1.0) {
    const anim = this._player?.animationController || this._player?.animController;
    if (anim) {
      if (typeof anim.playAction === 'function') {
        anim.playAction(clip, { timeScale });
      } else if (typeof anim.setState === 'function') {
        anim.setState(clip, { timeScale });
      }
    }
  }

  _triggerTargetHitFlash(target, entityId, tier, isCrit) {
    if (!target) return;

    // If MaterialEnhancer already auto-handled this entity via EVENTS.COMBAT_HIT, skip duplicate call
    // (avoiding self-triggering WCAG 3 Hz cooldown on the same frame!)
    if (this._materialEnhancer) {
      const alreadyRegistered = Boolean(
        entityId &&
        this._materialEnhancer._entityRegistry &&
        this._materialEnhancer._entityRegistry.has(entityId)
      );
      if (alreadyRegistered) {
        return;
      }
      const root = target.root || target.mesh || target.group || target;
      if (typeof this._materialEnhancer.triggerHitFlash === 'function') {
        const fired = this._materialEnhancer.triggerHitFlash(root, { entityId, isCrit, tier });
        if (fired) return;
      }
    }

    // Fallback direct uniform hit-flash driver (works with MaterialEnhancer or standalone uniforms)
    const handles = collectMeshFlashUniforms(target);
    if (!handles || handles.length === 0) return;

    const tierCfg = this._combatConfig.hitTiers[tier] || this._combatConfig.hitTiers.small;
    const holdSec = (tierCfg.flashHoldMs || 80) * 0.001;
    const decaySec = (tierCfg.flashDecayMs || 50) * 0.001;

    let peakStrength = this._reduceFlash ? 0.35 : 1.0;
    let peakHex = this._reduceFlash
      ? this._combatConfig.hitFlash.reducedColor
      : (isCrit ? this._combatConfig.hitFlash.critColor : this._combatConfig.hitFlash.peakColor);

    if (entityId && !this._reduceFlash) {
      const lastPeak = this._fallbackFlashCooldowns.get(entityId);
      if (lastPeak !== undefined && this._realClockSec - lastPeak < this._wcagCooldownSec) {
        peakStrength = 0.42;
        peakHex = this._combatConfig.hitFlash.recoilColor;
      } else {
        this._fallbackFlashCooldowns.set(entityId, this._realClockSec);
      }
    }

    for (let i = 0; i < handles.length; i++) {
      handles[i].uHitFlash.value = peakStrength;
      if (handles[i].uHitFlashColor?.value?.set) {
        handles[i].uHitFlashColor.value.set(peakHex);
      }
    }

    for (let i = 0; i < this._fallbackFlashes.length; i++) {
      const entry = this._fallbackFlashes[i];
      if (entry.handles === handles || (entityId && entry.id === entityId)) {
        entry.handles = handles;
        entry.elapsed = 0;
        entry.holdSec = holdSec;
        entry.decaySec = decaySec;
        entry.peakStrength = peakStrength;
        entry.peakHex = peakHex;
        return;
      }
    }

    this._fallbackFlashes.push({
      id: entityId || '',
      handles,
      elapsed: 0,
      holdSec,
      decaySec,
      peakStrength,
      peakHex,
      recoilHex: this._combatConfig.hitFlash.recoilColor,
    });
  }

  _updateFallbackFlashes(realDt) {
    for (let i = this._fallbackFlashes.length - 1; i >= 0; i--) {
      const f = this._fallbackFlashes[i];
      f.elapsed += realDt;
      if (f.elapsed <= f.holdSec) {
        for (let j = 0; j < f.handles.length; j++) {
          f.handles[j].uHitFlash.value = f.peakStrength;
          if (f.handles[j].uHitFlashColor?.value?.set) {
            f.handles[j].uHitFlashColor.value.set(f.peakHex);
          }
        }
      } else {
        const u = Math.min(1, (f.elapsed - f.holdSec) / Math.max(0.001, f.decaySec));
        const ease = (1 - u) * (1 - u);
        _tmpRecoilColor.set(f.recoilHex);
        _tmpFlashColor.set(f.peakHex).lerp(_tmpRecoilColor, Math.min(1, u * 1.4));
        const val = f.peakStrength * ease;
        for (let j = 0; j < f.handles.length; j++) {
          f.handles[j].uHitFlash.value = val;
          if (f.handles[j].uHitFlashColor?.value?.copy) {
            f.handles[j].uHitFlashColor.value.copy(_tmpFlashColor);
          }
        }
        if (u >= 1) {
          for (let j = 0; j < f.handles.length; j++) {
            f.handles[j].uHitFlash.value = 0;
            if (f.handles[j].uHitFlashColor?.value?.set) {
              f.handles[j].uHitFlashColor.value.set(PALETTES.mirror.hitFlashWhite);
            }
          }
          const last = this._fallbackFlashes.length - 1;
          if (i !== last) this._fallbackFlashes[i] = this._fallbackFlashes[last];
          this._fallbackFlashes.pop();
        }
      }
    }
  }

  _resetFallbackFlashes() {
    for (let i = 0; i < this._fallbackFlashes.length; i++) {
      const handles = this._fallbackFlashes[i].handles;
      for (let j = 0; j < handles.length; j++) {
        handles[j].uHitFlash.value = 0;
      }
    }
    this._fallbackFlashes.length = 0;
    this._fallbackFlashCooldowns.clear();
  }

  // --------------------------------------------------------------------------
  // Resource, Stats, Defeat & EventBus Helpers
  // --------------------------------------------------------------------------

  _consumeMana(cost) {
    if (!Number.isFinite(cost) || cost <= 0) return;
    this._mana = Math.max(0, this._mana - cost);
    this._emitPlayerStats();
  }

  _addD20Meter(amount) {
    if (!Number.isFinite(amount) || amount <= 0) return;
    const maxMeter = this._combatConfig.rpg.d20MeterMax;
    const wasReady = this._d20Meter >= maxMeter;
    this._d20Meter = Math.min(maxMeter, this._d20Meter + amount);
    if (!wasReady && this._d20Meter >= maxMeter) {
      this._bus?.emit(EVENTS.UI_TOAST, {
        messageTr: `D20 Kritik Büyü ${UI_TEXT_TR.combat.d20Ready}`,
        icon: '🎲',
        durationMs: 1800,
      });
    }
  }

  _onPlayerLandedHit(meterGain, damageDealt) {
    this._combo += 1;
    if (this._combo > this._maxCombo) {
      this._maxCombo = this._combo;
    }
    this._comboTimerSec = this._combatConfig.rpg.comboTimeoutSec;
    this._totalDamageDealt += Math.max(0, Math.round(damageDealt || 0));
    this._addD20Meter(meterGain);

    this._bus?.emit(EVENTS.COMBAT_COMBO_CHANGED, {
      count: this._combo,
      timer01: 1.0,
    });
    this._emitPlayerStats();
  }

  _handlePlayerDefeat(x, y, z) {
    this.fsm.triggerDeath();
    this.projectiles.clearAll();
    this._hitstop.reset(false);
    this._gameMode = GAME_MODES.DEFEAT;

    this._bus?.emit(EVENTS.PLAYER_DIED, { x, y, z });
    this._bus?.emit(EVENTS.GAME_MODE_CHANGED, {
      prev: GAME_MODES.PLAYING,
      next: GAME_MODES.DEFEAT,
    });
    this._bus?.emit(EVENTS.UI_DEFEAT_OPEN, {
      reasonTr: UI_TEXT_TR.defeat.subtitle,
    });
  }

  _emitCombatHit(fields) {
    if (!this._bus) return;
    Object.assign(this._hitPayload, fields);
    this._bus.emit(EVENTS.COMBAT_HIT, this._hitPayload);
  }

  _emitCameraFeedback(tier, dirX, dirZ, fovPulseKey = null) {
    if (!this._bus) return;
    const tierCfg = this._combatConfig.hitTiers[tier] || this._combatConfig.hitTiers.small;
    this._shakePayload.trauma = tierCfg.trauma;
    this._shakePayload.tier = tier;
    this._shakePayload.dirX = dirX || 0;
    this._shakePayload.dirY = 0;
    this._shakePayload.dirZ = dirZ || 0;
    this._shakePayload.kickStrength = tier === 'large' ? 0.32 : tier === 'medium' ? 0.22 : 0.1;
    this._bus.emit(EVENTS.CAMERA_SHAKE, this._shakePayload);

    if (fovPulseKey) {
      this._emitFovPulse(fovPulseKey);
    }
  }

  _emitFovPulse(key) {
    if (!this._bus) return;
    // Mirror exact preset durations from CAMERA_CONFIG.fovPulses
    const presets = {
      dash: { deltaFov: 4.2, attackSec: 0.06, durationSec: 0.24 },
      meleeLight: { deltaFov: 1.5, attackSec: 0.04, durationSec: 0.14 },
      meleeFinisher: { deltaFov: 3.8, attackSec: 0.05, durationSec: 0.22 },
      spellCast: { deltaFov: 2.4, attackSec: 0.05, durationSec: 0.18 },
      shieldCrack: { deltaFov: 2.8, attackSec: 0.04, durationSec: 0.18 },
      shieldShatter: { deltaFov: 6.0, attackSec: 0.05, durationSec: 0.34 },
      d20Crit: { deltaFov: 6.5, attackSec: 0.05, durationSec: 0.36 },
      playerHurt: { deltaFov: -3.0, attackSec: 0.04, durationSec: 0.2 },
    };
    const p = presets[key];
    if (!p) return;
    this._fovPayload.deltaFov = p.deltaFov;
    this._fovPayload.durationSec = p.durationSec;
    this._fovPayload.attackSec = p.attackSec;
    this._bus.emit(EVENTS.CAMERA_FOV_PUNCH, this._fovPayload);
  }

  _emitPlayerStats() {
    if (!this._bus) return;
    this._statsPayload.hp = Math.round(this._hp);
    this._statsPayload.maxHp = this.maxHp;
    this._statsPayload.mana = Math.round(this._mana);
    this._statsPayload.maxMana = this.maxMana;
    this._statsPayload.gold = this._gold;
    this._statsPayload.shards = this._shards;
    this._statsPayload.combo = this._combo;
    this._statsPayload.d20Charge01 = this.d20Charge01;
    this._bus.emit(EVENTS.PLAYER_STATS_CHANGED, this._statsPayload);
  }

  _emitCooldownsIfChanged() {
    if (!this._bus) return;
    const cd = this.fsm.getCooldowns();
    const s = Math.round(cd.spell01 * 20);
    const d = Math.round(cd.dash01 * 20);
    const hash = `${s}|${d}|${cd.comboStep}`;
    if (hash === this._lastCooldownHash) return;
    this._lastCooldownHash = hash;
    this._cooldownPayload.spell01 = cd.spell01;
    this._cooldownPayload.dash01 = cd.dash01;
    this._cooldownPayload.mirror01 = 0;
    this._cooldownPayload.comboStep = cd.comboStep;
    this._bus.emit(EVENTS.PLAYER_COOLDOWNS_CHANGED, this._cooldownPayload);
  }

  _updateAimTelemetry() {
    if (!this._bus || !this._player) return;
    const charging = this.fsm.isChargingSpell;
    if (!charging && this._aimState.charging === false) return;

    this._aimState.x = readX(this._player);
    this._aimState.z = readZ(this._player);
    this._aimState.charging = charging;
    this._aimState.charge01 = this.fsm.charge01;

    this._bus.emit(EVENTS.COMBAT_AIM_UPDATE, {
      x: this._aimState.x,
      z: this._aimState.z,
      yaw: this._aimState.yaw,
      charging: this._aimState.charging,
      charge01: this._aimState.charge01,
      lockedTargetId: this._aimState.lockedTargetId,
      lockedPos: this._aimState.lockedPos,
    });
  }

  _emitCombatIntensity() {
    if (!this._bus) return;
    const enemies = this._getEnemies();
    const boss = this._getBoss();
    let near = 0;
    if (enemies) {
      for (let i = 0; i < enemies.length; i++) {
        const e = enemies[i];
        if (e && !e.isDead && e.alive !== false && (e.hp === undefined || e.hp > 0)) {
          near += 1;
        }
      }
    }
    const bossActive = Boolean(
      boss &&
      !boss.isDefeated &&
      boss.alive !== false &&
      (boss.hp === undefined || boss.hp > 0) &&
      this._activeWorld === WORLD_IDS.SHADOW_MIRROR
    );
    const value01 = bossActive
      ? 1.0
      : Math.min(1.0, near * 0.34);

    if (Math.abs(value01 - this._lastIntensity01) >= 0.05) {
      this._lastIntensity01 = value01;
      this._bus.emit(EVENTS.COMBAT_INTENSITY_CHANGED, {
        value01,
        enemiesNear: near,
        bossActive,
      });
    }
  }

  _emitLowManaToast() {
    this._bus?.emit(EVENTS.UI_TOAST, {
      messageTr: UI_TEXT_TR.combat.lowManaToast,
      icon: '🔮',
      durationMs: 1200,
    });
  }

  _getEnemies() {
    if (typeof this._adapters.getEnemies === 'function') {
      return this._adapters.getEnemies();
    }
    if (typeof this._enemyManager?.getActiveEnemies === 'function') {
      return this._enemyManager.getActiveEnemies();
    }
    if (Array.isArray(this._enemyManager?.enemies)) {
      return this._enemyManager.enemies;
    }
    return null;
  }

  _getBoss() {
    if (typeof this._adapters.getBoss === 'function') {
      return this._adapters.getBoss();
    }
    if (!this._bossController) return null;
    if (typeof this._bossController.getTarget === 'function') {
      return this._bossController.getTarget();
    }
    if (this._bossController.boss) {
      return this._bossController.boss;
    }
    if (this._bossController.active === false) {
      return null;
    }
    return this._bossController;
  }

  _getDestructibles() {
    if (typeof this._adapters.getDestructibles === 'function') {
      return this._adapters.getDestructibles();
    }
    if (typeof this._interactiveProps?.getActiveCrates === 'function') {
      return this._interactiveProps.getActiveCrates(this._activeWorld);
    }
    if (typeof this._interactiveProps?.getDestructibles === 'function') {
      return this._interactiveProps.getDestructibles(this._activeWorld);
    }
    if (typeof this._dualWorldManager?.getDestructibles === 'function') {
      return this._dualWorldManager.getDestructibles(this._activeWorld);
    }
    return null;
  }

  _bindEvents() {
    if (!this._bus) return;

    this._unsubs.push(
      this._bus.on(EVENTS.D20_RESULT, (payload) => {
        if (!payload || payload.reason !== 'boss_crit') return;
        if (this.fsm.state === COMBAT_STATES.D20_CRIT && this.fsm.isAwaitingD20Result) {
          this.fsm.resolveD20Result(payload);
        }
      })
    );

    this._unsubs.push(
      this._bus.on(EVENTS.LOOT_PICKED_UP, (payload) => {
        if (!payload) return;
        const val = Number.isFinite(payload.value) ? payload.value : 0;
        if (payload.type === 'heal') {
          this.healPlayer(val || COMBAT_CONFIG.destructibles.healAmount);
        } else if (payload.type === 'mana') {
          this.restoreMana(val || COMBAT_CONFIG.destructibles.manaAmount);
        } else if (payload.type === 'gold') {
          this._gold += val || COMBAT_CONFIG.destructibles.goldAmount;
          this._emitPlayerStats();
        } else if (payload.type === 'shard') {
          this._shards += val || COMBAT_CONFIG.destructibles.shardAmount;
          this._addD20Meter(15);
          this._emitPlayerStats();
        }
      })
    );

    this._unsubs.push(
      this._bus.on(EVENTS.WORLD_TRANSITION_START, () => {
        this.fsm.cancelToIdle();
        this.projectiles.clearAll();
        this._hitstop.clearBulletTime();
      })
    );

    this._unsubs.push(
      this._bus.on(EVENTS.WORLD_SWAPPED, (payload) => {
        if (!payload?.worldId) return;
        this._activeWorld = payload.worldId;
        this.projectiles.clearAll();
        const r = payload.worldId === WORLD_IDS.SHADOW_MIRROR
          ? WORLD_LAYOUT.mirrorRadius
          : WORLD_LAYOUT.lightRadius;
        this.projectiles.setArenaRadius(r);
      })
    );

    this._unsubs.push(
      this._bus.on(EVENTS.GAME_MODE_CHANGED, (payload) => {
        if (!payload?.next) return;
        this._gameMode = payload.next;
        if (
          payload.next === GAME_MODES.DIALOGUE ||
          payload.next === GAME_MODES.PORTAL ||
          payload.next === GAME_MODES.VICTORY
        ) {
          this.fsm.clearBuffer();
        }
      })
    );

    this._unsubs.push(
      this._bus.on(EVENTS.SETTINGS_CHANGED, (payload) => {
        if (payload && typeof payload.reduceFlash === 'boolean') {
          this._reduceFlash = payload.reduceFlash;
        }
      })
    );

    this._unsubs.push(
      this._bus.on(EVENTS.GAME_RESET, () => {
        this.reset();
      })
    );
  }
}

export default CombatSystem;
