/**
 * Centralized intent-based InputManager + sim-clock ActionBuffer.
 * Unifies physical KeyboardEvent.code, canvas Mouse input, and mobile Touch controls
 * with radial deadzone (0.14), response curve (1.25), lock stack, and live device tracking.
 */

import { EVENTS } from './EventBus.js';

export const INTENTS = Object.freeze({
  MOVE: 'move',
  ATTACK: 'attack',
  SPELL: 'spell',
  DASH: 'dash',
  JUMP: 'jump',
  INTERACT: 'interact',
  MIRROR: 'mirror',
  D20: 'd20',
  PAUSE: 'pause',
});

export const ACTION_LIST = Object.freeze([
  INTENTS.ATTACK,
  INTENTS.SPELL,
  INTENTS.DASH,
  INTENTS.JUMP,
  INTENTS.INTERACT,
  INTENTS.MIRROR,
  INTENTS.D20,
  INTENTS.PAUSE,
]);

export const DEFAULT_KEY_BINDINGS = Object.freeze({
  KeyJ: INTENTS.ATTACK,
  KeyK: INTENTS.SPELL,
  ShiftLeft: INTENTS.DASH,
  ShiftRight: INTENTS.DASH,
  Space: INTENTS.JUMP,
  KeyE: INTENTS.INTERACT,
  KeyQ: INTENTS.MIRROR,
  KeyR: INTENTS.D20,
  Escape: INTENTS.PAUSE,
});

export const DEFAULT_BUFFER_WINDOW_SEC = 0.16; // 160 ms sim-clock window
export const DEFAULT_RADIAL_DEADZONE = 0.14;
export const DEFAULT_JOYSTICK_CURVE = 1.25;

/**
 * Sim-clock ActionBuffer: records real-time presses stamped against simulation time,
 * so inputs pressed during hitstop freeze NEVER expire before hitstop ends.
 */
export class ActionBuffer {
  constructor(defaultWindowSec = DEFAULT_BUFFER_WINDOW_SEC) {
    this._defaultWindowSec = defaultWindowSec;
    this._simTime = 0;
    /** @type {Record<string, number>} */
    this._stamps = Object.create(null);
    for (let i = 0; i < ACTION_LIST.length; i++) {
      this._stamps[ACTION_LIST[i]] = -Infinity;
    }
  }

  get simTime() {
    return this._simTime;
  }

  /**
   * Advance the simulation clock used to age buffered inputs.
   * Call with scaled simulation dt (0 during hitstop -> buffered presses stay fresh!).
   * @param {number} simDt
   */
  advanceSimTime(simDt) {
    if (simDt > 0) {
      this._simTime += simDt;
    }
  }

  /**
   * Stamp an action press at the current simTime.
   * @param {string} action
   */
  press(action) {
    this._stamps[action] = this._simTime;
  }

  /**
   * Check whether an action is currently buffered without consuming it.
   * @param {string} action
   * @param {number} [windowSec]
   * @returns {boolean}
   */
  peek(action, windowSec = this._defaultWindowSec) {
    const stamp = this._stamps[action];
    if (stamp === undefined || stamp === -Infinity) return false;
    return (this._simTime - stamp) <= windowSec;
  }

  /**
   * Consume a buffered action if within its validity window.
   * @param {string} action
   * @param {number} [windowSec]
   * @returns {boolean}
   */
  consume(action, windowSec = this._defaultWindowSec) {
    if (!this.peek(action, windowSec)) return false;
    this._stamps[action] = -Infinity;
    return true;
  }

  /**
   * Clear a single action or all buffered actions (call on modal open, portal shift, death, reset).
   * @param {string} [action]
   */
  clear(action) {
    if (action !== undefined) {
      this._stamps[action] = -Infinity;
      return;
    }
    for (let i = 0; i < ACTION_LIST.length; i++) {
      this._stamps[ACTION_LIST[i]] = -Infinity;
    }
  }
}

export class InputManager {
  /**
   * @param {object} [options]
   * @param {import('./EventBus.js').EventBus | null} [options.bus=null]
   * @param {HTMLElement | null} [options.domElement=null] Canvas/container for mouse combat clicks
   * @param {number} [options.deadzone=0.14]
   * @param {number} [options.curve=1.25]
   * @param {number} [options.bufferWindowSec=0.16]
   */
  constructor({
    bus = null,
    domElement = null,
    deadzone = DEFAULT_RADIAL_DEADZONE,
    curve = DEFAULT_JOYSTICK_CURVE,
    bufferWindowSec = DEFAULT_BUFFER_WINDOW_SEC,
  } = {}) {
    this._bus = bus;
    this._domElement = null;
    this._deadzone = deadzone;
    this._curve = curve;
    this._bufferWindowSec = bufferWindowSec;

    this.buffer = new ActionBuffer(bufferWindowSec);

    // Input lock stack (idempotent per ownerId)
    this._locks = new Set();

    // Live device detection ('touch' | 'keyboard')
    const initialTouch =
      typeof window !== 'undefined' &&
      typeof window.matchMedia === 'function' &&
      window.matchMedia('(pointer: coarse)').matches;
    this._device = initialTouch ? 'touch' : 'keyboard';

    // Held physical keyboard codes
    this._keysDown = new Set();

    // Held state & press timestamps per intent action
    this._held = Object.create(null);
    this._heldSinceRealMs = Object.create(null);
    this._releasedFlag = Object.create(null);
    for (let i = 0; i < ACTION_LIST.length; i++) {
      const a = ACTION_LIST[i];
      this._held[a] = false;
      this._heldSinceRealMs[a] = 0;
      this._releasedFlag[a] = false;
    }

    // Virtual touch joystick (post-deadzone & curve)
    this._virtualMoveX = 0;
    this._virtualMoveZ = 0;
    this._virtualRawX = 0;
    this._virtualRawZ = 0;

    // Mouse / pointer aim tracking
    this._pointerNDC = { x: 0, y: 0, active: false };
    this._pointerClient = { x: 0, y: 0 };

    // Reusable zero-GC return & event payloads
    this._moveOut = { x: 0, z: 0, magnitude: 0, rawX: 0, rawZ: 0 };
    this._actionPayload = { action: '', source: 'keyboard', phase: 'press' };
    this._devicePayload = { device: this._device };

    // Bound DOM handlers
    this._onKeyDown = this._handleKeyDown.bind(this);
    this._onKeyUp = this._handleKeyUp.bind(this);
    this._onPointerDownWindow = this._handleWindowPointerDown.bind(this);
    this._onPointerMoveWindow = this._handleWindowPointerMove.bind(this);
    this._onMouseDownCanvas = this._handleCanvasMouseDown.bind(this);
    this._onMouseUpWindow = this._handleWindowMouseUp.bind(this);
    this._onContextMenuCanvas = this._handleCanvasContextMenu.bind(this);
    this._onWindowBlur = this._handleWindowBlur.bind(this);

    this._attached = false;
    this.attach(domElement);
  }

  /** Current active input device: 'touch' | 'keyboard'. */
  get device() {
    return this._device;
  }

  /** Whether gameplay input is currently locked by one or more modal/cutscene owners. */
  get locked() {
    return this._locks.size > 0;
  }

  /**
   * Attach window & optional canvas listeners. Safe to call later once canvas mounts.
   * @param {HTMLElement | null} [domElement=null]
   */
  attach(domElement = null) {
    if (!this._attached && typeof window !== 'undefined') {
      window.addEventListener('keydown', this._onKeyDown, { passive: false });
      window.addEventListener('keyup', this._onKeyUp);
      window.addEventListener('pointerdown', this._onPointerDownWindow, { passive: true });
      window.addEventListener('pointermove', this._onPointerMoveWindow, { passive: true });
      window.addEventListener('mouseup', this._onMouseUpWindow);
      window.addEventListener('blur', this._onWindowBlur);
      this._attached = true;
    }

    if (domElement && domElement !== this._domElement) {
      this._detachCanvas();
      this._domElement = domElement;
      this._domElement.addEventListener('mousedown', this._onMouseDownCanvas);
      this._domElement.addEventListener('contextmenu', this._onContextMenuCanvas);
    }
  }

  /**
   * Push an input lock owner (e.g. 'dialogue', 'd20', 'portal', 'settings').
   * Immediately clears buffered gameplay actions and virtual movement.
   * @param {string} ownerId
   */
  pushLock(ownerId) {
    if (!ownerId) return;
    this._locks.add(ownerId);
    this.buffer.clear();
    this._virtualMoveX = 0;
    this._virtualMoveZ = 0;
    this._virtualRawX = 0;
    this._virtualRawZ = 0;
    for (let i = 0; i < ACTION_LIST.length; i++) {
      const a = ACTION_LIST[i];
      if (a !== INTENTS.PAUSE) {
        this._held[a] = false;
      }
    }
  }

  /**
   * Release a previously pushed input lock owner.
   * @param {string} ownerId
   */
  popLock(ownerId) {
    if (!ownerId) return;
    this._locks.delete(ownerId);
  }

  isLocked() {
    return this._locks.size > 0;
  }

  clearLocks() {
    this._locks.clear();
  }

  /**
   * Advance the simulation clock for the ActionBuffer.
   * @param {number} simDt
   */
  advanceSimTime(simDt) {
    this.buffer.advanceSimTime(simDt);
  }

  /**
   * Clear buffered actions (on portal shift, modal open, death, reset).
   * @param {string} [action]
   */
  clearBuffer(action) {
    this.buffer.clear(action);
  }

  /**
   * Feed raw virtual joystick axes (each in [-1, 1]; +Y = down/+Z on screen).
   * Applies radial deadzone (0.14) and response curve (1.25) with zero allocations.
   * @param {number} rawX
   * @param {number} rawZ
   */
  setVirtualMove(rawX, rawZ) {
    this._setDevice('touch');
    this._virtualRawX = rawX;
    this._virtualRawZ = rawZ;

    if (this.locked) {
      this._virtualMoveX = 0;
      this._virtualMoveZ = 0;
      return;
    }

    const mag = Math.hypot(rawX, rawZ);
    if (mag <= this._deadzone) {
      this._virtualMoveX = 0;
      this._virtualMoveZ = 0;
      return;
    }

    const norm = Math.min(1.0, (mag - this._deadzone) / (1.0 - this._deadzone));
    const curved = Math.pow(norm, this._curve);
    const scale = curved / mag;
    this._virtualMoveX = rawX * scale;
    this._virtualMoveZ = rawZ * scale;
  }

  clearVirtualMove() {
    this._virtualMoveX = 0;
    this._virtualMoveZ = 0;
    this._virtualRawX = 0;
    this._virtualRawZ = 0;
  }

  /**
   * Trigger a named intent press (from TouchControls, keyboard, mouse, or QA hooks).
   * @param {string} action One of INTENTS
   * @param {'touch' | 'keyboard'} [source='touch']
   */
  triggerAction(action, source = 'touch') {
    if (source === 'touch' || source === 'keyboard') {
      this._setDevice(source);
    }

    // Pause/Escape always emits so modals/settings can handle close cleanly
    if (this.locked && action !== INTENTS.PAUSE) {
      return;
    }

    this._held[action] = true;
    this._heldSinceRealMs[action] = performance.now();
    this._releasedFlag[action] = false;
    this.buffer.press(action);

    if (this._bus) {
      this._actionPayload.action = action;
      this._actionPayload.source = source;
      this._actionPayload.phase = 'press';
      this._bus.emit(EVENTS.INPUT_ACTION, this._actionPayload);
    }
  }

  /**
   * Release a held named intent (used for variable jump cut & charged spell release).
   * @param {string} action
   * @param {'touch' | 'keyboard'} [source]
   */
  releaseAction(action, source = this._device) {
    const wasHeld = Boolean(this._held[action]);
    this._held[action] = false;
    if (wasHeld) {
      this._releasedFlag[action] = true;
      if (this._bus) {
        this._actionPayload.action = action;
        this._actionPayload.source = source;
        this._actionPayload.phase = 'release';
        this._bus.emit(EVENTS.INPUT_ACTION, this._actionPayload);
      }
    }
  }

  /**
   * Consume a buffered action if within the sim-clock window (default 160 ms).
   * @param {string} action
   * @param {number} [windowSec]
   * @returns {boolean}
   */
  consumeAction(action, windowSec = this._bufferWindowSec) {
    if (this.locked && action !== INTENTS.PAUSE) return false;
    return this.buffer.consume(action, windowSec);
  }

  /**
   * Alias for ActionBuffer peek.
   * @param {string} action
   * @param {number} [windowSec]
   * @returns {boolean}
   */
  hasBufferedAction(action, windowSec = this._bufferWindowSec) {
    if (this.locked && action !== INTENTS.PAUSE) return false;
    return this.buffer.peek(action, windowSec);
  }

  /**
   * Whether an intent button/key is currently held down.
   * @param {string} action
   * @returns {boolean}
   */
  isActionHeld(action) {
    if (this.locked && action !== INTENTS.PAUSE) return false;
    return Boolean(this._held[action]);
  }

  /**
   * Seconds the action has been continuously held (real time), or 0 if not held.
   * @param {string} action
   * @returns {number}
   */
  getActionHoldSec(action) {
    if (!this.isActionHeld(action)) return 0;
    return Math.max(0, (performance.now() - this._heldSinceRealMs[action]) * 0.001);
  }

  /**
   * Consume one-shot release edge for an action (e.g., Charged Fireball launch / variable jump cut).
   * @param {string} action
   * @returns {boolean}
   */
  consumeRelease(action) {
    if (!this._releasedFlag[action]) return false;
    this._releasedFlag[action] = false;
    return true;
  }

  /**
   * Read combined normalized XZ movement intent (keyboard + virtual joystick) with zero GC.
   * Convention: +X = East/Right, -Z = North/Up, +Z = South/Down.
   * @param {{ x: number, z: number, magnitude: number, rawX?: number, rawZ?: number }} [out]
   */
  getMoveVector(out = this._moveOut) {
    if (this.locked) {
      out.x = 0;
      out.z = 0;
      out.magnitude = 0;
      out.rawX = 0;
      out.rawZ = 0;
      return out;
    }

    let kx = 0;
    let kz = 0;
    if (this._keysDown.has('KeyA') || this._keysDown.has('ArrowLeft')) kx -= 1;
    if (this._keysDown.has('KeyD') || this._keysDown.has('ArrowRight')) kx += 1;
    if (this._keysDown.has('KeyW') || this._keysDown.has('ArrowUp')) kz -= 1;
    if (this._keysDown.has('KeyS') || this._keysDown.has('ArrowDown')) kz += 1;

    if (kx !== 0 || kz !== 0) {
      const len = Math.hypot(kx, kz);
      out.x = kx / len;
      out.z = kz / len;
      out.magnitude = 1.0;
      out.rawX = kx;
      out.rawZ = kz;
      return out;
    }

    out.x = this._virtualMoveX;
    out.z = this._virtualMoveZ;
    out.magnitude = Math.min(1.0, Math.hypot(this._virtualMoveX, this._virtualMoveZ));
    out.rawX = this._virtualRawX;
    out.rawZ = this._virtualRawZ;
    return out;
  }

  /**
   * Read last mouse pointer Normalized Device Coordinates ([-1, 1]) relative to canvas.
   * @param {{ x: number, y: number, active: boolean }} [out]
   */
  getPointerNDC(out = this._pointerNDC) {
    if (out !== this._pointerNDC) {
      out.x = this._pointerNDC.x;
      out.y = this._pointerNDC.y;
      out.active = this._pointerNDC.active;
    }
    return out;
  }

  reset() {
    this._keysDown.clear();
    this.clearLocks();
    this.buffer.clear();
    this.clearVirtualMove();
    for (let i = 0; i < ACTION_LIST.length; i++) {
      const a = ACTION_LIST[i];
      this._held[a] = false;
      this._releasedFlag[a] = false;
    }
  }

  dispose() {
    if (this._attached && typeof window !== 'undefined') {
      window.removeEventListener('keydown', this._onKeyDown);
      window.removeEventListener('keyup', this._onKeyUp);
      window.removeEventListener('pointerdown', this._onPointerDownWindow);
      window.removeEventListener('pointermove', this._onPointerMoveWindow);
      window.removeEventListener('mouseup', this._onMouseUpWindow);
      window.removeEventListener('blur', this._onWindowBlur);
      this._attached = false;
    }
    this._detachCanvas();
  }

  _detachCanvas() {
    if (!this._domElement) return;
    this._domElement.removeEventListener('mousedown', this._onMouseDownCanvas);
    this._domElement.removeEventListener('contextmenu', this._onContextMenuCanvas);
    this._domElement = null;
  }

  _setDevice(nextDevice) {
    if (nextDevice !== 'touch' && nextDevice !== 'keyboard') return;
    if (this._device === nextDevice) return;
    this._device = nextDevice;
    if (this._bus) {
      this._devicePayload.device = nextDevice;
      this._bus.emit(EVENTS.INPUT_DEVICE_CHANGED, this._devicePayload);
    }
  }

  _handleKeyDown(e) {
    // Ignore typing inside form inputs if any ever exist
    const tag = e.target?.tagName;
    if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT') return;

    this._setDevice('keyboard');

    const code = e.code;
    // Prevent page scroll on Arrow keys / Space while playing
    if (
      code === 'Space' ||
      code === 'ArrowUp' ||
      code === 'ArrowDown' ||
      code === 'ArrowLeft' ||
      code === 'ArrowRight'
    ) {
      if (!this.locked) e.preventDefault();
    }

    const wasDown = this._keysDown.has(code);
    this._keysDown.add(code);

    if (wasDown || e.repeat) return;

    const intent = DEFAULT_KEY_BINDINGS[code];
    if (intent) {
      this.triggerAction(intent, 'keyboard');
    }
  }

  _handleKeyUp(e) {
    const code = e.code;
    this._keysDown.delete(code);

    const intent = DEFAULT_KEY_BINDINGS[code];
    if (intent) {
      // Only release if no other bound key for the same intent is still held
      if (intent === INTENTS.DASH && (this._keysDown.has('ShiftLeft') || this._keysDown.has('ShiftRight'))) {
        return;
      }
      this.releaseAction(intent, 'keyboard');
    }
  }

  _handleWindowPointerDown(e) {
    if (e.pointerType === 'touch') {
      this._setDevice('touch');
    } else if (e.pointerType === 'mouse' || e.pointerType === 'pen') {
      this._setDevice('keyboard');
      this._updatePointerCoords(e.clientX, e.clientY);
    }
  }

  _handleWindowPointerMove(e) {
    if (e.pointerType === 'mouse' || e.pointerType === 'pen') {
      this._updatePointerCoords(e.clientX, e.clientY);
    }
  }

  _handleCanvasMouseDown(e) {
    if (this.locked) return;
    // Ignore synthetic mouse events from touch devices
    if (this._device === 'touch') return;

    this._setDevice('keyboard');
    this._updatePointerCoords(e.clientX, e.clientY);

    if (e.button === 0) {
      this.triggerAction(INTENTS.ATTACK, 'keyboard');
    } else if (e.button === 2) {
      e.preventDefault();
      this.triggerAction(INTENTS.SPELL, 'keyboard');
    }
  }

  _handleWindowMouseUp(e) {
    if (e.button === 0 && this._held[INTENTS.ATTACK] && !this._keysDown.has('KeyJ')) {
      this.releaseAction(INTENTS.ATTACK, 'keyboard');
    } else if (e.button === 2 && this._held[INTENTS.SPELL] && !this._keysDown.has('KeyK')) {
      this.releaseAction(INTENTS.SPELL, 'keyboard');
    }
  }

  _handleCanvasContextMenu(e) {
    e.preventDefault();
  }

  _handleWindowBlur() {
    this._keysDown.clear();
    this.clearVirtualMove();
    for (let i = 0; i < ACTION_LIST.length; i++) {
      const a = ACTION_LIST[i];
      if (this._held[a]) {
        this.releaseAction(a, this._device);
      }
    }
  }

  _updatePointerCoords(clientX, clientY) {
    this._pointerClient.x = clientX;
    this._pointerClient.y = clientY;
    const rect = this._domElement ? this._domElement.getBoundingClientRect() : null;
    if (rect && rect.width > 0 && rect.height > 0) {
      this._pointerNDC.x = ((clientX - rect.left) / rect.width) * 2 - 1;
      this._pointerNDC.y = -(((clientY - rect.top) / rect.height) * 2 - 1);
      this._pointerNDC.active = true;
    } else if (typeof window !== 'undefined' && window.innerWidth > 0 && window.innerHeight > 0) {
      this._pointerNDC.x = (clientX / window.innerWidth) * 2 - 1;
      this._pointerNDC.y = -((clientY / window.innerHeight) * 2 - 1);
      this._pointerNDC.active = true;
    }
  }
}
