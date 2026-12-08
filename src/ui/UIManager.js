/**
 * Central UIManager:
 * - Explicit Modal Screen Stack (push/pop, focus trap, InputManager lock stack)
 * - Dual Viewport Frame Overlays (Light World corner foliage vignette <-> 14-shard Shattered Cracked-Mirror Glass SVG)
 * - 5-Beat Portal Ripple & Charge Shimmer + Low-HP Vignette + Backdrop Blur Veil
 * - Acornia Kinetic Stacked Terracotta+Cream EventBanner & Toast Stack
 * - Accessible Settings Modal (Mute, Music/SFX sliders, Screen Shake, reduceShake, reduceFlash, forceTouch)
 */

import { EVENTS } from '../core/EventBus.js';
import { INTENTS } from '../core/InputManager.js';
import { AUDIO_CONFIG, GAME_MODES, UI_TEXT_TR, WORLD_IDS } from '../data/gameConfig.js';
import { bindTap } from './tapHelper.js';

const FOCUSABLE_SELECTOR =
  'button:not([disabled]), [href], input:not([disabled]), select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex="-1"])';

function createLightFoliageSvg() {
  return `
<svg id="light-foliage-frame" class="viewport-frame-svg" viewBox="0 0 1920 1080" preserveAspectRatio="none" aria-hidden="true">
  <defs>
    <linearGradient id="leafPlumDeep" x1="0%" y1="0%" x2="100%" y2="100%">
      <stop offset="0%" stop-color="#1a122e" stop-opacity="0.92" />
      <stop offset="55%" stop-color="#1e444a" stop-opacity="0.78" />
      <stop offset="100%" stop-color="#2d6a4f" stop-opacity="0.45" />
    </linearGradient>
    <linearGradient id="leafEmeraldRich" x1="0%" y1="0%" x2="100%" y2="100%">
      <stop offset="0%" stop-color="#1b4332" stop-opacity="0.88" />
      <stop offset="55%" stop-color="#2d6a4f" stop-opacity="0.76" />
      <stop offset="100%" stop-color="#52b788" stop-opacity="0.54" />
    </linearGradient>
    <linearGradient id="leafTealAccent" x1="0%" y1="0%" x2="100%" y2="100%">
      <stop offset="0%" stop-color="#22193d" stop-opacity="0.86" />
      <stop offset="60%" stop-color="#2b5868" stop-opacity="0.74" />
      <stop offset="100%" stop-color="#40916c" stop-opacity="0.46" />
    </linearGradient>
    <linearGradient id="leafSunRim" x1="0%" y1="0%" x2="100%" y2="100%">
      <stop offset="0%" stop-color="#74c69d" stop-opacity="0.65" />
      <stop offset="100%" stop-color="#d8f3dc" stop-opacity="0.18" />
    </linearGradient>
  </defs>
  <!-- Top-Left Lush Storybook Canopy Leaves -->
  <g class="foliage-tl">
    <path d="M0,0 L248,0 C208,36 154,60 92,66 C66,118 38,172 0,214 Z" fill="url(#leafPlumDeep)" />
    <path d="M0,0 C74,8 148,32 192,84 C142,96 78,80 28,38 Z" fill="url(#leafEmeraldRich)" stroke="#95d5b2" stroke-opacity="0.28" stroke-width="1.5" />
    <path d="M0,42 C58,58 102,100 112,162 C62,150 22,120 0,78 Z" fill="url(#leafTealAccent)" stroke="#74c69d" stroke-opacity="0.26" stroke-width="1.4" />
    <path d="M110,0 C158,20 212,26 270,12 C230,44 176,54 128,34 Z" fill="url(#leafEmeraldRich)" />
    <path d="M10,12 C62,28 118,46 158,72" fill="none" stroke="url(#leafSunRim)" stroke-width="2" stroke-linecap="round" />
    <path d="M8,64 C44,86 72,114 90,144" fill="none" stroke="url(#leafSunRim)" stroke-width="1.8" stroke-linecap="round" />
  </g>
  <!-- Top-Right Lush Storybook Canopy Leaves -->
  <g class="foliage-tr">
    <path d="M1920,0 L1672,0 C1712,36 1766,60 1828,66 C1854,118 1882,172 1920,214 Z" fill="url(#leafPlumDeep)" />
    <path d="M1920,0 C1846,8 1772,32 1728,84 C1778,96 1842,80 1892,38 Z" fill="url(#leafEmeraldRich)" stroke="#95d5b2" stroke-opacity="0.28" stroke-width="1.5" />
    <path d="M1920,42 C1862,58 1818,100 1808,162 C1858,150 1898,120 1920,78 Z" fill="url(#leafTealAccent)" stroke="#74c69d" stroke-opacity="0.26" stroke-width="1.4" />
    <path d="M1810,0 C1762,20 1708,26 1650,12 C1690,44 1744,54 1792,34 Z" fill="url(#leafEmeraldRich)" />
    <path d="M1910,12 C1858,28 1802,46 1762,72" fill="none" stroke="url(#leafSunRim)" stroke-width="2" stroke-linecap="round" />
    <path d="M1912,64 C1876,86 1848,114 1830,144" fill="none" stroke="url(#leafSunRim)" stroke-width="1.8" stroke-linecap="round" />
  </g>
  <!-- Bottom-Left Lush Storybook Fern & Leaf Cluster -->
  <g class="foliage-bl">
    <path d="M0,1080 L234,1080 C188,1040 134,1016 74,1008 C48,962 24,916 0,878 Z" fill="url(#leafPlumDeep)" />
    <path d="M0,1080 C76,1066 138,1034 174,982 C118,982 64,1004 22,1044 Z" fill="url(#leafEmeraldRich)" stroke="#95d5b2" stroke-opacity="0.26" stroke-width="1.4" />
    <path d="M0,1022 C44,992 78,954 90,906 C48,922 18,954 0,988 Z" fill="url(#leafTealAccent)" />
    <path d="M12,1068 C64,1048 112,1024 148,996" fill="none" stroke="url(#leafSunRim)" stroke-width="1.8" stroke-linecap="round" />
  </g>
  <!-- Bottom-Right Lush Storybook Fern & Leaf Cluster -->
  <g class="foliage-br">
    <path d="M1920,1080 L1686,1080 C1732,1040 1786,1016 1846,1008 C1872,962 1896,916 1920,878 Z" fill="url(#leafPlumDeep)" />
    <path d="M1920,1080 C1844,1066 1782,1034 1746,982 C1802,982 1856,1004 1898,1044 Z" fill="url(#leafEmeraldRich)" stroke="#95d5b2" stroke-opacity="0.26" stroke-width="1.4" />
    <path d="M1920,1022 C1876,992 1842,954 1830,906 C1872,922 1902,954 1920,988 Z" fill="url(#leafTealAccent)" />
    <path d="M1908,1068 C1856,1048 1808,1024 1772,996" fill="none" stroke="url(#leafSunRim)" stroke-width="1.8" stroke-linecap="round" />
  </g>
</svg>`;
}

function createMirrorShatterSvg() {
  // Exact 14 angular fractured mirror-glass shard polygons hugging the outer 6-9% perimeter
  // (leaving the center 85%+ completely unobstructed — Acornia Trait #3 / f08e / f11)
  return `
<svg id="mirror-shatter-frame" class="viewport-frame-svg" viewBox="0 0 1920 1080" preserveAspectRatio="none" aria-hidden="true">
  <defs>
    <linearGradient id="shardObsidianA" x1="0%" y1="0%" x2="100%" y2="100%">
      <stop offset="0%" stop-color="#130d24" stop-opacity="0.82" />
      <stop offset="55%" stop-color="#2b1744" stop-opacity="0.54" />
      <stop offset="100%" stop-color="#5a2438" stop-opacity="0.22" />
    </linearGradient>
    <linearGradient id="shardObsidianB" x1="100%" y1="0%" x2="0%" y2="100%">
      <stop offset="0%" stop-color="#0f091e" stop-opacity="0.78" />
      <stop offset="52%" stop-color="#331848" stop-opacity="0.46" />
      <stop offset="100%" stop-color="#5cebff" stop-opacity="0.16" />
    </linearGradient>
    <linearGradient id="shardCrimsonEdge" x1="0%" y1="0%" x2="100%" y2="100%">
      <stop offset="0%" stop-color="#5cebff" stop-opacity="0.78" />
      <stop offset="50%" stop-color="#ffffff" stop-opacity="0.62" />
      <stop offset="100%" stop-color="#ff3377" stop-opacity="0.72" />
    </linearGradient>
  </defs>
  <g class="mirror-shards-group" stroke-linejoin="miter">
    <!-- 1. Top-Left primary corner glass shard -->
    <polygon data-shard="1" points="0,0 248,0 164,86 78,128 0,196" fill="url(#shardObsidianA)" stroke="url(#shardCrimsonEdge)" stroke-width="2.2" />
    <!-- 2. Top-Left inner crystal bevel shard -->
    <polygon data-shard="2" points="78,128 164,86 196,154 102,214 0,282 0,196" fill="url(#shardObsidianB)" stroke="#5cebff" stroke-opacity="0.58" stroke-width="1.8" />
    <!-- 3. Top-Left-Mid perimeter shard -->
    <polygon data-shard="3" points="248,0 536,0 448,58 286,44 164,86" fill="url(#shardObsidianB)" stroke="#ff3377" stroke-opacity="0.52" stroke-width="1.8" />
    <!-- 4. Top-Center-Left razor shard -->
    <polygon data-shard="4" points="536,0 924,0 822,38 594,44 448,58" fill="url(#shardObsidianA)" stroke="#5cebff" stroke-opacity="0.48" stroke-width="1.6" />
    <!-- 5. Top-Center-Right razor shard -->
    <polygon data-shard="5" points="924,0 1396,0 1284,48 1040,34 822,38" fill="url(#shardObsidianB)" stroke="#ff3377" stroke-opacity="0.48" stroke-width="1.6" />
    <!-- 6. Top-Right primary corner shard -->
    <polygon data-shard="6" points="1396,0 1920,0 1920,174 1812,112 1692,68 1522,42" fill="url(#shardObsidianA)" stroke="url(#shardCrimsonEdge)" stroke-width="2.2" />
    <!-- 7. Top-Right secondary corner bevel shard -->
    <polygon data-shard="7" points="1692,68 1812,112 1920,174 1920,318 1824,236 1756,156" fill="url(#shardObsidianB)" stroke="#5cebff" stroke-opacity="0.56" stroke-width="1.8" />
    <!-- 8. Right-Mid edge shard -->
    <polygon data-shard="8" points="1920,318 1920,766 1848,652 1872,494 1824,398" fill="url(#shardObsidianA)" stroke="#ff3377" stroke-opacity="0.5" stroke-width="1.7" />
    <!-- 9. Bottom-Right primary corner shard -->
    <polygon data-shard="9" points="1920,766 1920,1080 1632,1080 1738,992 1838,936 1872,832" fill="url(#shardObsidianA)" stroke="url(#shardCrimsonEdge)" stroke-width="2.2" />
    <!-- 10. Bottom-Right inner crystal bevel shard -->
    <polygon data-shard="10" points="1632,1080 1384,1080 1512,1022 1686,984 1738,992" fill="url(#shardObsidianB)" stroke="#5cebff" stroke-opacity="0.54" stroke-width="1.8" />
    <!-- 11. Bottom-Center-Right slim shard -->
    <polygon data-shard="11" points="1384,1080 964,1080 1072,1042 1318,1034 1512,1022" fill="url(#shardObsidianA)" stroke="#ff3377" stroke-opacity="0.46" stroke-width="1.6" />
    <!-- 12. Bottom-Center-Left slim shard -->
    <polygon data-shard="12" points="964,1080 488,1080 598,1032 858,1046 1072,1042" fill="url(#shardObsidianB)" stroke="#5cebff" stroke-opacity="0.48" stroke-width="1.6" />
    <!-- 13. Bottom-Left primary corner shard -->
    <polygon data-shard="13" points="0,782 68,874 148,966 284,1028 488,1080 0,1080" fill="url(#shardObsidianA)" stroke="url(#shardCrimsonEdge)" stroke-width="2.2" />
    <!-- 14. Left-Mid edge shard -->
    <polygon data-shard="14" points="0,282 78,408 42,566 84,698 0,782" fill="url(#shardObsidianB)" stroke="#ff3377" stroke-opacity="0.52" stroke-width="1.7" />
  </g>
  <!-- Crisp specular glass refraction fracture hairlines -->
  <g stroke="#ffffff" stroke-opacity="0.48" stroke-width="1.2" fill="none">
    <polyline points="164,86 226,124 274,106" />
    <polyline points="1756,156 1688,184 1646,162" />
    <polyline points="1738,992 1674,936 1618,954" />
    <polyline points="148,966 218,914 268,940" />
  </g>
</svg>`;
}

export class UIManager {
  /**
   * @param {object} [options]
   * @param {import('../core/EventBus.js').EventBus | null} [options.bus=null]
   * @param {import('../core/InputManager.js').InputManager | null} [options.inputManager=null]
   * @param {HTMLElement | null} [options.container=null]
   * @param {object} [options.config]
   */
  constructor({ bus = null, inputManager = null, container = null, config = null } = {}) {
    this._bus = bus;
    this._inputManager = inputManager;
    this._container = container || document.getElementById('app') || document.body;
    this._config = config;

    this._activeWorld = WORLD_IDS.LIGHT_SANCTUARY;
    this._mirrorBorderActive = false;
    this._inputMode =
      inputManager?.device === 'touch' ||
      (typeof window !== 'undefined' && window.matchMedia?.('(pointer: coarse)')?.matches)
        ? 'touch'
        : 'desktop';
    this._viewportMode = this._computeViewportMode();

    this._settings = {
      ...AUDIO_CONFIG.defaultSettings,
    };
    this._applyingSettings = false;

    /** @type {Array<{ id: string, element: HTMLElement | null, pauseWorld: boolean, lockInput: boolean, escapable: boolean, duckAudio: boolean, onClose: Function | null }>} */
    this._modalStack = [];
    this._previousFocus = null;
    this._isAudioDucked = false;

    this._bannerTimer = null;
    this._bannerHideTimer = null;
    this._hurtTimer = null;
    this._toasts = [];
    this._unsubs = [];
    this._unbinds = [];

    this._buildDOM();
    this._bindEvents();
    this._applyViewportState();
    this._syncSettingsUI();
  }

  // =========================================================================
  // Public Getters & Layer References
  // =========================================================================

  get root() {
    return this._root;
  }

  get layers() {
    return this._layers;
  }

  get mirrorBorderActive() {
    return this._mirrorBorderActive;
  }

  get activeWorld() {
    return this._activeWorld;
  }

  get inputMode() {
    return this._inputMode;
  }

  get viewportMode() {
    return this._viewportMode;
  }

  get settings() {
    return { ...this._settings };
  }

  get modalDepth() {
    return this._modalStack.length;
  }

  getStackDepth() {
    return this._modalStack.length;
  }

  getTopModal() {
    return this._modalStack.length > 0 ? this._modalStack[this._modalStack.length - 1] : null;
  }

  getState() {
    return {
      mirrorBorderActive: this._mirrorBorderActive,
      activeWorld: this._activeWorld,
      inputMode: this._inputMode,
      viewportMode: this._viewportMode,
      modalDepth: this._modalStack.length,
      topModalId: this.getTopModal()?.id ?? null,
      settings: { ...this._settings },
    };
  }

  // =========================================================================
  // Dual Viewport Frame & World Theme State
  // =========================================================================

  setWorld(worldId) {
    const isMirror = worldId === WORLD_IDS.SHADOW_MIRROR || worldId === 'mirror';
    this._activeWorld = isMirror ? WORLD_IDS.SHADOW_MIRROR : WORLD_IDS.LIGHT_SANCTUARY;
    this._root.dataset.world = isMirror ? 'mirror' : 'light';
    this.setMirrorBorderActive(isMirror);
  }

  setMirrorBorderActive(active) {
    const next = Boolean(active);
    this._mirrorBorderActive = next;
    this._dimensionOverlay.classList.toggle('is-mirror-active', next);
    this._root.dataset.mirrorBorder = next ? 'true' : 'false';
  }

  setInputMode(mode) {
    const normalized = mode === 'touch' ? 'touch' : 'desktop';
    if (this._inputMode === normalized && this._root.dataset.inputMode === normalized) return;
    this._inputMode = normalized;
    this._root.dataset.inputMode = normalized;
  }

  setBackgroundBlur(active, radiusPx = 7) {
    if (active) {
      this._blurVeil.style.setProperty('--blur-px', `${radiusPx}px`);
      this._blurVeil.classList.add('is-active');
    } else {
      this._blurVeil.classList.remove('is-active');
    }
  }

  setHudDimmed(dimmed) {
    this._root.dataset.hudDim = dimmed ? 'true' : 'false';
  }

  // =========================================================================
  // Explicit Modal Screen Stack (push / pop / clear)
  // =========================================================================

  pushModal({
    id,
    element = null,
    pauseWorld = true,
    lockInput = true,
    escapable = true,
    duckAudio = false,
    onClose = null,
  }) {
    if (!id) return;

    // Prevent duplicates — bring existing to top instead
    const existingIdx = this._modalStack.findIndex((m) => m.id === id);
    if (existingIdx !== -1) {
      const [existing] = this._modalStack.splice(existingIdx, 1);
      this._modalStack.push(existing);
      this._syncModalStack();
      return;
    }

    if (this._modalStack.length === 0 && typeof document !== 'undefined') {
      this._previousFocus = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    }

    const entry = { id, element, pauseWorld, lockInput, escapable, duckAudio, onClose };
    this._modalStack.push(entry);

    if (lockInput && this._inputManager) {
      this._inputManager.pushLock(`modal:${id}`);
    }

    this._syncModalStack();

    if (element) {
      const focusTarget = element.querySelector(FOCUSABLE_SELECTOR);
      if (focusTarget instanceof HTMLElement) {
        queueMicrotask(() => {
          try {
            focusTarget.focus({ preventScroll: true });
          } catch {
            // ignore focus failures in headless contexts
          }
        });
      }
    }
  }

  popModal(id = null) {
    if (this._modalStack.length === 0) return null;

    let idx = this._modalStack.length - 1;
    if (id !== null) {
      idx = this._modalStack.findIndex((m) => m.id === id);
      if (idx === -1) return null;
    }

    const [removed] = this._modalStack.splice(idx, 1);
    if (removed.lockInput && this._inputManager) {
      this._inputManager.popLock(`modal:${removed.id}`);
    }

    this._syncModalStack();

    if (this._modalStack.length === 0 && this._previousFocus && this._previousFocus.isConnected) {
      try {
        this._previousFocus.focus({ preventScroll: true });
      } catch {
        // ignore
      }
      this._previousFocus = null;
    }

    return removed;
  }

  clearModals() {
    while (this._modalStack.length > 0) {
      const top = this._modalStack.pop();
      if (top.lockInput && this._inputManager) {
        this._inputManager.popLock(`modal:${top.id}`);
      }
      if (typeof top.onClose === 'function') {
        top.onClose('clear');
      }
    }
    this._syncModalStack();
  }

  _syncModalStack() {
    const depth = this._modalStack.length;
    const top = this.getTopModal();
    const anyPause = this._modalStack.some((m) => m.pauseWorld);
    const anyDuck = this._modalStack.some((m) => m.duckAudio);

    if ('inert' in this._layers.hud) {
      this._layers.hud.inert = depth > 0;
    }
    this._root.dataset.modalOpen = depth > 0 ? 'true' : 'false';
    this._root.dataset.topModal = top ? top.id : '';
    this._layers.hud.classList.toggle('is-modal-hidden', depth > 0);

    if (this._bus) {
      this._bus.emit(EVENTS.UI_MODAL_STACK_CHANGED, {
        depth,
        topId: top ? top.id : null,
        pauseWorld: anyPause,
      });

      if (anyDuck !== this._isAudioDucked) {
        this._isAudioDucked = anyDuck;
        this._bus.emit(EVENTS.AUDIO_DUCK, {
          active: anyDuck,
          db: anyDuck ? -9.1 : 0,
        });
      }
    }
  }

  // =========================================================================
  // Kinetic Acornia EventBanner & Toast Notifications
  // =========================================================================

  showBanner({ titleTr = '', subtitleTr = '', tone = 'light', durationMs = 2300 } = {}) {
    if (!titleTr && !subtitleTr) return;

    if (this._bannerTimer) clearTimeout(this._bannerTimer);
    if (this._bannerHideTimer) clearTimeout(this._bannerHideTimer);

    this._bannerEl.className = `acornia-event-banner tone-${tone}`;
    this._bannerUpper.textContent = subtitleTr || (tone === 'mirror' ? 'GÖLGE DİYAR' : 'AYNA DİYARLARI');
    this._bannerLower.textContent = titleTr;

    // Force animation restart cleanly
    void this._bannerEl.offsetWidth;
    this._bannerEl.classList.add('is-showing');

    this._bannerTimer = setTimeout(() => {
      this._bannerEl.classList.remove('is-showing');
      this._bannerEl.classList.add('is-hiding');
      this._bannerHideTimer = setTimeout(() => {
        this._bannerEl.classList.remove('is-hiding');
      }, 260);
    }, durationMs);
  }

  showToast(messageTr, icon = '✨', durationMs = 2600) {
    if (!messageTr) return;

    const toast = document.createElement('div');
    toast.className = 'ui-toast';
    toast.setAttribute('role', 'status');
    toast.setAttribute('aria-live', 'polite');

    const iconSpan = document.createElement('span');
    iconSpan.textContent = icon || '✨';
    const textSpan = document.createElement('span');
    textSpan.textContent = messageTr;
    toast.append(iconSpan, textSpan);

    this._toastContainer.appendChild(toast);
    this._toasts.push(toast);

    while (this._toasts.length > 3) {
      const oldest = this._toasts.shift();
      oldest?.remove();
    }

    const fadeMs = Math.max(800, durationMs);
    setTimeout(() => {
      toast.classList.add('is-fading');
      setTimeout(() => {
        toast.remove();
        const idx = this._toasts.indexOf(toast);
        if (idx !== -1) this._toasts.splice(idx, 1);
      }, 260);
    }, fadeMs);
  }

  // =========================================================================
  // Settings Modal & Accessibility Propagation
  // =========================================================================

  openSettings() {
    if (this._settingsModal.classList.contains('is-open')) return;
    this._syncSettingsUI();
    this._settingsModal.classList.add('is-open');
    this.pushModal({
      id: 'settings',
      element: this._settingsModal,
      pauseWorld: true,
      lockInput: true,
      escapable: true,
      duckAudio: true,
      onClose: () => {
        this._settingsModal.classList.remove('is-open');
      },
    });
  }

  closeSettings() {
    if (!this._settingsModal.classList.contains('is-open')) return;
    this._settingsModal.classList.remove('is-open');
    this.popModal('settings');
  }

  toggleSettings() {
    if (this._settingsModal.classList.contains('is-open')) {
      this.closeSettings();
    } else {
      this.openSettings();
    }
  }

  toggleMute() {
    this.applySettings({ muted: !this._settings.muted });
  }

  /**
   * Apply partial settings update, update DOM flags, and emit SETTINGS_CHANGED.
   * @param {Partial<typeof AUDIO_CONFIG.defaultSettings>} partial
   * @param {boolean} [emit=true]
   */
  applySettings(partial, emit = true) {
    if (!partial || typeof partial !== 'object') return;
    if (this._applyingSettings) return;
    this._applyingSettings = true;

    try {
      if (typeof partial.muted === 'boolean') this._settings.muted = partial.muted;
      if (typeof partial.musicVol === 'number' && Number.isFinite(partial.musicVol)) {
        this._settings.musicVol = Math.max(0, Math.min(1, partial.musicVol));
      }
      if (typeof partial.sfxVol === 'number' && Number.isFinite(partial.sfxVol)) {
        this._settings.sfxVol = Math.max(0, Math.min(1, partial.sfxVol));
      }
      if (typeof partial.shakeIntensity === 'number' && Number.isFinite(partial.shakeIntensity)) {
        this._settings.shakeIntensity = Math.max(0, Math.min(1, partial.shakeIntensity));
      }
      if (typeof partial.reduceShake === 'boolean') {
        this._settings.reduceShake = partial.reduceShake;
      }
      if (typeof partial.reduceFlash === 'boolean') {
        this._settings.reduceFlash = partial.reduceFlash;
      }
      if (partial.forceTouch === 'auto' || partial.forceTouch === 'on' || partial.forceTouch === 'off') {
        this._settings.forceTouch = partial.forceTouch;
      }

      this._root.dataset.reduceFlash = this._settings.reduceFlash ? 'true' : 'false';
      this._root.dataset.reduceShake = this._settings.reduceShake ? 'true' : 'false';
      this._syncSettingsUI();

      if (emit && this._bus) {
        this._bus.emit(EVENTS.SETTINGS_CHANGED, { ...this._settings });
      }
    } finally {
      this._applyingSettings = false;
    }
  }

  // =========================================================================
  // Lifecycle: update / reset / dispose
  // =========================================================================

  update(_realDt) {
    // Strictly event-driven — zero per-frame DOM mutations
  }

  reset() {
    this.clearModals();
    this.setWorld(WORLD_IDS.LIGHT_SANCTUARY);
    this.setBackgroundBlur(false);
    this.setHudDimmed(false);
    this._chargeShimmer.classList.remove('is-active', 'to-light');
    this._rippleRing.style.opacity = '0';
    this._lowHpVignette.classList.remove('is-hurt', 'is-low-hp');
    this._bannerEl.className = 'acornia-event-banner';
    for (let i = 0; i < this._toasts.length; i++) {
      this._toasts[i].remove();
    }
    this._toasts.length = 0;
  }

  dispose() {
    this.clearModals();
    if (this._bannerTimer) clearTimeout(this._bannerTimer);
    if (this._bannerHideTimer) clearTimeout(this._bannerHideTimer);
    if (this._hurtTimer) clearTimeout(this._hurtTimer);

    for (let i = 0; i < this._unsubs.length; i++) {
      this._unsubs[i]();
    }
    this._unsubs.length = 0;

    for (let i = 0; i < this._unbinds.length; i++) {
      this._unbinds[i]();
    }
    this._unbinds.length = 0;

    if (typeof window !== 'undefined') {
      window.removeEventListener('resize', this._onResize);
      window.removeEventListener('orientationchange', this._onResize);
      window.removeEventListener('keydown', this._onKeyDown);
    }

    this._root?.remove();
  }

  // =========================================================================
  // Internal DOM Construction & Event Wiring
  // =========================================================================

  _buildDOM() {
    const existing = document.getElementById('ui-root');
    if (existing) existing.remove();

    const root = document.createElement('div');
    root.id = 'ui-root';
    root.dataset.world = 'light';
    root.dataset.inputMode = this._inputMode;
    root.dataset.viewport = this._viewportMode;
    root.dataset.mirrorBorder = 'false';
    root.dataset.reduceFlash = 'false';
    root.dataset.reduceShake = 'false';
    root.dataset.hudDim = 'false';

    // 1. Dual Viewport Frame Overlay (z-index: 6)
    const dimOverlay = document.createElement('div');
    dimOverlay.id = 'dimension-overlay';
    dimOverlay.setAttribute('aria-hidden', 'true');
    dimOverlay.innerHTML = `
      ${createLightFoliageSvg()}
      ${createMirrorShatterSvg()}
      <div id="mirror-charge-shimmer"></div>
      <div id="mirror-ripple-ring"></div>
      <div id="low-hp-vignette"></div>
      <div id="backdrop-blur-veil"></div>
    `;

    // 2. World-Space 3D->2D Diegetic Overlay Container (z-index: 8)
    const worldLayer = document.createElement('div');
    worldLayer.id = 'world-overlay-layer';
    worldLayer.setAttribute('aria-hidden', 'true');

    // 3. HUD Layer (z-index: 20)
    const hudLayer = document.createElement('div');
    hudLayer.id = 'hud-layer';

    // 4. Touch Controls Layer (z-index: 22)
    const touchLayer = document.createElement('div');
    touchLayer.id = 'touch-controls-layer';

    // 5. Event Banner & Toast Layer (z-index: 30)
    const bannerLayer = document.createElement('div');
    bannerLayer.id = 'event-banner-layer';
    bannerLayer.innerHTML = `
      <div class="acornia-event-banner" role="status" aria-live="polite">
        <div class="banner-upper-pill"></div>
        <div class="banner-lower-pill"></div>
      </div>
      <div id="toast-container"></div>
    `;

    // 6. Modal Stack Layer (z-index: 45)
    const modalLayer = document.createElement('div');
    modalLayer.id = 'modal-stack-layer';

    // 7. Loading Layer Mount (z-index: 60)
    const loadingLayer = document.createElement('div');
    loadingLayer.id = 'loading-layer-mount';

    root.append(dimOverlay, worldLayer, hudLayer, touchLayer, bannerLayer, modalLayer, loadingLayer);
    this._container.appendChild(root);

    this._root = root;
    this._dimensionOverlay = dimOverlay;
    this._chargeShimmer = dimOverlay.querySelector('#mirror-charge-shimmer');
    this._rippleRing = dimOverlay.querySelector('#mirror-ripple-ring');
    this._lowHpVignette = dimOverlay.querySelector('#low-hp-vignette');
    this._blurVeil = dimOverlay.querySelector('#backdrop-blur-veil');

    this._bannerEl = bannerLayer.querySelector('.acornia-event-banner');
    this._bannerUpper = bannerLayer.querySelector('.banner-upper-pill');
    this._bannerLower = bannerLayer.querySelector('.banner-lower-pill');
    this._toastContainer = bannerLayer.querySelector('#toast-container');

    this._layers = {
      dimension: dimOverlay,
      worldOverlay: worldLayer,
      hud: hudLayer,
      touch: touchLayer,
      banner: bannerLayer,
      modal: modalLayer,
      loading: loadingLayer,
    };

    this._buildSettingsModal();
  }

  _buildSettingsModal() {
    const t = UI_TEXT_TR.settings;
    const backdrop = document.createElement('div');
    backdrop.id = 'settings-modal';
    backdrop.className = 'modal-backdrop';
    backdrop.setAttribute('role', 'dialog');
    backdrop.setAttribute('aria-modal', 'true');
    backdrop.setAttribute('aria-labelledby', 'settings-modal-title');

    backdrop.innerHTML = `
      <div class="settings-card">
        <div class="settings-header">
          <h2 id="settings-modal-title" class="settings-title">⚙️ ${t.title}</h2>
          <button type="button" class="settings-close-x" aria-label="${t.closeBtn}">✕</button>
        </div>

        <div class="settings-row">
          <label for="set-mute-btn">🔊 Ses</label>
          <button id="set-mute-btn" type="button" class="settings-toggle-btn" aria-pressed="false">Açık</button>
        </div>

        <div class="settings-row">
          <label for="set-music-vol">🎵 ${t.musicVolume}</label>
          <div class="settings-slider-wrap">
            <input id="set-music-vol" class="settings-slider" type="range" min="0" max="100" step="5" value="75" />
            <span id="set-music-pct" class="settings-pct">75%</span>
          </div>
        </div>

        <div class="settings-row">
          <label for="set-sfx-vol">⚔️ ${t.sfxVolume}</label>
          <div class="settings-slider-wrap">
            <input id="set-sfx-vol" class="settings-slider" type="range" min="0" max="100" step="5" value="85" />
            <span id="set-sfx-pct" class="settings-pct">85%</span>
          </div>
        </div>

        <div class="settings-row">
          <label for="set-shake-vol">💥 ${t.screenShake}</label>
          <div class="settings-slider-wrap">
            <input id="set-shake-vol" class="settings-slider" type="range" min="0" max="100" step="5" value="85" />
            <span id="set-shake-pct" class="settings-pct">85%</span>
          </div>
        </div>

        <div class="settings-row">
          <label for="set-reduce-shake">🛡️ Sarsıntıyı Azalt</label>
          <button id="set-reduce-shake" type="button" class="settings-toggle-btn" aria-pressed="false">Kapalı</button>
        </div>

        <div class="settings-row">
          <label for="set-reduce-flash">🌙 ${t.reduceFlash}</label>
          <button id="set-reduce-flash" type="button" class="settings-toggle-btn" aria-pressed="false">Kapalı</button>
        </div>

        <div class="settings-row">
          <label>📱 ${t.touchControls}</label>
          <div class="settings-segmented" role="group" aria-label="${t.touchControls}">
            <button type="button" class="settings-seg-btn is-active" data-touch="auto">${t.touchAuto}</button>
            <button type="button" class="settings-seg-btn" data-touch="on">${t.touchOn}</button>
            <button type="button" class="settings-seg-btn" data-touch="off">${t.touchOff}</button>
          </div>
        </div>

        <button type="button" class="storybook-cta-btn settings-done-btn" style="align-self: center; margin-top: 4px;">
          ${t.closeBtn}
        </button>
      </div>
    `;

    this._layers.modal.appendChild(backdrop);
    this._settingsModal = backdrop;
    this._setMuteBtn = backdrop.querySelector('#set-mute-btn');
    this._setMusicSlider = backdrop.querySelector('#set-music-vol');
    this._setMusicPct = backdrop.querySelector('#set-music-pct');
    this._setSfxSlider = backdrop.querySelector('#set-sfx-vol');
    this._setSfxPct = backdrop.querySelector('#set-sfx-pct');
    this._setShakeSlider = backdrop.querySelector('#set-shake-vol');
    this._setShakePct = backdrop.querySelector('#set-shake-pct');
    this._setReduceShakeBtn = backdrop.querySelector('#set-reduce-shake');
    this._setReduceFlashBtn = backdrop.querySelector('#set-reduce-flash');
    this._setTouchBtns = Array.from(backdrop.querySelectorAll('.settings-seg-btn'));

    const closeX = backdrop.querySelector('.settings-close-x');
    const doneBtn = backdrop.querySelector('.settings-done-btn');

    this._unbinds.push(
      bindTap(closeX, () => this.closeSettings()),
      bindTap(doneBtn, () => this.closeSettings()),
      bindTap(this._setMuteBtn, () => this.applySettings({ muted: !this._settings.muted })),
      bindTap(this._setReduceShakeBtn, () => this.applySettings({ reduceShake: !this._settings.reduceShake })),
      bindTap(this._setReduceFlashBtn, () => this.applySettings({ reduceFlash: !this._settings.reduceFlash }))
    );

    for (let i = 0; i < this._setTouchBtns.length; i++) {
      const btn = this._setTouchBtns[i];
      const mode = btn.dataset.touch;
      this._unbinds.push(bindTap(btn, () => this.applySettings({ forceTouch: mode })));
    }

    const onMusicInput = () => {
      this.applySettings({ musicVol: Number(this._setMusicSlider.value) / 100 });
    };
    const onSfxInput = () => {
      this.applySettings({ sfxVol: Number(this._setSfxSlider.value) / 100 });
    };
    const onShakeInput = () => {
      const val = Number(this._setShakeSlider.value) / 100;
      this.applySettings({ shakeIntensity: val, reduceShake: val <= 0.05 });
    };
    const onBackdropClick = (e) => {
      if (e.target === backdrop) this.closeSettings();
    };

    this._setMusicSlider.addEventListener('input', onMusicInput);
    this._setSfxSlider.addEventListener('input', onSfxInput);
    this._setShakeSlider.addEventListener('input', onShakeInput);
    backdrop.addEventListener('pointerdown', onBackdropClick);

    this._unbinds.push(() => {
      this._setMusicSlider.removeEventListener('input', onMusicInput);
      this._setSfxSlider.removeEventListener('input', onSfxInput);
      this._setShakeSlider.removeEventListener('input', onShakeInput);
      backdrop.removeEventListener('pointerdown', onBackdropClick);
    });
  }

  _syncSettingsUI() {
    if (!this._settingsModal) return;
    this._setMuteBtn.setAttribute('aria-pressed', String(this._settings.muted));
    this._setMuteBtn.textContent = this._settings.muted ? 'Sessiz' : 'Açık';

    const mPct = Math.round(this._settings.musicVol * 100);
    this._setMusicSlider.value = String(mPct);
    this._setMusicPct.textContent = `${mPct}%`;

    const sPct = Math.round(this._settings.sfxVol * 100);
    this._setSfxSlider.value = String(sPct);
    this._setSfxPct.textContent = `${sPct}%`;

    const shPct = Math.round(this._settings.shakeIntensity * 100);
    this._setShakeSlider.value = String(shPct);
    this._setShakePct.textContent = `${shPct}%`;

    this._setReduceShakeBtn.setAttribute('aria-pressed', String(this._settings.reduceShake));
    this._setReduceShakeBtn.textContent = this._settings.reduceShake ? 'Açık' : 'Kapalı';

    this._setReduceFlashBtn.setAttribute('aria-pressed', String(this._settings.reduceFlash));
    this._setReduceFlashBtn.textContent = this._settings.reduceFlash ? 'Açık' : 'Kapalı';

    for (let i = 0; i < this._setTouchBtns.length; i++) {
      const btn = this._setTouchBtns[i];
      btn.classList.toggle('is-active', btn.dataset.touch === this._settings.forceTouch);
    }
  }

  _bindEvents() {
    this._onResize = () => this._applyViewportState();
    this._onKeyDown = (e) => this._handleGlobalKeyDown(e);

    if (typeof window !== 'undefined') {
      window.addEventListener('resize', this._onResize, { passive: true });
      window.addEventListener('orientationchange', this._onResize, { passive: true });
      window.addEventListener('keydown', this._onKeyDown);
    }

    if (!this._bus) return;

    this._unsubs.push(
      this._bus.on(EVENTS.INPUT_DEVICE_CHANGED, ({ device } = {}) => {
        if (this._settings.forceTouch === 'auto') {
          this.setInputMode(device === 'touch' ? 'touch' : 'desktop');
        }
      }),

      this._bus.on(EVENTS.SETTINGS_CHANGED, (partial) => {
        this.applySettings(partial, false);
      }),

      this._bus.on(EVENTS.INPUT_ACTION, ({ action, phase } = {}) => {
        if (action !== INTENTS.PAUSE || phase !== 'press') return;
        const top = this.getTopModal();
        if (top) {
          if (top.escapable) {
            if (typeof top.onClose === 'function') {
              top.onClose('escape');
            }
            this.popModal(top.id);
          }
        } else {
          this.openSettings();
        }
      }),

      // 5-Beat Mirror-World Portal Choreography
      this._bus.on(EVENTS.WORLD_TRANSITION_START, ({ toWorld } = {}) => {
        const toLight = toWorld === WORLD_IDS.LIGHT_SANCTUARY;
        this._chargeShimmer.classList.toggle('to-light', toLight);
        this._chargeShimmer.classList.add('is-active');
        this._rippleRing.classList.toggle('to-light', toLight);
        this._rippleRing.style.opacity = '0';
        this._rippleRing.style.transform = 'scale(0.04)';
      }),

      this._bus.on(EVENTS.WORLD_WAVE_PROGRESS, ({ t01 = 0, toWorld } = {}) => {
        const toLight = toWorld === WORLD_IDS.LIGHT_SANCTUARY;
        this._rippleRing.classList.toggle('to-light', toLight);
        const clamped = Math.max(0, Math.min(1, t01));
        const scale = 0.06 + clamped * 2.55;
        const opacity = clamped < 0.85 ? Math.sin(clamped * Math.PI) * (this._settings.reduceFlash ? 0.25 : 0.92) : (1 - clamped) * 4;
        this._rippleRing.style.transform = `scale(${scale.toFixed(3)})`;
        this._rippleRing.style.opacity = `${Math.max(0, Math.min(1, opacity)).toFixed(3)}`;
      }),

      this._bus.on(EVENTS.CAMERA_MIRROR_BORDER_SNAP, ({ enteringMirror } = {}) => {
        this.setMirrorBorderActive(Boolean(enteringMirror));
      }),

      this._bus.on(EVENTS.WORLD_SWAPPED, ({ worldId } = {}) => {
        this.setWorld(worldId);
        const worldMeta = UI_TEXT_TR.worlds[this._activeWorld];
        if (worldMeta) {
          this.showBanner({
            titleTr: worldMeta.bannerTitleTr,
            subtitleTr: worldMeta.bannerSubTr,
            tone: this._activeWorld === WORLD_IDS.SHADOW_MIRROR ? 'mirror' : 'light',
            durationMs: 2200,
          });
        }
      }),

      this._bus.on(EVENTS.WORLD_TRANSITION_END, ({ worldId } = {}) => {
        this._chargeShimmer.classList.remove('is-active');
        this._rippleRing.style.opacity = '0';
        if (worldId) this.setWorld(worldId);
      }),

      this._bus.on(EVENTS.CAMERA_BACKGROUND_BLUR, ({ active, radiusPx } = {}) => {
        this.setBackgroundBlur(Boolean(active), radiusPx || 7);
      }),

      this._bus.on(EVENTS.GAME_MODE_CHANGED, ({ next } = {}) => {
        const shouldDim = next === GAME_MODES.CHEST_UNLOCK || next === GAME_MODES.BOSS_INTRO;
        this.setHudDimmed(shouldDim);
      }),

      this._bus.on(EVENTS.PLAYER_DAMAGED, ({ hp, maxHp } = {}) => {
        this._lowHpVignette.classList.add('is-hurt');
        if (this._hurtTimer) clearTimeout(this._hurtTimer);
        this._hurtTimer = setTimeout(() => {
          this._lowHpVignette.classList.remove('is-hurt');
        }, 210);
        if (typeof hp === 'number' && typeof maxHp === 'number' && maxHp > 0) {
          this._lowHpVignette.classList.toggle('is-low-hp', hp / maxHp <= 0.3 && hp > 0);
        }
      }),

      this._bus.on(EVENTS.PLAYER_HEALED, ({ hp, maxHp } = {}) => {
        if (typeof hp === 'number' && typeof maxHp === 'number' && maxHp > 0) {
          this._lowHpVignette.classList.toggle('is-low-hp', hp / maxHp <= 0.3 && hp > 0);
        }
      }),

      this._bus.on(EVENTS.UI_TOAST, ({ messageTr, icon, durationMs } = {}) => {
        this.showToast(messageTr, icon, durationMs);
      }),

      this._bus.on(EVENTS.UI_BANNER, (payload) => {
        this.showBanner(payload);
      }),

      this._bus.on(EVENTS.BOSS_SPAWNED, () => {
        this.showBanner({
          titleTr: UI_TEXT_TR.banners.bossIntroTitle,
          subtitleTr: UI_TEXT_TR.banners.bossIntroSub,
          tone: 'boss',
          durationMs: 2400,
        });
      }),

      this._bus.on(EVENTS.BOSS_SHIELD_SHATTERED, () => {
        this.showBanner({
          titleTr: UI_TEXT_TR.banners.shieldBrokenTitle,
          subtitleTr: UI_TEXT_TR.banners.shieldBrokenSub,
          tone: 'gold',
          durationMs: 2200,
        });
      }),

      this._bus.on(EVENTS.BOSS_PHASE_CHANGED, ({ phase, titleTr } = {}) => {
        if (phase === 2) {
          this.showBanner({
            titleTr: titleTr || UI_TEXT_TR.banners.bossPhase2Title,
            subtitleTr: UI_TEXT_TR.banners.bossPhase2Sub,
            tone: 'boss',
            durationMs: 2200,
          });
        }
      }),

      this._bus.on(EVENTS.COMBAT_ARENA_CLEAR, () => {
        this.showBanner({
          titleTr: UI_TEXT_TR.banners.arenaClearedTitle,
          subtitleTr: UI_TEXT_TR.banners.arenaClearedSub,
          tone: 'gold',
          durationMs: 2400,
        });
      }),

      this._bus.on(EVENTS.WORLD_RESTORATION_START, () => {
        this.showBanner({
          titleTr: UI_TEXT_TR.banners.restorationTitle,
          subtitleTr: UI_TEXT_TR.banners.restorationSub,
          tone: 'gold',
          durationMs: 2600,
        });
      }),

      this._bus.on(EVENTS.GAME_RESET, () => {
        this.reset();
      })
    );
  }

  _handleGlobalKeyDown(e) {
    if (e.code !== 'Tab') return;
    const top = this.getTopModal();
    if (!top || !top.element) return;

    const focusables = Array.from(top.element.querySelectorAll(FOCUSABLE_SELECTOR)).filter(
      (el) => el.offsetParent !== null
    );
    if (focusables.length === 0) return;

    const first = focusables[0];
    const last = focusables[focusables.length - 1];
    if (e.shiftKey && document.activeElement === first) {
      e.preventDefault();
      last.focus();
    } else if (!e.shiftKey && document.activeElement === last) {
      e.preventDefault();
      first.focus();
    }
  }

  _computeViewportMode() {
    if (typeof window === 'undefined') return 'desktop';
    const w = window.innerWidth;
    const h = window.innerHeight;
    if (h <= 500 && w > h) return 'landscape-compact';
    if (w <= 680) return 'portrait';
    return 'desktop';
  }

  _applyViewportState() {
    this._viewportMode = this._computeViewportMode();
    if (this._root) {
      this._root.dataset.viewport = this._viewportMode;
    }
  }
}
