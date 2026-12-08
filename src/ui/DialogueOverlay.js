/**
 * Art-Nouveau Filigree Capsule DialogueOverlay (Acornia: Mirror Worlds f07, Trait #14).
 *
 * - Positioned lower-center so the zoomed-in 3D Hero + NPC remain 100% unobstructed above!
 * - Deep charcoal-espresso translucent capsule with symmetrical curved leaf/star SVG filigree
 * - Tilted #9D2B5B berry-maroon speaker nameplate tab straddling the upper-left rim
 * - Character portrait badge with bouncing speaking cadence
 * - Real-time typewriter reveal, page indicator dots, tactile Devam / Tamam & Geç buttons
 */

import { EVENTS } from '../core/EventBus.js';
import { UI_TEXT_TR } from '../data/gameConfig.js';
import { bindTap } from './tapHelper.js';

function createArtNouveauFiligreeSvg(sideClass) {
  return `
<svg class="dialogue-filigree ${sideClass}" viewBox="0 0 40 120" preserveAspectRatio="xMidYMid meet" aria-hidden="true">
  <g fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round">
    <!-- Outer Art-Nouveau botanical curve matching capsule rim -->
    <path d="M32,12 C10,24 6,46 6,60 C6,74 10,96 32,108" />
    <!-- Secondary inner filigree tendrils -->
    <path d="M26,24 C15,34 13,48 16,56" stroke-opacity="0.7" />
    <path d="M26,96 C15,86 13,72 16,64" stroke-opacity="0.7" />
    <!-- Delicate radial leaf/spark lines -->
    <line x1="12" y1="60" x2="22" y2="60" stroke-opacity="0.65" />
    <line x1="17" y1="49" x2="25" y2="54" stroke-opacity="0.55" />
    <line x1="17" y1="71" x2="25" y2="66" stroke-opacity="0.55" />
  </g>
  <!-- Center 4-point star gem -->
  <polygon points="10,54 12.2,58.2 16.5,60 12.2,61.8 10,66 7.8,61.8 3.5,60 7.8,58.2" fill="currentColor" />
  <circle cx="28" cy="18" r="2.2" fill="currentColor" opacity="0.8" />
  <circle cx="28" cy="102" r="2.2" fill="currentColor" opacity="0.8" />
</svg>`;
}

const CHARS_PER_SEC = 58;
const OPEN_DEBOUNCE_MS = 160;

export class DialogueOverlay {
  /**
   * @param {object} [options]
   * @param {import('../core/EventBus.js').EventBus | null} [options.bus=null]
   * @param {import('./UIManager.js').UIManager | null} [options.uiManager=null]
   * @param {HTMLElement | null} [options.container=null]
   * @param {(pitchHz: number) => void} [options.onTypeBlip=null]
   */
  constructor({ bus = null, uiManager = null, container = null, onTypeBlip = null } = {}) {
    this._bus = bus;
    this._uiManager = uiManager;
    this._mount = container || uiManager?.layers?.modal || document.body;
    this._onTypeBlip = onTypeBlip;

    this._isOpen = false;
    this._openedAtMs = -10000;
    this._speakerId = '';
    this._speakerPitch = 360;
    this._pages = [];
    this._pageIndex = 0;
    this._charFloat = 0;
    this._revealedChars = 0;
    this._isTyping = false;
    this._onComplete = null;
    this._onCompleteEvent = null;

    this._rafId = null;
    this._lastNow = 0;
    this._unsubs = [];
    this._unbinds = [];
    this._onKeyDown = this._handleKeyDown.bind(this);

    this._buildDOM();
    this._bindEvents();
  }

  get isOpen() {
    return this._isOpen;
  }

  /**
   * Open the Art-Nouveau filigree dialogue capsule.
   */
  open({
    speakerId = 'npc_sage',
    speakerNameTr = 'Bilge Büyücü Alaric',
    speakerIcon = '🧙',
    speakerPitch = 360,
    pages = [],
    onComplete = null,
    onCompleteEvent = null,
  } = {}) {
    const cleanPages = Array.isArray(pages) && pages.length > 0 ? pages : ['...'];

    this._speakerId = speakerId;
    this._speakerPitch = speakerPitch || 360;
    this._pages = cleanPages;
    this._pageIndex = 0;
    this._onComplete = typeof onComplete === 'function' ? onComplete : null;
    this._onCompleteEvent = onCompleteEvent || null;
    this._isOpen = true;
    this._openedAtMs = performance.now();

    this._nameEl.textContent = speakerNameTr;
    this._portraitEl.textContent = speakerIcon || '🧙';

    this._renderDots();
    this._startPage(0);

    this._overlay.classList.add('is-open');

    this._uiManager?.pushModal({
      id: 'dialogue',
      element: this._overlay,
      pauseWorld: false,
      lockInput: true,
      escapable: true,
      duckAudio: true,
      onClose: () => this._finishDialogue(false),
    });

    queueMicrotask(() => {
      try {
        this._nextBtn?.focus({ preventScroll: true });
      } catch {
        // ignore focus errors in headless contexts
      }
    });

    if (typeof window !== 'undefined') {
      window.addEventListener('keydown', this._onKeyDown);
    }
    this._startLoop();
  }

  /**
   * Advance dialogue: if still typing, instantly finishes current page; otherwise goes to next page or closes.
   */
  advance() {
    if (!this._isOpen) return;
    if (performance.now() - this._openedAtMs < OPEN_DEBOUNCE_MS) return;

    const fullText = this._pages[this._pageIndex] || '';
    if (this._isTyping && this._revealedChars < fullText.length) {
      this._revealedChars = fullText.length;
      this._charFloat = fullText.length;
      this._textEl.textContent = fullText;
      this._setTypingState(false);
      return;
    }

    if (this._pageIndex + 1 < this._pages.length) {
      this._startPage(this._pageIndex + 1);
    } else {
      this._finishDialogue(true);
    }
  }

  skip() {
    if (!this._isOpen) return;
    this._finishDialogue(true);
  }

  close() {
    if (!this._isOpen) return;
    this._finishDialogue(false);
  }

  reset() {
    if (this._isOpen) {
      this._stopLoop();
      this._isOpen = false;
      this._overlay.classList.remove('is-open');
      this._uiManager?.popModal('dialogue');
      if (typeof window !== 'undefined') {
        window.removeEventListener('keydown', this._onKeyDown);
      }
    }
  }

  dispose() {
    this.reset();
    for (let i = 0; i < this._unsubs.length; i++) {
      this._unsubs[i]();
    }
    this._unsubs.length = 0;
    for (let i = 0; i < this._unbinds.length; i++) {
      this._unbinds[i]();
    }
    this._unbinds.length = 0;
    this._overlay?.remove();
  }

  // =========================================================================
  // Internal Implementation
  // =========================================================================

  _buildDOM() {
    const overlay = document.createElement('div');
    overlay.id = 'dialogue-overlay';
    overlay.setAttribute('role', 'dialog');
    overlay.setAttribute('aria-modal', 'true');
    overlay.setAttribute('aria-labelledby', 'dialogue-speaker-name');

    overlay.innerHTML = `
      <div class="dialogue-shell" data-testid="dialogue-box">
        <div class="dialogue-capsule">
          <div id="dialogue-speaker-name" class="dialogue-nameplate">Bilge Büyücü Alaric</div>
          ${createArtNouveauFiligreeSvg('dialogue-filigree-left')}
          ${createArtNouveauFiligreeSvg('dialogue-filigree-right')}
          <div class="dialogue-portrait" aria-hidden="true">🧙</div>
          <div class="dialogue-body">
            <p class="dialogue-text" data-testid="dialogue-text" aria-live="polite"></p>
            <div class="dialogue-dots" aria-hidden="true"></div>
          </div>
        </div>
        <div class="dialogue-controls">
          <button type="button" class="dialogue-btn dialogue-btn-skip" data-testid="dialogue-skip-btn">
            <span class="dialogue-key-pill">Esc</span>
            <span>${UI_TEXT_TR.dialogue.skipBtn}</span>
          </button>
          <button type="button" class="dialogue-btn dialogue-btn-next" data-testid="dialogue-next-btn">
            <span class="dialogue-key-pill">E</span>
            <span class="dialogue-next-label">${UI_TEXT_TR.dialogue.nextBtn}</span>
          </button>
        </div>
      </div>
    `;

    this._mount.appendChild(overlay);

    this._overlay = overlay;
    this._capsule = overlay.querySelector('.dialogue-capsule');
    this._nameEl = overlay.querySelector('#dialogue-speaker-name');
    this._portraitEl = overlay.querySelector('.dialogue-portrait');
    this._textEl = overlay.querySelector('.dialogue-text');
    this._dotsEl = overlay.querySelector('.dialogue-dots');
    this._nextBtn = overlay.querySelector('.dialogue-btn-next');
    this._nextLabelEl = overlay.querySelector('.dialogue-next-label');
    this._skipBtn = overlay.querySelector('.dialogue-btn-skip');

    this._unbinds.push(
      bindTap(this._nextBtn, () => this.advance()),
      bindTap(this._skipBtn, () => this.skip()),
      bindTap(this._capsule, () => this.advance(), { pressFeedback: false })
    );
  }

  _bindEvents() {
    if (!this._bus) return;
    this._unsubs.push(
      this._bus.on(EVENTS.DIALOGUE_OPEN, (payload) => {
        this.open(payload);
      }),
      this._bus.on(EVENTS.GAME_RESET, () => {
        this.reset();
      })
    );
  }

  _renderDots() {
    this._dotsEl.innerHTML = '';
    for (let i = 0; i < this._pages.length; i++) {
      const dot = document.createElement('span');
      dot.className = `dialogue-dot${i === this._pageIndex ? ' is-active' : ''}`;
      this._dotsEl.appendChild(dot);
    }
  }

  _startPage(idx) {
    this._pageIndex = idx;
    this._charFloat = 0;
    this._revealedChars = 0;
    this._textEl.textContent = '';
    this._setTypingState(true);

    const dots = this._dotsEl.children;
    for (let i = 0; i < dots.length; i++) {
      dots[i].classList.toggle('is-active', i === idx);
    }

    const isLast = idx >= this._pages.length - 1;
    this._nextLabelEl.textContent = isLast
      ? UI_TEXT_TR.dialogue.finishBtn
      : UI_TEXT_TR.dialogue.nextBtn;
  }

  _setTypingState(typing) {
    this._isTyping = typing;
    this._portraitEl.classList.toggle('is-talking', typing);
  }

  _startLoop() {
    if (this._rafId !== null) return;
    this._lastNow = performance.now();

    const step = (now) => {
      if (!this._isOpen) {
        this._rafId = null;
        return;
      }
      const dt = Math.min(0.05, Math.max(0, (now - this._lastNow) * 0.001));
      this._lastNow = now;

      if (this._isTyping) {
        const fullText = this._pages[this._pageIndex] || '';
        this._charFloat += dt * CHARS_PER_SEC;
        const nextChars = Math.min(fullText.length, Math.floor(this._charFloat));
        if (nextChars > this._revealedChars) {
          // Trigger gentle storybook voice chatter blip every 3 characters
          if (Math.floor(nextChars / 3) > Math.floor(this._revealedChars / 3)) {
            this._onTypeBlip?.(this._speakerPitch);
          }
          this._revealedChars = nextChars;
          this._textEl.textContent = fullText.slice(0, nextChars);
        }
        if (this._revealedChars >= fullText.length) {
          this._setTypingState(false);
        }
      }

      this._rafId = requestAnimationFrame(step);
    };

    this._rafId = requestAnimationFrame(step);
  }

  _stopLoop() {
    if (this._rafId !== null) {
      cancelAnimationFrame(this._rafId);
      this._rafId = null;
    }
    this._setTypingState(false);
  }

  _finishDialogue(popFromStack) {
    if (!this._isOpen) return;
    const speakerId = this._speakerId;
    const onComplete = this._onComplete;
    const onCompleteEvent = this._onCompleteEvent;

    this._isOpen = false;
    this._onComplete = null;
    this._onCompleteEvent = null;
    this._stopLoop();
    this._overlay.classList.remove('is-open');

    if (typeof window !== 'undefined') {
      window.removeEventListener('keydown', this._onKeyDown);
    }

    if (popFromStack) {
      this._uiManager?.popModal('dialogue');
    }

    if (this._bus) {
      this._bus.emit(EVENTS.DIALOGUE_CLOSED, { speakerId });
      if (onCompleteEvent && typeof onCompleteEvent === 'string') {
        this._bus.emit(onCompleteEvent, { speakerId });
      }
    }
    if (onComplete) {
      onComplete();
    }
  }

  _handleKeyDown(e) {
    if (!this._isOpen) return;
    if (e.code === 'KeyE' || e.code === 'Space' || e.code === 'Enter') {
      e.preventDefault();
      e.stopPropagation();
      this.advance();
    } else if (e.code === 'Escape') {
      e.preventDefault();
      e.stopPropagation();
      this.skip();
    }
  }
}
