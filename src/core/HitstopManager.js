/**
 * Monotonic, overlapping-hit-safe Hitstop & TimeScale manager.
 * Always ticks down on unscaled real-time (`realDt`), so camera shake, UI springs,
 * and audio envelopes stay responsive while combat simulation pauses dramatically.
 */

import { EVENTS } from './EventBus.js';

export const DEFAULT_HITSTOP_SLOW_SCALE = 0.04;
export const MAX_HITSTOP_DURATION_SEC = 0.25;

export class HitstopManager {
  /**
   * @param {object} [options]
   * @param {import('./EventBus.js').EventBus | null} [options.bus=null]
   * @param {number} [options.maxDurationSec=0.25]
   */
  constructor({ bus = null, maxDurationSec = MAX_HITSTOP_DURATION_SEC } = {}) {
    this._bus = bus;
    this._maxDurationSec = maxDurationSec;

    this._hitstopId = 0;
    this._totalTriggers = 0;
    this._remainingRealSec = 0;
    this._activeSlowScale = DEFAULT_HITSTOP_SLOW_SCALE;
    this._bulletTimeScale = 1.0;
    this._timeScale = 1.0;
    this._active = false;

    // Reusable emit payload (zero GC)
    this._emitPayload = { durationSec: 0, timeScale: 1.0 };
    this._snapshot = {
      timeScale: 1.0,
      isActive: false,
      remainingRealSec: 0,
      hitstopId: 0,
      totalTriggers: 0,
      bulletTimeScale: 1.0,
    };
  }

  /** Active simulation timeScale (1.0 when normal, ~0.04 during hitstop). */
  get timeScale() {
    return this._timeScale;
  }

  /** Alias matching combat spec terminology. */
  get globalTimeScale() {
    return this._timeScale;
  }

  get isActive() {
    return this._active;
  }

  get remainingRealSec() {
    return this._remainingRealSec;
  }

  get hitstopId() {
    return this._hitstopId;
  }

  get totalTriggers() {
    return this._totalTriggers;
  }

  /**
   * Trigger or extend hitstop in seconds (real-time countdown).
   * Overlapping hits extend remaining duration monotonically without prematurely
   * restoring timeScale = 1.0.
   *
   * @param {number} durationSec Duration in seconds (clamped to [0, maxDurationSec])
   * @param {number} [slowScale=0.04] Time scale while frozen (0.0 .. 1.0)
   * @returns {number} Monotonic hitstop token ID
   */
  trigger(durationSec, slowScale = DEFAULT_HITSTOP_SLOW_SCALE) {
    if (!Number.isFinite(durationSec) || durationSec <= 0) {
      return this._hitstopId;
    }

    const clampedDur = Math.min(durationSec, this._maxDurationSec);
    const clampedScale = Math.max(0.0, Math.min(1.0, Number.isFinite(slowScale) ? slowScale : DEFAULT_HITSTOP_SLOW_SCALE));

    this._hitstopId += 1;
    this._totalTriggers += 1;

    if (this._active) {
      this._remainingRealSec = Math.max(this._remainingRealSec, clampedDur);
      this._activeSlowScale = Math.min(this._activeSlowScale, clampedScale);
    } else {
      this._remainingRealSec = clampedDur;
      this._activeSlowScale = clampedScale;
      this._active = true;
    }

    this._timeScale = this._activeSlowScale;

    if (this._bus) {
      this._emitPayload.durationSec = clampedDur;
      this._emitPayload.timeScale = this._timeScale;
      this._bus.emit(EVENTS.COMBAT_HITSTOP, this._emitPayload);
    }

    return this._hitstopId;
  }

  /**
   * Convenience wrapper accepting duration in milliseconds.
   * @param {number} durationMs
   * @param {number} [slowScale=0.04]
   * @returns {number}
   */
  triggerMs(durationMs, slowScale = DEFAULT_HITSTOP_SLOW_SCALE) {
    return this.trigger(durationMs * 0.001, slowScale);
  }

  /**
   * Set an independent bullet-time scale (e.g. 0.22 during D20 Crit spin).
   * When an active hitstop completes, timeScale returns to this bullet-time scale.
   * @param {number} [scale=1.0]
   */
  setBulletTime(scale = 1.0) {
    const clamped = Math.max(0.01, Math.min(1.0, Number.isFinite(scale) ? scale : 1.0));
    this._bulletTimeScale = clamped;
    if (!this._active) {
      this._timeScale = clamped;
    }
  }

  clearBulletTime() {
    this.setBulletTime(1.0);
  }

  /**
   * Advance countdown strictly using unscaled real-time delta (`realDt`).
   * @param {number} realDt
   */
  update(realDt) {
    if (!this._active) {
      this._timeScale = this._bulletTimeScale;
      return;
    }

    if (realDt > 0) {
      this._remainingRealSec -= realDt;
    }

    if (this._remainingRealSec <= 0) {
      this._remainingRealSec = 0;
      this._active = false;
      this._activeSlowScale = DEFAULT_HITSTOP_SLOW_SCALE;
      this._timeScale = this._bulletTimeScale;
    } else {
      this._timeScale = this._activeSlowScale;
    }
  }

  /**
   * Reset hitstop and bullet-time cleanly (called on portal cut/restart).
   * @param {boolean} [resetTelemetry=true]
   */
  reset(resetTelemetry = true) {
    this._remainingRealSec = 0;
    this._active = false;
    this._activeSlowScale = DEFAULT_HITSTOP_SLOW_SCALE;
    this._bulletTimeScale = 1.0;
    this._timeScale = 1.0;
    if (resetTelemetry) {
      this._totalTriggers = 0;
    }
  }

  /**
   * Zero-GC telemetry snapshot for RuntimeBridge (`window.__QA__`).
   * @param {object} [out]
   */
  getSnapshot(out = this._snapshot) {
    out.timeScale = this._timeScale;
    out.isActive = this._active;
    out.remainingRealSec = this._remainingRealSec;
    out.hitstopId = this._hitstopId;
    out.totalTriggers = this._totalTriggers;
    out.bulletTimeScale = this._bulletTimeScale;
    return out;
  }
}
