/**
 * Celebratory Radial Comic Sunburst Victory & Defeat Overlay (Acornia Trait #12, f11).
 *
 * - Rotating cream (#F8EFE2) & berry (#5E1D40) sunburst + twinkling 4-point white stars
 * - Displays D20 souvenir roll badge, max combo, collected gold/shards & boss summary
 * - Full-reset `Tekrar Oyna` / `Sığınağa Dön` CTA triggering EVENTS.GAME_RESET
 * - Clean 2-column horizontal layout at 844×390 landscape (zero vertical clipping!)
 */

import { EVENTS } from '../core/EventBus.js';
import { UI_TEXT_TR } from '../data/gameConfig.js';
import { bindTap } from './tapHelper.js';

function createStarSvg(styleAttr) {
  return `
<svg class="sunburst-star" style="${styleAttr}" viewBox="0 0 24 24" aria-hidden="true">
  <polygon points="12,1 14.8,9.2 23,12 14.8,14.8 12,23 9.2,14.8 1,12 9.2,9.2" fill="currentColor" />
</svg>`;
}

function createDragonEggCrestSvg() {
  return `
<svg class="victory-crest-svg" viewBox="0 0 72 72" width="54" height="54" aria-hidden="true">
  <defs>
    <radialGradient id="eggShellGrad" cx="38%" cy="30%" r="68%">
      <stop offset="0%" stop-color="#fff8d6" />
      <stop offset="42%" stop-color="#ffd54f" />
      <stop offset="78%" stop-color="#e07a32" />
      <stop offset="100%" stop-color="#8c2648" />
    </radialGradient>
    <linearGradient id="eggRuneGlow" x1="0%" y1="0%" x2="0%" y2="100%">
      <stop offset="0%" stop-color="#ffffff" />
      <stop offset="50%" stop-color="#ffe066" />
      <stop offset="100%" stop-color="#ff6b8b" />
    </linearGradient>
  </defs>
  <!-- Soft golden aura rays -->
  <circle cx="36" cy="36" r="32" fill="#ffe89e" fill-opacity="0.22" />
  <!-- Ornate Golden Dragon Egg Silhouette -->
  <path d="M36,9 C48,9 57,26 57,41 C57,55 48,63 36,63 C24,63 15,55 15,41 C15,26 24,9 36,9 Z"
        fill="url(#eggShellGrad)" stroke="#5e1d40" stroke-width="2.6" stroke-linejoin="round" />
  <!-- Sculpted Dragon Scale Arcs -->
  <path d="M21,36 Q28.5,43 36,36 Q43.5,43 51,36" fill="none" stroke="#9d2b5b" stroke-opacity="0.55" stroke-width="2" stroke-linecap="round" />
  <path d="M18,46 Q27,54 36,46 Q45,54 54,46" fill="none" stroke="#9d2b5b" stroke-opacity="0.5" stroke-width="2" stroke-linecap="round" />
  <path d="M24,25 Q30,30 36,25 Q42,30 48,25" fill="none" stroke="#fff3c4" stroke-opacity="0.7" stroke-width="1.8" stroke-linecap="round" />
  <!-- Glowing Center Diamond Dragon Sigil -->
  <polygon points="36,24 42,35 36,46 30,35" fill="url(#eggRuneGlow)" stroke="#5e1d40" stroke-width="1.6" />
  <ellipse cx="28" cy="22" rx="4.2" ry="7.5" transform="rotate(-20 28 22)" fill="#ffffff" opacity="0.58" />
  <!-- Twinkling 4-pt Crown Sparkles -->
  <polygon points="58,12 59.8,16.2 64,18 59.8,19.8 58,24 56.2,19.8 52,18 56.2,16.2" fill="#fffdf5" />
  <polygon points="13,18 14.3,21 17.3,22.3 14.3,23.6 13,26.6 11.7,23.6 8.7,22.3 11.7,21" fill="#ffe066" />
</svg>`;
}

function createMirrorDefeatCrestSvg() {
  return `
<svg class="victory-crest-svg" viewBox="0 0 72 72" width="52" height="52" aria-hidden="true">
  <defs>
    <linearGradient id="mirrorCrestFill" x1="0%" y1="0%" x2="100%" y2="100%">
      <stop offset="0%" stop-color="#5cebff" />
      <stop offset="55%" stop-color="#7c5cff" />
      <stop offset="100%" stop-color="#ff3377" />
    </linearGradient>
  </defs>
  <polygon points="36,8 58,24 52,58 36,64 20,58 14,24" fill="url(#mirrorCrestFill)" stroke="#fffdf5" stroke-width="2.4" stroke-linejoin="round" />
  <polyline points="22,18 36,36 53,28" fill="none" stroke="#130d24" stroke-width="2.2" stroke-linecap="round" />
  <polyline points="36,36 28,60" fill="none" stroke="#ffffff" stroke-width="1.8" stroke-opacity="0.85" />
</svg>`;
}

export class VictoryOverlay {
  /**
   * @param {object} [options]
   * @param {import('../core/EventBus.js').EventBus | null} [options.bus=null]
   * @param {import('./UIManager.js').UIManager | null} [options.uiManager=null]
   * @param {HTMLElement | null} [options.container=null]
   * @param {() => void} [options.onReplay=null]
   */
  constructor({ bus = null, uiManager = null, container = null, onReplay = null } = {}) {
    this._bus = bus;
    this._uiManager = uiManager;
    this._mount = container || uiManager?.layers?.modal || document.body;
    this._defaultOnReplay = typeof onReplay === 'function' ? onReplay : null;

    this._isOpen = false;
    this._mode = 'victory'; // 'victory' | 'defeat'
    this._activeCallback = null;

    // Track rolling run telemetry automatically from EventBus in case stats are partial
    this._runStats = {
      lastRoll: 20,
      maxCombo: 0,
      gold: 0,
      shards: 0,
      bossDefeated: false,
    };

    this._unsubs = [];
    this._unbindReplay = null;
    this._onKeyDown = this._handleKeyDown.bind(this);

    this._buildDOM();
    this._bindEvents();
  }

  get isOpen() {
    return this._isOpen;
  }

  get mode() {
    return this._mode;
  }

  /**
   * Open celebratory radial sunburst Victory screen.
   */
  openVictory(stats = {}, onReplay = null) {
    this._mode = 'victory';
    this._activeCallback = typeof onReplay === 'function' ? onReplay : this._defaultOnReplay;

    const merged = {
      lastRoll: stats.lastRoll ?? this._runStats.lastRoll,
      maxCombo: stats.maxCombo ?? this._runStats.maxCombo,
      gold: stats.gold ?? this._runStats.gold,
      shards: stats.shards ?? this._runStats.shards,
    };

    const isNat20 = Number(merged.lastRoll) === 20;

    this._card.classList.remove('is-defeat');
    this._sunburstStage.classList.add('is-active');
    this._sunburstStage.classList.toggle('is-nat20', isNat20);

    this._crestEl.innerHTML = createDragonEggCrestSvg();
    this._titleEl.textContent = UI_TEXT_TR.victory.title;
    this._subtitleEl.textContent = UI_TEXT_TR.victory.subtitle;

    this._rollValEl.textContent = isNat20 ? '⭐ 20' : `🎲 ${merged.lastRoll}`;
    this._rollChipEl.classList.toggle('is-nat20', isNat20);
    this._comboValEl.textContent = `${Math.max(1, merged.maxCombo)}x`;
    this._goldValEl.textContent = `${merged.gold} 🪙`;

    this._ctaBtn.textContent = `🔄 ${UI_TEXT_TR.victory.replayBtn}`;
    this._ctaBtn.classList.add('is-gold');

    this._openModal();
  }

  /**
   * Open encouraging Defeat / Retry screen.
   */
  openDefeat(reasonTr = '', onRetry = null) {
    this._mode = 'defeat';
    this._activeCallback = typeof onRetry === 'function' ? onRetry : this._defaultOnReplay;

    this._card.classList.add('is-defeat');
    this._sunburstStage.classList.remove('is-active', 'is-nat20');

    this._crestEl.innerHTML = createMirrorDefeatCrestSvg();
    this._titleEl.textContent = UI_TEXT_TR.defeat.title;
    this._subtitleEl.textContent = reasonTr || UI_TEXT_TR.defeat.subtitle;

    this._ctaBtn.textContent = `☀️ ${UI_TEXT_TR.defeat.retryBtn}`;
    this._ctaBtn.classList.remove('is-gold');

    this._openModal();
  }

  close() {
    if (!this._isOpen) return;
    this._isOpen = false;
    this._backdrop.classList.remove('is-open');
    this._sunburstStage.classList.remove('is-active', 'is-nat20');

    this._uiManager?.popModal('victory');
    this._bus?.emit(EVENTS.CAMERA_BACKGROUND_BLUR, { active: false });

    if (typeof window !== 'undefined') {
      window.removeEventListener('keydown', this._onKeyDown);
    }
  }

  triggerReplay() {
    if (!this._isOpen) return;
    const cb = this._activeCallback;
    this.close();

    if (cb) {
      cb();
    } else if (this._bus) {
      this._bus.emit(EVENTS.GAME_RESET, {});
    }
  }

  reset() {
    this._runStats = {
      lastRoll: 20,
      maxCombo: 0,
      gold: 0,
      shards: 0,
      bossDefeated: false,
    };
    this.close();
  }

  dispose() {
    this.close();
    for (let i = 0; i < this._unsubs.length; i++) {
      this._unsubs[i]();
    }
    this._unsubs.length = 0;
    this._unbindReplay?.();
    this._backdrop?.remove();
  }

  // =========================================================================
  // Internal Build & Event Hooks
  // =========================================================================

  _openModal() {
    this._isOpen = true;
    this._backdrop.classList.add('is-open');

    this._uiManager?.pushModal({
      id: 'victory',
      element: this._backdrop,
      pauseWorld: true,
      lockInput: true,
      escapable: false,
      duckAudio: true,
      onClose: () => this.close(),
    });

    this._bus?.emit(EVENTS.CAMERA_BACKGROUND_BLUR, { active: true, radiusPx: 7 });

    if (typeof window !== 'undefined') {
      window.addEventListener('keydown', this._onKeyDown);
    }
  }

  _buildDOM() {
    const backdrop = document.createElement('div');
    backdrop.id = 'victory-overlay';
    backdrop.className = 'modal-backdrop';
    backdrop.setAttribute('role', 'dialog');
    backdrop.setAttribute('aria-modal', 'true');
    backdrop.setAttribute('aria-labelledby', 'victory-modal-title');

    const starsHtml = [
      createStarSvg('top: 10%; left: 14%; animation-delay: 0s; width: 24px; height: 24px;'),
      createStarSvg('top: 15%; right: 16%; animation-delay: 0.4s; width: 30px; height: 30px;'),
      createStarSvg('top: 50%; left: 8%; animation-delay: 0.8s; width: 20px; height: 20px;'),
      createStarSvg('top: 48%; right: 9%; animation-delay: 1.1s; width: 22px; height: 22px;'),
      createStarSvg('bottom: 14%; left: 18%; animation-delay: 0.25s; width: 26px; height: 26px;'),
      createStarSvg('bottom: 16%; right: 18%; animation-delay: 0.6s; width: 22px; height: 22px;'),
      createStarSvg('top: 7%; left: 52%; animation-delay: 0.95s; width: 18px; height: 18px;'),
      createStarSvg('bottom: 8%; left: 46%; animation-delay: 1.3s; width: 20px; height: 20px;'),
    ].join('');

    backdrop.innerHTML = `
      <div class="sunburst-stage" aria-hidden="true">
        <div class="sunburst-rays"></div>
        ${starsHtml}
      </div>
      <div class="victory-card" data-testid="victory-card">
        <div class="victory-emblem-col">
          <div class="victory-crest" aria-hidden="true">${createDragonEggCrestSvg()}</div>
        </div>
        <div class="victory-content-col">
          <h2 id="victory-modal-title" class="victory-title">${UI_TEXT_TR.victory.title}</h2>
          <p class="victory-subtitle">${UI_TEXT_TR.victory.subtitle}</p>
          <div class="victory-stats-grid">
            <div class="victory-stat-chip victory-roll-chip">
              <span class="victory-stat-label">${UI_TEXT_TR.victory.rollLabel}</span>
              <span class="victory-stat-value victory-roll-val">⭐ 20</span>
            </div>
            <div class="victory-stat-chip">
              <span class="victory-stat-label">${UI_TEXT_TR.victory.comboLabel}</span>
              <span class="victory-stat-value victory-combo-val">1x</span>
            </div>
            <div class="victory-stat-chip">
              <span class="victory-stat-label">${UI_TEXT_TR.victory.goldLabel}</span>
              <span class="victory-stat-value victory-gold-val">0 🪙</span>
            </div>
          </div>
          <button type="button" class="storybook-cta-btn is-gold victory-replay-btn" data-testid="replay-btn">
            🔄 ${UI_TEXT_TR.victory.replayBtn}
          </button>
        </div>
      </div>
    `;

    this._mount.appendChild(backdrop);

    this._backdrop = backdrop;
    this._sunburstStage = backdrop.querySelector('.sunburst-stage');
    this._card = backdrop.querySelector('.victory-card');
    this._crestEl = backdrop.querySelector('.victory-crest');
    this._titleEl = backdrop.querySelector('#victory-modal-title');
    this._subtitleEl = backdrop.querySelector('.victory-subtitle');
    this._rollChipEl = backdrop.querySelector('.victory-roll-chip');
    this._rollValEl = backdrop.querySelector('.victory-roll-val');
    this._comboValEl = backdrop.querySelector('.victory-combo-val');
    this._goldValEl = backdrop.querySelector('.victory-gold-val');
    this._ctaBtn = backdrop.querySelector('.victory-replay-btn');

    this._unbindReplay = bindTap(this._ctaBtn, () => this.triggerReplay());
  }

  _bindEvents() {
    if (!this._bus) return;

    this._unsubs.push(
      this._bus.on(EVENTS.D20_RESULT, ({ roll } = {}) => {
        if (typeof roll === 'number') this._runStats.lastRoll = roll;
      }),

      this._bus.on(EVENTS.COMBAT_COMBO_CHANGED, ({ count = 0 } = {}) => {
        if (count > this._runStats.maxCombo) this._runStats.maxCombo = count;
      }),

      this._bus.on(EVENTS.PLAYER_STATS_CHANGED, ({ gold, shards, combo } = {}) => {
        if (typeof gold === 'number') this._runStats.gold = gold;
        if (typeof shards === 'number') this._runStats.shards = shards;
        if (typeof combo === 'number' && combo > this._runStats.maxCombo) {
          this._runStats.maxCombo = combo;
        }
      }),

      this._bus.on(EVENTS.LOOT_PICKED_UP, ({ type, value = 0, total } = {}) => {
        if (type === 'gold') {
          this._runStats.gold = typeof total === 'number' ? total : this._runStats.gold + value;
        } else if (type === 'shard') {
          this._runStats.shards = typeof total === 'number' ? total : this._runStats.shards + value;
        }
      }),

      this._bus.on(EVENTS.BOSS_DEFEATED, () => {
        this._runStats.bossDefeated = true;
      }),

      this._bus.on(EVENTS.UI_VICTORY_OPEN, ({ stats = {}, onReplay = null } = {}) => {
        this.openVictory(stats, onReplay);
      }),

      this._bus.on(EVENTS.UI_DEFEAT_OPEN, ({ reasonTr = '', onRetry = null } = {}) => {
        this.openDefeat(reasonTr, onRetry);
      }),

      this._bus.on(EVENTS.GAME_RESET, () => {
        this.reset();
      })
    );
  }

  _handleKeyDown(e) {
    if (!this._isOpen) return;
    if (e.code === 'Space' || e.code === 'Enter') {
      e.preventDefault();
      e.stopPropagation();
      this.triggerReplay();
    }
  }
}
