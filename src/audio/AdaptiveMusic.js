/**
 * 120 BPM sample-accurate (ctx.currentTime lookahead) dual-world adaptive procedural music engine.
 *
 * All layers share Tonic D and a single phase-locked 8-bar (128 x 16th-note) sequencer timeline:
 * - Light Sanctuary stem (D Major / Lydian): warm plucked harp/lute arpeggio + joyful marimba +
 *   bouncy upright bass/shaker + soft fountain brook ambience & meadow bird flutes.
 * - Shadow Mirror stem (D Minor / Dorian-Phrygian): driving sub-bass/cello ostinato +
 *   dark vocal-formant choir pad + brooding shadow wind & crystal resonance.
 * - Boss Intensity layer: rhythmic war-drum (taiko + metallic rim) + dramatic brass stabs +
 *   urgent high arcane 16th-note arp fading in with combat hysteresis & Boss Arena activation.
 *
 * Dimension transitions perform a smooth 0.65s bar/beat-aligned equal-power crossfade
 * driven directly by EventBus (WORLD_TRANSITION_START / WORLD_SWAPPED / BOSS_SPAWNED / BOSS_DEFEATED).
 */

import { EVENTS } from '../core/EventBus.js';
import { AUDIO_CONFIG, WORLD_IDS } from '../data/gameConfig.js';

const STEPS_PER_BAR = 16;
const TOTAL_BARS = 8;
const TOTAL_STEPS = STEPS_PER_BAR * TOTAL_BARS; // 128 steps = 16.0s at 120 BPM
const CROSSFADE_CURVE_POINTS = 16;

// Syncopated 8-bar D-Major pentatonic storybook marimba melody (index into lightMarimbaScaleHz, -1 = rest)
// Bars 4 & 8 include spacious rests so the arrangement breathes cleanly
const LIGHT_MARIMBA_PATTERN = Object.freeze([
  // Bar 1 (Dmaj7)
  0, -1, 2, -1, 3, -1, -1, 2, 4, -1, 3, -1, 2, -1, -1, -1,
  // Bar 2 (Dmaj7)
  3, -1, 4, -1, 5, -1, 3, -1, 2, -1, 1, -1, 0, -1, -1, -1,
  // Bar 3 (Gmaj7)
  1, -1, 3, -1, 4, -1, 3, -1, 2, -1, 0, -1, 1, -1, -1, -1,
  // Bar 4 (Gmaj7 — breathing bar)
  2, -1, -1, -1, 3, -1, -1, -1, -1, -1, -1, -1, -1, -1, -1, -1,
  // Bar 5 (Bm7)
  4, -1, 3, -1, 2, -1, 3, -1, 4, -1, 5, -1, 4, -1, -1, -1,
  // Bar 6 (Bm7)
  3, -1, 2, -1, 0, -1, 2, -1, 3, -1, 2, -1, 1, -1, -1, -1,
  // Bar 7 (A6)
  1, -1, 2, -1, 3, -1, 4, -1, 3, -1, 2, -1, 1, -1, 2, -1,
  // Bar 8 (A6 — cadence & rest)
  0, -1, -1, -1, -1, -1, 2, -1, 0, -1, -1, -1, -1, -1, -1, -1,
]);

// Boss brass stab roots per 2-bar chord group (Dm -> Bb -> Gm -> A7)
const BOSS_BRASS_ROOTS_HZ = Object.freeze([146.83, 116.54, 98.0, 110.0]);

function isMirrorWorldId(worldId) {
  return worldId === WORLD_IDS.SHADOW_MIRROR || worldId === 'mirror';
}

export class AdaptiveMusic {
  /**
   * @param {object} [options]
   * @param {import('./AudioEngine.js').AudioEngine | null} [options.audioEngine=null]
   * @param {import('./AudioEngine.js').AudioEngine | null} [options.engine=null]
   * @param {import('../core/EventBus.js').EventBus | null} [options.bus=null]
   * @param {object} [options.config]
   */
  constructor({ audioEngine = null, engine = null, bus = null, config = AUDIO_CONFIG } = {}) {
    this._engine = audioEngine || engine || null;
    this._bus = bus;
    const cfg = config?.AUDIO_CONFIG ?? config ?? AUDIO_CONFIG;
    this._config = cfg;

    this._bpm = cfg.bpm ?? 120;
    this._stepDurationSec = 60 / this._bpm / 4; // 0.125s at 120 BPM
    this._lookaheadMs = cfg.lookaheadMs ?? 25;
    this._scheduleAheadSec = cfg.scheduleAheadSec ?? 0.11;
    this._crossfadeSec = cfg.worldCrossfadeSec ?? 0.65;
    this._fadeInThreshold = cfg.combatIntensityFadeInThreshold ?? 0.55;
    this._fadeOutThreshold = cfg.combatIntensityFadeOutThreshold ?? 0.35;

    const musicCfg = cfg.music || AUDIO_CONFIG.music;
    this._lightLuteHz = musicCfg.lightLuteHz;
    this._lightMarimbaHz = musicCfg.lightMarimbaScaleHz;
    this._lightBassHz = musicCfg.lightBassHz;
    this._mirrorBassHz = musicCfg.mirrorBassHz;
    this._mirrorChoirRootsHz = musicCfg.mirrorChoirRootsHz;
    this._bossArpHz = musicCfg.bossArpHz;

    // Pre-allocated equal-power crossfade curves (zero per-transition GC)
    this._curveToMirrorLight = new Float32Array(CROSSFADE_CURVE_POINTS);
    this._curveToMirrorDark = new Float32Array(CROSSFADE_CURVE_POINTS);
    this._curveToLightLight = new Float32Array(CROSSFADE_CURVE_POINTS);
    this._curveToLightDark = new Float32Array(CROSSFADE_CURVE_POINTS);
    for (let i = 0; i < CROSSFADE_CURVE_POINTS; i++) {
      const u = i / (CROSSFADE_CURVE_POINTS - 1);
      this._curveToMirrorLight[i] = Math.cos(u * Math.PI * 0.5);
      this._curveToMirrorDark[i] = Math.sin(u * Math.PI * 0.5);
      this._curveToLightLight[i] = Math.sin(u * Math.PI * 0.5);
      this._curveToLightDark[i] = Math.cos(u * Math.PI * 0.5);
    }

    // Sequencer & musical state
    this._running = false;
    this._timerId = null;
    this._stepIndex = 0;
    this._nextNoteTime = 0;
    this._lastStepScheduledAt = 0;

    this._targetWorld = WORLD_IDS.LIGHT_SANCTUARY;
    this._bossActive = false;
    this._bossPhase = 1;
    this._combatIntensity = 0;
    this._combatLayerEngaged = false;

    // Logical stem weights (maintained even before unlock for CPU skipping & telemetry)
    this._lightGainLogical = 1.0;
    this._mirrorGainLogical = 0.0;
    this._bossGainLogical = 0.0;

    // Ambient micro-event timers (real seconds)
    this._nextBirdSec = 3.5;
    this._nextVoidChimeSec = 4.2;
    this._elapsedSec = 0;

    // Web Audio stem nodes (lazily created once AudioEngine has a running context)
    this._nodesBuilt = false;
    /** @type {GainNode | null} */
    this._lightMusicGain = null;
    /** @type {GainNode | null} */
    this._mirrorMusicGain = null;
    /** @type {GainNode | null} */
    this._bossMusicGain = null;
    /** @type {GainNode | null} */
    this._lightAmbienceGain = null;
    /** @type {GainNode | null} */
    this._mirrorAmbienceGain = null;

    // Persistent continuous ambience & choir voice nodes
    /** @type {Array<AudioNode>} */
    this._persistentNodes = [];
    /** @type {Array<AudioScheduledSourceNode>} */
    this._persistentSources = [];
    /** @type {OscillatorNode[]} */
    this._choirOscs = [];
    /** @type {GainNode | null} */
    this._choirLevelGain = null;

    this._disposed = false;
    /** @type {Array<() => void>} */
    this._unsubs = [];
    this._bindBusEvents();

    // Sync initial stem label into AudioEngine telemetry
    this._syncTelemetryStem();
  }

  /**
   * Start the sample-accurate lookahead scheduler if audio context is unlocked.
   */
  start() {
    if (this._disposed) return;
    if (!this._engine || !this._engine.ctx) return;

    this._ensureGraph();
    if (!this._nodesBuilt) return;

    if (this._running) return;
    this._running = true;
    this._nextNoteTime = this._engine.ctx.currentTime + 0.05;

    if (typeof setInterval === 'function') {
      this._timerId = setInterval(() => this._schedulerTick(), this._lookaheadMs);
    }
  }

  /**
   * Stop the lookahead scheduler cleanly.
   */
  stop() {
    this._running = false;
    if (this._timerId !== null) {
      clearInterval(this._timerId);
      this._timerId = null;
    }
  }

  /**
   * Trigger a smooth bar/beat-aligned equal-power 0.65s crossfade between Light Sanctuary and Shadow Mirror.
   * @param {string} worldId 'LIGHT_SANCTUARY' | 'SHADOW_MIRROR' | 'light' | 'mirror'
   * @param {boolean} [immediate=false] Skip beat quantization (e.g. on restart)
   */
  setWorld(worldId, immediate = false) {
    const normalized = isMirrorWorldId(worldId)
      ? WORLD_IDS.SHADOW_MIRROR
      : WORLD_IDS.LIGHT_SANCTUARY;
    const enteringMirror = normalized === WORLD_IDS.SHADOW_MIRROR;
    const changed = this._targetWorld !== normalized;
    this._targetWorld = normalized;

    this._lightGainLogical = enteringMirror ? 0.0 : 1.0;
    this._mirrorGainLogical = enteringMirror ? 1.0 : 0.0;

    if (!enteringMirror && this._bossActive) {
      this._bossActive = false;
      this._recomputeBossStem(false);
    }

    this._syncTelemetryStem();

    if (!this._nodesBuilt || !this._engine?.ctx) return;
    if (!changed && !immediate) return;

    const ctx = this._engine.ctx;
    const now = ctx.currentTime;
    const dur = immediate ? 0.15 : this._crossfadeSec;

    // Bar/beat-aligned crossfade start: align to the next musical beat/bar boundary within <= 0.25s
    // so transitions feel rhythmically locked without feeling delayed after the visual Mirror Wave.
    let startAt = now + 0.015;
    if (!immediate && this._running) {
      const stepsToNextBeat = (4 - (this._stepIndex % 4)) % 4;
      const quantDelay = stepsToNextBeat * this._stepDurationSec;
      const clampedDelay = Math.min(quantDelay, 0.25);
      startAt = Math.max(now + 0.015, this._nextNoteTime - this._stepDurationSec + clampedDelay);
      if (startAt > now + 0.30) {
        startAt = now + 0.02;
      }
    }

    const lightCurve = enteringMirror ? this._curveToMirrorLight : this._curveToLightLight;
    const mirrorCurve = enteringMirror ? this._curveToMirrorDark : this._curveToLightDark;

    try {
      this._lightMusicGain.gain.cancelScheduledValues(now);
      this._mirrorMusicGain.gain.cancelScheduledValues(now);
      this._lightMusicGain.gain.setValueAtTime(this._lightMusicGain.gain.value, now);
      this._mirrorMusicGain.gain.setValueAtTime(this._mirrorMusicGain.gain.value, now);
      this._lightMusicGain.gain.setValueCurveAtTime(lightCurve, startAt, dur);
      this._mirrorMusicGain.gain.setValueCurveAtTime(mirrorCurve, startAt, dur);

      // Crossfade ambience beds (fountain brook <-> shadow wind) in parallel
      if (this._lightAmbienceGain && this._mirrorAmbienceGain) {
        this._lightAmbienceGain.gain.cancelScheduledValues(now);
        this._mirrorAmbienceGain.gain.cancelScheduledValues(now);
        this._lightAmbienceGain.gain.setValueAtTime(this._lightAmbienceGain.gain.value, now);
        this._mirrorAmbienceGain.gain.setValueAtTime(this._mirrorAmbienceGain.gain.value, now);
        this._lightAmbienceGain.gain.setValueCurveAtTime(lightCurve, startAt, dur);
        this._mirrorAmbienceGain.gain.setValueCurveAtTime(mirrorCurve, startAt, dur);
      }
    } catch {
      // Fallback if setValueCurveAtTime overlaps an active automation
      const targetLight = enteringMirror ? 0.0 : 1.0;
      const targetMirror = enteringMirror ? 1.0 : 0.0;
      this._lightMusicGain.gain.setTargetAtTime(targetLight, now, dur * 0.33);
      this._mirrorMusicGain.gain.setTargetAtTime(targetMirror, now, dur * 0.33);
      this._lightAmbienceGain?.gain.setTargetAtTime(targetLight, now, dur * 0.33);
      this._mirrorAmbienceGain?.gain.setTargetAtTime(targetMirror, now, dur * 0.33);
    }
  }

  /**
   * Toggle Boss Arena intensity layer (war drums + brass stabs + urgent 16th arp).
   * @param {boolean} active
   * @param {number} [phase=1]
   */
  setBossActive(active, phase = 1) {
    this._bossActive = Boolean(active);
    this._bossPhase = phase >= 2 ? 2 : 1;
    this._recomputeBossStem(false);
    this._syncTelemetryStem();
  }

  /**
   * Update smoothed combat intensity (0..1) with hysteresis (in > 0.55, out < 0.35).
   * @param {number} value01
   * @param {boolean} [bossActive]
   */
  setCombatIntensity(value01, bossActive) {
    const v = Number.isFinite(value01) ? Math.max(0, Math.min(1, value01)) : 0;
    this._combatIntensity = v;
    if (typeof bossActive === 'boolean') {
      this._bossActive = bossActive;
    }

    if (!this._combatLayerEngaged && v > this._fadeInThreshold) {
      this._combatLayerEngaged = true;
    } else if (this._combatLayerEngaged && v < this._fadeOutThreshold) {
      this._combatLayerEngaged = false;
    }

    this._recomputeBossStem(false);
    this._syncTelemetryStem();
  }

  /**
   * Frame update for ambient bird-flute / crystal-chime events and lazy auto-start after unlock.
   * @param {number} realDt
   */
  update(realDt) {
    if (this._disposed) return;

    if (!this._running && this._engine && this._engine.canPlay()) {
      this.start();
    }

    if (!Number.isFinite(realDt) || realDt <= 0) return;
    this._elapsedSec += realDt;

    if (!this._nodesBuilt || !this._engine?.canPlay()) return;

    // Gentle Light Sanctuary meadow bird-flute chirps every 5-9s
    if (this._lightGainLogical > 0.25 && this._elapsedSec >= this._nextBirdSec) {
      this._nextBirdSec = this._elapsedSec + 5.2 + Math.random() * 4.0;
      this._playLightBirdFlute(this._engine.ctx.currentTime + 0.03);
    }

    // Sparse Shadow Mirror distant crystal harmonic echoes every 4.5-7.5s
    if (this._mirrorGainLogical > 0.25 && this._elapsedSec >= this._nextVoidChimeSec) {
      this._nextVoidChimeSec = this._elapsedSec + 4.5 + Math.random() * 3.5;
      this._playMirrorVoidChime(this._engine.ctx.currentTime + 0.03);
    }
  }

  getState() {
    return {
      running: this._running,
      bpm: this._bpm,
      stepIndex: this._stepIndex,
      targetWorld: this._targetWorld,
      bossActive: this._bossActive,
      bossPhase: this._bossPhase,
      combatIntensity: this._combatIntensity,
      combatLayerEngaged: this._combatLayerEngaged,
    };
  }

  /**
   * Reset musical state cleanly to Light Sanctuary on replay restart.
   */
  reset() {
    this._stepIndex = 0;
    this._bossActive = false;
    this._bossPhase = 1;
    this._combatIntensity = 0;
    this._combatLayerEngaged = false;
    this._recomputeBossStem(true);
    this.setWorld(WORLD_IDS.LIGHT_SANCTUARY, true);
  }

  /**
   * Stop scheduler, disconnect persistent beds, and unsubscribe from EventBus.
   */
  dispose() {
    if (this._disposed) return;
    this._disposed = true;
    this.stop();

    for (let i = 0; i < this._unsubs.length; i++) {
      this._unsubs[i]();
    }
    this._unsubs.length = 0;

    for (let i = 0; i < this._persistentSources.length; i++) {
      try {
        this._persistentSources[i].stop();
      } catch {
        // Ignore already-stopped source
      }
    }
    this._persistentSources.length = 0;

    for (let i = 0; i < this._persistentNodes.length; i++) {
      try {
        this._persistentNodes[i].disconnect();
      } catch {
        // Ignore
      }
    }
    this._persistentNodes.length = 0;
    this._choirOscs.length = 0;
    this._choirLevelGain = null;
    this._nodesBuilt = false;
  }

  // --------------------------------------------------------------------------
  // Internal Graph Setup & Persistent Beds
  // --------------------------------------------------------------------------

  _ensureGraph() {
    if (this._nodesBuilt || !this._engine || !this._engine.ctx) return;
    const ctx = this._engine.ctx;
    const musicBus = this._engine.getBus('music');
    const ambienceBus = this._engine.getBus('ambience');
    if (!musicBus || !ambienceBus) return;

    // 1. Three phase-locked music stem gains -> musicBus
    const lightMusicGain = ctx.createGain();
    lightMusicGain.gain.value = this._lightGainLogical;
    lightMusicGain.connect(musicBus);

    const mirrorMusicGain = ctx.createGain();
    mirrorMusicGain.gain.value = this._mirrorGainLogical;
    mirrorMusicGain.connect(musicBus);

    const bossMusicGain = ctx.createGain();
    bossMusicGain.gain.value = this._bossGainLogical;
    bossMusicGain.connect(musicBus);

    // 2. Dual-world ambience gains -> ambienceBus
    const lightAmbienceGain = ctx.createGain();
    lightAmbienceGain.gain.value = this._lightGainLogical;
    lightAmbienceGain.connect(ambienceBus);

    const mirrorAmbienceGain = ctx.createGain();
    mirrorAmbienceGain.gain.value = this._mirrorGainLogical;
    mirrorAmbienceGain.connect(ambienceBus);

    this._lightMusicGain = lightMusicGain;
    this._mirrorMusicGain = mirrorMusicGain;
    this._bossMusicGain = bossMusicGain;
    this._lightAmbienceGain = lightAmbienceGain;
    this._mirrorAmbienceGain = mirrorAmbienceGain;

    this._persistentNodes.push(
      lightMusicGain,
      mirrorMusicGain,
      bossMusicGain,
      lightAmbienceGain,
      mirrorAmbienceGain
    );

    // 3. Persistent Light Sanctuary fountain brook + breeze ambience bed
    this._buildLightAmbienceBed(ctx, lightAmbienceGain);

    // 4. Persistent Shadow Mirror brooding wind ambience + vocal-formant choir pad
    this._buildMirrorAmbienceBed(ctx, mirrorAmbienceGain);
    this._buildMirrorFormantChoir(ctx, mirrorMusicGain);

    this._nodesBuilt = true;
  }

  _buildLightAmbienceBed(ctx, dest) {
    const pinkBuf = this._engine.getNoiseBuffer('pink');
    if (!pinkBuf) return;

    // Soft babbling sanctuary fountain brook (dual modulated bandpass filters on pink noise)
    const src = ctx.createBufferSource();
    src.buffer = pinkBuf;
    src.loop = true;

    const brookFilterA = ctx.createBiquadFilter();
    brookFilterA.type = 'bandpass';
    brookFilterA.frequency.value = 620;
    brookFilterA.Q.value = 2.2;

    const brookFilterB = ctx.createBiquadFilter();
    brookFilterB.type = 'bandpass';
    brookFilterB.frequency.value = 1420;
    brookFilterB.Q.value = 3.0;

    const lfo = ctx.createOscillator();
    lfo.type = 'sine';
    lfo.frequency.value = 0.27;
    const lfoDepthA = ctx.createGain();
    lfoDepthA.gain.value = 140;
    const lfoDepthB = ctx.createGain();
    lfoDepthB.gain.value = 280;

    lfo.connect(lfoDepthA);
    lfo.connect(lfoDepthB);
    lfoDepthA.connect(brookFilterA.frequency);
    lfoDepthB.connect(brookFilterB.frequency);

    const brookGain = ctx.createGain();
    brookGain.gain.value = 0.22;

    src.connect(brookFilterA);
    src.connect(brookFilterB);
    brookFilterA.connect(brookGain);
    brookFilterB.connect(brookGain);
    brookGain.connect(dest);

    const now = ctx.currentTime;
    src.start(now);
    lfo.start(now);

    this._persistentSources.push(src, lfo);
    this._persistentNodes.push(brookFilterA, brookFilterB, lfoDepthA, lfoDepthB, brookGain);
  }

  _buildMirrorAmbienceBed(ctx, dest) {
    const pinkBuf = this._engine.getNoiseBuffer('pink');
    if (!pinkBuf) return;

    // Low brooding Shadowfell wind sweeping 130-240 Hz via slow LFO
    const src = ctx.createBufferSource();
    src.buffer = pinkBuf;
    src.loop = true;

    const windFilter = ctx.createBiquadFilter();
    windFilter.type = 'bandpass';
    windFilter.frequency.value = 175;
    windFilter.Q.value = 2.8;

    const lfo = ctx.createOscillator();
    lfo.type = 'sine';
    lfo.frequency.value = 0.12;
    const lfoGain = ctx.createGain();
    lfoGain.gain.value = 52;

    lfo.connect(lfoGain);
    lfoGain.connect(windFilter.frequency);

    const windGain = ctx.createGain();
    windGain.gain.value = 0.32;

    src.connect(windFilter);
    windFilter.connect(windGain);
    windGain.connect(dest);

    const now = ctx.currentTime;
    src.start(now);
    lfo.start(now);

    this._persistentSources.push(src, lfo);
    this._persistentNodes.push(windFilter, lfoGain, windGain);
  }

  _buildMirrorFormantChoir(ctx, dest) {
    // Persistent 3-oscillator detuned dark cello/choir pad routed through dual vocal formants (F1/F2)
    const rootHz = this._mirrorChoirRootsHz[0] || 146.83;
    const detunes = [-7, 0, 7];
    const oscMix = ctx.createGain();
    oscMix.gain.value = 0.12;

    for (let i = 0; i < detunes.length; i++) {
      const osc = ctx.createOscillator();
      osc.type = i === 1 ? 'triangle' : 'sawtooth';
      // 3rd oscillator plays the open fifth for rich gothic organ/choir texture
      osc.frequency.value = i === 2 ? rootHz * 1.4983 : rootHz;
      osc.detune.value = detunes[i];
      osc.connect(oscMix);
      osc.start(ctx.currentTime);
      this._choirOscs.push(osc);
      this._persistentSources.push(osc);
      this._persistentNodes.push(osc);
    }

    const formant1 = ctx.createBiquadFilter();
    formant1.type = 'bandpass';
    formant1.frequency.value = 420;
    formant1.Q.value = 4.5;

    const formant2 = ctx.createBiquadFilter();
    formant2.type = 'bandpass';
    formant2.frequency.value = 1080;
    formant2.Q.value = 5.5;

    const lfo = ctx.createOscillator();
    lfo.type = 'sine';
    lfo.frequency.value = 0.32;
    const lfoGain1 = ctx.createGain();
    lfoGain1.gain.value = 45;
    const lfoGain2 = ctx.createGain();
    lfoGain2.gain.value = 65;

    lfo.connect(lfoGain1);
    lfo.connect(lfoGain2);
    lfoGain1.connect(formant1.frequency);
    lfoGain2.connect(formant2.frequency);
    lfo.start(ctx.currentTime);

    const choirOut = ctx.createGain();
    choirOut.gain.value = 0.55;

    oscMix.connect(formant1);
    oscMix.connect(formant2);
    formant1.connect(choirOut);
    formant2.connect(choirOut);
    choirOut.connect(dest);

    this._choirLevelGain = choirOut;
    this._persistentSources.push(lfo);
    this._persistentNodes.push(oscMix, formant1, formant2, lfo, lfoGain1, lfoGain2, choirOut);
  }

  // --------------------------------------------------------------------------
  // Sample-Accurate Lookahead Sequencer (120 BPM)
  // --------------------------------------------------------------------------

  _schedulerTick() {
    if (!this._running || this._disposed || !this._engine?.ctx) return;
    const ctx = this._engine.ctx;
    if (ctx.state !== 'running') return;

    const now = ctx.currentTime;
    // Recover cleanly if tab resumed or scheduler drifted behind
    if (this._nextNoteTime < now - 0.2) {
      this._nextNoteTime = now + 0.04;
    }

    while (this._nextNoteTime < now + this._scheduleAheadSec) {
      this._scheduleStep(this._stepIndex, this._nextNoteTime);
      this._nextNoteTime += this._stepDurationSec;
      this._stepIndex = (this._stepIndex + 1) % TOTAL_STEPS;
    }
  }

  _scheduleStep(step, time) {
    if (!this._engine || this._engine.muted || !this._nodesBuilt) return;

    const barIdx = (step >> 4) & 7; // 0..7
    const stepInBar = step & 15;    // 0..15
    const chordGroup = barIdx >> 1; // 0..3 (2 bars per chord)

    // Skip oscillator synthesis when a stem is effectively silent (< 0.002)
    const lightActive =
      this._lightGainLogical > 0.002 || (this._lightMusicGain?.gain.value ?? 0) > 0.002;
    const mirrorActive =
      this._mirrorGainLogical > 0.002 || (this._mirrorMusicGain?.gain.value ?? 0) > 0.002;
    const bossActive =
      this._bossGainLogical > 0.002 || (this._bossMusicGain?.gain.value ?? 0) > 0.002;

    // 1. LIGHT SANCTUARY STEM (D Major / Lydian)
    if (lightActive) {
      // Rolling harp/lute arpeggio on 8th-notes (even steps) + graceful ornament on step 15
      if ((stepInBar & 1) === 0) {
        const arpSlot = (chordGroup * 8) + ((stepInBar >> 1) & 7);
        const luteHz = this._lightLuteHz[arpSlot % this._lightLuteHz.length];
        if (luteHz) {
          const accent = stepInBar === 0 ? 1.15 : stepInBar === 8 ? 1.05 : 0.9;
          this._playLutePluck(luteHz, time, 0.34, 0.24 * accent);
        }
      } else if (stepInBar === 15 && (barIdx & 1) === 1) {
        // Gentle 16th-note harp grace ornament leading into next chord
        const ornSlot = (chordGroup * 8) + 6;
        const ornHz = this._lightLuteHz[ornSlot % this._lightLuteHz.length];
        if (ornHz) {
          this._playLutePluck(ornHz, time, 0.22, 0.14);
        }
      }

      // Playful storybook marimba melody
      const melNoteIdx = LIGHT_MARIMBA_PATTERN[step];
      if (melNoteIdx >= 0) {
        const marimbaHz = this._lightMarimbaHz[melNoteIdx % this._lightMarimbaHz.length];
        if (marimbaHz) {
          this._playMarimbaNote(marimbaHz, time, 0.28, 0.22);
        }
      }

      // Bouncy upright acoustic bass (dotted-quarter / eighth groove: steps 0, 6, 8, 14)
      if (stepInBar === 0 || stepInBar === 6 || stepInBar === 8 || stepInBar === 14) {
        const pairIdx = chordGroup * 2;
        const bassHz =
          stepInBar === 0 || stepInBar === 8
            ? this._lightBassHz[pairIdx % this._lightBassHz.length]
            : this._lightBassHz[(pairIdx + 1) % this._lightBassHz.length];
        if (bassHz) {
          this._playLightBass(bassHz, time, stepInBar === 0 ? 0.36 : 0.24, 0.32);
        }
      }

      // Soft meadow shaker on off-beat 8ths (steps 2, 6, 10, 14)
      if (stepInBar === 2 || stepInBar === 6 || stepInBar === 10 || stepInBar === 14) {
        this._playSoftShaker(time, 0.045);
      }
    }

    // 2. SHADOW MIRROR STEM (D Minor / Dorian-Phrygian)
    if (mirrorActive) {
      // Driving 8th-note synth/cello sub-bass ostinato
      if ((stepInBar & 1) === 0) {
        const bassSlot = (chordGroup * 8) + ((stepInBar >> 1) & 7);
        const bassHz = this._mirrorBassHz[bassSlot % this._mirrorBassHz.length];
        if (bassHz) {
          const accent = stepInBar === 0 ? 1.18 : stepInBar === 8 ? 1.08 : 0.92;
          this._playMirrorOstinatoBass(bassHz, time, 0.2, 0.28 * accent);
        }
      }

      // Update dark formant choir harmony on each 2-bar chord boundary
      if (stepInBar === 0 && (barIdx & 1) === 0) {
        this._tuneMirrorChoir(chordGroup, time);
      }
    }

    // 3. BOSS / COMBAT INTENSITY LAYER (War drums + brass stabs + urgent 16th arp)
    if (bossActive) {
      // Taiko / war-drum pulse on steps 0, 6, 8, 12, 14 (and extra Phase 2 drive on step 10)
      if (
        stepInBar === 0 ||
        stepInBar === 6 ||
        stepInBar === 8 ||
        stepInBar === 12 ||
        stepInBar === 14 ||
        (this._bossPhase >= 2 && stepInBar === 10)
      ) {
        const heavy = stepInBar === 0 || stepInBar === 8 ? 1.0 : 0.72;
        this._playWarDrum(time, 0.38 * heavy);
      }

      // Metallic rim / dungeon snare on beats 2 & 4 (steps 4, 12)
      if (stepInBar === 4 || stepInBar === 12) {
        this._playMetallicSnare(time, 0.2);
      }

      // Dramatic brass stabs on bar downbeats (step 0) and tense syncopation (step 10 on odd bars)
      if (stepInBar === 0 || (stepInBar === 10 && (barIdx & 1) === 1)) {
        const rootHz = BOSS_BRASS_ROOTS_HZ[chordGroup % BOSS_BRASS_ROOTS_HZ.length];
        const dur = stepInBar === 0 ? 0.34 : 0.22;
        const level = this._bossActive ? 0.2 : 0.11;
        this._playBossBrassStab(rootHz, time, dur, level);
      }

      // Urgent 16th-note arcane boss arp (active during Boss Arena!)
      if (this._bossActive) {
        const arpHz = this._bossArpHz[stepInBar % this._bossArpHz.length];
        if (arpHz) {
          const phaseBoost = this._bossPhase >= 2 ? 1.2 : 1.0;
          this._playBossArpNote(arpHz, time, 0.11, 0.085 * phaseBoost);
        }
      }
    }
  }

  // --------------------------------------------------------------------------
  // Procedural Instrument Synthesizers (Zero External Samples)
  // --------------------------------------------------------------------------

  _playLutePluck(freq, time, duration, volume) {
    const ctx = this._engine.ctx;
    const osc1 = ctx.createOscillator();
    const osc2 = ctx.createOscillator();
    const osc2Gain = ctx.createGain();
    const filter = ctx.createBiquadFilter();
    const env = ctx.createGain();

    osc1.type = 'triangle';
    osc1.frequency.setValueAtTime(freq, time);

    osc2.type = 'sine';
    osc2.frequency.setValueAtTime(freq * 2, time);
    osc2Gain.gain.setValueAtTime(0.22, time);

    filter.type = 'lowpass';
    filter.frequency.setValueAtTime(2200, time);
    filter.frequency.exponentialRampToValueAtTime(580, time + Math.min(0.28, duration));
    filter.Q.value = 0.9;

    env.gain.setValueAtTime(0.0001, time);
    env.gain.linearRampToValueAtTime(volume, time + 0.004);
    env.gain.exponentialRampToValueAtTime(0.0001, time + duration);

    osc1.connect(filter);
    osc2.connect(osc2Gain);
    osc2Gain.connect(filter);
    filter.connect(env);
    env.connect(this._lightMusicGain);

    osc1.start(time);
    osc2.start(time);
    osc1.stop(time + duration + 0.02);
    osc2.stop(time + duration + 0.02);
  }

  _playMarimbaNote(freq, time, duration, volume) {
    const ctx = this._engine.ctx;
    const body = ctx.createOscillator();
    const mallet = ctx.createOscillator();
    const bodyEnv = ctx.createGain();
    const malletEnv = ctx.createGain();

    body.type = 'sine';
    body.frequency.setValueAtTime(freq, time);

    mallet.type = 'sine';
    mallet.frequency.setValueAtTime(freq * 3.98, time);

    bodyEnv.gain.setValueAtTime(0.0001, time);
    bodyEnv.gain.linearRampToValueAtTime(volume, time + 0.005);
    bodyEnv.gain.exponentialRampToValueAtTime(0.0001, time + duration);

    malletEnv.gain.setValueAtTime(0.0001, time);
    malletEnv.gain.linearRampToValueAtTime(volume * 0.18, time + 0.002);
    malletEnv.gain.exponentialRampToValueAtTime(0.0001, time + 0.045);

    body.connect(bodyEnv);
    mallet.connect(malletEnv);
    bodyEnv.connect(this._lightMusicGain);
    malletEnv.connect(this._lightMusicGain);

    body.start(time);
    mallet.start(time);
    body.stop(time + duration + 0.02);
    mallet.stop(time + 0.06);
  }

  _playLightBass(freq, time, duration, volume) {
    const ctx = this._engine.ctx;
    const osc = ctx.createOscillator();
    const filter = ctx.createBiquadFilter();
    const env = ctx.createGain();

    osc.type = 'triangle';
    osc.frequency.setValueAtTime(freq, time);

    filter.type = 'lowpass';
    filter.frequency.setValueAtTime(240, time);

    env.gain.setValueAtTime(0.0001, time);
    env.gain.linearRampToValueAtTime(volume, time + 0.012);
    env.gain.exponentialRampToValueAtTime(0.0001, time + duration);

    osc.connect(filter);
    filter.connect(env);
    env.connect(this._lightMusicGain);

    osc.start(time);
    osc.stop(time + duration + 0.02);
  }

  _playSoftShaker(time, volume) {
    const ctx = this._engine.ctx;
    const noiseBuf = this._engine.getNoiseBuffer('decay');
    if (!noiseBuf) return;

    const src = ctx.createBufferSource();
    src.buffer = noiseBuf;

    const hp = ctx.createBiquadFilter();
    hp.type = 'highpass';
    hp.frequency.setValueAtTime(6500, time);

    const env = ctx.createGain();
    env.gain.setValueAtTime(volume, time);
    env.gain.exponentialRampToValueAtTime(0.0001, time + 0.026);

    src.connect(hp);
    hp.connect(env);
    env.connect(this._lightMusicGain);

    src.start(time);
    src.stop(time + 0.035);
  }

  _playMirrorOstinatoBass(freq, time, duration, volume) {
    const ctx = this._engine.ctx;
    const saw = ctx.createOscillator();
    const sub = ctx.createOscillator();
    const subGain = ctx.createGain();
    const filter = ctx.createBiquadFilter();
    const env = ctx.createGain();

    saw.type = 'sawtooth';
    saw.frequency.setValueAtTime(freq, time);

    sub.type = 'sine';
    sub.frequency.setValueAtTime(Math.max(32, freq * 0.5), time);
    subGain.gain.setValueAtTime(0.65, time);

    filter.type = 'lowpass';
    filter.Q.value = 3.2;
    filter.frequency.setValueAtTime(920, time);
    filter.frequency.exponentialRampToValueAtTime(240, time + 0.14);

    env.gain.setValueAtTime(0.0001, time);
    env.gain.linearRampToValueAtTime(volume, time + 0.008);
    env.gain.exponentialRampToValueAtTime(0.0001, time + duration);

    saw.connect(filter);
    sub.connect(subGain);
    subGain.connect(filter);
    filter.connect(env);
    env.connect(this._mirrorMusicGain);

    saw.start(time);
    sub.start(time);
    saw.stop(time + duration + 0.02);
    sub.stop(time + duration + 0.02);
  }

  _tuneMirrorChoir(chordGroup, time) {
    if (this._choirOscs.length < 3) return;
    const rootHz = this._mirrorChoirRootsHz[chordGroup % this._mirrorChoirRootsHz.length] || 146.83;
    try {
      this._choirOscs[0].frequency.setTargetAtTime(rootHz, time, 0.14);
      this._choirOscs[1].frequency.setTargetAtTime(rootHz * 1.1892, time, 0.14); // minor 3rd
      this._choirOscs[2].frequency.setTargetAtTime(rootHz * 1.4983, time, 0.14); // perfect 5th
    } catch {
      // Ignore
    }
  }

  _playWarDrum(time, volume) {
    const ctx = this._engine.ctx;

    // Deep taiko body pitch drop (118 -> 44 Hz)
    const body = ctx.createOscillator();
    const bodyEnv = ctx.createGain();
    body.type = 'sine';
    body.frequency.setValueAtTime(118, time);
    body.frequency.exponentialRampToValueAtTime(44, time + 0.16);

    bodyEnv.gain.setValueAtTime(0.0001, time);
    bodyEnv.gain.linearRampToValueAtTime(volume, time + 0.005);
    bodyEnv.gain.exponentialRampToValueAtTime(0.0001, time + 0.19);

    body.connect(bodyEnv);
    bodyEnv.connect(this._bossMusicGain);
    body.start(time);
    body.stop(time + 0.21);

    // Mid-punch drum skin attack
    const noiseBuf = this._engine.getNoiseBuffer('decay');
    if (noiseBuf) {
      const src = ctx.createBufferSource();
      src.buffer = noiseBuf;
      const bp = ctx.createBiquadFilter();
      bp.type = 'bandpass';
      bp.frequency.setValueAtTime(320, time);
      bp.Q.value = 1.6;
      const nEnv = ctx.createGain();
      nEnv.gain.setValueAtTime(volume * 0.48, time);
      nEnv.gain.exponentialRampToValueAtTime(0.0001, time + 0.045);

      src.connect(bp);
      bp.connect(nEnv);
      nEnv.connect(this._bossMusicGain);
      src.start(time);
      src.stop(time + 0.055);
    }
  }

  _playMetallicSnare(time, volume) {
    const ctx = this._engine.ctx;
    const noiseBuf = this._engine.getNoiseBuffer('decay');
    if (noiseBuf) {
      const src = ctx.createBufferSource();
      src.buffer = noiseBuf;
      const bp = ctx.createBiquadFilter();
      bp.type = 'bandpass';
      bp.frequency.setValueAtTime(2200, time);
      bp.Q.value = 2.0;
      const env = ctx.createGain();
      env.gain.setValueAtTime(volume, time);
      env.gain.exponentialRampToValueAtTime(0.0001, time + 0.048);

      src.connect(bp);
      bp.connect(env);
      env.connect(this._bossMusicGain);
      src.start(time);
      src.stop(time + 0.06);
    }

    // Crisp metallic rim overtone
    const ping = ctx.createOscillator();
    const pEnv = ctx.createGain();
    ping.type = 'triangle';
    ping.frequency.setValueAtTime(980, time);
    pEnv.gain.setValueAtTime(volume * 0.35, time);
    pEnv.gain.exponentialRampToValueAtTime(0.0001, time + 0.025);
    ping.connect(pEnv);
    pEnv.connect(this._bossMusicGain);
    ping.start(time);
    ping.stop(time + 0.032);
  }

  _playBossBrassStab(rootHz, time, duration, volume) {
    const ctx = this._engine.ctx;
    const oscA = ctx.createOscillator();
    const oscB = ctx.createOscillator();
    const filter = ctx.createBiquadFilter();
    const env = ctx.createGain();

    oscA.type = 'sawtooth';
    oscA.frequency.setValueAtTime(rootHz, time);

    oscB.type = 'sawtooth';
    oscB.frequency.setValueAtTime(rootHz * 1.4983, time); // power fifth stab
    oscB.detune.setValueAtTime(6, time);

    filter.type = 'lowpass';
    filter.Q.value = 2.6;
    filter.frequency.setValueAtTime(240, time);
    filter.frequency.exponentialRampToValueAtTime(1450, time + 0.045);
    filter.frequency.exponentialRampToValueAtTime(420, time + duration);

    env.gain.setValueAtTime(0.0001, time);
    env.gain.linearRampToValueAtTime(volume, time + 0.022);
    env.gain.exponentialRampToValueAtTime(0.0001, time + duration);

    oscA.connect(filter);
    oscB.connect(filter);
    filter.connect(env);
    env.connect(this._bossMusicGain);

    oscA.start(time);
    oscB.start(time);
    oscA.stop(time + duration + 0.02);
    oscB.stop(time + duration + 0.02);
  }

  _playBossArpNote(freq, time, duration, volume) {
    const ctx = this._engine.ctx;
    const osc = ctx.createOscillator();
    const filter = ctx.createBiquadFilter();
    const env = ctx.createGain();

    osc.type = 'triangle';
    osc.frequency.setValueAtTime(freq, time);

    filter.type = 'bandpass';
    filter.frequency.setValueAtTime(freq * 1.5, time);
    filter.Q.value = 1.8;

    env.gain.setValueAtTime(0.0001, time);
    env.gain.linearRampToValueAtTime(volume, time + 0.005);
    env.gain.exponentialRampToValueAtTime(0.0001, time + duration);

    osc.connect(filter);
    filter.connect(env);
    env.connect(this._bossMusicGain);

    osc.start(time);
    osc.stop(time + duration + 0.015);
  }

  _playLightBirdFlute(time) {
    if (!this._lightAmbienceGain || !this._engine?.ctx) return;
    const ctx = this._engine.ctx;
    const osc = ctx.createOscillator();
    const env = ctx.createGain();

    const base = 1750 + Math.random() * 280;
    osc.type = 'sine';
    osc.frequency.setValueAtTime(base, time);
    osc.frequency.exponentialRampToValueAtTime(base * 1.36, time + 0.045);
    osc.frequency.exponentialRampToValueAtTime(base * 1.15, time + 0.09);

    env.gain.setValueAtTime(0.0001, time);
    env.gain.linearRampToValueAtTime(0.09, time + 0.014);
    env.gain.exponentialRampToValueAtTime(0.0001, time + 0.095);

    osc.connect(env);
    env.connect(this._lightAmbienceGain);
    osc.start(time);
    osc.stop(time + 0.11);
  }

  _playMirrorVoidChime(time) {
    if (!this._mirrorAmbienceGain || !this._engine?.ctx) return;
    const ctx = this._engine.ctx;
    const pitches = [587.33, 698.46, 880.0, 1046.5, 1174.66];
    const freq = pitches[Math.floor(Math.random() * pitches.length)];

    const osc = ctx.createOscillator();
    const env = ctx.createGain();
    osc.type = 'sine';
    osc.frequency.setValueAtTime(freq, time);

    env.gain.setValueAtTime(0.0001, time);
    env.gain.linearRampToValueAtTime(0.06, time + 0.03);
    env.gain.exponentialRampToValueAtTime(0.0001, time + 0.95);

    osc.connect(env);
    env.connect(this._mirrorAmbienceGain);
    osc.start(time);
    osc.stop(time + 1.0);
  }

  // --------------------------------------------------------------------------
  // Hysteresis & EventBus Wiring
  // --------------------------------------------------------------------------

  _recomputeBossStem(immediate = false) {
    let target = 0.0;
    if (this._bossActive) {
      target = this._bossPhase >= 2 ? 1.0 : 0.88;
    } else if (this._combatLayerEngaged && this._targetWorld === WORLD_IDS.SHADOW_MIRROR) {
      target = 0.62;
    }
    this._bossGainLogical = target;

    if (!this._nodesBuilt || !this._bossMusicGain || !this._engine?.ctx) return;
    try {
      const now = this._engine.ctx.currentTime;
      const tc = immediate ? 0.04 : target > this._bossMusicGain.gain.value ? 0.28 : 0.42;
      this._bossMusicGain.gain.setTargetAtTime(target, now, tc);
    } catch {
      // Ignore
    }
  }

  _syncTelemetryStem() {
    if (!this._engine) return;
    const stem = this._bossActive
      ? 'BOSS_ARENA'
      : this._targetWorld === WORLD_IDS.SHADOW_MIRROR
        ? WORLD_IDS.SHADOW_MIRROR
        : WORLD_IDS.LIGHT_SANCTUARY;
    const worldHint = this._targetWorld === WORLD_IDS.SHADOW_MIRROR ? 'mirror' : 'light';
    this._engine.setActiveStem(stem, worldHint);
  }

  _bindBusEvents() {
    if (!this._bus) return;

    this._unsubs.push(
      this._bus.on(EVENTS.AUDIO_UNLOCKED, () => {
        this.start();
      }),
      this._bus.on(EVENTS.WORLD_TRANSITION_START, (payload) => {
        if (payload?.toWorld) {
          this.setWorld(payload.toWorld, false);
        }
      }),
      this._bus.on(EVENTS.WORLD_SWAPPED, (payload) => {
        if (payload?.worldId) {
          this.setWorld(payload.worldId, false);
        }
      }),
      this._bus.on(EVENTS.BOSS_SPAWNED, (payload) => {
        this.setBossActive(true, payload?.phase ?? 1);
      }),
      this._bus.on(EVENTS.BOSS_PHASE_CHANGED, (payload) => {
        this.setBossActive(true, payload?.phase ?? 2);
      }),
      this._bus.on(EVENTS.BOSS_DEFEATED, () => {
        this.setBossActive(false, 1);
      }),
      this._bus.on(EVENTS.COMBAT_INTENSITY_CHANGED, (payload) => {
        if (!payload) return;
        this.setCombatIntensity(payload.value01 ?? 0, payload.bossActive);
      }),
      this._bus.on(EVENTS.GAME_RESET, () => {
        this.reset();
      })
    );
  }
}

export function createAdaptiveMusic(options) {
  return new AdaptiveMusic(options);
}
