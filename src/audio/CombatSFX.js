/**
 * Pitch (±6%) & gain (±2 dB) randomized procedural Web Audio SFX & foley bank.
 *
 * Subscribes directly to EventBus and routes every cue to the proper AudioEngine bus
 * ('sfx', 'ui', 'voice') with zero external audio assets and zero uncaught errors in headless mode.
 *
 * 18+ Layered Cues:
 *  1. Dual-surface footsteps (Light mossy wood vs. Mirror echoing stone)
 *  2. Turn skid, jump & impact-scaled landing
 *  3. Dodge roll air-slice & Perfect Dodge twin chime
 *  4. 3-hit escalating melee combo whooshes (combo 3 arcane harmonic finisher)
 *  5. Arcane bolt charge suction & FM spit-launch
 *  6. 3-layer hit impacts (noise crunch + sub thump + combo chime + Crit bell shimmer)
 *  7. Player hurt & defeat stinger
 *  8. 5-beat Mirror-World reverse suction whoosh & prismatic glass ripple shatter
 *  9. Voronoi Boss shield crack (stages 1 & 2) & 10-shard crystal shatter explosion
 * 10. Boss telegraph brass swell, roar growl & seismic ground slam
 * 11. Vine-bound chest dry branch crack & vine shatter dispersion
 * 12. Chest anticipation pop + harp glissando & golden god-ray loot chime
 * 13. Destructible crate knock & splinter pop
 * 14. 3-bounce physics D20 tumble (wood thud + ivory clack) & tiered Nat-20 fanfare
 * 15. Ascending pentatonic pickup bloops with streak escalation
 * 16. Cozy storybook dialogue chatter ticks & range-enter chime
 * 17. Quest update chord & crisp UI tap/hover cues
 * 18. Heroic D-Major fairytale Victory fanfare
 */

import { EVENTS } from '../core/EventBus.js';
import { AUDIO_CONFIG, D20_CONFIG, WORLD_IDS } from '../data/gameConfig.js';

const COMBO_PENTATONIC_HZ = Object.freeze([
  587.33, // D5
  659.25, // E5
  739.99, // F#5
  880.0,  // A5
  987.77, // B5
  1174.66,// D6
  1318.51,// E6
  1479.98,// F#6
]);

function isMirrorWorld(worldId) {
  return worldId === WORLD_IDS.SHADOW_MIRROR || worldId === 'mirror';
}

export class CombatSFX {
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

    const varCfg = cfg.sfxVariation || AUDIO_CONFIG.sfxVariation;
    this._pitchJitter = varCfg.pitchJitter ?? 0.06; // ±6%
    this._gainJitterDb = 2.0;                       // ±2 dB
    this._footstepCooldownSec = (varCfg.footstepMinCooldownMs ?? 220) * 0.001;
    this._lootStreakWindowSec = varCfg.lootStreakWindowSec ?? 1.2;
    this._lootPentatonicHz = varCfg.lootPentatonicHz || AUDIO_CONFIG.sfxVariation.lootPentatonicHz;

    // Cooldowns, streak trackers & event deduplication timestamps (ctx.currentTime or realTimeSec)
    this._realTimeSec = 0;
    this._lastFootstepSec = -10;
    this._lastSwingSec = -10;
    this._lastHitSec = -10;
    this._lastPortalPeakSec = -10;
    this._lastShieldCrackSec = -10;
    this._lastShieldCrackStage = 0;
    this._lastDialogueBlipSec = -10;
    this._lastProximityId = null;

    this._lootStreak = 0;
    this._lastLootSec = -10;
    this._comboCount = 0;
    this._activeWorld = WORLD_IDS.LIGHT_SANCTUARY;

    // Scheduled real-time cues (e.g. D20 3-bounce cadence or dialogue chatter ticks)
    /** @type {Array<{ atSec: number, fn: () => void }>} */
    this._scheduledCues = [];

    this._disposed = false;
    /** @type {Array<() => void>} */
    this._unsubs = [];
    this._bindBusEvents();
  }

  /**
   * Advance real-time clock to dispatch lightweight scheduled cue beats (zero allocation in steady state).
   * @param {number} realDt
   */
  update(realDt) {
    if (this._disposed) return;
    if (Number.isFinite(realDt) && realDt > 0) {
      this._realTimeSec += realDt;
    }

    if (this._scheduledCues.length > 0) {
      let writeIdx = 0;
      for (let i = 0; i < this._scheduledCues.length; i++) {
        const item = this._scheduledCues[i];
        if (this._realTimeSec >= item.atSec) {
          try {
            item.fn();
          } catch {
            // Never let audio cue scheduling throw into the render loop
          }
        } else {
          this._scheduledCues[writeIdx++] = item;
        }
      }
      this._scheduledCues.length = writeIdx;
    }
  }

  /**
   * Reset transient streak/dedup timers on replay restart.
   */
  reset() {
    this._lootStreak = 0;
    this._comboCount = 0;
    this._lastShieldCrackStage = 0;
    this._lastProximityId = null;
    this._activeWorld = WORLD_IDS.LIGHT_SANCTUARY;
    this._scheduledCues.length = 0;
  }

  dispose() {
    if (this._disposed) return;
    this._disposed = true;
    for (let i = 0; i < this._unsubs.length; i++) {
      this._unsubs[i]();
    }
    this._unsubs.length = 0;
    this._scheduledCues.length = 0;
  }

  // --------------------------------------------------------------------------
  // 1. Dual-Surface Locomotion Foley
  // --------------------------------------------------------------------------

  playFootstep(worldId = this._activeWorld, sprinting = false) {
    if (!this._ready()) return;
    const minGap = sprinting ? this._footstepCooldownSec * 0.78 : this._footstepCooldownSec;
    if (this._realTimeSec - this._lastFootstepSec < minGap) return;
    this._lastFootstepSec = this._realTimeSec;

    const now = this._now();
    const mirror = isMirrorWorld(worldId);
    const boost = sprinting ? 1.18 : 1.0;

    if (mirror) {
      // Shadowfell obsidian stone: crisp tap + resonant body + subtle dungeon echo
      this._noiseBurst('sfx', now, 0.036, 'bandpass', this._jp(1650), 2.8, this._jg(0.09 * boost));
      this._tone('sfx', 'sine', this._jp(195), this._jp(110), now, 0.055, this._jg(0.1 * boost));
      this._noiseBurst('sfx', now + 0.065, 0.028, 'bandpass', this._jp(1450), 3.0, this._jg(0.035 * boost));
    } else {
      // Light Sanctuary honey-wood / mossy meadow: soft rustle + warm thump
      this._noiseBurst('sfx', now, 0.065, 'bandpass', this._jp(680), 1.4, this._jg(0.075 * boost));
      this._tone('sfx', 'triangle', this._jp(135), this._jp(82), now, 0.062, this._jg(0.085 * boost));
    }
  }

  playSkid(worldId = this._activeWorld) {
    if (!this._ready()) return;
    const now = this._now();
    const freq = isMirrorWorld(worldId) ? 1900 : 950;
    this._noiseSweep('sfx', now, 0.11, 'bandpass', this._jp(freq), this._jp(freq * 0.55), 2.2, this._jg(0.11));
  }

  playJump(isShortHop = false) {
    if (!this._ready()) return;
    const now = this._now();
    const mult = isShortHop ? 1.12 : 1.0;
    this._tone('sfx', 'triangle', this._jp(210 * mult), this._jp(470 * mult), now, 0.11, this._jg(0.13));
    this._noiseSweep('sfx', now, 0.09, 'bandpass', 600, 1600, 1.5, this._jg(0.06));
  }

  playLand(impactSpeed = 6) {
    if (!this._ready()) return;
    const now = this._now();
    const scale = Math.max(0.6, Math.min(1.5, Math.abs(impactSpeed) / 9));
    this._tone('sfx', 'sine', this._jp(130), this._jp(48), now, 0.09, this._jg(0.16 * scale));
    this._noiseBurst('sfx', now, 0.055, 'lowpass', this._jp(520), 1.0, this._jg(0.09 * scale));
  }

  playDash() {
    if (!this._ready()) return;
    const now = this._now();
    this._noiseSweep('sfx', now, 0.175, 'bandpass', this._jp(950), this._jp(2550), 1.8, this._jg(0.2));
    this._tone('sfx', 'sine', this._jp(185), this._jp(88), now, 0.095, this._jg(0.14));
  }

  playPerfectDodge() {
    if (!this._ready()) return;
    const now = this._now();
    this._tone('ui', 'sine', this._jp(880), this._jp(1174.66), now, 0.14, this._jg(0.18));
    this._tone('ui', 'triangle', this._jp(1318.51), null, now + 0.05, 0.2, this._jg(0.16));
  }

  // --------------------------------------------------------------------------
  // 2. 3-Hit Melee Whooshes, Arcane Bolt Charge/Launch & 3-Layer Hit Impacts
  // --------------------------------------------------------------------------

  playMeleeSwing(comboIndex = 0) {
    if (!this._ready()) return;
    if (this._realTimeSec - this._lastSwingSec < 0.08) return;
    this._lastSwingSec = this._realTimeSec;

    const now = this._now();
    const idx = Math.max(0, Math.min(2, Number(comboIndex) || 0));
    const mults = [1.0, 1.14, 0.88];
    const m = mults[idx];

    // Layer 1: Swept air whoosh
    this._noiseSweep(
      'sfx',
      now,
      idx === 2 ? 0.18 : 0.135,
      'bandpass',
      this._jp(380 * m),
      this._jp(1520 * m),
      2.2,
      this._jg(idx === 2 ? 0.26 : 0.2)
    );
    // Layer 2: Staff/blade kinetic snap
    this._tone('sfx', 'triangle', this._jp(420 * m), this._jp(165 * m), now, 0.075, this._jg(0.16));

    // Layer 3 (Combo 3 Heavy Finisher): Resonant arcane ring
    if (idx === 2) {
      this._tone('sfx', 'sine', this._jp(783.99), this._jp(587.33), now + 0.02, 0.18, this._jg(0.17));
      this._tone('sfx', 'sine', this._jp(150), this._jp(62), now + 0.01, 0.13, this._jg(0.2));
    }
  }

  playSpellCharge() {
    if (!this._ready()) return;
    const now = this._now();
    this._tone('sfx', 'sine', this._jp(260), this._jp(640), now, 0.24, this._jg(0.14));
    this._noiseSweep('sfx', now, 0.22, 'bandpass', 500, 2200, 3.0, this._jg(0.09));
  }

  playSpellCast(spellId = 'arcane_bolt', isCharged = false) {
    if (!this._ready()) return;
    const now = this._now();
    const heavy = isCharged || spellId === 'fireball' || spellId === 'spellCharged';
    const ctx = this._engine.ctx;
    const dest = this._engine.getBus('sfx');
    if (!ctx || !dest) return;

    // Layer 1: FM Charge Zip (sine carrier modulated by triangle)
    const carrier = ctx.createOscillator();
    const mod = ctx.createOscillator();
    const modGain = ctx.createGain();
    const env = ctx.createGain();

    carrier.type = 'sine';
    carrier.frequency.setValueAtTime(this._jp(heavy ? 280 : 340), now);
    carrier.frequency.exponentialRampToValueAtTime(this._jp(heavy ? 860 : 980), now + 0.095);

    mod.type = 'triangle';
    mod.frequency.setValueAtTime(180, now);
    modGain.gain.setValueAtTime(95, now);

    env.gain.setValueAtTime(0.0001, now);
    env.gain.linearRampToValueAtTime(this._jg(heavy ? 0.24 : 0.18), now + 0.012);
    env.gain.exponentialRampToValueAtTime(0.0001, now + 0.11);

    mod.connect(modGain);
    modGain.connect(carrier.frequency);
    carrier.connect(env);
    env.connect(dest);

    carrier.start(now);
    mod.start(now);
    carrier.stop(now + 0.12);
    mod.stop(now + 0.12);

    // Layer 2: Spit-Launch Pop + air spit burst
    this._tone('sfx', 'triangle', this._jp(heavy ? 920 : 1080), this._jp(210), now + 0.02, 0.12, this._jg(heavy ? 0.3 : 0.24));
    this._noiseBurst('sfx', now + 0.02, 0.075, 'highpass', this._jp(1800), 1.2, this._jg(heavy ? 0.18 : 0.13));

    // Layer 3: Staggered arcane crystal sparkles
    this._tone('sfx', 'sine', this._jp(1318.51), null, now + 0.04, 0.15, this._jg(0.1));
    this._tone('sfx', 'sine', this._jp(1760.0), null, now + 0.08, 0.17, this._jg(0.09));
  }

  /**
   * 3-layer combat hit impact: transient noise crunch + sub-bass body thump + combo/crit shimmer.
   * @param {'small' | 'medium' | 'large'} [tier='small']
   * @param {boolean} [isCrit=false]
   * @param {number} [comboCount]
   */
  playHitImpact(tier = 'small', isCrit = false, comboCount = this._comboCount) {
    if (!this._ready()) return;
    // Allow rapid combo/AoE hits but throttle same-millisecond pileups
    if (this._realTimeSec - this._lastHitSec < 0.025) return;
    this._lastHitSec = this._realTimeSec;

    const now = this._now();
    const isLarge = tier === 'large' || isCrit;
    const isMed = tier === 'medium';
    const power = isLarge ? 1.32 : isMed ? 1.12 : 0.92;

    // Layer 1: Crisp transient crunch
    this._noiseBurst('sfx', now, isLarge ? 0.032 : 0.02, 'bandpass', this._jp(2400), 1.8, this._jg(0.28 * power));

    // Layer 2: Body sub thump (115 -> 38 Hz)
    this._tone(
      'sfx',
      'sine',
      this._jp(isLarge ? 128 : 115),
      this._jp(38),
      now,
      isLarge ? 0.14 : 0.095,
      this._jg((isLarge ? 0.44 : isMed ? 0.38 : 0.3) * 1.0)
    );

    // Layer 3: Combo confirmation harmonic chime
    const noteHz = COMBO_PENTATONIC_HZ[Math.abs(comboCount | 0) % COMBO_PENTATONIC_HZ.length];
    this._tone('sfx', 'triangle', this._jp(noteHz), null, now + 0.008, 0.11, this._jg(0.14));

    // Critical / Nat-20 golden bell shimmer chord!
    if (isCrit || tier === 'large') {
      this._tone('ui', 'sine', this._jp(1174.66), null, now + 0.01, 0.42, this._jg(0.2)); // D6
      this._tone('ui', 'triangle', this._jp(1760.0), null, now + 0.035, 0.38, this._jg(0.16)); // A6
      this._tone('ui', 'sine', this._jp(2959.96), null, now + 0.06, 0.34, this._jg(0.1)); // F#7
      this._noiseBurst('ui', now + 0.015, 0.09, 'highpass', 3600, 1.5, this._jg(0.14));
    }
  }

  playPlayerHurt() {
    if (!this._ready()) return;
    const now = this._now();
    this._tone('sfx', 'sine', this._jp(145), this._jp(52), now, 0.14, this._jg(0.3));
    this._tone('sfx', 'triangle', this._jp(349.23), this._jp(293.66), now, 0.15, this._jg(0.18));
  }

  playPlayerDeath() {
    if (!this._ready()) return;
    const now = this._now();
    const notes = [293.66, 261.63, 220.0, 146.83];
    for (let i = 0; i < notes.length; i++) {
      this._tone('ui', 'triangle', notes[i], notes[i] * 0.96, now + i * 0.13, 0.34, 0.2);
    }
  }

  // --------------------------------------------------------------------------
  // 3. 5-Beat Mirror-World Glass Ripple Whoosh & Shatter
  // --------------------------------------------------------------------------

  playPortalShift(targetWorld = WORLD_IDS.SHADOW_MIRROR) {
    if (!this._ready()) return;
    const now = this._now();

    // Beat 1-2: Reverse-envelope suction swell (320 -> 2800 Hz) + rising arcane sine
    this._noiseReverseSwell('ui', now, 0.24, 320, 2800, 0.24);
    this._tone('ui', 'sine', 220, 880, now, 0.24, 0.16);

    // Schedule Beat 3 shatter at +0.22s if WORLD_WIPE_CHARGE_PEAK does not already fire it
    this._scheduleCue(0.22, () => {
      if (this._realTimeSec - this._lastPortalPeakSec > 0.35) {
        this.playPortalPeak(targetWorld);
      }
    });
  }

  playPortalPeak(targetWorld = WORLD_IDS.SHADOW_MIRROR) {
    if (!this._ready()) return;
    if (this._realTimeSec - this._lastPortalPeakSec < 0.25) return;
    this._lastPortalPeakSec = this._realTimeSec;

    const now = this._now();
    const enteringMirror = isMirrorWorld(targetWorld);

    // Prismatic Glass Shatter: 6 staggered crystal pings
    const pings = [1180, 1540, 1920, 2460, 2980, 3520];
    for (let i = 0; i < pings.length; i++) {
      const offset = i * 0.022 + Math.random() * 0.012;
      const dur = 0.18 + (i % 3) * 0.06;
      this._tone('ui', 'triangle', this._jp(pings[i]), this._jp(pings[i] * 0.94), now + offset, dur, this._jg(0.11));
    }

    // Resonant sub-boom wave frontier
    this._tone('ui', 'sine', 140, 36, now, 0.36, 0.34);

    // Directional world harmonic resolution
    const chord = enteringMirror
      ? [880.0, 698.46, 587.33]  // A5 -> F5 -> D5 (eerie minor descent into Mirror)
      : [587.33, 739.99, 880.0]; // D5 -> F#5 -> A5 (warm major lift into Sanctuary)
    for (let i = 0; i < chord.length; i++) {
      this._tone('ui', 'sine', chord[i], null, now + 0.05 + i * 0.065, 0.32, 0.15);
    }
  }

  // --------------------------------------------------------------------------
  // 4. Voronoi Boss Shield Crack, Crystal Explosion & Boss Attacks
  // --------------------------------------------------------------------------

  playBossShieldCrack(stage = 1) {
    if (!this._ready()) return;
    if (this._realTimeSec - this._lastShieldCrackSec < 0.14) return;
    this._lastShieldCrackSec = this._realTimeSec;

    const now = this._now();
    const shift = stage >= 2 ? 1.16 : 1.0;
    const freqs = [1850 * shift, 2640 * shift, 3120 * shift];
    for (let i = 0; i < freqs.length; i++) {
      this._tone('sfx', 'triangle', this._jp(freqs[i]), this._jp(freqs[i] * 0.92), now + i * 0.025, 0.15, this._jg(0.16));
    }
    this._noiseBurst('sfx', now, 0.04, 'highpass', 3200, 1.8, this._jg(0.22));
  }

  playBossShieldBreak() {
    if (!this._ready()) return;
    const now = this._now();

    // 10 cascading randomized Voronoi glass shard explosions (1100-4200 Hz over 260ms)
    for (let i = 0; i < 10; i++) {
      const freq = 1100 + Math.random() * 3100;
      const offset = (i / 10) * 0.22 + Math.random() * 0.03;
      const dur = 0.14 + Math.random() * 0.18;
      this._tone('ui', 'triangle', freq, freq * 0.9, now + offset, dur, this._jg(0.12));
    }

    // Crisp glass burst transient + massive sub-bass release
    this._noiseBurst('ui', now, 0.12, 'highpass', 2400, 1.4, 0.28);
    this._tone('ui', 'sine', 132, 32, now, 0.48, 0.42);

    // Triumphant open-fifth vulnerability chime (D5 + A5)
    this._tone('ui', 'sine', 587.33, null, now + 0.08, 0.5, 0.2);
    this._tone('ui', 'sine', 880.0, null, now + 0.12, 0.55, 0.2);
  }

  playBossTelegraph() {
    if (!this._ready()) return;
    const ctx = this._engine.ctx;
    const dest = this._engine.getBus('sfx');
    if (!ctx || !dest) return;

    const now = this._now();
    const osc1 = ctx.createOscillator();
    const osc2 = ctx.createOscillator();
    const filter = ctx.createBiquadFilter();
    const env = ctx.createGain();

    osc1.type = 'sawtooth';
    osc2.type = 'sawtooth';
    osc1.frequency.setValueAtTime(146.83, now);
    osc2.frequency.setValueAtTime(147.7, now);

    filter.type = 'lowpass';
    filter.Q.value = 2.8;
    filter.frequency.setValueAtTime(180, now);
    filter.frequency.exponentialRampToValueAtTime(1100, now + 0.42);

    env.gain.setValueAtTime(0.0001, now);
    env.gain.linearRampToValueAtTime(0.22, now + 0.36);
    env.gain.exponentialRampToValueAtTime(0.0001, now + 0.46);

    osc1.connect(filter);
    osc2.connect(filter);
    filter.connect(env);
    env.connect(dest);

    osc1.start(now);
    osc2.start(now);
    osc1.stop(now + 0.48);
    osc2.stop(now + 0.48);
  }

  playBossRoar() {
    if (!this._ready()) return;
    const now = this._now();
    this._tone('sfx', 'sawtooth', 120, 62, now, 0.65, 0.24);
    this._noiseSweep('sfx', now, 0.6, 'bandpass', 420, 190, 3.2, 0.24);
  }

  playBossSlam() {
    if (!this._ready()) return;
    const now = this._now();
    this._tone('sfx', 'sine', 110, 30, now, 0.38, 0.44);
    this._noiseBurst('sfx', now, 0.18, 'lowpass', 580, 1.2, 0.32);
  }

  // --------------------------------------------------------------------------
  // 5. Vine-Bound Chest Crack/Shatter, Chest Pop, God-Ray Chime & Crates
  // --------------------------------------------------------------------------

  playVineCrack() {
    if (!this._ready()) return;
    const now = this._now();
    this._noiseBurst('ui', now, 0.032, 'bandpass', this._jp(1450), 2.5, this._jg(0.22));
    this._tone('ui', 'triangle', this._jp(260), this._jp(140), now, 0.07, this._jg(0.14));
  }

  playVineShatter() {
    if (!this._ready()) return;
    const now = this._now();
    // 3 staggered dry wooden branch cracks
    const bands = [1400, 1900, 2500];
    for (let i = 0; i < bands.length; i++) {
      this._noiseBurst('ui', now + i * 0.055, 0.028, 'bandpass', this._jp(bands[i]), 2.6, this._jg(0.24));
    }
    // Mystic dispersion puff + bright unlock chime (A5 + D6)
    this._noiseSweep('ui', now + 0.14, 0.22, 'lowpass', 720, 260, 1.2, 0.16);
    this._tone('ui', 'sine', 880.0, null, now + 0.18, 0.32, 0.18);
    this._tone('ui', 'triangle', 1174.66, null, now + 0.24, 0.38, 0.2);
  }

  playChestOpen() {
    if (!this._ready()) return;
    const now = this._now();
    // 280ms anticipation sparkle ramp + lid pop
    this._tone('ui', 'triangle', 293.66, 587.33, now, 0.28, 0.16);
    this._tone('ui', 'sine', 160, 90, now + 0.26, 0.09, 0.24);

    // Triumphant upward D-Major harp glissando
    const notes = [587.33, 659.25, 739.99, 880.0, 987.77, 1174.66, 1479.98, 1760.0];
    for (let i = 0; i < notes.length; i++) {
      this._tone('ui', 'sine', notes[i], null, now + 0.28 + i * 0.055, 0.42, 0.18);
    }
  }

  playGodRayChime() {
    if (!this._ready()) return;
    const now = this._now();
    // Luminous vertical golden god-ray shimmer chord
    const chord = [587.33, 880.0, 1174.66, 1479.98, 1760.0, 2349.32];
    for (let i = 0; i < chord.length; i++) {
      this._tone('ui', 'sine', chord[i], null, now + i * 0.045, 0.85, 0.11);
    }
  }

  playPropHit() {
    if (!this._ready()) return;
    const now = this._now();
    this._tone('sfx', 'triangle', this._jp(220), this._jp(115), now, 0.075, this._jg(0.18));
    this._noiseBurst('sfx', now, 0.03, 'bandpass', this._jp(1100), 1.8, this._jg(0.14));
  }

  playPropBreak() {
    if (!this._ready()) return;
    const now = this._now();
    this._noiseBurst('sfx', now, 0.08, 'bandpass', this._jp(920), 1.6, this._jg(0.24));
    this._noiseBurst('sfx', now + 0.035, 0.07, 'bandpass', this._jp(1850), 2.2, this._jg(0.18));
    this._tone('sfx', 'triangle', this._jp(310), this._jp(110), now, 0.11, this._jg(0.2));
  }

  // --------------------------------------------------------------------------
  // 6. 3-Bounce Physics D20 Tumble & Nat-20 Fanfare
  // --------------------------------------------------------------------------

  playD20Bounce(idx = 0) {
    if (!this._ready()) return;
    const now = this._now();
    const gains = [0.3, 0.21, 0.13];
    const g = gains[Math.max(0, Math.min(2, idx | 0))];

    // Layer 1: Wood table thud
    this._tone('ui', 'sine', this._jp(165), this._jp(74), now, 0.058, this._jg(g));
    // Layer 2: Ivory polyhedron clack + rising ping
    this._noiseBurst('ui', now, 0.018, 'bandpass', this._jp(2800), 2.4, this._jg(g * 0.72));
    this._tone('ui', 'triangle', this._jp(920 + idx * 140), null, now, 0.034, this._jg(g * 0.55));
  }

  playD20Tick(step = 0) {
    if (!this._ready()) return;
    const now = this._now();
    const scale = [440, 493.88, 587.33, 659.25, 739.99, 880];
    const freq = scale[Math.abs(step | 0) % scale.length];
    this._tone('ui', 'triangle', this._jp(freq), this._jp(freq * 1.12), now, 0.048, this._jg(0.095));
  }

  playD20Land(roll = 20, tierIndex = null) {
    if (!this._ready()) return;
    const now = this._now();
    const r = Number(roll) || 1;
    const tier =
      tierIndex !== null && tierIndex !== undefined
        ? tierIndex
        : r >= 20
          ? 3
          : r >= 15
            ? 2
            : r >= 8
              ? 1
              : 0;

    if (tier >= 3 || r === 20) {
      // NATURAL 20 GRAND FANFARE: 7-note ascending harp+bell arpeggio + warm sub bloom!
      const notes = [587.33, 739.99, 880.0, 1174.66, 1479.98, 1760.0, 2349.32];
      for (let i = 0; i < notes.length; i++) {
        const t = now + i * 0.058;
        this._tone('ui', 'triangle', notes[i], null, t, 0.52, 0.22);
        this._tone('ui', 'sine', notes[i] * 2, null, t + 0.015, 0.34, 0.08);
      }
      this._tone('ui', 'sine', 146.83, null, now, 0.75, 0.24); // Warm D3 bloom
    } else if (tier === 2) {
      // 15-19: Shimmering 5-note Lydian sparkle
      const notes = [587.33, 739.99, 880.0, 1108.73, 1318.51];
      for (let i = 0; i < notes.length; i++) {
        this._tone('ui', 'triangle', notes[i], null, now + i * 0.062, 0.38, 0.2);
      }
    } else if (tier === 1) {
      // 8-14: Bright 4-note major chord
      const notes = [587.33, 739.99, 880.0, 1174.66];
      for (let i = 0; i < notes.length; i++) {
        this._tone('ui', 'triangle', notes[i], null, now + i * 0.068, 0.34, 0.19);
      }
    } else {
      // 1-7: Cheerful warm fail-forward triad
      const notes = [587.33, 739.99, 880.0];
      for (let i = 0; i < notes.length; i++) {
        this._tone('ui', 'sine', notes[i], null, now + i * 0.075, 0.3, 0.18);
      }
    }
  }

  // --------------------------------------------------------------------------
  // 7. Ascending Loot Bloops, Dialogue Chatter, UI & Victory Fanfare
  // --------------------------------------------------------------------------

  playLootPickup(streakOverride = null) {
    if (!this._ready()) return;
    if (streakOverride !== null && streakOverride !== undefined) {
      this._lootStreak = streakOverride;
    } else if (this._realTimeSec - this._lastLootSec <= this._lootStreakWindowSec) {
      this._lootStreak = Math.min(this._lootPentatonicHz.length - 1, this._lootStreak + 1);
    } else {
      this._lootStreak = 0;
    }
    this._lastLootSec = this._realTimeSec;

    const now = this._now();
    const base = this._lootPentatonicHz[this._lootStreak % this._lootPentatonicHz.length];
    this._tone('ui', 'sine', this._jp(base), this._jp(base * 1.25), now, 0.068, this._jg(0.18));
    this._tone('ui', 'triangle', this._jp(base * 2), null, now + 0.024, 0.115, this._jg(0.11));
  }

  playDialogueBlip(speakerPitch = 380) {
    if (!this._ready()) return;
    if (this._realTimeSec - this._lastDialogueBlipSec < 0.065) return;
    this._lastDialogueBlipSec = this._realTimeSec;

    const now = this._now();
    const pitch = Number.isFinite(speakerPitch) ? speakerPitch : 380;
    const isWarmLow = pitch < 440;
    this._tone(
      'voice',
      isWarmLow ? 'sine' : 'triangle',
      this._jp(pitch),
      this._jp(pitch * (isWarmLow ? 1.08 : 1.04)),
      now,
      0.048,
      this._jg(0.19)
    );
  }

  playEnterRange() {
    if (!this._ready()) return;
    const now = this._now();
    this._tone('ui', 'triangle', this._jp(587.33), null, now, 0.095, this._jg(0.14));
    this._tone('ui', 'sine', this._jp(880.0), null, now + 0.06, 0.15, this._jg(0.15));
  }

  playQuestUpdate() {
    if (!this._ready()) return;
    const now = this._now();
    const notes = [587.33, 739.99, 880.0, 1174.66];
    for (let i = 0; i < notes.length; i++) {
      this._tone('ui', 'triangle', notes[i], null, now + i * 0.068, 0.25, 0.17);
    }
  }

  playUiHover() {
    if (!this._ready()) return;
    const now = this._now();
    this._tone('ui', 'sine', this._jp(680), this._jp(760), now, 0.04, this._jg(0.08));
  }

  playUiTap() {
    if (!this._ready()) return;
    const now = this._now();
    this._tone('ui', 'sine', this._jp(540), this._jp(680), now, 0.075, this._jg(0.18));
    this._tone('ui', 'triangle', this._jp(810), this._jp(960), now + 0.018, 0.085, this._jg(0.09));
  }

  playVictoryFanfare() {
    if (!this._ready()) return;
    const now = this._now();
    // Heroic 6-note D-Major fairytale brass/marimba fanfare (D5-F#5-A5-D6-A5-D6)
    const melody = [
      { f: 587.33, t: 0.0, d: 0.18 },
      { f: 739.99, t: 0.15, d: 0.18 },
      { f: 880.0, t: 0.3, d: 0.22 },
      { f: 1174.66, t: 0.48, d: 0.34 },
      { f: 880.0, t: 0.74, d: 0.18 },
      { f: 1174.66, t: 0.9, d: 0.72 },
    ];
    for (let i = 0; i < melody.length; i++) {
      const m = melody[i];
      this._tone('ui', 'triangle', m.f, null, now + m.t, m.d, 0.24);
      this._tone('ui', 'sine', m.f * 0.5, null, now + m.t, m.d * 1.15, 0.13);
    }
    // Glittering upper triad shimmer (F#6 + A6)
    this._tone('ui', 'sine', 1479.98, null, now + 0.94, 0.75, 0.13);
    this._tone('ui', 'sine', 1760.0, null, now + 0.98, 0.78, 0.12);
  }

  playDefeatStinger() {
    if (!this._ready()) return;
    const now = this._now();
    const notes = [440.0, 392.0, 349.23, 293.66];
    for (let i = 0; i < notes.length; i++) {
      this._tone('ui', 'triangle', notes[i], notes[i] * 0.97, now + i * 0.16, 0.38, 0.18);
    }
  }

  // --------------------------------------------------------------------------
  // Low-Level DSP Synthesis Primitives
  // --------------------------------------------------------------------------

  _ready() {
    return Boolean(!this._disposed && this._engine && this._engine.canPlay() && this._engine.ctx);
  }

  _now() {
    return this._engine.ctx.currentTime;
  }

  /** Pitch randomization (±6%) */
  _jp(baseHz) {
    return Math.max(22, baseHz * (1 + (Math.random() * 2 - 1) * this._pitchJitter));
  }

  /** Gain randomization (±2 dB) */
  _jg(baseGain) {
    const db = (Math.random() * 2 - 1) * this._gainJitterDb;
    return baseGain * Math.pow(10, db / 20);
  }

  _scheduleCue(delaySec, fn) {
    this._scheduledCues.push({ atSec: this._realTimeSec + Math.max(0, delaySec), fn });
  }

  _tone(busName, type, startHz, endHz, startTime, duration, peakGain) {
    const ctx = this._engine.ctx;
    const dest = this._engine.getBus(busName);
    if (!ctx || !dest) return;

    const osc = ctx.createOscillator();
    const env = ctx.createGain();
    osc.type = type;
    osc.frequency.setValueAtTime(Math.max(20, startHz), startTime);
    if (endHz !== null && endHz !== undefined) {
      osc.frequency.exponentialRampToValueAtTime(Math.max(20, endHz), startTime + duration);
    }

    const attack = Math.min(0.015, duration * 0.22);
    env.gain.setValueAtTime(0.0001, startTime);
    env.gain.linearRampToValueAtTime(Math.max(0.0002, peakGain), startTime + attack);
    env.gain.exponentialRampToValueAtTime(0.0001, startTime + duration);

    osc.connect(env);
    env.connect(dest);
    osc.start(startTime);
    osc.stop(startTime + duration + 0.02);
  }

  _noiseBurst(busName, startTime, duration, filterType, freqHz, qVal, peakGain) {
    const ctx = this._engine.ctx;
    const dest = this._engine.getBus(busName);
    const buf = this._engine.getNoiseBuffer('white');
    if (!ctx || !dest || !buf) return;

    const src = ctx.createBufferSource();
    src.buffer = buf;
    const filter = ctx.createBiquadFilter();
    filter.type = filterType;
    filter.frequency.setValueAtTime(Math.max(40, freqHz), startTime);
    filter.Q.value = qVal;

    const env = ctx.createGain();
    env.gain.setValueAtTime(Math.max(0.0002, peakGain), startTime);
    env.gain.exponentialRampToValueAtTime(0.0001, startTime + duration);

    src.connect(filter);
    filter.connect(env);
    env.connect(dest);
    src.start(startTime, Math.random() * 0.5, duration + 0.02);
  }

  _noiseSweep(busName, startTime, duration, filterType, startHz, endHz, qVal, peakGain) {
    const ctx = this._engine.ctx;
    const dest = this._engine.getBus(busName);
    const buf = this._engine.getNoiseBuffer('white');
    if (!ctx || !dest || !buf) return;

    const src = ctx.createBufferSource();
    src.buffer = buf;
    const filter = ctx.createBiquadFilter();
    filter.type = filterType;
    filter.frequency.setValueAtTime(Math.max(40, startHz), startTime);
    filter.frequency.exponentialRampToValueAtTime(Math.max(40, endHz), startTime + duration);
    filter.Q.value = qVal;

    const env = ctx.createGain();
    const attack = Math.min(0.02, duration * 0.25);
    env.gain.setValueAtTime(0.0001, startTime);
    env.gain.linearRampToValueAtTime(Math.max(0.0002, peakGain), startTime + attack);
    env.gain.exponentialRampToValueAtTime(0.0001, startTime + duration);

    src.connect(filter);
    filter.connect(env);
    env.connect(dest);
    src.start(startTime, Math.random() * 0.5, duration + 0.02);
  }

  _noiseReverseSwell(busName, startTime, duration, startHz, endHz, peakGain) {
    const ctx = this._engine.ctx;
    const dest = this._engine.getBus(busName);
    const buf = this._engine.getNoiseBuffer('white');
    if (!ctx || !dest || !buf) return;

    const src = ctx.createBufferSource();
    src.buffer = buf;
    const filter = ctx.createBiquadFilter();
    filter.type = 'bandpass';
    filter.frequency.setValueAtTime(startHz, startTime);
    filter.frequency.exponentialRampToValueAtTime(endHz, startTime + duration);
    filter.Q.value = 2.0;

    const env = ctx.createGain();
    env.gain.setValueAtTime(0.0008, startTime);
    env.gain.exponentialRampToValueAtTime(Math.max(0.001, peakGain), startTime + duration * 0.92);
    env.gain.exponentialRampToValueAtTime(0.0001, startTime + duration);

    src.connect(filter);
    filter.connect(env);
    env.connect(dest);
    src.start(startTime, Math.random() * 0.5, duration + 0.02);
  }

  // --------------------------------------------------------------------------
  // EventBus Subscriptions
  // --------------------------------------------------------------------------

  _bindBusEvents() {
    if (!this._bus) return;

    this._unsubs.push(
      // Locomotion & player
      this._bus.on(EVENTS.PLAYER_FOOTSTEP, (p) => {
        this.playFootstep(p?.worldId ?? this._activeWorld, Boolean(p?.sprinting));
      }),
      this._bus.on(EVENTS.PLAYER_SKID, (p) => {
        this.playSkid(p?.worldId ?? this._activeWorld);
      }),
      this._bus.on(EVENTS.PLAYER_JUMP, (p) => {
        this.playJump(Boolean(p?.isShortHop));
      }),
      this._bus.on(EVENTS.PLAYER_LAND, (p) => {
        this.playLand(p?.impactSpeed ?? 6);
      }),
      this._bus.on(EVENTS.PLAYER_DASH, () => {
        this.playDash();
      }),
      this._bus.on(EVENTS.COMBAT_PERFECT_DODGE, () => {
        this.playPerfectDodge();
      }),
      this._bus.on(EVENTS.PLAYER_DAMAGED, () => {
        this.playPlayerHurt();
      }),
      this._bus.on(EVENTS.PLAYER_DIED, () => {
        this.playPlayerDeath();
      }),
      this._bus.on(EVENTS.PLAYER_HEALED, () => {
        this.playLootPickup();
      }),

      // Combat & Spells
      this._bus.on(EVENTS.COMBAT_CHARGE_START, () => {
        this.playSpellCharge();
      }),
      this._bus.on(EVENTS.COMBAT_ATTACK_START, (p) => {
        this.playMeleeSwing(p?.comboIndex ?? 0);
      }),
      this._bus.on(EVENTS.COMBAT_SWING_ACTIVE, (p) => {
        this.playMeleeSwing(p?.comboIndex ?? 0);
      }),
      this._bus.on(EVENTS.COMBAT_SPELL_CAST, (p) => {
        this.playSpellCast(p?.spellId, Boolean(p?.isCharged));
      }),
      this._bus.on(EVENTS.COMBAT_COMBO_CHANGED, (p) => {
        this._comboCount = p?.count ?? 0;
      }),
      this._bus.on(EVENTS.COMBAT_HIT, (p) => {
        this.playHitImpact(p?.tier ?? 'small', Boolean(p?.isCrit), this._comboCount);
      }),

      // Dual-World Portal Shift
      this._bus.on(EVENTS.WORLD_TRANSITION_START, (p) => {
        this.playPortalShift(p?.toWorld ?? WORLD_IDS.SHADOW_MIRROR);
      }),
      this._bus.on(EVENTS.WORLD_WIPE_CHARGE_PEAK, (p) => {
        this.playPortalPeak(p?.toWorld ?? WORLD_IDS.SHADOW_MIRROR);
      }),
      this._bus.on(EVENTS.WORLD_SWAPPED, (p) => {
        if (p?.worldId) {
          this._activeWorld = p.worldId;
        }
      }),

      // Boss Shield & Combat
      this._bus.on(EVENTS.BOSS_SPAWNED, () => {
        this._lastShieldCrackStage = 0;
        this.playBossRoar();
      }),
      this._bus.on(EVENTS.BOSS_TELEGRAPH, () => {
        this.playBossTelegraph();
      }),
      this._bus.on(EVENTS.BOSS_ROAR, () => {
        this.playBossRoar();
      }),
      this._bus.on(EVENTS.BOSS_SLAM, () => {
        this.playBossSlam();
      }),
      this._bus.on(EVENTS.BOSS_PHASE_CHANGED, () => {
        this.playBossRoar();
      }),
      this._bus.on(EVENTS.BOSS_SHIELD_CRACK, (p) => {
        this._lastShieldCrackStage = Math.max(this._lastShieldCrackStage, p?.stage ?? 1);
        this.playBossShieldCrack(p?.stage ?? 1);
      }),
      this._bus.on(EVENTS.BOSS_SHIELD_CHANGED, (p) => {
        const c = p?.cracked01 ?? 0;
        if (c >= 0.66 && this._lastShieldCrackStage < 2) {
          this._lastShieldCrackStage = 2;
          this.playBossShieldCrack(2);
        } else if (c >= 0.33 && this._lastShieldCrackStage < 1) {
          this._lastShieldCrackStage = 1;
          this.playBossShieldCrack(1);
        }
      }),
      this._bus.on(EVENTS.BOSS_SHIELD_SHATTERED, () => {
        this.playBossShieldBreak();
      }),

      // Props, Vines, Chest & Loot
      this._bus.on(EVENTS.PROP_HIT, () => {
        this.playPropHit();
      }),
      this._bus.on(EVENTS.PROP_BROKEN, () => {
        this.playPropBreak();
      }),
      this._bus.on(EVENTS.LOOT_PICKED_UP, () => {
        this.playLootPickup();
      }),
      this._bus.on(EVENTS.CHEST_VINES_CRACK, () => {
        this.playVineCrack();
      }),
      this._bus.on(EVENTS.CHEST_VINES_SHATTER, () => {
        this.playVineShatter();
      }),
      this._bus.on(EVENTS.CHEST_OPEN_START, () => {
        this.playChestOpen();
      }),
      this._bus.on(EVENTS.CHEST_OPEN_COMPLETE, () => {
        this.playGodRayChime();
      }),
      this._bus.on(EVENTS.WORLD_RESTORATION_START, () => {
        this.playGodRayChime();
      }),

      // D20, Dialogue, Quest & Victory
      this._bus.on(EVENTS.D20_REQUEST, () => {
        this.playUiTap();
        const bounces = D20_CONFIG.bounceTimesSec || [0.36, 0.68, 0.9];
        for (let i = 0; i < bounces.length; i++) {
          const idx = i;
          this._scheduleCue(bounces[i], () => this.playD20Bounce(idx));
        }
      }),
      this._bus.on(EVENTS.D20_RESULT, (p) => {
        this.playD20Land(p?.roll ?? 20, p?.tierIndex ?? null);
      }),
      this._bus.on(EVENTS.DIALOGUE_OPEN, (p) => {
        const pitch = p?.speakerPitch ?? 380;
        this.playDialogueBlip(pitch);
        this._scheduleCue(0.085, () => this.playDialogueBlip(pitch * 1.06));
        this._scheduleCue(0.17, () => this.playDialogueBlip(pitch * 0.98));
      }),
      this._bus.on(EVENTS.PROXIMITY_CHANGED, (p) => {
        const nextId = p?.nearest?.id ?? null;
        if (nextId && nextId !== this._lastProximityId) {
          this.playEnterRange();
        }
        this._lastProximityId = nextId;
      }),
      this._bus.on(EVENTS.QUEST_UPDATED, () => {
        this.playQuestUpdate();
      }),
      this._bus.on(EVENTS.UI_VICTORY_OPEN, () => {
        this.playVictoryFanfare();
      }),
      this._bus.on(EVENTS.UI_DEFEAT_OPEN, () => {
        this.playDefeatStinger();
      }),
      this._bus.on(EVENTS.GAME_RESET, () => {
        this.reset();
      })
    );
  }
}

export function createCombatSFX(options) {
  return new CombatSFX(options);
}
