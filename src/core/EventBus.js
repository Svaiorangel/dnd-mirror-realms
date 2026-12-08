/**
 * Frozen canonical event registry and zero-GC re-entrancy-safe EventBus.
 * Single communication backbone between Simulation, Presentation, Camera, UI, and Audio.
 */

export const EVENTS = Object.freeze({
  // Lifecycle, Loading & Mode
  GAME_READY: 'game:ready',                       // { assetsLoaded, worldId }
  GAME_MODE_CHANGED: 'game:modeChanged',          // { prev, next }
  GAME_RESET: 'game:reset',                       // {}
  SETTINGS_CHANGED: 'settings:changed',           // { muted, musicVol, sfxVol, shakeIntensity, reduceShake, reduceFlash, forceTouch }
  LOADING_PROGRESS: 'loading:progress',           // { loaded, total, progress01, labelTr }

  // Input & Device
  INPUT_DEVICE_CHANGED: 'input:deviceChanged',    // { device: 'touch' | 'keyboard' }
  INPUT_ACTION: 'input:action',                   // { action, source, phase: 'press'|'release' }

  // Player & Animation
  PLAYER_MOVED: 'player:moved',                   // { x, y, z, vx, vz, speed01, yaw, aimYaw, grounded }
  PLAYER_FOOTSTEP: 'player:footstep',             // { x, y, z, foot?, intensity?, worldId, sprinting }
  PLAYER_SKID: 'player:skid',                     // { x, y, z, dirX, dirZ, worldId }
  PLAYER_DASH: 'player:dash',                     // { x, y, z, dirX, dirZ, worldId? }
  PLAYER_JUMP: 'player:jump',                     // { x, y, z, isShortHop?, worldId? }
  PLAYER_LAND: 'player:land',                     // { x, y, z, impactSpeed, worldId? }
  PLAYER_STATS_CHANGED: 'player:statsChanged',    // { hp, maxHp, mana, maxMana, gold?, shards, combo, d20Charge01 }
  PLAYER_COOLDOWNS_CHANGED: 'player:cooldowns',   // { spell01, dash01, mirror01, comboStep }
  PLAYER_DAMAGED: 'player:damaged',               // { amount, hp, maxHp, sourceX, sourceZ }
  PLAYER_HEALED: 'player:healed',                 // { amount, hp, maxHp }
  PLAYER_DIED: 'player:died',                     // { x, y, z }
  PLAYER_PORTAL_SHIFT_PHASE: 'player:portalPhase',// { beat, phase, x, y, z, targetWorld }
  ANIM_STATE_CHANGED: 'anim:stateChanged',        // { entityId, prev, next, subMode? }

  // Dual World, Mirror Wave & Interactive Props
  PORTAL_REQUEST: 'world:portalRequest',          // { toWorld?, trigger: 'portal_arch'|'mirror_orb'|'respawn', originX?, originZ? }
  WORLD_TRANSITION_START: 'world:transitionStart',// { fromWorld, toWorld, originX, originZ, durationSec, trigger? }
  WORLD_WIPE_CHARGE_PEAK: 'world:wipeChargePeak', // { originX, originZ, toWorld }
  WORLD_WAVE_PROGRESS: 'world:waveProgress',      // { t01, radius, originX, originZ, toWorld }
  WORLD_SWAPPED: 'world:swapped',                 // { worldId: 'LIGHT_SANCTUARY' | 'SHADOW_MIRROR' }
  WORLD_TRANSITION_END: 'world:transitionEnd',    // { worldId }
  WORLD_RESTORATION_START: 'world:restorationStart', // { originX, originZ, durationSec }
  WORLD_RESTORATION_COMPLETE: 'world:restorationComplete', // {}
  PROXIMITY_CHANGED: 'world:proximityChanged',    // { nearest: { id, type, labelTr, keyHint, x, y, z } | null }
  PROP_HIT: 'world:propHit',                      // { id, damage, x, y, z, dirX, dirZ }
  PROP_BROKEN: 'world:propBroken',                // { id, x, y, z, lootType }
  LOOT_SPAWNED: 'loot:spawned',                   // { type, rarity, value, x, y, z }
  LOOT_PICKED_UP: 'loot:pickedUp',                // { type: 'heal'|'mana'|'shard'|'gold', value, itemTr?, icon?, total?, x, y, z }
  CHEST_VINES_CRACK: 'world:chestVinesCrack',     // { x, y, z }
  CHEST_VINES_SHATTER: 'world:chestVinesShatter', // { x, y, z }
  CHEST_OPEN_START: 'world:chestOpenStart',       // { x, y, z, rollValue, tierIndex? }
  CHEST_OPEN_COMPLETE: 'world:chestOpenComplete', // { x, y, z }

  // Combat, Projectiles, Enemies & Boss
  COMBAT_ARENA_ENTER: 'combat:arenaEnter',        // { centerX, centerZ, radius, hasBoss, playIntro? }
  COMBAT_ARENA_CLEAR: 'combat:arenaClear',        // { chestX?, chestZ? }
  COMBAT_AIM_UPDATE: 'combat:aimUpdate',          // { x, z, yaw, charging, charge01, lockedTargetId?, lockedPos? }
  COMBAT_CHARGE_START: 'combat:chargeStart',      // { casterId, x, y, z, element? }
  COMBAT_ATTACK_START: 'combat:attackStart',      // { attackerId, attackType, comboIndex, x, y, z, yaw }
  COMBAT_SWING_ACTIVE: 'combat:swingActive',      // { attackerId, attackType, comboIndex, x, y, z, yaw, radius, arcRad }
  COMBAT_SPELL_CAST: 'combat:spellCast',          // { casterId, spellId, x, y, z, dirX, dirZ, isCrit, isCharged? }
  COMBAT_PERFECT_DODGE: 'combat:perfectDodge',    // { x, y, z, manaGain, chargeGain }
  COMBAT_HIT: 'combat:hit',                       // { attackerId, targetId, damage, isCrit, d20Roll?, tier: 'small'|'medium'|'large', damageType?, x, y, z, dirX, dirZ, knockback }
  COMBAT_HITSTOP: 'combat:hitstop',               // { durationSec, timeScale }
  COMBAT_COMBO_CHANGED: 'combat:comboChanged',    // { count, timer01 }
  COMBAT_INTENSITY_CHANGED: 'combat:intensity',   // { value01, enemiesNear, bossActive }
  COMBAT_D20_CRIT_START: 'combat:d20CritStart',   // { rollValue, tierIndex, x, y, z }
  COMBAT_D20_CRIT_IMPACT: 'combat:d20CritImpact', // { rollValue, multiplier, x, y, z, radius }
  ENEMY_SPAWNED: 'enemy:spawned',                 // { id, archetype, x, y, z, hp, maxHp, height?, isElite? }
  ENEMY_AGGRO: 'enemy:aggro',                     // { id, x, y, z }
  ENEMY_HP_CHANGED: 'enemy:hpChanged',            // { id, hp, maxHp, x, y, z, isStaggered?, isTargeted? }
  ENEMY_STAGGERED: 'enemy:staggered',             // { id, durationSec, x, y, z, headY, active? }
  ENEMY_DIED: 'enemy:died',                       // { id, archetype, x, y, z, isElite? }
  ENEMY_TELEGRAPH: 'enemy:telegraph',             // { id, shape: 'circle'|'cone'|'line'|'spawn_ring', x, z, yaw, radius, length, angleRad, durationSec, progress?, colorHex }
  ENEMY_TELEGRAPH_CANCEL: 'enemy:telegraphCancel',// { id }
  BOSS_SPAWNED: 'boss:spawned',                   // { id, nameTr, hp, maxHp, shieldHp, maxShieldHp, phase, x, y, z }
  BOSS_SHIELD_CHANGED: 'boss:shieldChanged',      // { id, shieldHp, maxShieldHp, cracked01, x, y, z }
  BOSS_SHIELD_CRACK: 'boss:shieldCrack',          // { id, stage: 1|2, shieldHp, maxShieldHp, cracked01, x, y, z }
  BOSS_SHIELD_SHATTERED: 'boss:shieldShattered',  // { id, x, y, z, staggerDurationSec? }
  BOSS_PHASE_CHANGED: 'boss:phaseChanged',        // { id, phase, titleTr?, x, y, z }
  BOSS_ROAR: 'boss:roar',                         // { id, x, y, z }
  BOSS_SLAM: 'boss:slam',                         // { id, x, y, z, radius }
  BOSS_TELEGRAPH: 'boss:telegraph',               // { id, kind: 'slam'|'volley'|'summon'|'leap'|'breath', x, z }
  BOSS_DEFEATED: 'boss:defeated',                 // { id, x, y, z, chestX, chestZ }

  // Camera & VFX Directives
  CAMERA_MODE: 'camera:mode',                     // { mode, targetPos?, secondaryPos?, durationSec?, subMode? }
  CAMERA_SHAKE: 'camera:shake',                   // { trauma, tier?, dirX?, dirY?, dirZ?, kickStrength? }
  CAMERA_FOV_PUNCH: 'camera:fovPunch',            // { deltaFov, durationSec, attackSec? }
  CAMERA_PORTAL_WAVE_START: 'camera:portalWaveStart',       // { toWorld, originX, originZ }
  CAMERA_PORTAL_SWAP_PEAK: 'camera:portalSwapPeak',         // { toWorld }
  CAMERA_MIRROR_BORDER_SNAP: 'camera:mirrorBorderSnap',     // { enteringMirror }
  CAMERA_CHEST_VINE_CRACK: 'camera:chestVineCrack',         // { x, y, z }
  CAMERA_CHEST_VINE_SHATTER: 'camera:chestVineShatter',     // { x, y, z }
  CAMERA_BACKGROUND_BLUR: 'camera:backgroundBlur',          // { active, radiusPx? }
  VFX_SPAWN: 'vfx:spawn',                         // { type, x, y, z, yaw?, colorHex?, scale?, count? }
  VFX_SUNBURST: 'vfx:sunburst',                   // { active, accentColor? }

  // Quest, Dialogue, D20, UI & Audio
  QUEST_UPDATED: 'quest:updated',                 // { stepId, titleTr, hintTr, icon, targetPos? }
  DIALOGUE_OPEN: 'ui:dialogueOpen',               // { speakerId, speakerNameTr, speakerIcon, speakerPitch?, pages, npcPos?, onCompleteEvent? }
  DIALOGUE_CLOSED: 'ui:dialogueClosed',           // { speakerId }
  D20_REQUEST: 'd20:request',                     // { reason: 'chest'|'boss_crit'|'skill_check'|'shrine', dc?, bonus?, modLabelTr?, titleTr?, chestPos? }
  D20_RESULT: 'd20:result',                       // { reason, roll, total, tierIndex, isNat20, isCrit, success? }
  UI_TOAST: 'ui:toast',                           // { messageTr, icon?, durationMs? }
  UI_BANNER: 'ui:banner',                         // { titleTr, subtitleTr?, tone?: 'light'|'mirror'|'gold'|'boss', durationMs? }
  UI_MODAL_STACK_CHANGED: 'ui:modalStackChanged', // { depth, topId, pauseWorld }
  UI_VICTORY_OPEN: 'ui:victoryOpen',              // { stats }
  UI_DEFEAT_OPEN: 'ui:defeatOpen',                // { reasonTr? }
  AUDIO_UNLOCKED: 'audio:unlocked',               // { unlocked: true }
  AUDIO_STATE_CHANGED: 'audio:stateChanged',      // { unlocked, muted, activeStem, musicDuckDb }
  AUDIO_DUCK: 'audio:duck',                       // { active, db? }
});

export class EventBus {
  constructor() {
    /** @type {Map<string, { entries: Array<{ fn: Function, ctx: any, once: boolean, removed: boolean }>, emitting: number, dirty: boolean }>} */
    this._buckets = new Map();
  }

  /**
   * Subscribe to an event. Returns an idempotent unsubscribe function.
   * @param {string} event
   * @param {Function} fn
   * @param {any} [ctx=null]
   * @returns {() => void}
   */
  on(event, fn, ctx = null) {
    return this._add(event, fn, ctx, false);
  }

  /**
   * Subscribe to an event for a single emission. Returns an unsubscribe function.
   * @param {string} event
   * @param {Function} fn
   * @param {any} [ctx=null]
   * @returns {() => void}
   */
  once(event, fn, ctx = null) {
    return this._add(event, fn, ctx, true);
  }

  /**
   * Remove a previously registered listener.
   * @param {string} event
   * @param {Function} fn
   * @param {any} [ctx]
   */
  off(event, fn, ctx = undefined) {
    const bucket = this._buckets.get(event);
    if (!bucket) return;

    const entries = bucket.entries;
    let changed = false;
    for (let i = 0; i < entries.length; i++) {
      const entry = entries[i];
      if (!entry.removed && entry.fn === fn && (ctx === undefined || entry.ctx === ctx)) {
        entry.removed = true;
        changed = true;
      }
    }

    if (changed) {
      if (bucket.emitting > 0) {
        bucket.dirty = true;
      } else {
        this._compact(bucket);
      }
    }
  }

  /**
   * Emit an event synchronously to all active listeners with zero steady-state GC.
   * @param {string} event
   * @param {any} [payload]
   */
  emit(event, payload) {
    const bucket = this._buckets.get(event);
    if (!bucket) return;

    const entries = bucket.entries;
    const len = entries.length;
    if (len === 0) return;

    bucket.emitting += 1;
    try {
      for (let i = 0; i < len; i++) {
        const entry = entries[i];
        if (entry.removed) continue;
        if (entry.once) {
          entry.removed = true;
          bucket.dirty = true;
        }
        if (entry.ctx != null) {
          entry.fn.call(entry.ctx, payload);
        } else {
          entry.fn(payload);
        }
      }
    } finally {
      bucket.emitting -= 1;
      if (bucket.emitting === 0 && bucket.dirty) {
        this._compact(bucket);
      }
    }
  }

  /**
   * Clear listeners for one event, or all events when omitted.
   * @param {string} [event]
   */
  clear(event) {
    if (event !== undefined) {
      const bucket = this._buckets.get(event);
      if (!bucket) return;
      if (bucket.emitting > 0) {
        for (let i = 0; i < bucket.entries.length; i++) {
          bucket.entries[i].removed = true;
        }
        bucket.dirty = true;
      } else {
        bucket.entries.length = 0;
        this._buckets.delete(event);
      }
      return;
    }

    for (const [key, bucket] of this._buckets) {
      if (bucket.emitting > 0) {
        for (let i = 0; i < bucket.entries.length; i++) {
          bucket.entries[i].removed = true;
        }
        bucket.dirty = true;
      } else {
        bucket.entries.length = 0;
        this._buckets.delete(key);
      }
    }
  }

  /**
   * Count active listeners for a given event or across the entire bus.
   * @param {string} [event]
   * @returns {number}
   */
  listenerCount(event) {
    if (event !== undefined) {
      const bucket = this._buckets.get(event);
      if (!bucket) return 0;
      let count = 0;
      for (let i = 0; i < bucket.entries.length; i++) {
        if (!bucket.entries[i].removed) count += 1;
      }
      return count;
    }

    let total = 0;
    for (const bucket of this._buckets.values()) {
      for (let i = 0; i < bucket.entries.length; i++) {
        if (!bucket.entries[i].removed) total += 1;
      }
    }
    return total;
  }

  _add(event, fn, ctx, once) {
    if (typeof fn !== 'function') {
      throw new TypeError(`EventBus listener for "${event}" must be a function`);
    }
    let bucket = this._buckets.get(event);
    if (!bucket) {
      bucket = { entries: [], emitting: 0, dirty: false };
      this._buckets.set(event, bucket);
    }
    const entry = { fn, ctx, once, removed: false };
    bucket.entries.push(entry);

    return () => {
      if (entry.removed) return;
      entry.removed = true;
      if (bucket.emitting > 0) {
        bucket.dirty = true;
      } else {
        this._compact(bucket);
      }
    };
  }

  _compact(bucket) {
    const entries = bucket.entries;
    let writeIdx = 0;
    for (let i = 0; i < entries.length; i++) {
      if (!entries[i].removed) {
        entries[writeIdx++] = entries[i];
      }
    }
    entries.length = writeIdx;
    bucket.dirty = false;
  }
}

export function createEventBus() {
  return new EventBus();
}
