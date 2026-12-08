/**
 * Object-pooled 3D->2D projected Diegetic World-Space Overlay Manager.
 *
 * Strictly GPU-composited (`transform: translate3d(...)`, zero `left`/`top`/`width`/`height`
 * layout thrashing per frame) and updated POST-CAMERA so overlays never lag by 1 frame.
 *
 * Features (Acornia Traits #7, #11, #13, #14; frames f13, f23):
 * - Floating bouncy interact prompts ([E] Konuş / [E] Aynadan Geç / [E] Sandığı Aç)
 * - Crisp pooled enemy HP bars with white delayed-drain trail + yellow '!' aggro popup + golden dizzy stars
 * - White rotating target lock-on reticle (f13)
 * - Ballistic spring-arc floating damage, spell, shield, heal, loot & KRİTİK! 20 popups
 *   running in unscaled realDt with per-target fan-out anti-overlap & 240ms crit apex hang!
 * - Edge-clamped offscreen quest wayfinder compass pill
 */

import * as THREE from 'three';
import { EVENTS } from '../core/EventBus.js';
import { ObjectPool } from '../core/ObjectPool.js';
import { COMBAT_CONFIG, UI_TEXT_TR } from '../data/gameConfig.js';

// Scratch vectors allocated ONCE (zero per-frame GC!)
const _projVec = new THREE.Vector3();
const _camPos = new THREE.Vector3();

const FAN_OFFSETS = [-1.0, 1.0, -0.45, 0.45, -1.28, 1.28];

/**
 * Project a 3D world position into CSS viewport coordinates with zero allocations.
 *
 * @param {number} worldX
 * @param {number} worldY
 * @param {number} worldZ
 * @param {THREE.Camera} camera
 * @param {number} vw
 * @param {number} vh
 * @param {{ x: number, y: number, scale: number, visible: boolean, inFront: boolean }} out
 */
export function projectWorldToScreen(worldX, worldY, worldZ, camera, vw, vh, out) {
  _projVec.set(worldX, worldY, worldZ);
  camera.getWorldPosition(_camPos);
  const dist = _camPos.distanceTo(_projVec);

  _projVec.project(camera);

  const inFront = _projVec.z >= -1 && _projVec.z <= 1;
  const sx = (_projVec.x * 0.5 + 0.5) * vw;
  const sy = (-_projVec.y * 0.5 + 0.5) * vh;

  const pad = 48;
  const visible = inFront && sx >= -pad && sx <= vw + pad && sy >= -pad && sy <= vh + pad;

  out.x = sx;
  out.y = sy;
  out.scale = Math.max(0.76, Math.min(1.16, 11.5 / Math.max(4.5, dist)));
  out.visible = visible;
  out.inFront = inFront;
  return out;
}

export class DiegeticOverlay {
  /**
   * @param {object} [options]
   * @param {import('../core/EventBus.js').EventBus | null} [options.bus=null]
   * @param {import('./UIManager.js').UIManager | null} [options.uiManager=null]
   * @param {THREE.Camera | null} [options.camera=null]
   * @param {HTMLElement | null} [options.container=null]
   */
  constructor({ bus = null, uiManager = null, camera = null, container = null } = {}) {
    this._bus = bus;
    this._uiManager = uiManager;
    this._camera = camera;
    this._mount = container || uiManager?.layers?.worldOverlay || document.body;

    this._realTime = 0;
    this._projOut = { x: 0, y: 0, scale: 1, visible: false, inFront: true };

    // Player last known position (for player hurt / heal pops)
    this._playerPos = { x: 0, y: 1.5, z: 6.8 };

    // Active interactable prompt target
    this._promptTarget = null;
    this._promptAge = 0;
    this._modalSuppressed = false;

    // Tracked enemies -> pooled bar item
    /** @type {Map<string, any>} */
    this._enemies = new Map();

    // Target lock-on reticle position
    this._lockTarget = { active: false, x: 0, y: 0.9, z: 0 };

    // Offscreen quest wayfinder target
    this._questTarget = { active: false, icon: '🧙', x: 0, y: 1.4, z: 0 };

    // Per-target fan-out anti-overlap tracker
    /** @type {Map<string, { idx: number, lastMs: number }>} */
    this._fanMap = new Map();

    this._unsubs = [];

    this._initPools();
    this._bindEvents();
  }

  setCamera(camera) {
    this._camera = camera;
  }

  getActiveDamagePopCount() {
    return this._damagePool.activeCount;
  }

  getPromptVisible() {
    return (
      Boolean(this._promptTarget) &&
      !this._modalSuppressed &&
      this._promptEl.classList.contains('is-visible')
    );
  }

  /**
   * Post-camera per-frame update (ALWAYS call with unscaled realDt AFTER camera.updateMatrixWorld()).
   * @param {number} realDt
   * @param {THREE.Camera | number} [cameraOrScaledDt]
   */
  update(realDt, cameraOrScaledDt = null) {
    const dt = Math.min(Math.max(realDt || 0, 0), 0.05);
    this._realTime += dt;

    if (cameraOrScaledDt && typeof cameraOrScaledDt === 'object' && cameraOrScaledDt.isCamera) {
      this._camera = cameraOrScaledDt;
    }

    const camera = this._camera;
    if (!camera || typeof window === 'undefined') return;

    const vw = window.innerWidth;
    const vh = window.innerHeight;
    if (vw <= 0 || vh <= 0) return;

    this._updatePrompt(dt, camera, vw, vh);
    this._updateEnemies(dt, camera, vw, vh);
    this._updateLockReticle(camera, vw, vh);
    this._updateDamagePops(dt, camera, vw, vh);
    this._updateWayfinder(camera, vw, vh);
  }

  /**
   * Spawn a ballistic floating damage / crit / heal / loot popup at 3D world coordinates.
   */
  spawnFloatingPopup({
    targetId = 'world',
    x = 0,
    y = 1.6,
    z = 0,
    text = '',
    variant = 'melee',
    isCrit = false,
    critBadgeTr = '',
  }) {
    const pop = this._damagePool.acquire();
    if (!pop) return;

    const nowMs = performance.now();
    let fan = this._fanMap.get(targetId);
    if (!fan) {
      fan = { idx: 0, lastMs: -10000 };
      this._fanMap.set(targetId, fan);
    }
    const rapid = nowMs - fan.lastMs < 280;
    const fanSlot = rapid ? fan.idx % FAN_OFFSETS.length : 0;
    const fanSign = FAN_OFFSETS[fanSlot];
    const verticalStagger = rapid ? -(fanSlot % 3) * 12 : 0;
    fan.idx = rapid ? fan.idx + 1 : 1;
    fan.lastMs = nowMs;

    pop.x = x;
    pop.y = y;
    pop.z = z;
    pop.age = 0;
    pop.offsetX = fanSign * 8;
    pop.offsetY = verticalStagger;
    pop.isCrit = Boolean(isCrit);
    pop.variant = variant;

    if (variant === 'heal' || variant === 'loot') {
      pop.vx = fanSign * 14;
      pop.vy = -66;
      pop.gravity = 0;
      pop.lifetime = 0.94;
      pop.apexHang = 0;
    } else if (isCrit || variant === 'crit') {
      pop.vx = fanSign * 26;
      pop.vy = -196;
      pop.gravity = 380;
      pop.lifetime = 1.18;
      pop.apexHang = 0.24;
    } else if (variant === 'spell') {
      pop.vx = fanSign * 44;
      pop.vy = -164;
      pop.gravity = 360;
      pop.lifetime = 0.78;
      pop.apexHang = 0;
    } else if (variant === 'shield') {
      pop.vx = fanSign * 62;
      pop.vy = -132;
      pop.gravity = 380;
      pop.lifetime = 0.66;
      pop.apexHang = 0;
    } else if (variant === 'hurt') {
      pop.vx = -36;
      pop.vy = -142;
      pop.gravity = 360;
      pop.lifetime = 0.76;
      pop.apexHang = 0;
    } else {
      pop.vx = fanSign * 38;
      pop.vy = -148;
      pop.gravity = 390;
      pop.lifetime = 0.72;
      pop.apexHang = 0;
    }

    pop.el.className = `world-pool-node world-damage-pop variant-${variant}${isCrit ? ' is-crit' : ''} is-visible`;
    pop.badgeEl.textContent = critBadgeTr || UI_TEXT_TR.combat.critLabel;
    pop.valEl.textContent = text;
    pop.el.style.opacity = '1';
  }

  reset() {
    this._promptTarget = null;
    this._hideNode(this._promptEl);

    for (const entry of this._enemies.values()) {
      this._enemyPool.release(entry);
    }
    this._enemies.clear();

    this._lockTarget.active = false;
    this._hideNode(this._lockEl);

    this._questTarget.active = false;
    this._hideNode(this._wayfinderEl);

    this._damagePool.releaseAll();
    this._fanMap.clear();
  }

  dispose() {
    this.reset();
    for (let i = 0; i < this._unsubs.length; i++) {
      this._unsubs[i]();
    }
    this._unsubs.length = 0;

    this._promptEl?.remove();
    this._lockEl?.remove();
    this._wayfinderEl?.remove();
    this._enemyPool.dispose();
    this._damagePool.dispose();
  }

  // =========================================================================
  // Pre-Warmed DOM Object Pools (Zero Runtime Allocations)
  // =========================================================================

  _initPools() {
    // 1. Floating Interact Prompt Node
    const promptEl = document.createElement('div');
    promptEl.className = 'world-pool-node world-prompt';
    promptEl.dataset.testid = 'world-interact-prompt';
    promptEl.innerHTML = `<span class="prompt-key">E</span><span class="prompt-text"></span>`;
    this._mount.appendChild(promptEl);
    this._promptEl = promptEl;
    this._promptKeyEl = promptEl.querySelector('.prompt-key');
    this._promptTextEl = promptEl.querySelector('.prompt-text');
    this._hideNode(promptEl);

    // 2. White Target Lock-On Reticle (f13)
    const lockEl = document.createElement('div');
    lockEl.className = 'world-pool-node world-lock-reticle';
    lockEl.innerHTML = `
      <svg viewBox="0 0 40 40" aria-hidden="true">
        <circle cx="20" cy="20" r="14" fill="none" stroke="#ffffff" stroke-width="2.4" stroke-dasharray="14 8" />
        <line x1="20" y1="2" x2="20" y2="9" stroke="#ffffff" stroke-width="2.4" stroke-linecap="round" />
        <line x1="20" y1="31" x2="20" y2="38" stroke="#ffffff" stroke-width="2.4" stroke-linecap="round" />
        <line x1="2" y1="20" x2="9" y2="20" stroke="#ffffff" stroke-width="2.4" stroke-linecap="round" />
        <line x1="31" y1="20" x2="38" y2="20" stroke="#ffffff" stroke-width="2.4" stroke-linecap="round" />
      </svg>`;
    this._mount.appendChild(lockEl);
    this._lockEl = lockEl;
    this._hideNode(lockEl);

    // 3. Offscreen Quest Wayfinder Pill
    const wfEl = document.createElement('div');
    wfEl.className = 'world-pool-node world-wayfinder';
    wfEl.innerHTML = `<span class="wf-icon">🧙</span><span class="wf-arrow">➜</span>`;
    this._mount.appendChild(wfEl);
    this._wayfinderEl = wfEl;
    this._wfIconEl = wfEl.querySelector('.wf-icon');
    this._wfArrowEl = wfEl.querySelector('.wf-arrow');
    this._hideNode(wfEl);

    // 4. Pooled Enemy HP Bars + Yellow '!' Aggro + Dizzy Stars (12 pre-warmed)
    this._enemyPool = new ObjectPool(
      () => {
        const el = document.createElement('div');
        el.className = 'world-pool-node world-enemy-bar';
        el.innerHTML = `
          <div class="enemy-stun-stars" aria-hidden="true">★ ✦ ★</div>
          <div class="enemy-bar-row">
            <div class="enemy-hp-track">
              <div class="enemy-hp-trail"></div>
              <div class="enemy-hp-fill"></div>
            </div>
            <span class="enemy-aggro-bang" aria-hidden="true">!</span>
          </div>
        `;
        this._mount.appendChild(el);
        this._hideNode(el);
        return {
          id: '',
          el,
          fillEl: el.querySelector('.enemy-hp-fill'),
          trailEl: el.querySelector('.enemy-hp-trail'),
          x: 0,
          y: 1.6,
          z: 0,
          height: 1.5,
          hp: 100,
          maxHp: 100,
          isElite: false,
          staggered: false,
          staggerRemain: 0,
          aggroRemain: 0,
          deadRemain: 0,
          revealed: false,
        };
      },
      12,
      {
        maxSize: 16,
        onRelease: (item) => {
          item.id = '';
          item.revealed = false;
          item.staggered = false;
          item.staggerRemain = 0;
          item.aggroRemain = 0;
          item.deadRemain = 0;
          item.el.classList.remove('is-visible', 'is-elite', 'is-staggered', 'has-aggro');
          this._hideNode(item.el);
        },
        onDispose: (item) => item.el.remove(),
      }
    );

    // 5. Pooled Ballistic Damage / Crit / Heal / Loot Popups (28 pre-warmed)
    this._damagePool = new ObjectPool(
      () => {
        const el = document.createElement('div');
        el.className = 'world-pool-node world-damage-pop';
        el.innerHTML = `<span class="dmg-badge"></span><span class="dmg-value"></span>`;
        this._mount.appendChild(el);
        this._hideNode(el);
        return {
          el,
          badgeEl: el.querySelector('.dmg-badge'),
          valEl: el.querySelector('.dmg-value'),
          x: 0,
          y: 0,
          z: 0,
          offsetX: 0,
          offsetY: 0,
          vx: 0,
          vy: 0,
          gravity: 380,
          age: 0,
          lifetime: 0.72,
          apexHang: 0,
          isCrit: false,
          variant: 'melee',
        };
      },
      28,
      {
        maxSize: 36,
        onRelease: (item) => {
          item.el.classList.remove('is-visible', 'is-crit');
          this._hideNode(item.el);
        },
        onDispose: (item) => item.el.remove(),
      }
    );
  }

  // =========================================================================
  // EventBus Subscriptions
  // =========================================================================

  _bindEvents() {
    if (!this._bus) return;

    this._unsubs.push(
      this._bus.on(EVENTS.PLAYER_MOVED, ({ x, y, z } = {}) => {
        if (typeof x === 'number') this._playerPos.x = x;
        if (typeof y === 'number') this._playerPos.y = y + 1.55;
        if (typeof z === 'number') this._playerPos.z = z;
      }),

      this._bus.on(EVENTS.PROXIMITY_CHANGED, ({ nearest } = {}) => {
        if (!nearest) {
          this._promptTarget = null;
          this._hideNode(this._promptEl);
          return;
        }
        const isNew = !this._promptTarget || this._promptTarget.id !== nearest.id;
        this._promptTarget = nearest;
        if (isNew) this._promptAge = 0;

        const type = String(nearest.type || '').toLowerCase();
        const kindClass =
          type.includes('portal') || type.includes('mirror')
            ? 'kind-portal'
            : type.includes('chest') || type.includes('relic')
              ? 'kind-chest'
              : 'kind-sage';

        this._promptKeyEl.textContent = nearest.keyHint || 'E';
        this._promptTextEl.textContent = nearest.labelTr || 'Etkileş';
        this._promptEl.className = `world-pool-node world-prompt ${kindClass}${this._modalSuppressed ? '' : ' is-visible'}`;
        if (this._modalSuppressed) {
          this._hideNode(this._promptEl);
        }
      }),

      this._bus.on(EVENTS.ENEMY_SPAWNED, (payload = {}) => {
        if (!payload.id || payload.id === COMBAT_CONFIG.boss.id) return;
        let entry = this._enemies.get(payload.id);
        if (!entry) {
          entry = this._enemyPool.acquire();
          if (!entry) return;
          this._enemies.set(payload.id, entry);
        }
        entry.id = payload.id;
        entry.x = payload.x ?? 0;
        entry.y = payload.y ?? 0;
        entry.z = payload.z ?? 0;
        entry.height = payload.height ?? 1.55;
        entry.hp = payload.hp ?? 55;
        entry.maxHp = payload.maxHp ?? 55;
        entry.isElite = Boolean(payload.isElite);
        entry.revealed = false;
        entry.deadRemain = 0;
        entry.el.classList.toggle('is-elite', entry.isElite);
        entry.fillEl.style.transform = 'scaleX(1)';
        entry.trailEl.style.transform = 'scaleX(1)';
      }),

      this._bus.on(EVENTS.ENEMY_AGGRO, ({ id, x, y, z } = {}) => {
        const entry = this._enemies.get(id);
        if (!entry) return;
        if (typeof x === 'number') entry.x = x;
        if (typeof y === 'number') entry.y = y;
        if (typeof z === 'number') entry.z = z;
        entry.revealed = true;
        entry.aggroRemain = 1.35;
        entry.el.classList.add('has-aggro');
      }),

      this._bus.on(EVENTS.ENEMY_HP_CHANGED, (payload = {}) => {
        if (!payload.id || payload.id === COMBAT_CONFIG.boss.id) return;
        let entry = this._enemies.get(payload.id);
        if (!entry) {
          entry = this._enemyPool.acquire();
          if (!entry) return;
          entry.id = payload.id;
          entry.height = 1.55;
          this._enemies.set(payload.id, entry);
        }
        if (typeof payload.x === 'number') entry.x = payload.x;
        if (typeof payload.y === 'number') entry.y = payload.y;
        if (typeof payload.z === 'number') entry.z = payload.z;
        if (typeof payload.maxHp === 'number' && payload.maxHp > 0) entry.maxHp = payload.maxHp;
        if (typeof payload.hp === 'number') entry.hp = Math.max(0, payload.hp);
        if (typeof payload.isStaggered === 'boolean') {
          entry.staggered = payload.isStaggered;
          entry.el.classList.toggle('is-staggered', entry.staggered);
        }

        const ratio = entry.maxHp > 0 ? Math.max(0, Math.min(1, entry.hp / entry.maxHp)) : 0;
        if (ratio < 0.999) entry.revealed = true;
        entry.fillEl.style.transform = `scaleX(${ratio.toFixed(4)})`;
        entry.trailEl.style.transform = `scaleX(${ratio.toFixed(4)})`;
      }),

      this._bus.on(EVENTS.ENEMY_STAGGERED, ({ id, durationSec = 1.8, active = true, x, y, z } = {}) => {
        const entry = this._enemies.get(id);
        if (!entry) return;
        if (typeof x === 'number') entry.x = x;
        if (typeof y === 'number') entry.y = y;
        if (typeof z === 'number') entry.z = z;
        entry.staggered = Boolean(active);
        entry.staggerRemain = active ? Math.max(0.4, durationSec) : 0;
        entry.revealed = true;
        entry.el.classList.toggle('is-staggered', entry.staggered);
      }),

      this._bus.on(EVENTS.ENEMY_DIED, ({ id } = {}) => {
        const entry = this._enemies.get(id);
        if (!entry) return;
        entry.hp = 0;
        entry.fillEl.style.transform = 'scaleX(0)';
        entry.deadRemain = 0.22;
      }),

      this._bus.on(EVENTS.COMBAT_AIM_UPDATE, ({ lockedPos } = {}) => {
        if (lockedPos && typeof lockedPos.x === 'number') {
          this._lockTarget.active = true;
          this._lockTarget.x = lockedPos.x;
          this._lockTarget.y = (lockedPos.y ?? 0) + 0.95;
          this._lockTarget.z = lockedPos.z;
        } else {
          this._lockTarget.active = false;
          this._hideNode(this._lockEl);
        }
      }),

      this._bus.on(EVENTS.COMBAT_HIT, (payload = {}) => {
        if (payload.targetId === 'player') return;
        const dmg = Math.round(payload.damage ?? 0);
        if (dmg <= 0) return;

        const isCrit = Boolean(payload.isCrit || payload.d20Roll === 20);
        const dmgType = String(payload.damageType || '').toLowerCase();
        const isShieldHit = Boolean(payload.hitShield) || dmgType === 'shield';
        const variant = isCrit
          ? 'crit'
          : isShieldHit
            ? 'shield'
            : dmgType === 'spell' || dmgType === 'fire' || dmgType === 'arcane'
              ? 'spell'
              : 'melee';

        const badge =
          payload.d20Roll === 20
            ? UI_TEXT_TR.combat.critLabel
            : payload.d20Roll
              ? `KRİTİK! ${payload.d20Roll}`
              : 'KRİTİK!';

        const prefix = variant === 'shield' ? '🛡️ ' : variant === 'spell' ? '✨ ' : '';
        this.spawnFloatingPopup({
          targetId: payload.targetId || 'hit',
          x: payload.x ?? 0,
          y: (payload.y ?? 0.6) + 1.1,
          z: payload.z ?? 0,
          text: `${prefix}${dmg}`,
          variant,
          isCrit,
          critBadgeTr: badge,
        });
      }),

      this._bus.on(EVENTS.PLAYER_DAMAGED, ({ amount = 0 } = {}) => {
        if (amount <= 0) return;
        this.spawnFloatingPopup({
          targetId: 'player',
          x: this._playerPos.x,
          y: this._playerPos.y + 0.2,
          z: this._playerPos.z,
          text: `-${Math.round(amount)}`,
          variant: 'hurt',
        });
      }),

      this._bus.on(EVENTS.PLAYER_HEALED, ({ amount = 0 } = {}) => {
        if (amount <= 0) return;
        this.spawnFloatingPopup({
          targetId: 'player_heal',
          x: this._playerPos.x,
          y: this._playerPos.y + 0.25,
          z: this._playerPos.z,
          text: `+${Math.round(amount)} CAN`,
          variant: 'heal',
        });
      }),

      this._bus.on(EVENTS.LOOT_PICKED_UP, ({ type, value = 1, icon, x, y, z } = {}) => {
        const glyph =
          icon ||
          (type === 'gold' ? '🪙' : type === 'shard' ? '💎' : type === 'mana' ? '💧' : '❤️');
        this.spawnFloatingPopup({
          targetId: `loot_${type}`,
          x: typeof x === 'number' ? x : this._playerPos.x,
          y: (typeof y === 'number' ? y : 0.4) + 1.2,
          z: typeof z === 'number' ? z : this._playerPos.z,
          text: `+${Math.round(value)} ${glyph}`,
          variant: type === 'heal' ? 'heal' : 'loot',
        });
      }),

      this._bus.on(EVENTS.COMBAT_PERFECT_DODGE, ({ x, y, z } = {}) => {
        this.spawnFloatingPopup({
          targetId: 'dodge',
          x: typeof x === 'number' ? x : this._playerPos.x,
          y: (typeof y === 'number' ? y : 0.6) + 1.3,
          z: typeof z === 'number' ? z : this._playerPos.z,
          text: UI_TEXT_TR.combat.perfectDodge,
          variant: 'spell',
        });
      }),

      this._bus.on(EVENTS.QUEST_UPDATED, ({ icon, targetPos } = {}) => {
        if (targetPos && typeof targetPos.x === 'number') {
          this._questTarget.active = true;
          this._questTarget.icon = icon || '✨';
          this._questTarget.x = targetPos.x;
          this._questTarget.y = targetPos.y ?? 1.4;
          this._questTarget.z = targetPos.z;
          this._wfIconEl.textContent = this._questTarget.icon;
        } else {
          this._questTarget.active = false;
          this._hideNode(this._wayfinderEl);
        }
      }),

      this._bus.on(EVENTS.WORLD_SWAPPED, () => {
        this._promptTarget = null;
        this._hideNode(this._promptEl);
        this._lockTarget.active = false;
        this._hideNode(this._lockEl);
        for (const entry of this._enemies.values()) {
          this._enemyPool.release(entry);
        }
        this._enemies.clear();
      }),

      this._bus.on(EVENTS.DIALOGUE_OPEN, () => {
        this._modalSuppressed = true;
        this._hideNode(this._promptEl);
        this._hideNode(this._wayfinderEl);
      }),

      this._bus.on(EVENTS.DIALOGUE_CLOSED, () => {
        const depth = this._uiManager?.getStackDepth?.() ?? 0;
        this._modalSuppressed = depth > 0;
      }),

      this._bus.on(EVENTS.UI_MODAL_STACK_CHANGED, ({ depth = 0 } = {}) => {
        this._modalSuppressed = depth > 0;
        if (this._modalSuppressed) {
          this._hideNode(this._promptEl);
          this._hideNode(this._wayfinderEl);
        }
      }),

      this._bus.on(EVENTS.GAME_RESET, () => {
        this._modalSuppressed = false;
        this.reset();
      })
    );
  }

  // =========================================================================
  // Post-Camera Projection Updates (Strictly transform: translate3d!)
  // =========================================================================

  _updatePrompt(dt, camera, vw, vh) {
    if (!this._promptTarget || this._modalSuppressed) {
      this._hideNode(this._promptEl);
      return;
    }
    this._promptAge += dt;

    const t = this._promptTarget;
    const anchorY = (typeof t.y === 'number' ? t.y : 0) + 2.05;
    const out = projectWorldToScreen(t.x ?? 0, anchorY, t.z ?? 0, camera, vw, vh, this._projOut);

    if (!out.visible) {
      this._hideNode(this._promptEl);
      return;
    }

    // Spring pop-in (0.45 -> 1.12 -> 1.0 over 260ms) + smooth vertical sine bob
    let popScale = 1.0;
    if (this._promptAge < 0.26) {
      const u = this._promptAge / 0.26;
      popScale = u < 0.65 ? 0.45 + (u / 0.65) * 0.68 : 1.13 - ((u - 0.65) / 0.35) * 0.13;
    }
    const bobPx = Math.sin(this._realTime * 5.0) * 4.2;
    const cx = Math.max(76, Math.min(vw - 76, out.x));
    const cy = Math.max(58, Math.min(vh - 76, out.y + bobPx));
    const finalScale = out.scale * popScale;

    this._promptEl.classList.add('is-visible');
    this._promptEl.style.opacity = '1';
    this._promptEl.style.transform = `translate3d(${cx.toFixed(1)}px, ${cy.toFixed(1)}px, 0) translate(-50%, -100%) scale(${finalScale.toFixed(3)})`;
  }

  _updateEnemies(dt, camera, vw, vh) {
    if (this._enemies.size === 0) return;

    for (const [id, entry] of this._enemies) {
      if (entry.aggroRemain > 0) {
        entry.aggroRemain -= dt;
        if (entry.aggroRemain <= 0) {
          entry.el.classList.remove('has-aggro');
        }
      }

      if (entry.staggered && entry.staggerRemain > 0) {
        entry.staggerRemain -= dt;
        if (entry.staggerRemain <= 0) {
          entry.staggered = false;
          entry.el.classList.remove('is-staggered');
        }
      }

      if (entry.deadRemain > 0) {
        entry.deadRemain -= dt;
        entry.el.style.opacity = `${Math.max(0, entry.deadRemain / 0.22).toFixed(2)}`;
        if (entry.deadRemain <= 0) {
          this._enemyPool.release(entry);
          this._enemies.delete(id);
          continue;
        }
      } else {
        entry.el.style.opacity = '1';
      }

      if (!entry.revealed) {
        this._hideNode(entry.el);
        continue;
      }

      const out = projectWorldToScreen(
        entry.x,
        entry.y + entry.height + 0.42,
        entry.z,
        camera,
        vw,
        vh,
        this._projOut
      );
      if (!out.visible) {
        this._hideNode(entry.el);
        continue;
      }

      entry.el.classList.add('is-visible');
      entry.el.style.transform = `translate3d(${out.x.toFixed(1)}px, ${out.y.toFixed(1)}px, 0) translate(-50%, -100%) scale(${out.scale.toFixed(3)})`;
    }
  }

  _updateLockReticle(camera, vw, vh) {
    if (!this._lockTarget.active) return;
    const out = projectWorldToScreen(
      this._lockTarget.x,
      this._lockTarget.y,
      this._lockTarget.z,
      camera,
      vw,
      vh,
      this._projOut
    );
    if (!out.visible) {
      this._hideNode(this._lockEl);
      return;
    }
    this._lockEl.classList.add('is-visible');
    this._lockEl.style.transform = `translate3d(${out.x.toFixed(1)}px, ${out.y.toFixed(1)}px, 0) translate(-50%, -50%) scale(${out.scale.toFixed(3)})`;
  }

  _updateDamagePops(dt, camera, vw, vh) {
    this._damagePool.forEachActive((pop) => {
      pop.age += dt;
      if (pop.age >= pop.lifetime) {
        this._damagePool.release(pop);
        return;
      }

      // Ballistic integration with 240ms apex hang-time plateau on Crits / Nat-20
      let g = pop.gravity;
      if (pop.apexHang > 0 && pop.vy > -35 && pop.vy < 45 && pop.age < 0.62) {
        g = 52;
      }
      pop.offsetX += pop.vx * dt;
      pop.offsetY += pop.vy * dt;
      pop.vy += g * dt;

      const out = projectWorldToScreen(pop.x, pop.y, pop.z, camera, vw, vh, this._projOut);
      if (!out.inFront) {
        this._hideNode(pop.el);
        return;
      }

      const sx = out.x + pop.offsetX;
      const sy = out.y + pop.offsetY;

      // Elastic scale curve
      let s = 1.0;
      if (pop.isCrit) {
        if (pop.age < 0.12) {
          s = 0.4 + (pop.age / 0.12) * 1.15;
        } else if (pop.age < 0.24) {
          s = 1.55 - ((pop.age - 0.12) / 0.12) * 0.45;
        } else {
          s = 1.1;
        }
      } else if (pop.age < 0.12) {
        s = 1.42 - (pop.age / 0.12) * 0.42;
      }

      const fadeStart = pop.lifetime * 0.68;
      const opacity =
        pop.age > fadeStart ? Math.max(0, 1 - (pop.age - fadeStart) / (pop.lifetime - fadeStart)) : 1;

      pop.el.classList.add('is-visible');
      pop.el.style.opacity = opacity.toFixed(3);
      pop.el.style.transform = `translate3d(${sx.toFixed(1)}px, ${sy.toFixed(1)}px, 0) translate(-50%, -100%) scale(${(s * out.scale).toFixed(3)})`;
    });
  }

  _updateWayfinder(camera, vw, vh) {
    if (!this._questTarget.active || this._modalSuppressed) {
      this._hideNode(this._wayfinderEl);
      return;
    }

    const out = projectWorldToScreen(
      this._questTarget.x,
      this._questTarget.y,
      this._questTarget.z,
      camera,
      vw,
      vh,
      this._projOut
    );

    if (out.visible) {
      this._hideNode(this._wayfinderEl);
      return;
    }

    const cx = vw * 0.5;
    const cy = vh * 0.5;
    let dx = out.x - cx;
    let dy = out.y - cy;
    if (!out.inFront) {
      dx = -dx;
      dy = -dy;
    }

    const angle = Math.atan2(dy, dx);
    const marginX = vw <= 680 ? 44 : 62;
    const marginY = vh <= 500 ? 52 : 76;
    const rx = Math.max(40, cx - marginX);
    const ry = Math.max(40, cy - marginY);

    const ex = cx + Math.cos(angle) * rx;
    const ey = cy + Math.sin(angle) * ry;
    const deg = (angle * 180) / Math.PI;

    this._wayfinderEl.classList.add('is-visible');
    this._wfArrowEl.style.transform = `rotate(${deg.toFixed(1)}deg)`;
    this._wayfinderEl.style.transform = `translate3d(${ex.toFixed(1)}px, ${ey.toFixed(1)}px, 0) translate(-50%, -50%)`;
  }

  _hideNode(el) {
    if (!el) return;
    el.classList.remove('is-visible');
    el.style.transform = 'translate3d(-9999px, -9999px, 0)';
  }
}
