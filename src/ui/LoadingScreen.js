/**
 * Illustrated warm storybook LoadingScreen (0% -> 100%)
 * Displays asset progress, shader prewarm status, and graceful Turkish retry flow.
 */

import { EVENTS } from '../core/EventBus.js';
import { UI_TEXT_TR } from '../data/gameConfig.js';
import { bindTap } from './tapHelper.js';

function createSplitCrestSvg() {
  return `
<svg class="loading-crest" viewBox="0 0 120 120" aria-hidden="true">
  <defs>
    <linearGradient id="crestSun" x1="0%" y1="0%" x2="100%" y2="100%">
      <stop offset="0%" stop-color="#fff4b8" />
      <stop offset="55%" stop-color="#ffb732" />
      <stop offset="100%" stop-color="#d35a3e" />
    </linearGradient>
    <linearGradient id="crestMirror" x1="0%" y1="0%" x2="100%" y2="100%">
      <stop offset="0%" stop-color="#5cebff" />
      <stop offset="55%" stop-color="#7c5cff" />
      <stop offset="100%" stop-color="#5e1d40" />
    </linearGradient>
    <clipPath id="clipLeftHalf"><rect x="0" y="0" width="60" height="120" /></clipPath>
    <clipPath id="clipRightHalf"><rect x="60" y="0" width="60" height="120" /></clipPath>
  </defs>
  <!-- Outer Ornate Frame -->
  <circle cx="60" cy="60" r="54" fill="#2c1e2f" stroke="#d35a3e" stroke-width="4" />
  <!-- Left Half: Warm Sunlit Sanctuary -->
  <g clip-path="url(#clipLeftHalf)">
    <circle cx="60" cy="60" r="46" fill="url(#crestSun)" />
    <circle cx="44" cy="52" r="14" fill="#fffdf5" opacity="0.88" />
    <path d="M18,84 Q40,66 60,78 L60,108 L18,108 Z" fill="#52b788" />
  </g>
  <!-- Right Half: Shattered Mirror Dungeon -->
  <g clip-path="url(#clipRightHalf)">
    <circle cx="60" cy="60" r="46" fill="url(#crestMirror)" />
    <polygon points="60,26 88,46 76,84 60,72" fill="#1b1033" opacity="0.72" />
    <polyline points="60,22 78,44 66,64 94,82" fill="none" stroke="#ffffff" stroke-width="2.2" stroke-opacity="0.8" />
  </g>
  <!-- Center Mirror Seam & Star -->
  <line x1="60" y1="12" x2="60" y2="108" stroke="#fffdf5" stroke-width="3" />
  <polygon points="60,42 65,55 78,60 65,65 60,78 55,65 42,60 55,55" fill="#fffdf5" stroke="#5e1d40" stroke-width="2" />
</svg>`;
}

export class LoadingScreen {
  /**
   * @param {object} [options]
   * @param {import('../core/EventBus.js').EventBus | null} [options.bus=null]
   * @param {import('./UIManager.js').UIManager | null} [options.uiManager=null]
   * @param {HTMLElement | null} [options.container=null]
   */
  constructor({ bus = null, uiManager = null, container = null } = {}) {
    this._bus = bus;
    this._uiManager = uiManager;
    this._mount = container || uiManager?.layers?.loading || document.body;

    this._progress01 = 0;
    this._visible = true;
    this._retryHandler = null;
    this._unsubs = [];
    this._unbindRetry = null;

    this._buildDOM();
    this._bindEvents();
  }

  get visible() {
    return this._visible;
  }

  get progress() {
    return this._progress01;
  }

  /**
   * Update progress bar (`0..1`) and Turkish status text.
   * @param {number} progress01
   * @param {string} [labelTr]
   * @param {number} [loaded]
   * @param {number} [total]
   */
  setProgress(progress01, labelTr = '', loaded = null, total = null) {
    const clamped = Math.max(0, Math.min(1, Number(progress01) || 0));
    this._progress01 = clamped;
    const pct = Math.round(clamped * 100);

    this._barFill.style.width = `${pct}%`;
    this._barTrack.setAttribute('aria-valuenow', String(pct));
    this._pctEl.textContent =
      loaded !== null && total !== null && total > 0 ? `${pct}% (${loaded}/${total})` : `${pct}%`;

    if (labelTr) {
      this._statusEl.textContent = labelTr;
    }

    if (clamped >= 0.92 && clamped < 1) {
      this.setShaderPrewarm(true, false);
    } else if (clamped >= 1) {
      this.setShaderPrewarm(false, true);
    }
  }

  /**
   * Update shader prewarm indicator chip.
   * @param {boolean} active
   * @param {boolean} [done=false]
   */
  setShaderPrewarm(active, done = false) {
    if (done) {
      this._shaderChip.textContent = '✨ Gölgelendiriciler Hazır';
      this._shaderChip.classList.add('is-ready');
      this._statusEl.textContent = UI_TEXT_TR.loadingReady;
    } else if (active) {
      this._shaderChip.textContent = '🔥 Gölgelendiriciler Isıtılıyor...';
      this._shaderChip.classList.remove('is-ready');
      this._statusEl.textContent = UI_TEXT_TR.loadingShaders;
    } else {
      this._shaderChip.textContent = '✨ 3D Modeller Yükleniyor';
      this._shaderChip.classList.remove('is-ready');
    }
  }

  /**
   * Show graceful error message and retry button.
   * @param {string} messageTr
   * @param {() => void} [onRetry]
   */
  showError(messageTr, onRetry = null) {
    this._retryHandler = typeof onRetry === 'function' ? onRetry : () => window.location.reload();
    this._errorText.textContent = messageTr || 'Varlıklar yüklenirken bir sorun oluştu.';
    this._errorBox.classList.add('is-visible');
    this.show();
  }

  clearError() {
    this._errorBox.classList.remove('is-visible');
  }

  show() {
    this._visible = true;
    this._el.classList.remove('is-hidden');
  }

  hide() {
    this._visible = false;
    this.setProgress(1, UI_TEXT_TR.loadingReady);
    this._el.classList.add('is-hidden');
  }

  reset() {
    this.clearError();
    this.setProgress(0, UI_TEXT_TR.loadingTitle);
  }

  dispose() {
    for (let i = 0; i < this._unsubs.length; i++) {
      this._unsubs[i]();
    }
    this._unsubs.length = 0;
    this._unbindRetry?.();
    this._el?.remove();
  }

  _buildDOM() {
    const el = document.createElement('div');
    el.id = 'loading-screen';
    el.setAttribute('role', 'status');
    el.setAttribute('aria-live', 'polite');

    el.innerHTML = `
      <div class="loading-card">
        ${createSplitCrestSvg()}
        <h1 class="loading-title">${UI_TEXT_TR.gameTitle}</h1>
        <p class="loading-status">${UI_TEXT_TR.loadingTitle}</p>
        <div class="loading-bar-track" role="progressbar" aria-valuemin="0" aria-valuemax="100" aria-valuenow="0">
          <div class="loading-bar-fill"></div>
        </div>
        <div class="loading-meta-row">
          <span class="loading-shader-chip">✨ 3D Modeller Yükleniyor</span>
          <span class="loading-pct tabular-nums">0%</span>
        </div>
        <div class="loading-error-box">
          <p class="loading-error-text"></p>
          <button type="button" class="storybook-cta-btn loading-retry-btn">🔄 ${UI_TEXT_TR.loadingRetry}</button>
        </div>
      </div>
    `;

    this._mount.appendChild(el);
    this._el = el;
    this._statusEl = el.querySelector('.loading-status');
    this._barTrack = el.querySelector('.loading-bar-track');
    this._barFill = el.querySelector('.loading-bar-fill');
    this._shaderChip = el.querySelector('.loading-shader-chip');
    this._pctEl = el.querySelector('.loading-pct');
    this._errorBox = el.querySelector('.loading-error-box');
    this._errorText = el.querySelector('.loading-error-text');
    this._retryBtn = el.querySelector('.loading-retry-btn');

    this._unbindRetry = bindTap(this._retryBtn, () => {
      this.clearError();
      this.setProgress(0, UI_TEXT_TR.loadingTitle);
      if (this._retryHandler) {
        this._retryHandler();
      }
    });
  }

  _bindEvents() {
    if (!this._bus) return;

    this._unsubs.push(
      this._bus.on(EVENTS.LOADING_PROGRESS, ({ loaded, total, progress01, labelTr } = {}) => {
        const p =
          typeof progress01 === 'number'
            ? progress01
            : total > 0
              ? loaded / total
              : this._progress01;
        this.setProgress(p, labelTr, loaded ?? null, total ?? null);
      }),

      this._bus.on(EVENTS.GAME_READY, () => {
        this.setShaderPrewarm(false, true);
        setTimeout(() => this.hide(), 160);
      })
    );
  }
}
