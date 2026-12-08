/**
 * DualWorldManager — Master coordinator for Light Sanctuary ("Işık Meydanı") &
 * Shadowfell Mirror Arena ("Gölge Aynası Zindanı").
 *
 * Owns:
 *  - `lightRoot` & `mirrorRoot` & `sharedRoot` THREE.Groups (zero-hitch swap + shader prewarm)
 *  - `CollisionSystem` (bitmask-layered XZ + circular/octagonal arena solver)
 *  - `SanctuaryBuilder` & `MirrorDungeonBuilder`
 *  - `InteractiveProps` (vine-bound Relic Chest + Dragon Egg + destructible crates + parabolic loot)
 *  - `PortalController` (5-beat 1.25s Acornia Mirror-World Shift FSM)
 *  - Zero-GC Proximity Interactable Scanner driving golden selection rim (`uHighlight`)
 *    and emitting `EVENTS.PROXIMITY_CHANGED`
 *  - Rigged Sanctuary Sage NPC mixer telemetry + clean `reset()` & `dispose()`
 */

import * as THREE from 'three';
import { EVENTS } from '../core/EventBus.js';
import { UI_TEXT_TR, WORLD_IDS, WORLD_LAYOUT } from '../data/gameConfig.js';
import { CollisionSystem } from './CollisionSystem.js';
import { CHEST_STATES, InteractiveProps } from './InteractiveProps.js';
import { MirrorDungeonBuilder } from './MirrorDungeonBuilder.js';
import { MIRROR_WAVE_UNIFORMS, PortalController } from './PortalController.js';
import { SanctuaryBuilder, setMaterialsHighlight } from './SanctuaryBuilder.js';

export class DualWorldManager {
  /**
   * @param {object} [options]
   * @param {THREE.Scene} [options.scene]
   * @param {import('../core/EventBus.js').EventBus} [options.bus]
   * @param {object} [options.config]
   * @param {object} [options.assetLoader]
   * @param {object} [options.materialEnhancer]
   * @param {object} [options.portalShader]
   * @param {CollisionSystem} [options.collisionSystem]
   * @param {boolean} [options.enableLocalWaveVfx]
   */
  constructor(options = {}) {
    this._scene = options.scene || null;
    this._bus = options.bus || null;
    this._config = options.config || null;
    this._layout = options.config?.WORLD_LAYOUT || WORLD_LAYOUT;
    this._assetLoader = options.assetLoader || null;
    this._materialEnhancer = options.materialEnhancer || null;
    this._portalShader = options.portalShader || null;

    this.worldRoot = new THREE.Group();
    this.worldRoot.name = 'dual_world_root';

    this.sharedRoot = new THREE.Group();
    this.sharedRoot.name = 'dual_world_shared_root';
    this.worldRoot.add(this.sharedRoot);

    this.collisionSystem = options.collisionSystem || new CollisionSystem({ config: this._config });

    this.sanctuary = new SanctuaryBuilder({
      bus: this._bus,
      config: this._config,
      assetLoader: this._assetLoader,
      collisionSystem: this.collisionSystem,
      materialEnhancer: this._materialEnhancer,
      portalShader: this._portalShader,
    });
    this.lightRoot = this.sanctuary.root;
    this.worldRoot.add(this.lightRoot);

    this.mirrorDungeon = new MirrorDungeonBuilder({
      bus: this._bus,
      config: this._config,
      assetLoader: this._assetLoader,
      collisionSystem: this.collisionSystem,
      materialEnhancer: this._materialEnhancer,
      portalShader: this._portalShader,
    });
    this.mirrorRoot = this.mirrorDungeon.root;
    this.worldRoot.add(this.mirrorRoot);

    this.interactiveProps = new InteractiveProps({
      bus: this._bus,
      config: this._config,
      assetLoader: this._assetLoader,
      collisionSystem: this.collisionSystem,
      materialEnhancer: this._materialEnhancer,
      lightRoot: this.lightRoot,
      mirrorRoot: this.mirrorRoot,
      sharedRoot: this.sharedRoot,
    });

    this._playerPos = {
      x: this._layout.playerSpawn.x,
      y: this._layout.playerSpawn.y || 0,
      z: this._layout.playerSpawn.z,
    };

    this.portalController = new PortalController({
      bus: this._bus,
      config: this._config,
      collisionSystem: this.collisionSystem,
      vfxParent: this.sharedRoot,
      portalShader: this._portalShader,
      materialEnhancer: this._materialEnhancer,
      enableLocalWaveVfx: options.enableLocalWaveVfx,
      getPlayerPosition: () => this._playerPos,
      onWorldSwap: (worldId) => this._applyWorldVisibility(worldId),
      onTransitionComplete: (fromWorld, toWorld) => this._onTransitionComplete(fromWorld, toWorld),
    });

    this._activeWorld = WORLD_IDS.LIGHT_SANCTUARY;
    this._built = false;
    this._relicClaimed = false;
    this._restorationTriggered = false;
    this._bossArenaLocked = false;
    this._inputDevice = 'keyboard';

    // Proximity scanner state (zero GC)
    this._nearestInteractable = null;
    this._lastEmittedId = null;
    this._lastEmittedLabel = '';
    this._lastEmittedLocked = false;
    this._lastEmittedKeyHint = '';
    this._proximityPayload = { nearest: null };
    this._nearestSnapshot = {
      id: '',
      type: '',
      labelTr: '',
      keyHint: 'E',
      x: 0,
      y: 0,
      z: 0,
      locked: false,
    };

    if (this._scene) {
      this._scene.add(this.worldRoot);
    }

    this._unsubs = [];
    this._bindEvents();
  }

  get activeWorld() {
    return this._activeWorld;
  }

  get isBuilt() {
    return this._built;
  }

  get isTransitioning() {
    return this.portalController.isTransitioning;
  }

  /**
   * Attach `worldRoot` to a Three.js Scene if not provided at construction time.
   * @param {THREE.Scene} scene
   */
  attachToScene(scene) {
    if (!scene) return;
    this._scene = scene;
    if (this.worldRoot.parent !== scene) {
      scene.add(this.worldRoot);
    }
  }

  /**
   * Build both dimensions (Light Sanctuary & Shadowfell Mirror Arena) and interactive props.
   * Safe to call once after `AssetLoader` completes (idempotent).
   * @returns {DualWorldManager}
   */
  build() {
    if (this._built) return this;

    this.sanctuary.build();
    this.mirrorDungeon.build();
    this.interactiveProps.build({
      chestPedestalAnchor: this.mirrorDungeon.chestPedestalAnchor,
      mirrorCrystals: this.mirrorDungeon.crystals,
    });

    // Register Relic Chest interactable inside Mirror Dungeon interactables list
    if (this.interactiveProps.chestInteractable) {
      this.mirrorDungeon.interactables.push(this.interactiveProps.chestInteractable);
    }

    this._built = true;
    this.setActiveWorld(WORLD_IDS.LIGHT_SANCTUARY, { immediate: true });
    return this;
  }

  /**
   * Temporarily reveal both worlds & wave shaders so `renderer.compile(scene, camera)`
   * pre-compiles all dual-world GPU programs during the loading screen (0ms runtime hitch!).
   */
  prepareForShaderPrewarm() {
    this.lightRoot.visible = true;
    this.mirrorRoot.visible = true;
    MIRROR_WAVE_UNIFORMS.uMirrorWaveActive.value = 1.0;
    this.portalController.setPrewarmVisible(true);
  }

  /**
   * Restore exact active world visibility after `renderer.compile(scene, camera)`.
   */
  finishShaderPrewarm() {
    MIRROR_WAVE_UNIFORMS.uMirrorWaveActive.value = 0.0;
    this.portalController.setPrewarmVisible(false);
    this._applyWorldVisibility(this._activeWorld);
  }

  /**
   * Switch active world immediately (startup/reset) or via the 5-beat Mirror-World Shift.
   * @param {string} worldId
   * @param {{immediate?: boolean, trigger?: 'portal_arch'|'mirror_orb'|'respawn', force?: boolean}} [opts]
   */
  setActiveWorld(worldId, opts = {}) {
    const target = worldId === WORLD_IDS.SHADOW_MIRROR ? WORLD_IDS.SHADOW_MIRROR : WORLD_IDS.LIGHT_SANCTUARY;
    if (opts.immediate !== false) {
      this.portalController.setWorldImmediate(target);
      this._applyWorldVisibility(target);
      return true;
    }
    return this.portalController.requestTransition({
      toWorld: target,
      trigger: opts.trigger || 'mirror_orb',
      force: Boolean(opts.force),
    });
  }

  /**
   * Trigger a 5-beat Mirror-World Shift (ideal for RuntimeBridge `triggerPortal(targetWorld)`).
   * @param {string} [targetWorld]
   * @param {'portal_arch'|'mirror_orb'|'respawn'} [trigger='mirror_orb']
   * @param {boolean} [force=false]
   */
  triggerPortal(targetWorld, trigger = 'mirror_orb', force = false) {
    return this.portalController.requestTransition({
      toWorld: targetWorld,
      trigger,
      force,
    });
  }

  setPlayerPosition(x, y, z) {
    this._playerPos.x = x;
    this._playerPos.y = y || 0;
    this._playerPos.z = z;
    this.portalController.setPlayerPosition(x, y || 0, z);
    this.interactiveProps.setPlayerPosition(x, y || 0, z);
  }

  /**
   * Return the nearest active interactable in range (or null).
   */
  getNearestInteractable() {
    return this._nearestInteractable;
  }

  /**
   * Expose rigged Sanctuary Sage NPC mixer telemetry for RuntimeBridge.
   */
  getNpcMixerTelemetry() {
    return this.sanctuary.getNpcMixerTelemetry();
  }

  /**
   * Expose all world-owned mixers in RuntimeBridge array format.
   */
  getMixersTelemetry() {
    const sage = this.sanctuary.getNpcMixerTelemetry();
    return sage ? [sage] : [];
  }

  /**
   * Expose Rear-Rim Relic Chest state (`{ state, vinesIntact, eggVisible, unlocked, opened, pos }`).
   */
  getChestState() {
    return this.interactiveProps.getChestState();
  }

  /**
   * Return foreground tall occluders for OcclusionFader in the requested (or active) dimension.
   * @param {string} [worldId=this._activeWorld]
   */
  getOccluders(worldId = this._activeWorld) {
    return worldId === WORLD_IDS.SHADOW_MIRROR
      ? this.mirrorDungeon.occluders
      : this.sanctuary.occluders;
  }

  /**
   * Return active destructible props in the requested (or active) dimension.
   * @param {string} [worldId=this._activeWorld]
   */
  getDestructibles(worldId = this._activeWorld) {
    const out = [];
    const list = this.interactiveProps.destructibles;
    for (let i = 0; i < list.length; i++) {
      if (list[i].worldId === worldId && !list[i].broken) {
        out.push(list[i]);
      }
    }
    return out;
  }

  hitProp(id, damage = 20, dirX = 0, dirZ = 1) {
    return this.interactiveProps.hitProp(id, damage, dirX, dirZ);
  }

  damageDestructiblesInRadius(x, z, radius, damage = 20, dirX = 0, dirZ = 1) {
    return this.interactiveProps.damageDestructiblesInRadius(
      x,
      z,
      radius,
      damage,
      dirX,
      dirZ,
      this._activeWorld
    );
  }

  damageDestructiblesInArc(x, z, yaw, range, arcRad, damage = 20) {
    return this.interactiveProps.damageDestructiblesInArc(
      x,
      z,
      yaw,
      range,
      arcRad,
      damage,
      this._activeWorld
    );
  }

  getSpawnPoints() {
    return {
      playerSpawn: this._layout.playerSpawn,
      bossSpawn: this._layout.mirror.bossSpawn,
      minionSpawns: this._layout.mirror.minionSpawns,
      relicChest: this._layout.mirror.relicChest,
      mirrorArch: this._layout.mirrorArch,
      sageNpc: this._layout.light.sageNpc,
      tavernStall: this._layout.light.tavernStall,
    };
  }

  triggerRestorationSweep() {
    this._restorationTriggered = true;
    this.sanctuary.triggerRestorationSweep();
  }

  /**
   * Fixed 60 Hz simulation step (loot parabolic arcs, splinters).
   * @param {number} fixedDt
   */
  fixedUpdate(fixedDt) {
    if (!this._built) return;
    this.interactiveProps.fixedUpdate(fixedDt);
  }

  /**
   * Per-frame presentation & proximity update (zero GC).
   * @param {number} realDt
   * @param {number} [scaledDt=realDt]
   * @param {number} [_alpha=1]
   */
  update(realDt, scaledDt = realDt, _alpha = 1) {
    if (!this._built) return;

    const rDt = Math.min(Math.max(realDt || 0, 0), 0.05);
    const sDt = Math.min(Math.max(scaledDt ?? rDt, 0), 0.05);

    this.portalController.update(rDt);

    const swirlSpeed = this.portalController.archSwirlSpeed;
    this.sanctuary.update(rDt, sDt, this._playerPos, swirlSpeed);
    this.mirrorDungeon.update(rDt, sDt, this._playerPos, swirlSpeed);
    this.interactiveProps.update(rDt, sDt);

    this._updateProximityAndHighlights(rDt);
  }

  /**
   * Full replay reset returning both worlds, chest vines, crates, sage NPC, and colliders to initial state.
   */
  reset() {
    this._relicClaimed = false;
    this._restorationTriggered = false;
    this._bossArenaLocked = false;
    this._playerPos.x = this._layout.playerSpawn.x;
    this._playerPos.y = this._layout.playerSpawn.y || 0;
    this._playerPos.z = this._layout.playerSpawn.z;

    this.collisionSystem.reset();
    this.sanctuary.reset();
    this.mirrorDungeon.reset();
    this.interactiveProps.reset();
    this.portalController.reset();

    this._applyWorldVisibility(WORLD_IDS.LIGHT_SANCTUARY);
    this._clearProximitySelection();
  }

  /**
   * Clean disposal of all GPU resources, mixers, and EventBus listeners.
   */
  dispose() {
    for (let i = 0; i < this._unsubs.length; i++) {
      this._unsubs[i]();
    }
    this._unsubs.length = 0;

    this.portalController.dispose();
    this.interactiveProps.dispose();
    this.sanctuary.dispose();
    this.mirrorDungeon.dispose();
    this.collisionSystem.dispose();

    if (this.worldRoot.parent) {
      this.worldRoot.parent.remove(this.worldRoot);
    }
    this._built = false;
  }

  // --------------------------------------------------------------------------
  // Internal Coordination & Proximity Scanner
  // --------------------------------------------------------------------------

  _applyWorldVisibility(worldId) {
    const isMirror = worldId === WORLD_IDS.SHADOW_MIRROR;
    this._activeWorld = isMirror ? WORLD_IDS.SHADOW_MIRROR : WORLD_IDS.LIGHT_SANCTUARY;

    this.lightRoot.visible = !isMirror;
    this.mirrorRoot.visible = isMirror;

    this.collisionSystem.setActiveWorld(this._activeWorld);
    this.interactiveProps.setActiveWorld(this._activeWorld);

    // Zero highlights on the departing world's interactables
    const departing = isMirror ? this.sanctuary.interactables : this.mirrorDungeon.interactables;
    for (let i = 0; i < departing.length; i++) {
      departing[i].highlight = 0;
      setMaterialsHighlight(departing[i].materials, 0);
    }
    this._clearProximitySelection();
  }

  _onTransitionComplete(fromWorld, toWorld) {
    // Acornia Restoration Climax: returning to Light Sanctuary after claiming the Dragon Egg Relic!
    if (
      fromWorld === WORLD_IDS.SHADOW_MIRROR &&
      toWorld === WORLD_IDS.LIGHT_SANCTUARY &&
      this._relicClaimed &&
      !this._restorationTriggered
    ) {
      this.triggerRestorationSweep();
    }
  }

  _updateProximityAndHighlights(dt) {
    const list =
      this._activeWorld === WORLD_IDS.SHADOW_MIRROR
        ? this.mirrorDungeon.interactables
        : this.sanctuary.interactables;

    const px = this._playerPos.x;
    const pz = this._playerPos.z;
    const transitioning = this.portalController.isTransitioning;

    let bestItem = null;
    let bestDistSq = Infinity;
    let bestLocked = false;
    let bestLabel = '';

    if (!transitioning) {
      for (let i = 0; i < list.length; i++) {
        const item = list[i];

        // Skip chest once already opening or opened
        if (item.type === 'relic_chest') {
          const st = this.interactiveProps.chestState;
          if (st === CHEST_STATES.OPENING || st === CHEST_STATES.OPEN || st === CHEST_STATES.VINE_BREAK) {
            continue;
          }
        }

        const dx = px - item.x;
        const dz = pz - item.z;
        const distSq = dx * dx + dz * dz;
        const r = item.interactRadius || 3.0;
        if (distSq <= r * r && distSq < bestDistSq) {
          bestDistSq = distSq;
          bestItem = item;
        }
      }
    }

    if (bestItem) {
      if (bestItem.type === 'relic_chest') {
        const locked = this.interactiveProps.chestState === CHEST_STATES.VINE_LOCKED;
        bestLocked = locked;
        bestLabel = locked ? UI_TEXT_TR.prompts.lockedChest : UI_TEXT_TR.prompts.openChest;
      } else if (bestItem.type === 'portal_arch' && this._activeWorld === WORLD_IDS.SHADOW_MIRROR) {
        bestLocked = this._bossArenaLocked;
        bestLabel = this._bossArenaLocked
          ? UI_TEXT_TR.combat.bossLockedToast
          : UI_TEXT_TR.prompts.returnLight;
      } else {
        bestLocked = false;
        bestLabel = bestItem.labelTr;
      }
    }

    // Smoothly animate crisp golden selection rim (uHighlight) on every interactable in active world
    const smoothFactor = 1.0 - Math.exp(-12.0 * dt);
    for (let i = 0; i < list.length; i++) {
      const item = list[i];
      const target = item === bestItem && !bestLocked ? 1.0 : 0.0;
      const next = item.highlight + (target - item.highlight) * smoothFactor;
      if (Math.abs(next - item.highlight) > 0.001 || (target === 0 && item.highlight !== 0)) {
        item.highlight = next < 0.004 && target === 0 ? 0.0 : next;
        setMaterialsHighlight(item.materials, item.highlight);
      }
    }

    // Emit EVENTS.PROXIMITY_CHANGED strictly on state transitions (zero DOM/event spam!)
    const keyHint = this._inputDevice === 'touch' ? '✨' : (bestItem?.keyHint || 'E');
    const nextId = bestItem ? bestItem.id : null;

    if (
      nextId !== this._lastEmittedId ||
      bestLabel !== this._lastEmittedLabel ||
      bestLocked !== this._lastEmittedLocked ||
      keyHint !== this._lastEmittedKeyHint
    ) {
      this._lastEmittedId = nextId;
      this._lastEmittedLabel = bestLabel;
      this._lastEmittedLocked = bestLocked;
      this._lastEmittedKeyHint = keyHint;

      if (bestItem) {
        this._nearestSnapshot.id = bestItem.id;
        this._nearestSnapshot.type = bestItem.type;
        this._nearestSnapshot.labelTr = bestLabel;
        this._nearestSnapshot.keyHint = keyHint;
        this._nearestSnapshot.x = bestItem.x;
        this._nearestSnapshot.y = bestItem.y;
        this._nearestSnapshot.z = bestItem.z;
        this._nearestSnapshot.locked = bestLocked;
        this._nearestInteractable = this._nearestSnapshot;
        this._proximityPayload.nearest = this._nearestSnapshot;
      } else {
        this._nearestInteractable = null;
        this._proximityPayload.nearest = null;
      }

      if (this._bus) {
        this._bus.emit(EVENTS.PROXIMITY_CHANGED, this._proximityPayload);
      }
    }
  }

  _clearProximitySelection() {
    if (this._lastEmittedId !== null) {
      this._lastEmittedId = null;
      this._lastEmittedLabel = '';
      this._lastEmittedLocked = false;
      this._nearestInteractable = null;
      this._proximityPayload.nearest = null;
      if (this._bus) {
        this._bus.emit(EVENTS.PROXIMITY_CHANGED, this._proximityPayload);
      }
    }
  }

  _bindEvents() {
    if (!this._bus) return;
    this._unsubs.push(
      this._bus.on(EVENTS.PLAYER_MOVED, (payload) => {
        if (!payload) return;
        this._playerPos.x = payload.x;
        this._playerPos.y = payload.y || 0;
        this._playerPos.z = payload.z;
      }),
      this._bus.on(EVENTS.INPUT_DEVICE_CHANGED, (payload) => {
        if (payload?.device) {
          this._inputDevice = payload.device;
        }
      }),
      this._bus.on(EVENTS.BOSS_SPAWNED, () => {
        this._bossArenaLocked = true;
        this.collisionSystem.setCombatArenaLock(true);
      }),
      this._bus.on(EVENTS.BOSS_DEFEATED, () => {
        this._bossArenaLocked = false;
        this.collisionSystem.setCombatArenaLock(false);
      }),
      this._bus.on(EVENTS.CHEST_OPEN_COMPLETE, () => {
        this._relicClaimed = true;
      }),
      this._bus.on(EVENTS.GAME_RESET, () => {
        this.reset();
      })
    );
  }
}

export default DualWorldManager;
