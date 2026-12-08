/**
 * Live hot-swapping InputDeviceTracker + Multi-Touch Mobile TouchControls.
 *
 * - InputDeviceTracker: detects 'desktop' <-> 'touch' dynamically via matchMedia,
 *   pointerType, keydown, InputManager events, and Settings forceTouch override.
 * - Bottom-Left Virtual Joystick: pointerId-locked, smooth clamped knob, feeds raw
 *   [-1, 1] vector into InputManager.setVirtualMove() (which applies 0.14 deadzone & 1.25 curve).
 * - Bottom-Right 4-Button Action Arc (>= 56px / 64px+ targets): Saldır, Büyü, Kaçış, Ayna
 *   + Contextual Etkileş pill (visible only in range) + D20 Ready badge.
 * - Zero clipping & zero overlap in both 390×844 portrait and 844×390 landscape!
 */

import { EVENTS } from '../core/EventBus.js';
import { INTENTS } from '../core/InputManager.js';

const CD_RING_RADIUS = 28;
const CD_RING_CIRCUMFERENCE = 2 * Math.PI * CD_RING_RADIUS;

export class InputDeviceTracker {
  /**
   * @param {object} [options]
   * @param {import('../core/EventBus.js').EventBus | null} [options.bus=null]
   * @param {import('./UIManager.js').UIManager | null} [options.uiManager=null]
   * @param {import('../core/InputManager.js').InputManager | null} [options.inputManager=null]
   * @param {(mode: 'desktop' | 'touch') => void} [options.onModeChange=null]
   */
  constructor({ bus = null, uiManager = null, inputManager = null, onModeChange = null } = {}) {
    this._bus = bus;
    this._uiManager = uiManager;
    this._inputManager = inputManager;
    this._onModeChange = onModeChange;

    this._forceTouch = uiManager?.settings?.forceTouch || 'auto';
    const coarse =
      typeof window !== 'undefined' &&
      typeof window.matchMedia === 'function' &&
      window.matchMedia('(pointer: coarse)').matches;
    this._detectedMode = inputManager?.device === 'touch' || coarse ? 'touch' : 'desktop';
    this._effectiveMode = this._computeEffectiveMode();

    this._unsubs = [];
    this._onPointerDown = this._handlePointerDown.bind(this);
    this._onKeyDown = this._handleKeyDown.bind(this);

    if (typeof window !== 'undefined') {
      window.addEventListener('pointerdown', this._onPointerDown, { passive: true });
      window.addEventListener('keydown', this._onKeyDown, { passive: true });
    }

    if (this._bus) {
      this._unsubs.push(
        this._bus.on(EVENTS.INPUT_DEVICE_CHANGED, ({ device } = {}) => {
          this._detectedMode = device === 'touch' ? 'touch' : 'desktop';
          this._sync();
        }),
        this._bus.on(EVENTS.SETTINGS_CHANGED, ({ forceTouch } = {}) => {
          if (forceTouch === 'auto' || forceTouch === 'on' || forceTouch === 'off') {
            this._forceTouch = forceTouch;
            this._sync();
          }
        })
      );
    }

    this._sync(true);
  }

  get mode() {
    return this._effectiveMode;
  }

  get isTouch() {
    return this._effectiveMode === 'touch';
  }

  setForceTouch(forceTouch) {
    if (forceTouch === 'auto' || forceTouch === 'on' || forceTouch === 'off') {
      this._forceTouch = forceTouch;
      this._sync();
    }
  }

  /**
   * Format an action prompt label according to active input device.
   * @param {string} keyHint e.g. 'E'
   * @param {string} labelTr e.g. 'Konuş'
   * @returns {string}
   */
  formatPrompt(keyHint, labelTr) {
    if (this.isTouch || !keyHint) return labelTr;
    return `[${keyHint}] ${labelTr}`;
  }

  dispose() {
    if (typeof window !== 'undefined') {
      window.removeEventListener('pointerdown', this._onPointerDown);
      window.removeEventListener('keydown', this._onKeyDown);
    }
    for (let i = 0; i < this._unsubs.length; i++) {
      this._unsubs[i]();
    }
    this._unsubs.length = 0;
  }

  _computeEffectiveMode() {
    if (this._forceTouch === 'on') return 'touch';
    if (this._forceTouch === 'off') return 'desktop';
    return this._detectedMode;
  }

  _sync(forceNotify = false) {
    const next = this._computeEffectiveMode();
    if (!forceNotify && next === this._effectiveMode) return;
    this._effectiveMode = next;
    if (this._uiManager) {
      this._uiManager.setInputMode(next);
    } else {
      const root = document.getElementById('ui-root');
      if (root) root.dataset.inputMode = next;
    }
    if (this._onModeChange) {
      this._onModeChange(next);
    }
  }

  _handlePointerDown(e) {
    if (e.pointerType === 'touch') {
      this._detectedMode = 'touch';
      this._sync();
    } else if (e.pointerType === 'mouse') {
      this._detectedMode = 'desktop';
      this._sync();
    }
  }

  _handleKeyDown() {
    this._detectedMode = 'desktop';
    this._sync();
  }
}

function createCdRingSvg() {
  return `
<svg class="tbtn-cd-svg" viewBox="0 0 64 64" aria-hidden="true">
  <circle
    class="tbtn-cd-ring"
    cx="32"
    cy="32"
    r="${CD_RING_RADIUS}"
    stroke-dasharray="${CD_RING_CIRCUMFERENCE.toFixed(2)}"
    stroke-dashoffset="${CD_RING_CIRCUMFERENCE.toFixed(2)}"
  />
</svg>`;
}

export class TouchControls {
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
    this._mount = container || uiManager?.layers?.touch || document.body;

    this._joyPointerId = null;
    this._joyOriginX = 0;
    this._joyOriginY = 0;
    this._joyMaxRadius = 42;
    this._activeButtonPointers = new Map();

    this._unsubs = [];
    this._cleanups = [];

    this._buildDOM();
    this._bindJoystick();
    this._bindButtons();
    this._bindEvents();

    this.deviceTracker = new InputDeviceTracker({
      bus,
      uiManager,
      inputManager,
      onModeChange: (mode) => {
        if (mode !== 'touch') {
          this.releaseAllInputs();
        }
      },
    });
  }

  get inputMode() {
    return this.deviceTracker.mode;
  }

  releaseAllInputs() {
    this._resetJoystick();
    if (!this._activeButtonPointers) return;
    for (const [pointerId, info] of this._activeButtonPointers) {
      info.el?.classList.remove('is-pressed');
      if (this._inputManager) {
        this._inputManager.releaseAction(info.intent, 'touch');
      }
      this._activeButtonPointers.delete(pointerId);
    }
  }

  setCooldowns({ spell01 = 0, dash01 = 0, mirror01 = 0 } = {}) {
    this._setRingCooldown(this._spellCdRing, spell01);
    this._setRingCooldown(this._dashCdRing, dash01);
    this._setRingCooldown(this._mirrorCdRing, mirror01);
  }

  setD20Ready(ready) {
    this._d20Btn.classList.toggle('is-ready', Boolean(ready));
  }

  setProximityPrompt(nearest) {
    if (!nearest) {
      this._interactBtn.classList.remove('is-visible', 'kind-portal', 'kind-chest');
      return;
    }

    const type = String(nearest.type || '').toLowerCase();
    const isPortal = type.includes('portal') || type.includes('mirror');
    const isChest = type.includes('chest') || type.includes('relic');
    const icon = isPortal ? '🪞' : isChest ? '🎲' : type.includes('tavern') ? '⚗️' : '🧙';

    this._interactIcon.textContent = icon;
    this._interactLabel.textContent = nearest.labelTr || 'Etkileş';
    this._interactBtn.classList.toggle('kind-portal', isPortal);
    this._interactBtn.classList.toggle('kind-chest', isChest);
    this._interactBtn.classList.add('is-visible');
  }

  update(_realDt) {
    // Event-driven & pointer-driven — zero per-frame polling
  }

  reset() {
    this.releaseAllInputs();
    this.setCooldowns({ spell01: 0, dash01: 0, mirror01: 0 });
    this.setD20Ready(false);
    this.setProximityPrompt(null);
    this._mount.classList.remove('is-locked');
  }

  dispose() {
    this.releaseAllInputs();
    this.deviceTracker.dispose();

    for (let i = 0; i < this._unsubs.length; i++) {
      this._unsubs[i]();
    }
    this._unsubs.length = 0;

    for (let i = 0; i < this._cleanups.length; i++) {
      this._cleanups[i]();
    }
    this._cleanups.length = 0;

    this._joyZone?.remove();
    this._actionCluster?.remove();
  }

  // =========================================================================
  // DOM Construction
  // =========================================================================

  _buildDOM() {
    const joyZone = document.createElement('div');
    joyZone.className = 'touch-joystick-zone';
    joyZone.dataset.testid = 'touch-joystick';
    joyZone.setAttribute('role', 'application');
    joyZone.setAttribute('aria-label', 'Hareket Kumandası');
    joyZone.innerHTML = `
      <div class="touch-joystick-ring" aria-hidden="true"></div>
      <div class="touch-joystick-knob" aria-hidden="true"></div>
    `;

    const actionCluster = document.createElement('div');
    actionCluster.className = 'touch-action-cluster';
    actionCluster.dataset.testid = 'touch-action-arc';
    actionCluster.innerHTML = `
      <button type="button" class="touch-btn touch-btn-interact" data-intent="${INTENTS.INTERACT}" aria-label="Etkileş">
        <span class="tbtn-icon interact-icon" aria-hidden="true">✨</span>
        <span class="tbtn-label interact-label">Etkileş</span>
      </button>

      <button type="button" class="touch-btn touch-btn-d20" data-intent="${INTENTS.D20}" aria-label="D20 Kritik">
        <span class="tbtn-icon" aria-hidden="true">🎲</span>
        <span class="tbtn-label">D20</span>
      </button>

      <button type="button" class="touch-btn touch-btn-mirror" data-intent="${INTENTS.MIRROR}" aria-label="Ayna Geçidi">
        ${createCdRingSvg()}
        <span class="tbtn-icon" aria-hidden="true">🪞</span>
        <span class="tbtn-label">Ayna</span>
      </button>

      <button type="button" class="touch-btn touch-btn-spell" data-intent="${INTENTS.SPELL}" aria-label="Büyü">
        ${createCdRingSvg()}
        <span class="tbtn-icon" aria-hidden="true">🔮</span>
        <span class="tbtn-label">Büyü</span>
      </button>

      <button type="button" class="touch-btn touch-btn-dash" data-intent="${INTENTS.DASH}" aria-label="Kaçış">
        ${createCdRingSvg()}
        <span class="tbtn-icon" aria-hidden="true">💨</span>
        <span class="tbtn-label">Kaçış</span>
      </button>

      <button type="button" class="touch-btn touch-btn-attack" data-intent="${INTENTS.ATTACK}" aria-label="Saldır">
        <span class="tbtn-icon" aria-hidden="true">⚔️</span>
        <span class="tbtn-label">Saldır</span>
      </button>
    `;

    this._mount.append(joyZone, actionCluster);

    this._joyZone = joyZone;
    this._joyKnob = joyZone.querySelector('.touch-joystick-knob');
    this._actionCluster = actionCluster;

    this._attackBtn = actionCluster.querySelector('.touch-btn-attack');
    this._spellBtn = actionCluster.querySelector('.touch-btn-spell');
    this._dashBtn = actionCluster.querySelector('.touch-btn-dash');
    this._mirrorBtn = actionCluster.querySelector('.touch-btn-mirror');
    this._d20Btn = actionCluster.querySelector('.touch-btn-d20');
    this._interactBtn = actionCluster.querySelector('.touch-btn-interact');
    this._interactIcon = actionCluster.querySelector('.interact-icon');
    this._interactLabel = actionCluster.querySelector('.interact-label');

    this._spellCdRing = this._spellBtn.querySelector('.tbtn-cd-ring');
    this._dashCdRing = this._dashBtn.querySelector('.tbtn-cd-ring');
    this._mirrorCdRing = this._mirrorBtn.querySelector('.tbtn-cd-ring');
  }

  // =========================================================================
  // Multi-Touch pointerId-Locked Virtual Joystick
  // =========================================================================

  _bindJoystick() {
    const onDown = (e) => {
      if (this._joyPointerId !== null) return;
      if (e.pointerType === 'mouse' && e.button !== 0) return;

      e.preventDefault();
      e.stopPropagation();

      const rect = this._joyZone.getBoundingClientRect();
      this._joyPointerId = e.pointerId;
      this._joyOriginX = rect.left + rect.width * 0.5;
      this._joyOriginY = rect.top + rect.height * 0.5;
      this._joyMaxRadius = Math.max(28, rect.width * 0.36);

      try {
        this._joyZone.setPointerCapture(e.pointerId);
      } catch {
        // Synthetic Playwright touch events may not support capture
      }

      this._updateJoystick(e.clientX, e.clientY);
    };

    const onMove = (e) => {
      if (e.pointerId !== this._joyPointerId) return;
      e.preventDefault();
      this._updateJoystick(e.clientX, e.clientY);
    };

    const onEnd = (e) => {
      if (e.pointerId !== this._joyPointerId) return;
      e.preventDefault();
      this._resetJoystick();
    };

    this._joyZone.addEventListener('pointerdown', onDown);
    this._joyZone.addEventListener('pointermove', onMove);
    this._joyZone.addEventListener('pointerup', onEnd);
    this._joyZone.addEventListener('pointercancel', onEnd);
    this._joyZone.addEventListener('lostpointercapture', onEnd);

    this._cleanups.push(() => {
      this._joyZone.removeEventListener('pointerdown', onDown);
      this._joyZone.removeEventListener('pointermove', onMove);
      this._joyZone.removeEventListener('pointerup', onEnd);
      this._joyZone.removeEventListener('pointercancel', onEnd);
      this._joyZone.removeEventListener('lostpointercapture', onEnd);
    });
  }

  _updateJoystick(clientX, clientY) {
    let dx = clientX - this._joyOriginX;
    let dy = clientY - this._joyOriginY;
    const dist = Math.hypot(dx, dy);
    const maxR = this._joyMaxRadius;

    if (dist > maxR && dist > 0) {
      const s = maxR / dist;
      dx *= s;
      dy *= s;
    }

    this._joyKnob.style.transform = `translate3d(${dx.toFixed(1)}px, ${dy.toFixed(1)}px, 0)`;

    const rawX = Math.max(-1, Math.min(1, dx / maxR));
    const rawZ = Math.max(-1, Math.min(1, dy / maxR));
    if (this._inputManager) {
      this._inputManager.setVirtualMove(rawX, rawZ);
    }
  }

  _resetJoystick() {
    this._joyPointerId = null;
    if (this._joyKnob) {
      this._joyKnob.style.transform = 'translate3d(0px, 0px, 0)';
    }
    if (this._inputManager) {
      this._inputManager.clearVirtualMove();
    }
  }

  // =========================================================================
  // Multi-Touch Action Arc Buttons (Press & Hold/Release safe!)
  // =========================================================================

  _bindButtons() {
    const buttons = [
      this._attackBtn,
      this._spellBtn,
      this._dashBtn,
      this._mirrorBtn,
      this._d20Btn,
      this._interactBtn,
    ];

    for (let i = 0; i < buttons.length; i++) {
      const btn = buttons[i];
      const intent = btn.dataset.intent;
      let lastPointerDownMs = -10000;

      const onDown = (e) => {
        if (e.pointerType === 'mouse' && e.button !== 0) return;
        e.preventDefault();
        e.stopPropagation();

        lastPointerDownMs = performance.now();
        btn.classList.add('is-pressed');
        this._activeButtonPointers.set(e.pointerId, { el: btn, intent });

        try {
          btn.setPointerCapture(e.pointerId);
        } catch {
          // ignore synthetic pointer events
        }

        if (this._inputManager) {
          this._inputManager.triggerAction(intent, 'touch');
        } else if (this._bus) {
          this._bus.emit(EVENTS.INPUT_ACTION, { action: intent, source: 'touch', phase: 'press' });
        }
      };

      const onUp = (e) => {
        const entry = this._activeButtonPointers.get(e.pointerId);
        if (!entry) return;
        e.preventDefault();
        this._activeButtonPointers.delete(e.pointerId);
        btn.classList.remove('is-pressed');

        if (this._inputManager) {
          this._inputManager.releaseAction(intent, 'touch');
        } else if (this._bus) {
          this._bus.emit(EVENTS.INPUT_ACTION, { action: intent, source: 'touch', phase: 'release' });
        }
      };

      // Accessible click fallback (Playwright .click() / keyboard)
      const onClick = (e) => {
        if (performance.now() - lastPointerDownMs < 450) {
          e.preventDefault();
          e.stopPropagation();
          return;
        }
        e.preventDefault();
        e.stopPropagation();
        if (this._inputManager) {
          this._inputManager.triggerAction(intent, 'touch');
          setTimeout(() => this._inputManager?.releaseAction(intent, 'touch'), 60);
        } else if (this._bus) {
          this._bus.emit(EVENTS.INPUT_ACTION, { action: intent, source: 'touch', phase: 'press' });
        }
      };

      btn.addEventListener('pointerdown', onDown);
      btn.addEventListener('pointerup', onUp);
      btn.addEventListener('pointercancel', onUp);
      btn.addEventListener('lostpointercapture', onUp);
      btn.addEventListener('click', onClick);

      this._cleanups.push(() => {
        btn.removeEventListener('pointerdown', onDown);
        btn.removeEventListener('pointerup', onUp);
        btn.removeEventListener('pointercancel', onUp);
        btn.removeEventListener('lostpointercapture', onUp);
        btn.removeEventListener('click', onClick);
      });
    }
  }

  _bindEvents() {
    const onBlur = () => this.releaseAllInputs();
    if (typeof window !== 'undefined') {
      window.addEventListener('blur', onBlur);
      this._cleanups.push(() => window.removeEventListener('blur', onBlur));
    }

    if (!this._bus) return;

    this._unsubs.push(
      this._bus.on(EVENTS.UI_MODAL_STACK_CHANGED, ({ depth = 0 } = {}) => {
        const locked = depth > 0;
        this._mount.classList.toggle('is-locked', locked);
        if (locked) this.releaseAllInputs();
      }),

      this._bus.on(EVENTS.PLAYER_COOLDOWNS_CHANGED, (payload) => {
        this.setCooldowns(payload);
      }),

      this._bus.on(EVENTS.PLAYER_STATS_CHANGED, ({ d20Charge01 } = {}) => {
        if (typeof d20Charge01 === 'number') {
          this.setD20Ready(d20Charge01 >= 0.999);
        }
      }),

      this._bus.on(EVENTS.PROXIMITY_CHANGED, ({ nearest } = {}) => {
        this.setProximityPrompt(nearest);
      }),

      this._bus.on(EVENTS.WORLD_TRANSITION_START, () => {
        this.releaseAllInputs();
      }),

      this._bus.on(EVENTS.GAME_RESET, () => {
        this.reset();
      })
    );
  }

  _setRingCooldown(circleEl, cd01) {
    if (!circleEl) return;
    const clamped = Math.max(0, Math.min(1, Number(cd01) || 0));
    const offset = CD_RING_CIRCUMFERENCE * (1 - clamped);
    circleEl.style.strokeDashoffset = offset.toFixed(2);
  }
}
