/**
 * Source-tagged RPG stat modifier stack, ratio armor mitigation (`dmg * 20 / (20 + def)`),
 * bounded ±10% variance, and D20 critical strike multiplier math.
 *
 * Every damage packet is rounded ONCE so actual HP/Shield deltas and floating UI numbers
 * match 100% identically.
 */

import { COMBAT_CONFIG, D20_CONFIG } from '../data/gameConfig.js';

export const MODIFIER_TYPES = Object.freeze({
  FLAT: 'flat',
  PERCENT: 'percent',
  MULT: 'mult',
});

export const DAMAGE_KINDS = Object.freeze({
  MELEE: 'melee',
  SPELL: 'spell',
  D20: 'd20',
  ENEMY: 'enemy',
  TRUE: 'true',
});

const DEFAULT_ARMOR_K = COMBAT_CONFIG.rpg.armorK; // 20
const DEFAULT_VARIANCE = COMBAT_CONFIG.rpg.damageVariance; // 0.1 (±10%)
const DEFAULT_SHIELD_REDUCTION = COMBAT_CONFIG.boss.p1ShieldDamageReduction; // 0.5
const DEFAULT_ENEMY_STAGGER_MULT = COMBAT_CONFIG.ai.staggerDamageMult; // 1.5
const DEFAULT_BOSS_STAGGER_MULT = COMBAT_CONFIG.boss.staggerDamageMult; // 1.6

/**
 * Reusable zero-GC scratch result objects for callers that omit `out`.
 */
const _defaultDamageOut = {
  damage: 0,
  hpDamage: 0,
  shieldDamage: 0,
  rawDamage: 0,
  armorFactor: 1,
  varianceMult: 1,
  critMultiplier: 1,
  staggerMult: 1,
  statScale: 1,
  isCrit: false,
  isNat20: false,
  d20Roll: 0,
  d20TierIndex: -1,
  hitShield: false,
  shieldShattered: false,
  instantShieldShatter: false,
};

/**
 * Source-tagged RPG StatBlock with clean recomputation on buff/debuff application or expiry.
 * Formula per stat: `((base + flatSum) * (1 + percentSum)) * multProduct`.
 */
export class StatBlock {
  /**
   * @param {Record<string, number>} [baseStats]
   */
  constructor(baseStats = {}) {
    /** @type {Record<string, number>} */
    this._base = Object.create(null);
    /** @type {Record<string, number>} */
    this._computed = Object.create(null);
    /** @type {Array<{ id: string, source: string, stat: string, type: string, value: number, remainingSec: number }>} */
    this._modifiers = [];
    this._dirty = true;
    this._initialBase = Object.assign(Object.create(null), baseStats);

    const keys = Object.keys(baseStats);
    for (let i = 0; i < keys.length; i++) {
      const k = keys[i];
      this._base[k] = Number(baseStats[k]) || 0;
    }
    this.recompute();
  }

  /**
   * Read final computed stat value (auto-recomputes if dirty).
   * @param {string} stat
   * @param {number} [fallback=0]
   * @returns {number}
   */
  get(stat, fallback = 0) {
    if (this._dirty) {
      this.recompute();
    }
    const val = this._computed[stat];
    return val !== undefined ? val : fallback;
  }

  /**
   * Read un-modified base stat value.
   * @param {string} stat
   * @param {number} [fallback=0]
   * @returns {number}
   */
  getBase(stat, fallback = 0) {
    const val = this._base[stat];
    return val !== undefined ? val : fallback;
  }

  /**
   * Update a base stat value and mark stack dirty.
   * @param {string} stat
   * @param {number} value
   */
  setBase(stat, value) {
    const next = Number(value);
    if (!Number.isFinite(next)) return;
    if (this._base[stat] !== next) {
      this._base[stat] = next;
      this._dirty = true;
    }
  }

  /**
   * Add or replace a source-tagged stat modifier.
   * Re-applying the same `id` (or `source:stat:type`) refreshes value and duration instead of stacking infinitely.
   *
   * @param {object} mod
   * @param {string} [mod.id]
   * @param {string} mod.source
   * @param {string} mod.stat
   * @param {'flat'|'percent'|'mult'} [mod.type='flat']
   * @param {number} mod.value
   * @param {number} [mod.durationSec=Infinity]
   * @returns {string} Effective modifier ID
   */
  addModifier({
    id = '',
    source = 'unknown',
    stat,
    type = MODIFIER_TYPES.FLAT,
    value = 0,
    durationSec = Infinity,
  }) {
    if (!stat || !Number.isFinite(value)) return '';
    const modId = id || `${source}:${stat}:${type}`;
    const remainingSec = Number.isFinite(durationSec) && durationSec > 0 ? durationSec : Infinity;

    for (let i = 0; i < this._modifiers.length; i++) {
      const existing = this._modifiers[i];
      if (existing.id === modId) {
        existing.source = source;
        existing.stat = stat;
        existing.type = type;
        existing.value = value;
        existing.remainingSec = remainingSec;
        this._dirty = true;
        return modId;
      }
    }

    this._modifiers.push({
      id: modId,
      source,
      stat,
      type,
      value,
      remainingSec,
    });
    this._dirty = true;
    return modId;
  }

  /**
   * Remove a specific modifier by ID.
   * @param {string} id
   * @returns {boolean}
   */
  removeModifier(id) {
    for (let i = this._modifiers.length - 1; i >= 0; i--) {
      if (this._modifiers[i].id === id) {
        this._modifiers.splice(i, 1);
        this._dirty = true;
        return true;
      }
    }
    return false;
  }

  /**
   * Remove all modifiers originating from a given source tag (e.g. 'potion_buff', 'stagger_debuff').
   * @param {string} source
   * @returns {number} Count removed
   */
  removeBySource(source) {
    let removed = 0;
    for (let i = this._modifiers.length - 1; i >= 0; i--) {
      if (this._modifiers[i].source === source) {
        this._modifiers.splice(i, 1);
        removed += 1;
      }
    }
    if (removed > 0) {
      this._dirty = true;
    }
    return removed;
  }

  /**
   * Check whether a modifier ID or source tag is currently active.
   * @param {string} idOrSource
   * @returns {boolean}
   */
  hasModifier(idOrSource) {
    for (let i = 0; i < this._modifiers.length; i++) {
      const m = this._modifiers[i];
      if (m.id === idOrSource || m.source === idOrSource) return true;
    }
    return false;
  }

  /**
   * Advance timed modifiers and automatically recompute stats if any expire.
   * Zero allocations during steady-state ticking.
   * @param {number} dt Seconds elapsed
   * @returns {number} Number of modifiers that expired this tick
   */
  tickModifiers(dt) {
    if (dt <= 0 || this._modifiers.length === 0) return 0;

    let expired = 0;
    for (let i = this._modifiers.length - 1; i >= 0; i--) {
      const m = this._modifiers[i];
      if (m.remainingSec === Infinity) continue;
      m.remainingSec -= dt;
      if (m.remainingSec <= 0) {
        this._modifiers.splice(i, 1);
        expired += 1;
      }
    }

    if (expired > 0) {
      this._dirty = true;
      this.recompute();
    }
    return expired;
  }

  /**
   * Recompute all derived stat values from base + active modifiers.
   */
  recompute() {
    // Seed computed table with all base stats and any stat referenced by modifiers
    const baseKeys = Object.keys(this._base);
    for (let i = 0; i < baseKeys.length; i++) {
      const k = baseKeys[i];
      this._computed[k] = this._base[k];
    }

    // Aggregate flat / percent / mult per stat without creating intermediate Maps
    const modCount = this._modifiers.length;
    if (modCount > 0) {
      // Collect unique stat names touched by modifiers
      for (let i = 0; i < modCount; i++) {
        const stat = this._modifiers[i].stat;
        if (this._computed[stat] === undefined) {
          this._computed[stat] = 0;
        }
      }

      const allKeys = Object.keys(this._computed);
      for (let kIdx = 0; kIdx < allKeys.length; kIdx++) {
        const stat = allKeys[kIdx];
        const base = this._base[stat] !== undefined ? this._base[stat] : 0;
        let flat = 0;
        let pct = 0;
        let mult = 1;

        for (let i = 0; i < modCount; i++) {
          const m = this._modifiers[i];
          if (m.stat !== stat) continue;
          if (m.type === MODIFIER_TYPES.FLAT) {
            flat += m.value;
          } else if (m.type === MODIFIER_TYPES.PERCENT) {
            pct += m.value;
          } else if (m.type === MODIFIER_TYPES.MULT) {
            mult *= m.value;
          }
        }

        let val = (base + flat) * (1 + pct) * mult;
        // Guard core combat stats against NaN or negative values
        if (!Number.isFinite(val)) val = base;
        if (
          stat === 'maxHp' ||
          stat === 'maxMana' ||
          stat === 'attack' ||
          stat === 'spellPower' ||
          stat === 'defense'
        ) {
          val = Math.max(0, val);
        } else if (stat === 'knockbackResistance') {
          val = Math.max(0, Math.min(1, val));
        }
        this._computed[stat] = val;
      }
    }

    this._dirty = false;
  }

  /**
   * Clear all active modifiers while preserving base stats.
   */
  clearModifiers() {
    if (this._modifiers.length > 0) {
      this._modifiers.length = 0;
      this._dirty = true;
      this.recompute();
    }
  }

  /**
   * Restore initial base stats and wipe all modifiers.
   */
  reset() {
    this._modifiers.length = 0;
    const keys = Object.keys(this._base);
    for (let i = 0; i < keys.length; i++) {
      delete this._base[keys[i]];
      delete this._computed[keys[i]];
    }
    const initKeys = Object.keys(this._initialBase);
    for (let i = 0; i < initKeys.length; i++) {
      const k = initKeys[i];
      this._base[k] = this._initialBase[k];
    }
    this._dirty = true;
    this.recompute();
  }

  get modifierCount() {
    return this._modifiers.length;
  }

  /**
   * Snapshot computed stats into a plain object for telemetry.
   * @param {Record<string, number>} [out]
   * @returns {Record<string, number>}
   */
  getSnapshot(out = {}) {
    if (this._dirty) this.recompute();
    const keys = Object.keys(this._computed);
    for (let i = 0; i < keys.length; i++) {
      const k = keys[i];
      out[k] = this._computed[k];
    }
    return out;
  }
}

/**
 * Resolve the canonical D20 tier entry from `D20_CONFIG.tiers` for a 1–20 roll.
 * - 1–7:   1.25× (tier 0)
 * - 8–14:  1.6×  (tier 1)
 * - 15–19: 2.2×  (tier 2)
 * - 20:    3.5×  (tier 3, Nat 20!)
 *
 * @param {number} roll
 * @returns {typeof D20_CONFIG.tiers[number]}
 */
export function getD20Tier(roll) {
  const clamped = Math.max(1, Math.min(20, Math.round(Number(roll) || 1)));
  const tiers = D20_CONFIG.tiers;
  for (let i = 0; i < tiers.length; i++) {
    const t = tiers[i];
    if (clamped >= t.min && clamped <= t.max) {
      return t;
    }
  }
  return tiers[0];
}

/**
 * Return exact D20 critical multiplier for a 1–20 roll.
 * @param {number} roll
 * @returns {number}
 */
export function getD20CritMultiplier(roll) {
  return getD20Tier(roll).critMultiplier;
}

/**
 * Ratio armor defense formula: `K / (K + def)` where `K = 20`.
 * Smooth diminishing returns, never zeroes out or goes negative.
 *
 * @param {number} defense
 * @param {number} [armorK=20]
 * @returns {number} Multiplier in (0, 1]
 */
export function computeArmorMitigation(defense, armorK = DEFAULT_ARMOR_K) {
  const k = Number.isFinite(armorK) && armorK > 0 ? armorK : DEFAULT_ARMOR_K;
  const def = Number.isFinite(defense) ? Math.max(0, defense) : 0;
  return k / (k + def);
}

/**
 * Bounded ±10% damage variance multiplier.
 *
 * @param {number} [variance=0.1]
 * @param {(() => number) | number | null} [rng=Math.random] Function returning [0,1) or deterministic number in [0,1]
 * @returns {number}
 */
export function computeVarianceMultiplier(variance = DEFAULT_VARIANCE, rng = Math.random) {
  if (!Number.isFinite(variance) || variance <= 0) return 1.0;
  const u = typeof rng === 'function' ? rng() : (typeof rng === 'number' ? rng : 0.5);
  const clampedU = Math.max(0, Math.min(1, Number.isFinite(u) ? u : 0.5));
  const mult = 1.0 + (clampedU * 2.0 - 1.0) * variance;
  return Math.max(1.0 - variance, Math.min(1.0 + variance, mult));
}

/**
 * Read a stat cleanly from either a `StatBlock` or a plain stats object.
 * @param {StatBlock | Record<string, number> | null | undefined} stats
 * @param {string} key
 * @param {number} fallback
 * @returns {number}
 */
function readStat(stats, key, fallback) {
  if (!stats) return fallback;
  if (typeof stats.get === 'function') {
    return stats.get(key, fallback);
  }
  const val = stats[key];
  return Number.isFinite(val) ? val : fallback;
}

function readBaseStat(stats, key, fallback) {
  if (!stats) return fallback;
  if (typeof stats.getBase === 'function') {
    return stats.getBase(key, fallback);
  }
  const val = stats[key];
  return Number.isFinite(val) ? val : fallback;
}

/**
 * Compute final damage for a single hit — rounded ONCE so actual HP delta and
 * floating UI damage popup are guaranteed 100% identical.
 *
 * @param {object} params
 * @param {number} params.baseDamage Action base damage
 * @param {StatBlock | Record<string, number> | null} [params.attackerStats=null]
 * @param {StatBlock | Record<string, number> | null} [params.defenderStats=null]
 * @param {'melee'|'spell'|'d20'|'enemy'|'true'} [params.damageKind='melee']
 * @param {number | null} [params.defense=null] Explicit defense override
 * @param {number} [params.armorK=20]
 * @param {number} [params.variance=0.1] Bounded ±variance (set 0 for deterministic exact value)
 * @param {(() => number) | number} [params.rng=Math.random]
 * @param {number | null} [params.d20Roll=null] Optional 1..20 D20 roll applying D20 crit multiplier
 * @param {boolean} [params.isCrit=false] Non-D20 crit flag (uses 1.6x if d20Roll omitted)
 * @param {boolean} [params.isStaggered=false]
 * @param {number} [params.staggerMult=1.5]
 * @param {number} [params.bonusMultiplier=1.0]
 * @param {typeof _defaultDamageOut} [out] Optional reusable output struct (zero GC)
 * @returns {typeof _defaultDamageOut}
 */
export function calculateDamage(
  {
    baseDamage,
    attackerStats = null,
    defenderStats = null,
    damageKind = DAMAGE_KINDS.MELEE,
    defense = null,
    armorK = DEFAULT_ARMOR_K,
    variance = DEFAULT_VARIANCE,
    rng = Math.random,
    d20Roll = null,
    isCrit = false,
    isStaggered = false,
    staggerMult = DEFAULT_ENEMY_STAGGER_MULT,
    bonusMultiplier = 1.0,
  },
  out = _defaultDamageOut
) {
  const safeBase = Number.isFinite(baseDamage) && baseDamage > 0 ? baseDamage : 1;

  // 1. Source-tagged attacker stat scaling (relative to base stat so zero-buff actions match gameConfig 1:1)
  let statScale = 1.0;
  if (attackerStats) {
    if (damageKind === DAMAGE_KINDS.MELEE) {
      const refBase = Math.max(1, readBaseStat(attackerStats, 'attack', COMBAT_CONFIG.playerStats.baseAttack));
      const curVal = readStat(attackerStats, 'attack', refBase);
      statScale = curVal / refBase;
    } else if (damageKind === DAMAGE_KINDS.SPELL || damageKind === DAMAGE_KINDS.D20) {
      const refBase = Math.max(1, readBaseStat(attackerStats, 'spellPower', COMBAT_CONFIG.playerStats.baseSpellPower));
      const curVal = readStat(attackerStats, 'spellPower', refBase);
      statScale = curVal / refBase;
    } else if (damageKind === DAMAGE_KINDS.ENEMY) {
      const refBase = Math.max(1, readBaseStat(attackerStats, 'attack', safeBase));
      const curVal = readStat(attackerStats, 'attack', refBase);
      statScale = curVal / refBase;
    }
  }

  // 2. Ratio armor defense formula: dmg * 20 / (20 + def)
  const effectiveDefense =
    damageKind === DAMAGE_KINDS.TRUE
      ? 0
      : (defense !== null && Number.isFinite(defense)
        ? defense
        : readStat(defenderStats, 'defense', 0));
  const armorFactor = damageKind === DAMAGE_KINDS.TRUE
    ? 1.0
    : computeArmorMitigation(effectiveDefense, armorK);

  // 3. D20 critical multiplier (1–7: 1.25x, 8–14: 1.6x, 15–19: 2.2x, Nat 20: 3.5x)
  let critMultiplier = 1.0;
  let effectiveCrit = Boolean(isCrit);
  let isNat20 = false;
  let resolvedRoll = 0;
  let d20TierIndex = -1;

  if (d20Roll !== null && d20Roll !== undefined && Number.isFinite(d20Roll) && d20Roll > 0) {
    resolvedRoll = Math.max(1, Math.min(20, Math.round(d20Roll)));
    const tier = getD20Tier(resolvedRoll);
    critMultiplier = tier.critMultiplier;
    d20TierIndex = tier.index;
    isNat20 = resolvedRoll === 20;
    effectiveCrit = true;
  } else if (effectiveCrit) {
    critMultiplier = 1.6;
  }

  // 4. Stagger vulnerability multiplier & bounded ±10% variance
  const effectiveStaggerMult = isStaggered && Number.isFinite(staggerMult) ? staggerMult : 1.0;
  const varianceMult = computeVarianceMultiplier(variance, rng);
  const safeBonus = Number.isFinite(bonusMultiplier) && bonusMultiplier > 0 ? bonusMultiplier : 1.0;

  const rawDamage = safeBase * statScale * armorFactor * critMultiplier * effectiveStaggerMult * safeBonus * varianceMult;

  // Rounded ONCE so HP delta and floating UI number match 100%
  const finalDamage = Math.max(1, Math.round(rawDamage));

  out.damage = finalDamage;
  out.hpDamage = finalDamage;
  out.shieldDamage = 0;
  out.rawDamage = rawDamage;
  out.armorFactor = armorFactor;
  out.varianceMult = varianceMult;
  out.critMultiplier = critMultiplier;
  out.staggerMult = effectiveStaggerMult;
  out.statScale = statScale;
  out.isCrit = effectiveCrit;
  out.isNat20 = isNat20;
  out.d20Roll = resolvedRoll;
  out.d20TierIndex = d20TierIndex;
  out.hitShield = false;
  out.shieldShattered = false;
  out.instantShieldShatter = isNat20;
  return out;
}

/**
 * Compute Boss damage accounting for Malakor's coral-pink Voronoi energy barrier vs
 * direct Boss HP damage (including staggered 1.6× vulnerability and Nat 20 instant shield shatter).
 * Rounded ONCE per channel (`shieldDamage`, `hpDamage`).
 *
 * @param {object} params
 * @param {number} params.baseDamage
 * @param {number} [params.shieldHp=0] Current remaining Boss shield HP
 * @param {number} [params.shieldMult=1.0] Action shield shred multiplier (2.0x Heavy/Fireball, 2.5x D20)
 * @param {number} [params.shieldDamageReduction=0.5] HP mitigation while barrier is intact
 * @param {boolean} [params.isStaggered=false]
 * @param {number} [params.staggerMult=1.6]
 * @param {StatBlock | Record<string, number> | null} [params.attackerStats=null]
 * @param {StatBlock | Record<string, number> | null} [params.defenderStats=null]
 * @param {'melee'|'spell'|'d20'|'enemy'|'true'} [params.damageKind='melee']
 * @param {number | null} [params.defense=null]
 * @param {number} [params.armorK=20]
 * @param {number} [params.variance=0.1]
 * @param {(() => number) | number} [params.rng=Math.random]
 * @param {number | null} [params.d20Roll=null]
 * @param {boolean} [params.isCrit=false]
 * @param {number} [params.bonusMultiplier=1.0]
 * @param {typeof _defaultDamageOut} [out]
 * @returns {typeof _defaultDamageOut}
 */
export function calculateShieldedBossDamage(
  {
    baseDamage,
    shieldHp = 0,
    shieldMult = 1.0,
    shieldDamageReduction = DEFAULT_SHIELD_REDUCTION,
    isStaggered = false,
    staggerMult = DEFAULT_BOSS_STAGGER_MULT,
    attackerStats = null,
    defenderStats = null,
    damageKind = DAMAGE_KINDS.MELEE,
    defense = COMBAT_CONFIG.boss.defense,
    armorK = DEFAULT_ARMOR_K,
    variance = DEFAULT_VARIANCE,
    rng = Math.random,
    d20Roll = null,
    isCrit = false,
    bonusMultiplier = 1.0,
  },
  out = _defaultDamageOut
) {
  const hasShield = Number.isFinite(shieldHp) && shieldHp > 0;

  calculateDamage(
    {
      baseDamage,
      attackerStats,
      defenderStats,
      damageKind,
      defense,
      armorK,
      variance,
      rng,
      d20Roll,
      isCrit,
      isStaggered: hasShield ? false : isStaggered,
      staggerMult,
      bonusMultiplier,
    },
    out
  );

  if (!hasShield) {
    out.hitShield = false;
    out.shieldDamage = 0;
    out.shieldShattered = false;
    return out;
  }

  // Boss Voronoi barrier is active:
  // 1. Barrier takes un-armored base * statScale * crit * shieldMult * variance (or instant shatter on Nat 20!)
  const shredStatMult = readStat(attackerStats, 'shieldShredMult', 1.0);
  const safeShieldMult = (Number.isFinite(shieldMult) && shieldMult > 0 ? shieldMult : 1.0) * shredStatMult;

  let shieldDmg;
  if (out.isNat20) {
    // Natural 20 shatters Malakor's barrier immediately!
    shieldDmg = Math.ceil(shieldHp);
  } else {
    const rawShieldDmg =
      baseDamage * out.statScale * out.critMultiplier * safeShieldMult * out.varianceMult;
    shieldDmg = Math.max(1, Math.round(rawShieldDmg));
  }

  // 2. Boss HP takes mitigated bleed-through damage while shielded (50% reduction per gameConfig)
  const bleedFactor = Math.max(0, Math.min(1, 1.0 - (Number.isFinite(shieldDamageReduction) ? shieldDamageReduction : DEFAULT_SHIELD_REDUCTION)));
  const hpDmg = bleedFactor > 0 ? Math.max(1, Math.round(out.rawDamage * bleedFactor)) : 0;

  out.hitShield = true;
  out.shieldDamage = Math.min(Math.ceil(shieldHp), shieldDmg);
  out.shieldShattered = shieldDmg >= shieldHp;
  out.hpDamage = hpDmg;
  // Report exact HP delta as `damage` when HP is affected, else exact shield delta
  out.damage = hpDmg > 0 ? hpDmg : out.shieldDamage;
  return out;
}

/**
 * Construct a player StatBlock initialized from `COMBAT_CONFIG.playerStats`.
 * @param {Record<string, number>} [overrides]
 * @returns {StatBlock}
 */
export function createPlayerStatBlock(overrides = {}) {
  const ps = COMBAT_CONFIG.playerStats;
  return new StatBlock({
    maxHp: ps.maxHp,
    maxMana: ps.maxMana,
    attack: ps.baseAttack,
    spellPower: ps.baseSpellPower,
    defense: ps.baseDefense,
    knockbackResistance: ps.knockbackResistance,
    shieldShredMult: 1.0,
    ...overrides,
  });
}

/**
 * Construct an enemy or Boss StatBlock initialized from `COMBAT_CONFIG`.
 * @param {string | Record<string, number>} archetypeOrStats
 * @returns {StatBlock}
 */
export function createEnemyStatBlock(archetypeOrStats) {
  if (typeof archetypeOrStats === 'string') {
    if (archetypeOrStats === COMBAT_CONFIG.boss.id || archetypeOrStats === 'boss') {
      const b = COMBAT_CONFIG.boss;
      return new StatBlock({
        maxHp: b.maxHp,
        defense: b.defense,
        attack: b.moves.groundSlam.damage,
        knockbackResistance: b.knockbackResistanceP1,
      });
    }
    const cfg = COMBAT_CONFIG.enemies[archetypeOrStats];
    if (cfg) {
      return new StatBlock({
        maxHp: cfg.maxHp,
        defense: cfg.defense,
        attack: cfg.attackDamage,
        knockbackResistance: cfg.knockbackResistance,
      });
    }
  }

  return new StatBlock({
    maxHp: 50,
    defense: 3,
    attack: 10,
    knockbackResistance: 0,
    ...(typeof archetypeOrStats === 'object' && archetypeOrStats ? archetypeOrStats : {}),
  });
}
