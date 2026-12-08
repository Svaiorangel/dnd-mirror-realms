/**
 * Strictly event-driven CombatHud (zero per-frame DOM string thrashing).
 *
 * Features (Acornia: Mirror Worlds Traits #9 & #14, frames f12/f13/f16-f19):
 * - Top-Left: Dimension Badge + Frosted Cream Heart Tray (full/half/empty) + Smooth White-Drain HP + Mana + D20 Crit Crystal Gauge
 * - Top-Center: Quest Banner with tilted yellow '!' OR Coral-Pink Voronoi-Cracking Boss Shield & Boss HP Bar (auto-mutually-exclusive!)
 * - Top-Right: Gold & Mirror Shard Counters, Mute Button, Settings Gear, Combo Pill
 * - Bottom-Left: Fading Loot Pickup Feed (+15 Altın, Ayna Parçası +1)
 * - Bottom-Center: Desktop 6-Slot Cream Action Hotbar (WASD hint + LMB/RMB/Shift/Q/E/R)
 */

import { EVENTS } from '../core/EventBus.js';
import { INTENTS } from '../core/InputManager.js';
import { COMBAT_CONFIG, QUESTS, UI_TEXT_TR, WORLD_IDS } from '../data/gameConfig.js';
import { bindTap } from './tapHelper.js';

function createHeartSvg(idIndex) {
  return `
<svg class="hud-heart" data-heart-idx="${idIndex}" viewBox="0 0 24 24" aria-hidden="true">
  <defs>
    <clipPath id="heartHalfClip-${idIndex}">
      <rect x="0" y="0" width="12" height="24" />
    </clipPath>
  </defs>
  <path class="heart-bg" d="M12 21.35l-1.45-1.32C5.4 15.36 2 12.28 2 8.5 2 5.42 4.42 3 7.5 3c1.74 0 3.41.81 4.5 2.09C13.09 3.81 14.76 3 16.5 3 19.58 3 22 5.42 22 8.5c0 3.78-3.4 6.86-8.55 11.54L12 21.35z" fill="#cbb7a8" stroke="#5e1d40" stroke-width="1.6" />
  <path class="heart-full" d="M12 21.35l-1.45-1.32C5.4 15.36 2 12.28 2 8.5 2 5.42 4.42 3 7.5 3c1.74 0 3.41.81 4.5 2.09C13.09 3.81 14.76 3 16.5 3 19.58 3 22 5.42 22 8.5c0 3.78-3.4 6.86-8.55 11.54L12 21.35z" fill="#e83b5e" stroke="#5e1d40" stroke-width="1.6" />
  <path class="heart-half" clip-path="url(#heartHalfClip-${idIndex})" d="M12 21.35l-1.45-1.32C5.4 15.36 2 12.28 2 8.5 2 5.42 4.42 3 7.5 3c1.74 0 3.41.81 4.5 2.09C13.09 3.81 14.76 3 16.5 3 19.58 3 22 5.42 22 8.5c0 3.78-3.4 6.86-8.55 11.54L12 21.35z" fill="#e83b5e" stroke="#5e1d40" stroke-width="1.6" style="display:none" />
  <ellipse cx="7.8" cy="7.5" rx="2.1" ry="1.2" transform="rotate(-25 7.8 7.5)" fill="#ffffff" opacity="0.55" />
</svg>`;
}

function createVoronoiCrackSvg() {
  return `
<svg class="boss-shield-voronoi" viewBox="0 0 400 20" preserveAspectRatio="none" aria-hidden="true">
  <g stroke="#fff8e8" stroke-width="1.6" fill="none" stroke-linecap="round" stroke-linejoin="round">
    <polyline points="28,0 44,11 66,4 88,16 112,7 136,19" />
    <polyline points="44,11 32,20" />
    <polyline points="88,16 102,20" />
    <polyline points="148,0 168,10 198,4 218,15 246,8 268,20" />
    <polyline points="168,10 156,20" />
    <polyline points="218,15 204,20" />
    <polyline points="274,0 296,11 326,5 348,16 376,6 392,18" />
    <polyline points="296,11 284,20" />
    <polyline points="348,16 360,20" />
  </g>
</svg>`;
}

export class CombatHud {
  /**
   * @param {object} [options]
   * @param {import('../core/EventBus.js').EventBus | null} [options.bus=null]
   * @param {import('./UIManager.js').UIManager | null} [options.uiManager=null]
   * @param {import('../core/InputManager.js').InputManager | null} [options.inputManager=null]
   * @param {HTMLElement | null} [options.container=null]
   */
  constructor({ bus = null, uiManager = null, inputManager = null, container = null } = {}) {
    this._bus = bus;
    this._uiManager = uiManager;
    this._inputManager = inputManager;
    this._mount = container || uiManager?.layers?.hud || document.body;

    const ps = COMBAT_CONFIG.playerStats;
    this._stats = {
      hp: ps.maxHp,
      maxHp: ps.maxHp,
      mana: ps.maxMana,
      maxMana: ps.maxMana,
      gold: 0,
      shards: 0,
      combo: 0,
      d20Charge01: 0,
    };

    this._boss = {
      active: false,
      nameTr: COMBAT_CONFIG.boss.nameTr,
      hp: COMBAT_CONFIG.boss.maxHp,
      maxHp: COMBAT_CONFIG.boss.maxHp,
      shieldHp: COMBAT_CONFIG.boss.p1ShieldMax,
      maxShieldHp: COMBAT_CONFIG.boss.p1ShieldMax,
      phase: 1,
      cracked01: 0,
      vulnerable: false,
    };

    this._activeWorld = WORLD_IDS.LIGHT_SANCTUARY;
    this._muted = false;
    this._unsubs = [];
    this._unbinds = [];
    this._lootNodes = [];
    this._hurtShakeTimer = null;

    this._buildDOM();
    this._bindEvents();

    // Seed initial state once on mount (zero per-frame polling!)
    this.setWorld(WORLD_IDS.LIGHT_SANCTUARY);
    this.updatePlayerStats(this._stats);
    this.setQuest(QUESTS.TALK_TO_SAGE);
  }

  // =========================================================================
  // Public Event-Driven Setters
  // =========================================================================

  setWorld(worldId) {
    const isMirror = worldId === WORLD_IDS.SHADOW_MIRROR || worldId === 'mirror';
    this._activeWorld = isMirror ? WORLD_IDS.SHADOW_MIRROR : WORLD_IDS.LIGHT_SANCTUARY;
    const meta = UI_TEXT_TR.worlds[this._activeWorld];
    this._dimBadge.textContent = meta
      ? meta.badgeTr
      : isMirror
        ? '🪞 Gölge Aynası'
        : '☀️ Işık Meydanı';

    this._dimBadge.classList.remove('is-popping');
    void this._dimBadge.offsetWidth;
    this._dimBadge.classList.add('is-popping');
  }

  updatePlayerStats({ hp, maxHp, mana, maxMana, gold, shards, combo, d20Charge01 } = {}) {
    const prevHp = this._stats.hp;
    const prevGold = this._stats.gold;
    const prevShards = this._stats.shards;

    if (typeof maxHp === 'number' && maxHp > 0) this._stats.maxHp = maxHp;
    if (typeof hp === 'number') this._stats.hp = Math.max(0, Math.min(this._stats.maxHp, hp));
    if (typeof maxMana === 'number' && maxMana > 0) this._stats.maxMana = maxMana;
    if (typeof mana === 'number') this._stats.mana = Math.max(0, Math.min(this._stats.maxMana, mana));
    if (typeof gold === 'number') this._stats.gold = Math.max(0, Math.round(gold));
    if (typeof shards === 'number') this._stats.shards = Math.max(0, Math.round(shards));
    if (typeof combo === 'number') this._stats.combo = Math.max(0, Math.round(combo));
    if (typeof d20Charge01 === 'number') {
      this._stats.d20Charge01 = Math.max(0, Math.min(1, d20Charge01));
    }

    const hpRatio = this._stats.maxHp > 0 ? this._stats.hp / this._stats.maxHp : 0;
    const mpRatio = this._stats.maxMana > 0 ? this._stats.mana / this._stats.maxMana : 0;
    const d20Ratio = this._stats.d20Charge01;

    this._hpFill.style.transform = `scaleX(${hpRatio.toFixed(4)})`;
    this._hpTrail.style.transform = `scaleX(${hpRatio.toFixed(4)})`;
    this._hpVal.textContent = `${Math.ceil(this._stats.hp)}/${Math.round(this._stats.maxHp)}`;

    this._mpFill.style.transform = `scaleX(${mpRatio.toFixed(4)})`;
    this._mpVal.textContent = `${Math.floor(this._stats.mana)}/${Math.round(this._stats.maxMana)}`;

    this._d20Fill.style.transform = `scaleX(${d20Ratio.toFixed(4)})`;
    const d20Ready = d20Ratio >= 0.999;
    this._d20Row.classList.toggle('is-ready', d20Ready);
    this._d20Val.textContent = d20Ready ? UI_TEXT_TR.combat.d20Ready : `${Math.round(d20Ratio * 100)}%`;

    const d20Slot = this._hotbarSlots.get('d20');
    if (d20Slot) {
      d20Slot.el.classList.toggle('is-ready-gold', d20Ready);
    }

    this._updateHearts(this._stats.hp, this._stats.maxHp, this._stats.hp !== prevHp);

    if (this._stats.hp < prevHp) {
      this._triggerHurtShake();
    }

    if (this._stats.gold !== prevGold || this._goldVal.textContent === '') {
      this._goldVal.textContent = String(this._stats.gold);
      if (this._stats.gold > prevGold) this._popEl(this._goldPill);
    }

    if (this._stats.shards !== prevShards || this._shardVal.textContent === '') {
      this._shardVal.textContent = String(this._stats.shards);
      if (this._stats.shards > prevShards) this._popEl(this._shardPill);
    }

    if (typeof combo === 'number') {
      this.setCombo(this._stats.combo, 1);
    }
  }

  setCooldowns({ spell01 = 0, dash01 = 0, mirror01 = 0, comboStep = 0 } = {}) {
    this._setHotbarCooldown('spell', spell01);
    this._setHotbarCooldown('dash', dash01);
    this._setHotbarCooldown('mirror', mirror01);

    for (let i = 0; i < this._comboPips.length; i++) {
      this._comboPips[i].classList.toggle('is-lit', i < comboStep);
    }
  }

  setCombo(count, timer01 = 1) {
    const active = count >= 2;
    this._comboPill.classList.toggle('is-active', active);
    if (!active) return;

    const nextText = `${count}${UI_TEXT_TR.combat.comboSuffix}`;
    if (this._comboText.textContent !== nextText) {
      this._comboText.textContent = nextText;
      this._popEl(this._comboPill);
    }
    this._comboTimerFill.style.transform = `scaleX(${Math.max(0, Math.min(1, timer01)).toFixed(3)})`;
  }

  setQuest({ icon = '🧙', titleTr = '', hintTr = '' } = {}) {
    if (!titleTr) return;
    this._questIconGlyph.textContent = icon;
    this._questTitle.textContent = titleTr;
    this._questHint.textContent = hintTr || '';
    this._popEl(this._questBanner);
  }

  setBossState({
    active = true,
    nameTr,
    hp,
    maxHp,
    shieldHp,
    maxShieldHp,
    phase,
    cracked01,
    vulnerable,
  } = {}) {
    this._boss.active = Boolean(active);
    if (nameTr) this._boss.nameTr = nameTr;
    if (typeof maxHp === 'number' && maxHp > 0) this._boss.maxHp = maxHp;
    if (typeof hp === 'number') this._boss.hp = Math.max(0, Math.min(this._boss.maxHp, hp));
    if (typeof maxShieldHp === 'number' && maxShieldHp > 0) this._boss.maxShieldHp = maxShieldHp;
    if (typeof shieldHp === 'number') {
      this._boss.shieldHp = Math.max(0, Math.min(this._boss.maxShieldHp, shieldHp));
    }
    if (typeof phase === 'number') this._boss.phase = phase;
    if (typeof cracked01 === 'number') this._boss.cracked01 = Math.max(0, Math.min(1, cracked01));
    if (typeof vulnerable === 'boolean') this._boss.vulnerable = vulnerable;

    this._bossBar.classList.toggle('is-active', this._boss.active);
    this._questBanner.classList.toggle('is-hidden', this._boss.active);
    if (!this._boss.active) return;

    this._bossNameEl.textContent = this._boss.nameTr;
    this._bossPhaseEl.textContent = this._boss.phase >= 2 ? 'FAZ 2' : 'FAZ 1';
    this._bossBar.classList.toggle('is-phase-2', this._boss.phase >= 2);
    this._bossBar.classList.toggle('is-vulnerable', this._boss.vulnerable);

    const hpRatio = this._boss.maxHp > 0 ? this._boss.hp / this._boss.maxHp : 0;
    this._bossHpFill.style.transform = `scaleX(${hpRatio.toFixed(4)})`;
    this._bossHpTrail.style.transform = `scaleX(${hpRatio.toFixed(4)})`;
    this._bossHpText.textContent = `${Math.ceil(this._boss.hp)} / ${Math.round(this._boss.maxHp)}`;

    const shieldRatio =
      this._boss.maxShieldHp > 0 ? this._boss.shieldHp / this._boss.maxShieldHp : 0;
    const isShattered = this._boss.shieldHp <= 0;
    this._bossShieldWrap.classList.toggle('is-shattered', isShattered);
    this._bossShieldFill.style.transform = `scaleX(${shieldRatio.toFixed(4)})`;

    let crackStage = '0';
    if (!isShattered) {
      if (this._boss.cracked01 >= 0.65 || shieldRatio <= 0.34) {
        crackStage = '2';
      } else if (this._boss.cracked01 >= 0.3 || shieldRatio <= 0.67) {
        crackStage = '1';
      }
    }
    this._bossShieldWrap.dataset.crackStage = crackStage;
  }

  triggerBossShieldShatter() {
    this._boss.shieldHp = 0;
    this._boss.vulnerable = true;
    this.setBossState({ active: this._boss.active, shieldHp: 0, vulnerable: true });

    // Spawn 8 spinning pink/white diamond shards directly off the shield bar
    this._bossShardBurst.innerHTML = '';
    const offsets = [
      [-110, -28, -140],
      [-72, 26, -85],
      [-34, -36, -120],
      [-10, 32, 95],
      [22, -32, 110],
      [58, 28, 130],
      [94, -24, 155],
      [124, 22, -160],
    ];
    for (let i = 0; i < offsets.length; i++) {
      const chip = document.createElement('span');
      chip.className = 'boss-shard-chip';
      chip.style.setProperty('--sx', `${offsets[i][0]}px`);
      chip.style.setProperty('--sy', `${offsets[i][1]}px`);
      chip.style.setProperty('--sr', `${offsets[i][2]}deg`);
      this._bossShardBurst.appendChild(chip);
    }
    setTimeout(() => {
      if (this._bossShardBurst) this._bossShardBurst.innerHTML = '';
    }, 460);
  }

  pushLootFeed({ type = 'gold', value = 1, itemTr = '', icon = '' } = {}) {
    const labelMap = {
      gold: { icon: '🪙', label: 'Altın' },
      shard: { icon: '💎', label: 'Ayna Parçası' },
      heal: { icon: '❤️', label: 'Can' },
      mana: { icon: '💧', label: 'Mana' },
    };
    const fallback = labelMap[type] || { icon: '✨', label: 'Ganimet' };
    const glyph = icon || fallback.icon;
    const text = itemTr || fallback.label;

    const item = document.createElement('div');
    item.className = `hud-loot-item type-${type}`;

    const iconEl = document.createElement('span');
    iconEl.textContent = glyph;

    const deltaEl = document.createElement('span');
    deltaEl.className = 'loot-delta tabular-nums';
    deltaEl.textContent = `+${Math.round(value)}`;

    const nameEl = document.createElement('span');
    nameEl.textContent = text;

    item.append(iconEl, deltaEl, nameEl);
    this._lootFeed.appendChild(item);
    this._lootNodes.push(item);

    while (this._lootNodes.length > 4) {
      const oldest = this._lootNodes.shift();
      oldest?.remove();
    }

    setTimeout(() => {
      item.classList.add('is-fading');
      setTimeout(() => {
        item.remove();
        const idx = this._lootNodes.indexOf(item);
        if (idx !== -1) this._lootNodes.splice(idx, 1);
      }, 340);
    }, 3100);
  }

  setMuteState(muted) {
    this._muted = Boolean(muted);
    this._muteBtn.textContent = this._muted ? '🔇' : '🔊';
    this._muteBtn.setAttribute('aria-pressed', String(this._muted));
    this._muteBtn.setAttribute('aria-label', this._muted ? 'Sesi Aç' : 'Sessize Al');
  }

  update(_realDt) {
    // Strictly event-driven — zero per-frame DOM writes
  }

  reset() {
    const ps = COMBAT_CONFIG.playerStats;
    this._stats = {
      hp: ps.maxHp,
      maxHp: ps.maxHp,
      mana: ps.maxMana,
      maxMana: ps.maxMana,
      gold: 0,
      shards: 0,
      combo: 0,
      d20Charge01: 0,
    };
    this.updatePlayerStats(this._stats);
    this.setCooldowns({ spell01: 0, dash01: 0, mirror01: 0, comboStep: 0 });
    this.setCombo(0, 0);
    this.setBossState({ active: false });
    this.setWorld(WORLD_IDS.LIGHT_SANCTUARY);
    this.setQuest(QUESTS.TALK_TO_SAGE);

    const interactSlot = this._hotbarSlots.get('interact');
    interactSlot?.el.classList.remove('is-highlighted');

    for (let i = 0; i < this._lootNodes.length; i++) {
      this._lootNodes[i].remove();
    }
    this._lootNodes.length = 0;
  }

  dispose() {
    if (this._hurtShakeTimer) clearTimeout(this._hurtShakeTimer);
    for (let i = 0; i < this._unsubs.length; i++) {
      this._unsubs[i]();
    }
    this._unsubs.length = 0;

    for (let i = 0; i < this._unbinds.length; i++) {
      this._unbinds[i]();
    }
    this._unbinds.length = 0;

    this._rootFragEls.forEach((el) => el.remove());
  }

  // =========================================================================
  // Internal Builders & Event Subscriptions
  // =========================================================================

  _buildDOM() {
    const heartCount = Math.max(
      1,
      Math.round(COMBAT_CONFIG.playerStats.maxHp / COMBAT_CONFIG.playerStats.hpPerHeart)
    );
    let heartsHtml = '';
    for (let i = 0; i < heartCount; i++) {
      heartsHtml += createHeartSvg(i);
    }

    // 1. TOP-LEFT
    const topLeft = document.createElement('div');
    topLeft.className = 'hud-top-left';
    topLeft.innerHTML = `
      <div class="hud-dimension-pill hud-surface" data-testid="dimension-badge">☀️ Işık Mabedi</div>
      <div class="hud-vitals-card">
        <div class="hud-heart-tray" aria-label="Can Kalpleri">${heartsHtml}</div>
        <div class="hud-bar-row">
          <span class="hud-bar-icon" aria-hidden="true">❤️</span>
          <div class="hud-bar-track">
            <div class="hud-bar-trail hp-trail"></div>
            <div class="hud-bar-fill hp-fill"></div>
          </div>
          <span class="hud-bar-val hp-val tabular-nums">120/120</span>
        </div>
        <div class="hud-bar-row">
          <span class="hud-bar-icon" aria-hidden="true">💧</span>
          <div class="hud-bar-track">
            <div class="hud-bar-fill mp-fill"></div>
          </div>
          <span class="hud-bar-val mp-val tabular-nums">60/60</span>
        </div>
        <div class="hud-bar-row hud-d20-row">
          <span class="hud-bar-icon" aria-hidden="true">🎲</span>
          <div class="hud-bar-track">
            <div class="hud-bar-fill d20-fill"></div>
          </div>
          <span class="hud-bar-val d20-val tabular-nums">0%</span>
        </div>
      </div>
    `;

    // 2. TOP-CENTER (Quest Banner + Voronoi Boss Shield & HP Bar)
    const topCenter = document.createElement('div');
    topCenter.className = 'hud-top-center';
    topCenter.innerHTML = `
      <div class="hud-quest-banner hud-surface" role="status" aria-live="polite" data-testid="quest-banner">
        <div class="hud-quest-icon">
          <span class="quest-icon-glyph">🧙</span>
          <span class="hud-quest-bang" aria-hidden="true">!</span>
        </div>
        <div class="hud-quest-copy">
          <div class="hud-quest-title"></div>
          <div class="hud-quest-hint"></div>
        </div>
      </div>
      <div class="hud-boss-bar" data-testid="boss-bar" aria-live="polite">
        <div class="hud-boss-header">
          <span class="hud-boss-name">${COMBAT_CONFIG.boss.nameTr}</span>
          <span class="hud-boss-phase">FAZ 1</span>
        </div>
        <div class="boss-shield-wrap" data-crack-stage="0">
          <div class="boss-shield-fill"></div>
          ${createVoronoiCrackSvg()}
          <span class="boss-shield-label">🛡️ ${UI_TEXT_TR.combat.bossShieldLabel}</span>
        </div>
        <div class="boss-hp-track">
          <div class="boss-hp-trail"></div>
          <div class="boss-hp-fill"></div>
          <span class="boss-hp-text tabular-nums">420 / 420</span>
        </div>
        <div class="boss-shard-burst" aria-hidden="true"></div>
      </div>
    `;

    // 3. TOP-RIGHT (Gold, Shards, Mute, Settings, Combo)
    const topRight = document.createElement('div');
    topRight.className = 'hud-top-right';
    topRight.innerHTML = `
      <div class="hud-top-right-row">
        <div class="hud-currency-pill hud-surface hud-gold-pill" aria-label="Altın">
          <span aria-hidden="true">🪙</span>
          <span class="hud-gold-val tabular-nums">0</span>
        </div>
        <div class="hud-currency-pill hud-surface hud-shard-pill" aria-label="Ayna Parçası">
          <span aria-hidden="true">💎</span>
          <span class="hud-shard-val tabular-nums">0</span>
        </div>
        <button type="button" class="hud-icon-btn hud-surface hud-mute-btn" aria-label="Sessize Al" aria-pressed="false">🔊</button>
        <button type="button" class="hud-icon-btn hud-surface hud-settings-btn" aria-label="Ayarlar">⚙️</button>
      </div>
      <div class="hud-combo-pill" aria-live="polite">
        <span class="hud-combo-text">2x KOMBO!</span>
        <div class="hud-combo-timer"><div class="hud-combo-timer-fill"></div></div>
      </div>
    `;

    // 4. BOTTOM-LEFT (Fading Loot Pickup Feed)
    const lootFeed = document.createElement('div');
    lootFeed.className = 'hud-loot-feed';
    lootFeed.setAttribute('aria-live', 'polite');

    // 5. BOTTOM-CENTER (Desktop 6-Slot Cream Action Hotbar)
    const hotbarWrap = document.createElement('div');
    hotbarWrap.className = 'hud-desktop-hotbar-wrap';
    hotbarWrap.innerHTML = `
      <div class="hud-move-hint"><kbd>WASD</kbd> Hareket</div>
      <div class="hud-hotbar-dock" role="toolbar" aria-label="Aksiyon Çubuğu"></div>
    `;

    const dock = hotbarWrap.querySelector('.hud-hotbar-dock');
    this._hotbarSlots = new Map();
    this._comboPips = [];

    const slotsConfig = UI_TEXT_TR.hotbar;
    for (let i = 0; i < slotsConfig.length; i++) {
      const s = slotsConfig[i];
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'hotbar-slot';
      btn.dataset.action = s.action;
      btn.setAttribute('aria-label', `${s.labelTr} (${s.keyTr})`);
      btn.innerHTML = `
        <span class="hotbar-keycap">${s.keyTr}</span>
        <span class="hotbar-icon" aria-hidden="true">${s.icon}</span>
        <span class="hotbar-label">${s.labelTr}</span>
        <span class="hotbar-cd-veil" aria-hidden="true"></span>
        ${
          s.action === 'attack'
            ? '<span class="hotbar-combo-pips" aria-hidden="true"><i class="hotbar-pip"></i><i class="hotbar-pip"></i><i class="hotbar-pip"></i></span>'
            : ''
        }
      `;

      dock.appendChild(btn);
      const cdVeil = btn.querySelector('.hotbar-cd-veil');
      this._hotbarSlots.set(s.action, { el: btn, cdVeil });

      if (s.action === 'attack') {
        this._comboPips = Array.from(btn.querySelectorAll('.hotbar-pip'));
      }

      const intentName = INTENTS[s.action.toUpperCase()] || s.action;
      this._unbinds.push(
        bindTap(btn, () => {
          if (this._inputManager) {
            this._inputManager.triggerAction(intentName, 'keyboard');
            setTimeout(() => this._inputManager?.releaseAction(intentName, 'keyboard'), 60);
          } else if (this._bus) {
            this._bus.emit(EVENTS.INPUT_ACTION, {
              action: intentName,
              source: 'keyboard',
              phase: 'press',
            });
          }
        })
      );
    }

    this._mount.append(topLeft, topCenter, topRight, lootFeed, hotbarWrap);
    this._rootFragEls = [topLeft, topCenter, topRight, lootFeed, hotbarWrap];

    // Cache DOM refs
    this._dimBadge = topLeft.querySelector('.hud-dimension-pill');
    this._vitalsCard = topLeft.querySelector('.hud-vitals-card');
    this._hearts = Array.from(topLeft.querySelectorAll('.hud-heart')).map((svg) => ({
      svg,
      full: svg.querySelector('.heart-full'),
      half: svg.querySelector('.heart-half'),
      state: 'full',
    }));
    this._hpTrail = topLeft.querySelector('.hp-trail');
    this._hpFill = topLeft.querySelector('.hp-fill');
    this._hpVal = topLeft.querySelector('.hp-val');
    this._mpFill = topLeft.querySelector('.mp-fill');
    this._mpVal = topLeft.querySelector('.mp-val');
    this._d20Row = topLeft.querySelector('.hud-d20-row');
    this._d20Fill = topLeft.querySelector('.d20-fill');
    this._d20Val = topLeft.querySelector('.d20-val');

    this._questBanner = topCenter.querySelector('.hud-quest-banner');
    this._questIconGlyph = topCenter.querySelector('.quest-icon-glyph');
    this._questTitle = topCenter.querySelector('.hud-quest-title');
    this._questHint = topCenter.querySelector('.hud-quest-hint');

    this._bossBar = topCenter.querySelector('.hud-boss-bar');
    this._bossNameEl = topCenter.querySelector('.hud-boss-name');
    this._bossPhaseEl = topCenter.querySelector('.hud-boss-phase');
    this._bossShieldWrap = topCenter.querySelector('.boss-shield-wrap');
    this._bossShieldFill = topCenter.querySelector('.boss-shield-fill');
    this._bossHpTrail = topCenter.querySelector('.boss-hp-trail');
    this._bossHpFill = topCenter.querySelector('.boss-hp-fill');
    this._bossHpText = topCenter.querySelector('.boss-hp-text');
    this._bossShardBurst = topCenter.querySelector('.boss-shard-burst');

    this._goldPill = topRight.querySelector('.hud-gold-pill');
    this._goldVal = topRight.querySelector('.hud-gold-val');
    this._shardPill = topRight.querySelector('.hud-shard-pill');
    this._shardVal = topRight.querySelector('.hud-shard-val');
    this._muteBtn = topRight.querySelector('.hud-mute-btn');
    this._settingsBtn = topRight.querySelector('.hud-settings-btn');
    this._comboPill = topRight.querySelector('.hud-combo-pill');
    this._comboText = topRight.querySelector('.hud-combo-text');
    this._comboTimerFill = topRight.querySelector('.hud-combo-timer-fill');

    this._lootFeed = lootFeed;

    this._unbinds.push(
      bindTap(this._muteBtn, () => {
        if (this._uiManager) {
          this._uiManager.toggleMute();
        } else {
          this.setMuteState(!this._muted);
          this._bus?.emit(EVENTS.SETTINGS_CHANGED, { muted: this._muted });
        }
      }),
      bindTap(this._settingsBtn, () => {
        this._uiManager?.toggleSettings();
      })
    );
  }

  _bindEvents() {
    if (!this._bus) return;

    this._unsubs.push(
      this._bus.on(EVENTS.WORLD_SWAPPED, ({ worldId } = {}) => {
        this.setWorld(worldId);
      }),

      this._bus.on(EVENTS.PLAYER_STATS_CHANGED, (payload) => {
        this.updatePlayerStats(payload);
      }),

      this._bus.on(EVENTS.PLAYER_DAMAGED, ({ hp, maxHp } = {}) => {
        this.updatePlayerStats({ hp, maxHp });
        this._triggerHurtShake();
      }),

      this._bus.on(EVENTS.PLAYER_HEALED, ({ hp, maxHp } = {}) => {
        this.updatePlayerStats({ hp, maxHp });
      }),

      this._bus.on(EVENTS.PLAYER_COOLDOWNS_CHANGED, (payload) => {
        this.setCooldowns(payload);
      }),

      this._bus.on(EVENTS.COMBAT_COMBO_CHANGED, ({ count = 0, timer01 = 0 } = {}) => {
        this.setCombo(count, timer01);
      }),

      this._bus.on(EVENTS.QUEST_UPDATED, (payload) => {
        this.setQuest(payload);
      }),

      this._bus.on(EVENTS.PROXIMITY_CHANGED, ({ nearest } = {}) => {
        const interactSlot = this._hotbarSlots.get('interact');
        if (interactSlot) {
          interactSlot.el.classList.toggle('is-highlighted', Boolean(nearest));
        }
      }),

      this._bus.on(EVENTS.LOOT_PICKED_UP, (payload = {}) => {
        this.pushLootFeed(payload);
        if (payload.type === 'gold') {
          const nextGold = typeof payload.total === 'number' ? payload.total : this._stats.gold + (payload.value || 0);
          this.updatePlayerStats({ gold: nextGold });
        } else if (payload.type === 'shard') {
          const nextShards = typeof payload.total === 'number' ? payload.total : this._stats.shards + (payload.value || 1);
          this.updatePlayerStats({ shards: nextShards });
        }
      }),

      this._bus.on(EVENTS.BOSS_SPAWNED, (payload = {}) => {
        this.setBossState({
          active: true,
          nameTr: payload.nameTr || COMBAT_CONFIG.boss.nameTr,
          hp: payload.hp ?? COMBAT_CONFIG.boss.maxHp,
          maxHp: payload.maxHp ?? COMBAT_CONFIG.boss.maxHp,
          shieldHp: payload.shieldHp ?? COMBAT_CONFIG.boss.p1ShieldMax,
          maxShieldHp: payload.maxShieldHp ?? COMBAT_CONFIG.boss.p1ShieldMax,
          phase: payload.phase ?? 1,
          cracked01: 0,
          vulnerable: false,
        });
      }),

      this._bus.on(EVENTS.ENEMY_HP_CHANGED, (payload = {}) => {
        if (!this._boss.active) return;
        if (payload.id === COMBAT_CONFIG.boss.id || payload.id === 'boss') {
          this.setBossState({
            active: true,
            hp: payload.hp,
            maxHp: payload.maxHp,
            vulnerable: Boolean(payload.isStaggered),
          });
        }
      }),

      this._bus.on(EVENTS.BOSS_SHIELD_CHANGED, (payload = {}) => {
        if (!this._boss.active) return;
        this.setBossState({
          active: true,
          shieldHp: payload.shieldHp,
          maxShieldHp: payload.maxShieldHp,
          cracked01: payload.cracked01,
          vulnerable: (payload.shieldHp ?? 0) <= 0,
        });
      }),

      this._bus.on(EVENTS.BOSS_SHIELD_CRACK, (payload = {}) => {
        if (!this._boss.active) return;
        this.setBossState({
          active: true,
          shieldHp: payload.shieldHp,
          maxShieldHp: payload.maxShieldHp,
          cracked01: payload.cracked01 ?? (payload.stage === 2 ? 0.7 : 0.35),
        });
      }),

      this._bus.on(EVENTS.BOSS_SHIELD_SHATTERED, () => {
        this.triggerBossShieldShatter();
      }),

      this._bus.on(EVENTS.BOSS_PHASE_CHANGED, ({ phase } = {}) => {
        if (!this._boss.active) return;
        this.setBossState({ active: true, phase: phase || 2, vulnerable: false });
      }),

      this._bus.on(EVENTS.BOSS_DEFEATED, () => {
        this.setBossState({ active: false });
      }),

      this._bus.on(EVENTS.SETTINGS_CHANGED, ({ muted } = {}) => {
        if (typeof muted === 'boolean') this.setMuteState(muted);
      }),

      this._bus.on(EVENTS.AUDIO_STATE_CHANGED, ({ muted } = {}) => {
        if (typeof muted === 'boolean') this.setMuteState(muted);
      }),

      this._bus.on(EVENTS.GAME_RESET, () => {
        this.reset();
      })
    );
  }

  _updateHearts(hp, maxHp, animateChanged) {
    const count = this._hearts.length;
    if (count === 0) return;
    const hpPerHeart = maxHp / count;

    for (let i = 0; i < count; i++) {
      const h = this._hearts[i];
      const rem = hp - i * hpPerHeart;
      let nextState = 'empty';
      if (rem >= hpPerHeart * 0.72) {
        nextState = 'full';
      } else if (rem > 0.01) {
        nextState = 'half';
      }

      if (nextState !== h.state) {
        h.state = nextState;
        h.svg.classList.toggle('is-empty', nextState === 'empty');
        h.full.style.display = nextState === 'full' ? '' : 'none';
        h.half.style.display = nextState === 'half' ? '' : 'none';
        if (animateChanged) {
          h.svg.classList.remove('is-popping');
          void h.svg.offsetWidth;
          h.svg.classList.add('is-popping');
        }
      }
    }
  }

  _setHotbarCooldown(action, cd01) {
    const slot = this._hotbarSlots.get(action);
    if (!slot) return;
    const clamped = Math.max(0, Math.min(1, Number(cd01) || 0));
    slot.cdVeil.style.transform = `scaleY(${clamped.toFixed(3)})`;
  }

  _triggerHurtShake() {
    this._vitalsCard.classList.remove('is-hurt-shake');
    void this._vitalsCard.offsetWidth;
    this._vitalsCard.classList.add('is-hurt-shake');
    if (this._hurtShakeTimer) clearTimeout(this._hurtShakeTimer);
    this._hurtShakeTimer = setTimeout(() => {
      this._vitalsCard.classList.remove('is-hurt-shake');
    }, 220);
  }

  _popEl(el) {
    if (!el) return;
    el.classList.remove('is-popping');
    void el.offsetWidth;
    el.classList.add('is-popping');
  }
}
