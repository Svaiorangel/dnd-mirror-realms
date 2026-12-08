/**
 * RuntimeBridge — Deterministic QA telemetry & test staging API (`window.__QA__` & `window.__GAME__`).
 * Drives ONLY real gameplay paths (never faking state) so automated Playwright suites
 * (`tests/verify-game.mjs`, `tests/perf-budget.mjs`) and visual judges can inspect live systems cleanly.
 */

import { EVENTS } from '../core/EventBus.js';
import { GAME_MODES, WORLD_IDS, WORLD_LAYOUT } from '../data/gameConfig.js';

function toPosArray(pos, fallback = [0, 0, 0]) {
  if (Array.isArray(pos) && pos.length >= 3) {
    return [
      Number((pos[0] || 0).toFixed(3)),
      Number((pos[1] || 0).toFixed(3)),
      Number((pos[2] || 0).toFixed(3)),
    ];
  }
  if (pos && typeof pos === 'object') {
    return [
      Number((pos.x || 0).toFixed(3)),
      Number((pos.y || 0).toFixed(3)),
      Number((pos.z || 0).toFixed(3)),
    ];
  }
  return fallback;
}

export class RuntimeBridge {
  /**
   * @param {object} deps
   */
  constructor(deps = {}) {
    this._deps = deps;
    this._attached = false;
    this._api = null;
  }

  /**
   * Update/merge subsystem references (e.g. after async asset load completes).
   * @param {object} partial
   */
  bind(partial = {}) {
    Object.assign(this._deps, partial);
    this._syncWindowGlobals();
  }

  /**
   * Attach `window.__QA__`, `window.__GAME__`, and canonical Three.js debug handles.
   */
  install() {
    if (typeof window === 'undefined') return null;

    const api = {
      getState: () => this.getState(),
      teleportPlayer: (x, z, yaw = null) => this.teleportPlayer(x, z, yaw),
      triggerPortal: (targetWorld = null) => this.triggerPortal(targetWorld),
      triggerAttackCombo: (hits = 3) => this.triggerAttackCombo(hits),
      triggerSpellCast: (opts = {}) => this.triggerSpellCast(opts),
      triggerDash: (dx = null, dz = null) => this.triggerDash(dx, dz),
      forceD20NextRoll: (value) => this.forceD20NextRoll(value),
      openD20ForTest: (reason = 'chest') => this.openD20ForTest(reason),
      spawnBossForTest: () => this.spawnBossForTest(),
      clearWaveForTest: () => this.clearWaveForTest(),
      shatterBossShieldForTest: () => this.shatterBossShieldForTest(),
      damageBossToPhase2: () => this.damageBossToPhase2(),
      defeatBossForTest: () => this.defeatBossForTest(),
      setSettings: (partial = {}) => this.setSettings(partial),
      resetPerfStats: () => this.resetPerfStats(),
      restart: () => this.restart(),
    };

    this._api = api;
    this._attached = true;
    window.__QA__ = api;
    this._syncWindowGlobals();
    return api;
  }

  _syncWindowGlobals() {
    if (typeof window === 'undefined') return;
    const d = this._deps;
    window.__GAME__ = {
      bus: d.bus || null,
      loop: d.loop || null,
      hitstop: d.hitstop || null,
      input: d.input || null,
      sceneManager: d.sceneManager || null,
      assetLoader: d.assetLoader || null,
      dualWorld: d.dualWorld || null,
      player: d.player || null,
      combat: d.combatSystem || null,
      enemies: d.enemyManager || null,
      boss: d.bossController || null,
      camera: d.cameraDirector || null,
      vfx: d.vfxManager || null,
      ui: d.uiManager || null,
      audio: d.audioEngine || null,
      music: d.adaptiveMusic || null,
    };
    if (d.sceneManager?.renderer) window.renderer = d.sceneManager.renderer;
    if (d.sceneManager?.scene) window.scene = d.sceneManager.scene;
    if (d.cameraDirector?.camera) window.camera = d.cameraDirector.camera;
    if (d.player?.animController?.mixer) window.mixer = d.player.animController.mixer;
    if (d.vfxManager && typeof d.vfxManager.getDebugSnapshot === 'function') {
      window.__VFX_DEBUG__ = () => d.vfxManager.getDebugSnapshot();
    }
  }

  getState() {
    const d = this._deps;
    const appState = typeof d.getAppState === 'function' ? d.getAppState() : {};
    const mode = appState.mode || GAME_MODES.LOADING;
    const activeWorld = d.dualWorld?.activeWorld || appState.activeWorld || WORLD_IDS.LIGHT_SANCTUARY;
    const questStepId = appState.questStepId || 'TALK_TO_SAGE';

    // 1. Player telemetry
    const pTel = d.player?.getTelemetry ? d.player.getTelemetry() : null;
    const cTel = d.combatSystem?.getTelemetry ? d.combatSystem.getTelemetry() : null;
    const playerState = {
      pos: pTel ? toPosArray(pTel.pos) : [0, 0, 0],
      yaw: pTel?.yaw ?? 0,
      aimYaw: pTel?.aimYaw ?? 0,
      hp: cTel?.hp ?? d.combatSystem?.hp ?? 120,
      maxHp: cTel?.maxHp ?? d.combatSystem?.maxHp ?? 120,
      mana: cTel?.mana ?? d.combatSystem?.mana ?? 60,
      maxMana: cTel?.maxMana ?? d.combatSystem?.maxMana ?? 60,
      gold: cTel?.gold ?? d.combatSystem?.gold ?? 0,
      shards: cTel?.shards ?? d.combatSystem?.shards ?? 0,
      combo: cTel?.combo ?? d.combatSystem?.combo ?? 0,
      d20Charge01: cTel?.d20Charge01 ?? d.combatSystem?.d20Charge01 ?? 0,
      animState: pTel?.animState ?? 'Idle',
      isDashing: Boolean(pTel?.isDashing || d.combatSystem?.fsm?.isInvulnerable?.()),
      hasSkeletalClips: Boolean(pTel?.hasSkeletalClips),
    };

    // 2. Active AnimationMixers across Hero, Sage NPC, Enemies, Boss
    const mixers = [];
    if (d.player?.getMixerTelemetry) {
      const hm = d.player.getMixerTelemetry();
      if (hm) {
        mixers.push({
          id: hm.id || 'hero_battlemage',
          time: Number((hm.time || 0).toFixed(4)),
          activeClip: hm.activeClip || null,
          weight: Number((hm.weight || 0).toFixed(3)),
          boneCount: hm.boneCount || 0,
          state: hm.state || playerState.animState,
          hasSkeletalClips: Boolean(hm.hasSkeletalClips),
        });
      }
    }
    if (d.dualWorld?.getMixersTelemetry) {
      const worldMixers = d.dualWorld.getMixersTelemetry() || [];
      for (let i = 0; i < worldMixers.length; i++) {
        const wm = worldMixers[i];
        if (!wm) continue;
        mixers.push({
          id: wm.id || 'sanctuary_sage',
          time: Number((wm.time || 0).toFixed(4)),
          activeClip: wm.activeClip || null,
          weight: Number((wm.weight || 0).toFixed(3)),
          boneCount: wm.boneCount || 0,
          state: wm.state || 'Idle',
          hasSkeletalClips: Boolean(wm.hasSkeletalClips),
        });
      }
    }
    if (d.enemyManager?.getMixersTelemetry) {
      const enemyMixers = d.enemyManager.getMixersTelemetry() || [];
      for (let i = 0; i < enemyMixers.length; i++) {
        const em = enemyMixers[i];
        if (!em) continue;
        mixers.push({
          id: em.id,
          time: Number((em.time || 0).toFixed(4)),
          activeClip: em.activeClip || null,
          weight: Number((em.weight || 0).toFixed(3)),
          boneCount: em.boneCount || 0,
          state: em.state || '',
          hasSkeletalClips: Boolean(em.hasSkeletalClips),
        });
      }
    }
    if (d.bossController?.active && d.bossController?.getMixerTelemetry) {
      const bm = d.bossController.getMixerTelemetry();
      if (bm) {
        mixers.push({
          id: bm.id || 'mirror_boss_knight',
          time: Number((bm.time || 0).toFixed(4)),
          activeClip: bm.activeClip || null,
          weight: Number((bm.weight || 0).toFixed(3)),
          boneCount: bm.boneCount || 0,
          state: bm.state || '',
          hasSkeletalClips: Boolean(bm.hasSkeletalClips),
        });
      }
    }

    // 3. Enemies (strictly array pos: [x, y, z] for Playwright compatibility!)
    const rawEnemies = d.enemyManager?.getEnemiesTelemetry ? d.enemyManager.getEnemiesTelemetry() : [];
    const enemies = new Array(rawEnemies.length);
    for (let i = 0; i < rawEnemies.length; i++) {
      const e = rawEnemies[i];
      enemies[i] = {
        id: e.id,
        archetype: e.archetype,
        state: e.state,
        hp: e.hp,
        maxHp: e.maxHp,
        staggered: Boolean(e.staggered),
        pos: toPosArray(e.pos),
      };
    }

    // 4. Boss telemetry (null when inactive in Light Sanctuary)
    let boss = null;
    if (d.bossController && (d.bossController.active || (activeWorld === WORLD_IDS.SHADOW_MIRROR && d.bossController.defeated))) {
      const b = d.bossController.getTelemetry();
      boss = {
        id: b.id,
        phase: b.phase,
        state: b.state,
        hp: b.hp,
        maxHp: b.maxHp,
        shieldHp: b.shieldHp,
        maxShieldHp: b.maxShieldHp,
        cracked01: Number((b.cracked01 || 0).toFixed(3)),
        activeTelegraph: b.activeTelegraph || null,
        defeated: Boolean(b.defeated),
        pos: toPosArray(b.pos, [0, 0, -2.5]),
      };
    }

    // 5. Rear-Rim Relic Chest state
    const rawChest = d.dualWorld?.getChestState ? d.dualWorld.getChestState() : null;
    const chestPos = WORLD_LAYOUT.mirror.relicChest;
    const chest = {
      state: rawChest?.state ?? 'VINE_LOCKED',
      vinesIntact: rawChest ? Boolean(rawChest.vinesIntact) : true,
      eggVisible: rawChest ? Boolean(rawChest.eggVisible) : false,
      pos: toPosArray(rawChest?.pos, [chestPos.x, 0, chestPos.z]),
    };

    // 6. Camera telemetry
    const camTel = d.cameraDirector?.getTelemetry ? d.cameraDirector.getTelemetry() : null;
    const camera = {
      mode: camTel?.mode ?? 'EXPLORE',
      fov: Number((camTel?.fov ?? 41).toFixed(2)),
      trauma: Number((camTel?.trauma ?? 0).toFixed(3)),
      dutchRollDeg: Number((camTel?.dutchRollDeg ?? 0).toFixed(2)),
      pos: toPosArray(camTel?.pos),
    };

    // 7. Hitstop telemetry
    const hsSnap = d.hitstop?.getSnapshot ? d.hitstop.getSnapshot() : null;
    const hitstop = {
      timeScale: Number((hsSnap?.timeScale ?? 1.0).toFixed(4)),
      isActive: Boolean(hsSnap?.isActive),
      remainingRealSec: Number((hsSnap?.remainingRealSec ?? 0).toFixed(4)),
      totalTriggers: hsSnap?.totalTriggers ?? 0,
    };

    // 8. Audio telemetry
    const rawAudio = d.audioEngine?.getTelemetry ? d.audioEngine.getTelemetry() : null;
    const audio = {
      unlocked: Boolean(rawAudio?.unlocked),
      muted: Boolean(rawAudio?.muted),
      activeStem: rawAudio?.activeStem || activeWorld,
      musicDuckDb: Number((rawAudio?.musicDuckDb ?? 0).toFixed(2)),
    };

    // 9. Renderer memory & draw stats
    const info = d.sceneManager?.renderer?.info;
    const render = {
      drawCalls: info?.render?.calls ?? 0,
      triangles: info?.render?.triangles ?? 0,
      geometries: info?.memory?.geometries ?? 0,
      textures: info?.memory?.textures ?? 0,
      programs: info?.programs ? info.programs.length : 0,
    };

    // 10. Fixed-loop perf ring buffer metrics
    const perfRaw = d.loop?.getPerfStats ? d.loop.getPerfStats() : null;
    const perf = {
      avgFrameMs: perfRaw?.avgFrameMs ?? 0,
      p95FrameMs: perfRaw?.p95FrameMs ?? 0,
      p99FrameMs: perfRaw?.p99FrameMs ?? 0,
      avgSimMs: perfRaw?.avgSimMs ?? 0,
      p95SimMs: perfRaw?.p95SimMs ?? 0,
      fps: perfRaw?.fps ?? 0,
      sampleCount: perfRaw?.sampleCount ?? 0,
    };

    return {
      mode,
      activeWorld,
      questStepId,
      player: playerState,
      mixers,
      enemies,
      boss,
      chest,
      camera,
      hitstop,
      mirrorBorderActive: Boolean(d.uiManager?.mirrorBorderActive),
      audio,
      render,
      perf,
    };
  }

  teleportPlayer(x, z, yaw = null) {
    const d = this._deps;
    if (!d.player) return false;
    d.player.teleport(Number(x) || 0, Number(z) || 0, yaw);
    if (d.dualWorld) {
      d.dualWorld.setPlayerPosition(d.player.x, d.player.y, d.player.z);
      if (typeof d.dualWorld._updateProximityAndHighlights === 'function') {
        d.dualWorld._updateProximityAndHighlights(0.25);
      }
    }
    if (d.lightingDirector?.updateShadowFocus) {
      d.lightingDirector.updateShadowFocus(d.player.x, d.player.z);
    }
    return true;
  }

  triggerPortal(targetWorld = null) {
    const d = this._deps;
    if (!d.dualWorld) return false;
    // Force=true bypasses boss arena lock & orb cooldown for deterministic QA portal round-trips
    return d.dualWorld.triggerPortal(targetWorld, 'mirror_orb', true);
  }

  triggerAttackCombo(hits = 3) {
    const d = this._deps;
    if (!d.combatSystem) return false;
    return d.combatSystem.triggerAttackCombo(hits);
  }

  triggerSpellCast(opts = {}) {
    const d = this._deps;
    if (!d.combatSystem) return false;
    return d.combatSystem.triggerSpellCast(opts);
  }

  triggerDash(dx = null, dz = null) {
    const d = this._deps;
    if (d.combatSystem && typeof d.combatSystem.triggerDodge === 'function') {
      const ok = d.combatSystem.triggerDodge(dx, dz);
      if (ok) return true;
    }
    if (d.player && typeof d.player.triggerDash === 'function') {
      return d.player.triggerDash(dx, dz, { ignoreCooldown: true });
    }
    return false;
  }

  forceD20NextRoll(value) {
    const d = this._deps;
    if (d.d20Modal && typeof d.d20Modal.forceNextRoll === 'function') {
      d.d20Modal.forceNextRoll(value);
      return true;
    }
    return false;
  }

  openD20ForTest(reason = 'chest') {
    const d = this._deps;
    const normalizedReason = reason === 'chest_unlock' || !reason ? 'chest' : reason;
    if (d.bus) {
      d.bus.emit(EVENTS.D20_REQUEST, {
        reason: normalizedReason,
        chestPos: WORLD_LAYOUT.mirror.relicChest,
      });
      return true;
    }
    if (d.d20Modal) {
      d.d20Modal.open({ reason: normalizedReason });
      return true;
    }
    return false;
  }

  spawnBossForTest() {
    const d = this._deps;
    if (!d.bossController) return false;
    if (!d.bossController.active) {
      d.bossController.activate({ playIntro: false });
    }
    if (typeof d.registerBossVfxRig === 'function') {
      d.registerBossVfxRig();
    }
    return true;
  }

  clearWaveForTest() {
    const d = this._deps;
    if (!d.enemyManager) return false;
    d.enemyManager.clearAllEnemies(false);
    return true;
  }

  shatterBossShieldForTest() {
    const d = this._deps;
    if (!d.bossController) return null;
    if (!d.bossController.active) {
      this.spawnBossForTest();
    }
    return d.bossController.shatterShield();
  }

  damageBossToPhase2() {
    const d = this._deps;
    if (!d.bossController) return null;
    if (!d.bossController.active) {
      this.spawnBossForTest();
    }
    return d.bossController.forcePhase2();
  }

  defeatBossForTest() {
    const d = this._deps;
    if (!d.bossController) return null;
    if (!d.bossController.active) {
      this.spawnBossForTest();
    }
    return d.bossController.defeatForTest();
  }

  setSettings(partial = {}) {
    const d = this._deps;
    if (d.uiManager && typeof d.uiManager.applySettings === 'function') {
      d.uiManager.applySettings(partial, true);
      return true;
    }
    if (d.bus) {
      d.bus.emit(EVENTS.SETTINGS_CHANGED, partial);
      return true;
    }
    return false;
  }

  resetPerfStats() {
    const d = this._deps;
    if (d.loop && typeof d.loop.resetPerfStats === 'function') {
      d.loop.resetPerfStats();
      return true;
    }
    return false;
  }

  restart() {
    const d = this._deps;
    if (typeof d.restartGame === 'function') {
      d.restartGame();
      return true;
    }
    if (d.bus) {
      d.bus.emit(EVENTS.GAME_RESET, {});
      return true;
    }
    return false;
  }

  dispose() {
    if (this._attached && typeof window !== 'undefined') {
      if (window.__QA__ === this._api) {
        delete window.__QA__;
      }
      this._attached = false;
    }
  }
}

export default RuntimeBridge;
