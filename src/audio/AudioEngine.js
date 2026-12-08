/**
 * Zero-asset procedural Web Audio API bus mixer & loudness controller.
 *
 * Bus Graph:
 *   [AdaptiveMusic] -> musicBus -> musicDuckGain ──┐
 *   [Ambience Beds] -> ambienceBus ────────────────┼──► masterGain ──► masterCompressor (-1 dBTP) ──► destination
 *   [CombatSFX]     -> sfxBus ─────────────────────┤
 *   [UI / Stingers] -> uiBus ──────────────────────┤
 *   [Voice Blips]   -> voiceBus ───────────────────┘
 *
 * Guarantees:
 * - Lazy AudioContext creation & unlock on first user gesture (never throws in headless Chrome / Node)
 * - Quadratic perceptual volume sliders (v * v)
 * - Non-destructive ref-counted -10 dB music ducking on MusicDuck bus (never overwrites user music slider)
 * - Automatic visibilitychange suspend/resume so background tabs burn zero audio CPU
 * - Deterministic getTelemetry() for RuntimeBridge (window.__QA__.getState().audio)
 */

import { EVENTS } from '../core/EventBus.js';
import { AUDIO_CONFIG, WORLD_IDS } from '../data/gameConfig.js';

const DEFAULT_BUS_BASE_GAINS = Object.freeze({
  music: 0.34,
  ambience: 0.16,
  sfx: 0.62,
  ui: 0.56,
  voice: 0.48,
});

const DEFAULT_COMPRESSOR = Object.freeze({
  threshold: -8,
  knee: 12,
  ratio: 12,
  attack: 0.003,
  release: 0.12,
});

// -1.0 dBTP output trim after compressor (10^(-1/20) ≈ 0.89125)
const LIMITER_CEILING_GAIN = 0.89125;

/**
 * Clamp a number to [0, 1].
 * @param {number} v
 * @returns {number}
 */
function clamp01(v) {
  if (!Number.isFinite(v)) return 0;
  return v < 0 ? 0 : v > 1 ? 1 : v;
}

/**
 * Convert decibels to linear gain.
 * @param {number} db
 * @returns {number}
 */
export function dbToGain(db) {
  if (!Number.isFinite(db)) return 1.0;
  return Math.pow(10, db / 20);
}

/**
 * Quadratic perceptual slider-to-gain mapping (v * v * baseGain).
 * @param {number} slider01
 * @param {number} [baseGain=1.0]
 * @returns {number}
 */
export function sliderToGain(slider01, baseGain = 1.0) {
  const v = clamp01(slider01);
  if (v <= 0.001) return 0.0;
  return v * v * baseGain;
}

export class AudioEngine {
  /**
   * @param {object} [options]
   * @param {import('../core/EventBus.js').EventBus | null} [options.bus=null]
   * @param {object} [options.config] AUDIO_CONFIG or full GAME_CONFIG
   */
  constructor({ bus = null, config = AUDIO_CONFIG } = {}) {
    this._bus = bus;
    const cfg = config?.AUDIO_CONFIG ?? config ?? AUDIO_CONFIG;
    this._config = cfg;

    this._baseGains = {
      ...DEFAULT_BUS_BASE_GAINS,
      ...(cfg.busBaseGains || {}),
    };
    this._compressorCfg = {
      ...DEFAULT_COMPRESSOR,
      ...(cfg.compressor || {}),
    };
    this._masterNominalGain =
      typeof cfg.masterNominalGain === 'number' ? cfg.masterNominalGain : 0.82;

    const defaults = cfg.defaultSettings || {};
    this._muted = Boolean(defaults.muted ?? false);
    this._sliders = {
      music: clamp01(defaults.musicVol ?? 0.75),
      ambience: clamp01(defaults.musicVol ?? 0.75),
      sfx: clamp01(defaults.sfxVol ?? 0.85),
      ui: clamp01(defaults.sfxVol ?? 0.85),
      voice: clamp01(defaults.sfxVol ?? 0.85),
    };

    // Web Audio nodes (lazily created on first gesture / unlock)
    /** @type {AudioContext | null} */
    this.ctx = null;
    /** @type {GainNode | null} */
    this.masterGain = null;
    /** @type {DynamicsCompressorNode | null} */
    this.masterCompressor = null;
    /** @type {GainNode | null} */
    this.limiterTrimGain = null;
    /** @type {GainNode | null} */
    this.musicDuckGain = null;
    /** @type {Record<string, GainNode | null>} */
    this.buses = {
      master: null,
      music: null,
      musicDuck: null,
      sfx: null,
      ambience: null,
      ui: null,
      voice: null,
    };

    // Shared pre-generated noise buffers (allocated once on AudioContext creation)
    /** @type {Record<string, AudioBuffer | null>} */
    this._noiseBuffers = {
      white: null,
      pink: null,
      decay: null,
    };

    // Runtime state & telemetry
    this._unlocked = false;
    this._wasRunningBeforeHidden = false;
    this._activeStem = WORLD_IDS.LIGHT_SANCTUARY;
    this._activeWorld = 'light';
    this._musicDuckDb = 0;

    /** @type {Map<string, { db: number, expiresAtRealSec: number | null }>} */
    this._duckSources = new Map();
    this._realTimeSec = 0;
    this._disposed = false;

    // Reusable telemetry snapshot object (zero steady-state GC)
    this._telemetry = {
      unlocked: false,
      muted: this._muted,
      activeStem: this._activeStem,
      musicDuckDb: 0,
      activeWorld: this._activeWorld,
      contextState: 'uninitialized',
      musicVol: this._sliders.music,
      sfxVol: this._sliders.sfx,
    };

    // EventBus subscriptions
    /** @type {Array<() => void>} */
    this._unsubs = [];
    this._bindBusEvents();

    // Lazy gesture unlock & visibility suspend/resume listeners
    this._boundGestureUnlock = this._onFirstGesture.bind(this);
    this._boundVisibilityChange = this._onVisibilityChange.bind(this);
    this._boundStateChange = this._onContextStateChange.bind(this);
    this._gestureListenersAttached = false;
    this._attachDomListeners();
  }

  get unlocked() {
    return this._unlocked;
  }

  get muted() {
    return this._muted;
  }

  get activeStem() {
    return this._activeStem;
  }

  get musicDuckDb() {
    return this._musicDuckDb;
  }

  /**
   * Lazily initializes the Web Audio API bus graph and resumes the context.
   * Safe to call repeatedly and never throws in headless Chrome or non-DOM environments.
   * @returns {boolean} True when context is created and running (or resuming).
   */
  unlock() {
    if (this._disposed) return false;
    if (typeof window === 'undefined') return false;

    const AudioCtx = window.AudioContext || window.webkitAudioContext;
    if (!AudioCtx) return false;

    try {
      if (!this.ctx) {
        this.ctx = new AudioCtx();
        this._buildBusGraph();
        this._buildNoiseBuffers();
        if (typeof this.ctx.addEventListener === 'function') {
          this.ctx.addEventListener('statechange', this._boundStateChange);
        }
      }

      if (this.ctx.state === 'suspended') {
        const resumePromise = this.ctx.resume();
        if (resumePromise && typeof resumePromise.then === 'function') {
          resumePromise
            .then(() => {
              if (!this._disposed && this.ctx && this.ctx.state === 'running') {
                this._markUnlocked();
              }
            })
            .catch(() => {
              // Autoplay policy blocked without user gesture — safely ignored until next gesture
            });
        }
      } else if (this.ctx.state === 'running') {
        this._markUnlocked();
      }

      return Boolean(this.ctx);
    } catch {
      return false;
    }
  }

  isUnlocked() {
    return this._unlocked;
  }

  isMuted() {
    return this._muted;
  }

  /**
   * True when audio graph is unlocked, running, and not muted.
   * @returns {boolean}
   */
  canPlay() {
    if (this._disposed || this._muted) return false;
    if (!this.ctx) return false;
    return this.ctx.state === 'running';
  }

  /**
   * Retrieve a named gain bus ('music', 'musicDuck', 'sfx', 'ambience', 'ui', 'voice', 'master').
   * @param {string} name
   * @returns {GainNode | null}
   */
  getBus(name) {
    return this.buses[name] ?? null;
  }

  /**
   * Retrieve a shared precomputed AudioBuffer ('white', 'pink', 'decay').
   * @param {'white' | 'pink' | 'decay'} [kind='white']
   * @returns {AudioBuffer | null}
   */
  getNoiseBuffer(kind = 'white') {
    return this._noiseBuffers[kind] ?? this._noiseBuffers.white ?? null;
  }

  /**
   * Mute or unmute the master bus smoothly.
   * @param {boolean} muted
   */
  setMuted(muted) {
    const next = Boolean(muted);
    if (this._muted === next && this.masterGain) {
      this._applyMasterGain();
      return;
    }
    this._muted = next;
    this._applyMasterGain();
    this._emitStateChanged();
  }

  /**
   * Toggle mute state and return the new muted boolean.
   * @returns {boolean}
   */
  toggleMute() {
    this.unlock();
    this.setMuted(!this._muted);
    return this._muted;
  }

  /**
   * Set a bus volume slider (0..1) using quadratic perceptual law (v * v * baseGain).
   * @param {'music' | 'ambience' | 'sfx' | 'ui' | 'voice'} busName
   * @param {number} slider01
   */
  setBusSlider(busName, slider01) {
    if (!(busName in this._sliders)) return;
    const v = clamp01(slider01);
    this._sliders[busName] = v;
    this._applyBusGain(busName);
  }

  /**
   * Convenience alias for setBusSlider.
   * @param {'music' | 'ambience' | 'sfx' | 'ui' | 'voice'} busName
   * @param {number} slider01
   */
  setVolume(busName, slider01) {
    this.setBusSlider(busName, slider01);
  }

  /**
   * Set music + ambience volume together via quadratic slider law.
   * @param {number} slider01
   */
  setMusicVolume(slider01) {
    const v = clamp01(slider01);
    this._sliders.music = v;
    this._sliders.ambience = v;
    this._applyBusGain('music');
    this._applyBusGain('ambience');
    this._emitStateChanged();
  }

  /**
   * Set SFX + UI + Voice volume together via quadratic slider law.
   * @param {number} slider01
   */
  setSfxVolume(slider01) {
    const v = clamp01(slider01);
    this._sliders.sfx = v;
    this._sliders.ui = v;
    this._sliders.voice = v;
    this._applyBusGain('sfx');
    this._applyBusGain('ui');
    this._applyBusGain('voice');
    this._emitStateChanged();
  }

  /**
   * Apply partial settings object ({ muted, musicVol, sfxVol }).
   * @param {object} [partial]
   */
  setSettings(partial) {
    if (!partial || typeof partial !== 'object') return;
    let changed = false;
    if (typeof partial.muted === 'boolean') {
      this._muted = partial.muted;
      this._applyMasterGain();
      changed = true;
    }
    if (typeof partial.musicVol === 'number' && Number.isFinite(partial.musicVol)) {
      const v = clamp01(partial.musicVol);
      this._sliders.music = v;
      this._sliders.ambience = v;
      this._applyBusGain('music');
      this._applyBusGain('ambience');
      changed = true;
    }
    if (typeof partial.sfxVol === 'number' && Number.isFinite(partial.sfxVol)) {
      const v = clamp01(partial.sfxVol);
      this._sliders.sfx = v;
      this._sliders.ui = v;
      this._sliders.voice = v;
      this._applyBusGain('sfx');
      this._applyBusGain('ui');
      this._applyBusGain('voice');
      changed = true;
    }
    if (changed) {
      this._emitStateChanged();
    }
  }

  /**
   * Non-destructive source-keyed music ducking on MusicDuck bus (default -10 dB).
   * Never alters the user's Music bus slider.
   * @param {string} sourceId
   * @param {boolean} active
   * @param {number} [db=-10]
   */
  setDuck(sourceId, active, db = -10) {
    const key = sourceId || 'default';
    if (active) {
      const clampedDb = Math.min(0, Math.max(-36, Number.isFinite(db) ? db : -10));
      this._duckSources.set(key, { db: clampedDb, expiresAtRealSec: null });
    } else {
      this._duckSources.delete(key);
    }
    this._recomputeDucking();
  }

  /**
   * Simple toggle helper for music ducking.
   * @param {boolean} active
   * @param {number} [db=-10]
   * @param {string} [sourceId='default']
   */
  duckMusic(active, db = -10, sourceId = 'default') {
    this.setDuck(sourceId, active, db);
  }

  /**
   * Temporarily duck music for a fixed real-time duration (e.g. D20 Nat-20, Victory fanfare).
   * @param {number} durationSec
   * @param {number} [db=-10]
   * @param {string} [sourceId='transient']
   */
  duckTransient(durationSec, db = -10, sourceId = 'transient') {
    const dur = Math.max(0.05, Number.isFinite(durationSec) ? durationSec : 0.8);
    const clampedDb = Math.min(0, Math.max(-36, Number.isFinite(db) ? db : -10));
    this._duckSources.set(sourceId || 'transient', {
      db: clampedDb,
      expiresAtRealSec: this._realTimeSec + dur,
    });
    this._recomputeDucking();
  }

  /**
   * Called by AdaptiveMusic to keep telemetry in sync with the active musical stem/realm.
   * @param {string} stemName e.g. 'LIGHT_SANCTUARY' | 'SHADOW_MIRROR' | 'BOSS_ARENA'
   * @param {'light' | 'mirror'} [worldHint]
   */
  setActiveStem(stemName, worldHint) {
    if (!stemName) return;
    const prevStem = this._activeStem;
    this._activeStem = stemName;
    if (worldHint === 'light' || worldHint === 'mirror') {
      this._activeWorld = worldHint;
    } else if (stemName === WORLD_IDS.LIGHT_SANCTUARY || stemName === 'light') {
      this._activeWorld = 'light';
    } else {
      this._activeWorld = 'mirror';
    }
    if (prevStem !== this._activeStem) {
      this._emitStateChanged();
    }
  }

  /**
   * Advance real-time clock to expire transient duck timers cleanly (zero GC).
   * @param {number} realDt
   */
  update(realDt) {
    if (this._disposed) return;
    if (Number.isFinite(realDt) && realDt > 0) {
      this._realTimeSec += realDt;
    }

    if (this._duckSources.size > 0) {
      let expired = false;
      for (const [key, entry] of this._duckSources) {
        if (entry.expiresAtRealSec !== null && this._realTimeSec >= entry.expiresAtRealSec) {
          this._duckSources.delete(key);
          expired = true;
        }
      }
      if (expired) {
        this._recomputeDucking();
      }
    }
  }

  /**
   * Return live audio telemetry snapshot for RuntimeBridge (`window.__QA__.getState().audio`).
   */
  getTelemetry() {
    this._telemetry.unlocked = this._unlocked;
    this._telemetry.muted = this._muted;
    this._telemetry.activeStem = this._activeStem;
    this._telemetry.musicDuckDb = this._musicDuckDb;
    this._telemetry.activeWorld = this._activeWorld;
    this._telemetry.contextState = this.ctx ? this.ctx.state : 'uninitialized';
    this._telemetry.musicVol = this._sliders.music;
    this._telemetry.sfxVol = this._sliders.sfx;
    return this._telemetry;
  }

  /**
   * Alias matching 07-ui-juice-audio.md debug contract.
   */
  getDebugState() {
    return this.getTelemetry();
  }

  /**
   * Reset transient ducking & active stem state on replay restart.
   */
  reset() {
    this._duckSources.clear();
    this._recomputeDucking();
    this.setActiveStem(WORLD_IDS.LIGHT_SANCTUARY, 'light');
  }

  /**
   * Clean up listeners, bus subscriptions, and close AudioContext.
   */
  dispose() {
    if (this._disposed) return;
    this._disposed = true;

    for (let i = 0; i < this._unsubs.length; i++) {
      this._unsubs[i]();
    }
    this._unsubs.length = 0;

    this._detachDomListeners();

    if (this.ctx) {
      try {
        if (typeof this.ctx.removeEventListener === 'function') {
          this.ctx.removeEventListener('statechange', this._boundStateChange);
        }
        if (this.ctx.state !== 'closed') {
          this.ctx.close().catch(() => {});
        }
      } catch {
        // Ignore teardown errors
      }
      this.ctx = null;
    }

    this.masterGain = null;
    this.masterCompressor = null;
    this.limiterTrimGain = null;
    this.musicDuckGain = null;
    for (const k of Object.keys(this.buses)) {
      this.buses[k] = null;
    }
    this._noiseBuffers.white = null;
    this._noiseBuffers.pink = null;
    this._noiseBuffers.decay = null;
    this._duckSources.clear();
    this._unlocked = false;
  }

  // --------------------------------------------------------------------------
  // Internal Bus Graph Construction & Helpers
  // --------------------------------------------------------------------------

  _buildBusGraph() {
    const ctx = this.ctx;
    if (!ctx) return;

    // Master Limiter (-1 dBTP output ceiling via DynamicsCompressor + -1 dB trim)
    const compressor = ctx.createDynamicsCompressor();
    compressor.threshold.value = this._compressorCfg.threshold;
    compressor.knee.value = this._compressorCfg.knee;
    compressor.ratio.value = this._compressorCfg.ratio;
    compressor.attack.value = this._compressorCfg.attack;
    compressor.release.value = this._compressorCfg.release;

    const limiterTrim = ctx.createGain();
    limiterTrim.gain.value = LIMITER_CEILING_GAIN;

    const masterGain = ctx.createGain();
    masterGain.gain.value = this._muted ? 0.0 : this._masterNominalGain;

    // Master -> DynamicsCompressor (-1 dBTP ceiling) -> destination
    masterGain.connect(compressor);
    compressor.connect(limiterTrim);
    limiterTrim.connect(ctx.destination);

    // Music -> MusicDuck -> Master
    const musicDuckGain = ctx.createGain();
    musicDuckGain.gain.value = dbToGain(this._musicDuckDb);
    musicDuckGain.connect(masterGain);

    const musicBus = ctx.createGain();
    musicBus.gain.value = sliderToGain(this._sliders.music, this._baseGains.music);
    musicBus.connect(musicDuckGain);

    // SFX, Ambience, UI, Voice -> Master
    const sfxBus = ctx.createGain();
    sfxBus.gain.value = sliderToGain(this._sliders.sfx, this._baseGains.sfx);
    sfxBus.connect(masterGain);

    const ambienceBus = ctx.createGain();
    ambienceBus.gain.value = sliderToGain(this._sliders.ambience, this._baseGains.ambience);
    ambienceBus.connect(masterGain);

    const uiBus = ctx.createGain();
    uiBus.gain.value = sliderToGain(this._sliders.ui, this._baseGains.ui);
    uiBus.connect(masterGain);

    const voiceBus = ctx.createGain();
    voiceBus.gain.value = sliderToGain(this._sliders.voice, this._baseGains.voice);
    voiceBus.connect(masterGain);

    this.masterGain = masterGain;
    this.masterCompressor = compressor;
    this.limiterTrimGain = limiterTrim;
    this.musicDuckGain = musicDuckGain;
    this.buses.master = masterGain;
    this.buses.music = musicBus;
    this.buses.musicDuck = musicDuckGain;
    this.buses.sfx = sfxBus;
    this.buses.ambience = ambienceBus;
    this.buses.ui = uiBus;
    this.buses.voice = voiceBus;
  }

  _buildNoiseBuffers() {
    const ctx = this.ctx;
    if (!ctx) return;
    const sr = ctx.sampleRate || 44100;

    // 1. Looping 2.0s white noise buffer (for swings, bursts, snares, impacts)
    const whiteLen = Math.floor(sr * 2.0);
    const whiteBuf = ctx.createBuffer(1, whiteLen, sr);
    const whiteData = whiteBuf.getChannelData(0);
    for (let i = 0; i < whiteLen; i++) {
      whiteData[i] = Math.random() * 2 - 1;
    }
    this._noiseBuffers.white = whiteBuf;

    // 2. Looping 3.0s Paul Kellet pink noise buffer (for brook water & shadow wind ambience)
    const pinkLen = Math.floor(sr * 3.0);
    const pinkBuf = ctx.createBuffer(1, pinkLen, sr);
    const pinkData = pinkBuf.getChannelData(0);
    let b0 = 0;
    let b1 = 0;
    let b2 = 0;
    let b3 = 0;
    let b4 = 0;
    let b5 = 0;
    let b6 = 0;
    for (let i = 0; i < pinkLen; i++) {
      const w = Math.random() * 2 - 1;
      b0 = 0.99886 * b0 + w * 0.0555179;
      b1 = 0.99332 * b1 + w * 0.0750759;
      b2 = 0.96900 * b2 + w * 0.1538520;
      b3 = 0.86650 * b3 + w * 0.3104856;
      b4 = 0.55000 * b4 + w * 0.5329522;
      b5 = -0.7616 * b5 - w * 0.0168980;
      pinkData[i] = (b0 + b1 + b2 + b3 + b4 + b5 + b6 + w * 0.5362) * 0.11;
      b6 = w * 0.115926;
    }
    // Gentle crossfade seam at buffer edges so seamless looping never clicks
    const seam = Math.min(2048, Math.floor(pinkLen * 0.05));
    for (let i = 0; i < seam; i++) {
      const t = i / seam;
      pinkData[pinkLen - seam + i] = pinkData[pinkLen - seam + i] * (1 - t) + pinkData[i] * t;
    }
    this._noiseBuffers.pink = pinkBuf;

    // 3. Short 0.25s exponential-decay noise burst buffer (footsteps, cracks, clacks)
    const decayLen = Math.floor(sr * 0.25);
    const decayBuf = ctx.createBuffer(1, decayLen, sr);
    const decayData = decayBuf.getChannelData(0);
    for (let i = 0; i < decayLen; i++) {
      decayData[i] = (Math.random() * 2 - 1) * Math.exp(-i / (decayLen * 0.32));
    }
    this._noiseBuffers.decay = decayBuf;
  }

  _applyMasterGain() {
    if (!this.ctx || !this.masterGain) return;
    try {
      const now = this.ctx.currentTime;
      const target = this._muted ? 0.0 : this._masterNominalGain;
      this.masterGain.gain.setTargetAtTime(target, now, 0.02);
    } catch {
      // Ignore closed/suspended scheduling edge cases
    }
  }

  _applyBusGain(busName) {
    const node = this.buses[busName];
    if (!this.ctx || !node) return;
    try {
      const base = this._baseGains[busName] ?? 0.5;
      const gain = sliderToGain(this._sliders[busName], base);
      node.gain.setTargetAtTime(gain, this.ctx.currentTime, 0.025);
    } catch {
      // Ignore
    }
  }

  _recomputeDucking() {
    let deepestDb = 0;
    for (const entry of this._duckSources.values()) {
      if (entry.db < deepestDb) {
        deepestDb = entry.db;
      }
    }

    const prevDb = this._musicDuckDb;
    this._musicDuckDb = deepestDb;

    if (this.ctx && this.musicDuckGain) {
      try {
        const now = this.ctx.currentTime;
        const targetGain = dbToGain(deepestDb);
        const isDuckingDown = deepestDb < prevDb;
        const tc = isDuckingDown
          ? (this._config.dialogueDuckAttackSec ?? 0.08)
          : (this._config.dialogueDuckReleaseSec ?? 0.18);
        this.musicDuckGain.gain.setTargetAtTime(targetGain, now, tc);
      } catch {
        // Ignore
      }
    }

    if (prevDb !== deepestDb) {
      this._emitStateChanged();
    }
  }

  _markUnlocked() {
    if (this._unlocked) return;
    this._unlocked = true;
    this._detachGestureListeners();
    if (this._bus) {
      this._bus.emit(EVENTS.AUDIO_UNLOCKED, { unlocked: true });
    }
    this._emitStateChanged();
  }

  _emitStateChanged() {
    if (!this._bus) return;
    this._bus.emit(EVENTS.AUDIO_STATE_CHANGED, this.getTelemetry());
  }

  _bindBusEvents() {
    if (!this._bus) return;

    this._unsubs.push(
      this._bus.on(EVENTS.SETTINGS_CHANGED, (payload) => {
        this.setSettings(payload);
      }),
      this._bus.on(EVENTS.DIALOGUE_OPEN, () => {
        this.setDuck('dialogue', true, -10);
      }),
      this._bus.on(EVENTS.DIALOGUE_CLOSED, () => {
        this.setDuck('dialogue', false);
      }),
      this._bus.on(EVENTS.D20_REQUEST, () => {
        this.setDuck('d20', true, -10);
      }),
      this._bus.on(EVENTS.D20_RESULT, (payload) => {
        this.setDuck('d20', false);
        const holdSec = payload?.isNat20 || payload?.roll === 20 ? 1.15 : 0.65;
        this.duckTransient(holdSec, -8, 'd20_reveal');
      }),
      this._bus.on(EVENTS.UI_VICTORY_OPEN, () => {
        this.duckTransient(2.4, -10, 'victory');
      }),
      this._bus.on(EVENTS.AUDIO_DUCK, (payload) => {
        if (!payload) return;
        this.setDuck('external', Boolean(payload.active), payload.db ?? -10);
      }),
      this._bus.on(EVENTS.GAME_RESET, () => {
        this.reset();
      })
    );
  }

  _attachDomListeners() {
    if (typeof window !== 'undefined' && !this._gestureListenersAttached) {
      window.addEventListener('pointerdown', this._boundGestureUnlock, { passive: true, capture: true });
      window.addEventListener('keydown', this._boundGestureUnlock, { passive: true, capture: true });
      window.addEventListener('touchstart', this._boundGestureUnlock, { passive: true, capture: true });
      this._gestureListenersAttached = true;
    }
    if (typeof document !== 'undefined') {
      document.addEventListener('visibilitychange', this._boundVisibilityChange);
    }
  }

  _detachGestureListeners() {
    if (typeof window !== 'undefined' && this._gestureListenersAttached) {
      window.removeEventListener('pointerdown', this._boundGestureUnlock, { capture: true });
      window.removeEventListener('keydown', this._boundGestureUnlock, { capture: true });
      window.removeEventListener('touchstart', this._boundGestureUnlock, { capture: true });
      this._gestureListenersAttached = false;
    }
  }

  _detachDomListeners() {
    this._detachGestureListeners();
    if (typeof document !== 'undefined') {
      document.removeEventListener('visibilitychange', this._boundVisibilityChange);
    }
  }

  _onFirstGesture() {
    this.unlock();
  }

  _onContextStateChange() {
    if (this._disposed || !this.ctx) return;
    if (this.ctx.state === 'running') {
      this._markUnlocked();
    }
  }

  _onVisibilityChange() {
    if (this._disposed || !this.ctx || typeof document === 'undefined') return;
    try {
      if (document.hidden) {
        this._wasRunningBeforeHidden = this.ctx.state === 'running';
        if (this._wasRunningBeforeHidden) {
          this.ctx.suspend().catch(() => {});
        }
      } else if (this._wasRunningBeforeHidden && this.ctx.state === 'suspended') {
        this.ctx.resume().catch(() => {});
      }
    } catch {
      // Ignore visibility suspend/resume errors
    }
  }
}

export function createAudioEngine(options) {
  return new AudioEngine(options);
}
