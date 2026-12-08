/**
 * D&D: Ayna Diyarları — Gölge Kulesi
 * Thin composition root wiring all decoupled ES-module subsystems cleanly via EventBus & DI.
 */

import './styles/main.css';

import { EventBus, EVENTS } from './core/EventBus.js';
import { GameLoop } from './core/GameLoop.js';
import { HitstopManager } from './core/HitstopManager.js';
import { InputManager, INTENTS } from './core/InputManager.js';
import GAME_CONFIG, {
  ASSETS,
  ASSET_KEYS,
  AUDIO_CONFIG,
  CAMERA_CONFIG,
  D20_CONFIG,
  DIALOGUES,
  GAME_MODES,
  QUESTS,
  UI_TEXT_TR,
  WORLD_IDS,
  WORLD_LAYOUT,
} from './data/gameConfig.js';
import { RuntimeBridge } from './debug/RuntimeBridge.js';

import { SceneManager } from './scene/SceneManager.js';
import { AssetLoader } from './scene/AssetLoader.js';
import { PlayerController } from './player/PlayerController.js';
import { CombatSystem } from './combat/CombatSystem.js';
import { EnemyManager } from './ai/EnemyManager.js';
import { BossController } from './ai/BossController.js';
import { DualWorldManager } from './world/DualWorldManager.js';
import { MaterialEnhancer } from './vfx/MaterialEnhancer.js';
import { LightingDirector } from './vfx/LightingDirector.js';
import { PortalShader } from './vfx/PortalShader.js';
import { TelegraphSystem } from './vfx/TelegraphSystem.js';
import { VFXManager } from './vfx/VFXManager.js';
import { CameraDirector } from './camera/CameraDirector.js';
import { OcclusionFader } from './camera/OcclusionFader.js';
import { UIManager } from './ui/UIManager.js';
import { LoadingScreen } from './ui/LoadingScreen.js';
import { CombatHud } from './ui/CombatHud.js';
import { TouchControls } from './ui/TouchControls.js';
import { DiegeticOverlay } from './ui/DiegeticOverlay.js';
import { D20Modal } from './ui/D20Modal.js';
import { DialogueOverlay } from './ui/DialogueOverlay.js';
import { VictoryOverlay } from './ui/VictoryOverlay.js';
import { AudioEngine } from './audio/AudioEngine.js';
import { AdaptiveMusic } from './audio/AdaptiveMusic.js';
import { CombatSFX } from './audio/CombatSFX.js';

async function bootstrap() {
  const container = document.getElementById('app') || document.body;

  // 1. Frozen Core Kernel
  const bus = new EventBus();
  const hitstop = new HitstopManager({ bus });
  const input = new InputManager({ bus });

  // 2. Application State
  const appState = {
    mode: GAME_MODES.LOADING,
    activeWorld: WORLD_IDS.LIGHT_SANCTUARY,
    questStepId: QUESTS.TALK_TO_SAGE.stepId,
    talkedToSage: false,
    bossDefeated: false,
    relicClaimed: false,
    lastD20Roll: 0,
  };

  const setMode = (nextMode) => {
    if (!nextMode || appState.mode === nextMode) return;
    const prev = appState.mode;
    appState.mode = nextMode;
    bus.emit(EVENTS.GAME_MODE_CHANGED, { prev, next: nextMode });
  };

  const setQuest = (quest) => {
    if (!quest) return;
    appState.questStepId = quest.stepId;
    bus.emit(EVENTS.QUEST_UPDATED, quest);
  };

  // 3. Renderer & Scene
  const sceneManager = new SceneManager({ container, bus, config: GAME_CONFIG });
  sceneManager.canvas.id = 'game-canvas';
  input.attach(sceneManager.canvas);

  // 4. Audio Engine (lazy unlock on first user gesture)
  const audioEngine = new AudioEngine({ bus, config: AUDIO_CONFIG });
  const adaptiveMusic = new AdaptiveMusic({ audioEngine, bus, config: AUDIO_CONFIG });
  const combatSfx = new CombatSFX({ audioEngine, bus, config: AUDIO_CONFIG });

  // 5. UI Shell (LoadingScreen visible immediately while 16 Meshy GLBs stream)
  const uiManager = new UIManager({ bus, inputManager: input, container, config: GAME_CONFIG });
  const loadingScreen = new LoadingScreen({ bus, uiManager });
  loadingScreen.show();

  const combatHud = new CombatHud({ bus, uiManager, inputManager: input });
  const touchControls = new TouchControls({ bus, uiManager, inputManager: input });
  const dialogueOverlay = new DialogueOverlay({
    bus,
    uiManager,
    onTypeBlip: (pitch) => combatSfx.playDialogueBlip?.({ pitch }),
  });
  const d20Modal = new D20Modal({ bus, uiManager });
  const victoryOverlay = new VictoryOverlay({ bus, uiManager, onReplay: () => restartGame() });

  // 6. Camera Director & Foreground Occlusion Fader
  const occlusionFader = new OcclusionFader({
    config: CAMERA_CONFIG.occlusion,
    activeWorld: WORLD_IDS.LIGHT_SANCTUARY,
  });
  const cameraDirector = new CameraDirector({
    bus,
    config: CAMERA_CONFIG,
    occlusionFader,
    viewportWidth: sceneManager.width,
    viewportHeight: sceneManager.height,
  });
  sceneManager.attachCamera(cameraDirector.camera);
  const diegeticOverlay = new DiegeticOverlay({ bus, uiManager, camera: cameraDirector.camera });

  const syncCameraViewport = () => {
    cameraDirector.handleResize(sceneManager.width, sceneManager.height);
  };
  window.addEventListener('resize', syncCameraViewport, { passive: true });
  window.addEventListener('orientationchange', syncCameraViewport, { passive: true });

  // 7. Stylized Material, Lighting, Portal, Telegraph & Pooled VFX Pipeline
  const materialEnhancer = new MaterialEnhancer({ bus, config: GAME_CONFIG });
  const lightingDirector = new LightingDirector({
    scene: sceneManager.scene,
    sceneManager,
    renderer: sceneManager.renderer,
    bus,
    config: GAME_CONFIG,
  });
  const portalShader = new PortalShader({
    scene: sceneManager.scene,
    bus,
    config: GAME_CONFIG,
    autoMountVortex: false, // DualWorld builders mount arch-fitted vortexes via portalShader.createVortexMaterial
  });
  const telegraphSystem = new TelegraphSystem({
    scene: sceneManager.scene,
    bus,
    config: GAME_CONFIG,
  });
  const vfxManager = new VFXManager({
    scene: sceneManager.scene,
    bus,
    config: GAME_CONFIG,
    renderer: sceneManager.renderer,
  });

  // 8. Install RuntimeBridge early (mode='LOADING') so QA harness can observe boot cleanly
  const runtimeBridge = new RuntimeBridge({
    bus,
    hitstop,
    input,
    sceneManager,
    cameraDirector,
    vfxManager,
    uiManager,
    d20Modal,
    audioEngine,
    adaptiveMusic,
    getAppState: () => appState,
    restartGame: () => restartGame(),
  });
  runtimeBridge.install();

  // 9. AssetLoader + MaterialEnhancer Calibration for all 16 Meshy Pro GLBs
  const assetLoader = new AssetLoader({ bus, config: GAME_CONFIG });
  assetLoader.setMaterialEnhancer((material, assetDef) => {
    const isDissolvableActor = assetDef?.category === 'enemy' || assetDef?.category === 'boss';
    materialEnhancer.enhanceMaterial(material, {
      role: assetDef?.role || 'prop',
      pbrProfile: assetDef?.pbrProfile,
      supportsDissolve: isDissolvableActor,
      windSway: Boolean(assetDef?.windSway),
      windHeight: assetDef?.targetHeight || 3.6,
    });
  });

  try {
    await assetLoader.loadAll(ASSETS, (progress, loaded, total, labelTr) => {
      loadingScreen.setProgress(progress, labelTr, loaded, total);
    });
  } catch (err) {
    loadingScreen.showError(err?.message || '3D modeller yüklenemedi.', () => window.location.reload());
    throw err;
  }

  // 10. Dual World (Sunlit Sanctuary <-> Shadowfell Mirror Arena)
  const dualWorld = new DualWorldManager({
    scene: sceneManager.scene,
    bus,
    config: GAME_CONFIG,
    assetLoader,
    materialEnhancer,
    portalShader,
    enableLocalWaveVfx: false, // Driven cleanly by PortalShader (W7)
  });
  dualWorld.build();

  // Register tall foreground occluders (trees, pillars, doorway-safe arches) without cloning materials
  const registerWorldOccluders = (worldId) => {
    const list = dualWorld.getOccluders(worldId) || [];
    for (let i = 0; i < list.length; i++) {
      const occ = list[i];
      if (!occ?.object) continue;
      if (String(occ.id || '').includes('arch')) {
        occlusionFader.registerArch(occ.object, {
          id: occ.id,
          worldId,
          cloneMaterials: false,
        });
      } else {
        occlusionFader.register(occ.object, {
          id: occ.id,
          worldId,
          x: occ.x,
          z: occ.z,
          radius: occ.radius,
          cloneMaterials: false,
        });
      }
    }
  };
  registerWorldOccluders(WORLD_IDS.LIGHT_SANCTUARY);
  registerWorldOccluders(WORLD_IDS.SHADOW_MIRROR);

  // 11. Playable Hero (Rigged hero_battlemage + socketed 4K PBR hero_arcane_staff)
  const heroModel = assetLoader.cloneAsset('hero_battlemage');
  const heroClips = assetLoader.getClips('hero_battlemage');
  const staffModel = assetLoader.cloneAsset('hero_arcane_staff');

  const player = new PlayerController({
    bus,
    input,
    config: GAME_CONFIG,
    collisionSystem: dualWorld.collisionSystem,
    camera: cameraDirector.camera,
    model: heroModel,
    clips: heroClips,
    weaponScene: staffModel,
    assetLoader,
    initialWorld: WORLD_IDS.LIGHT_SANCTUARY,
    handleDashInput: false, // CombatSystem owns DodgeRoll (240ms i-frames + Perfect Dodge)
  });
  sceneManager.scene.add(player.root);

  materialEnhancer.registerEntity('player', player.modelWrapper);
  vfxManager.registerWeaponMarkers('player', player.weaponBase, player.weaponTip);
  vfxManager.registerEntityRig('player', {
    root: player.root,
    headBone: assetLoader.findRigSocketBone(heroModel, ASSETS.hero_battlemage.headBonePattern),
    height: ASSETS.hero_battlemage.targetHeight,
  });

  // 12. Enemies, Multi-Phase Voronoi-Shielded Boss & Combat System
  const enemyManager = new EnemyManager({
    bus,
    config: GAME_CONFIG,
    parent: sceneManager.scene,
    assetLoader,
    materialEnhancer,
    collisionSystem: dualWorld.collisionSystem,
    hitstopManager: hitstop,
    vfxManager,
    getPlayer: () => player,
    useLocalStaggerHalo: false, // VFXManager owns pooled yellow dizzy-star halos
  });

  const bossController = new BossController({
    bus,
    config: GAME_CONFIG,
    parent: sceneManager.scene,
    assetLoader,
    materialEnhancer,
    collisionSystem: dualWorld.collisionSystem,
    enemyManager,
    hitstopManager: hitstop,
    vfxManager,
    getPlayer: () => player,
    ownShieldVisual: false, // VFXManager owns triplanar Voronoi-cracking Boss Shield & 32 shatter shards
    useLocalStaggerHalo: false,
  });

  const combatSystem = new CombatSystem({
    bus,
    hitstop,
    input,
    scene: sceneManager.scene,
    config: GAME_CONFIG,
    player,
    enemyManager,
    bossController,
    collisionSystem: dualWorld.collisionSystem,
    interactiveProps: dualWorld.interactiveProps,
    dualWorldManager: dualWorld,
    materialEnhancer,
  });

  enemyManager.setCombatSystem(combatSystem);
  enemyManager.setProjectileManager(combatSystem.projectiles);
  enemyManager.setBossProvider(() => bossController);
  bossController.setCombatSystem(combatSystem);
  bossController.setProjectileManager(combatSystem.projectiles);

  // Pre-warm enemy pools & Boss 4K PBR model before shader pre-warm (zero gameplay hitch!)
  enemyManager.prewarm(3, 2);
  bossController.ensureModelBuilt();

  const registerBossVfxRig = () => {
    const headBone =
      bossController.headBone ||
      assetLoader.findRigSocketBone(bossController.root, ASSETS.mirror_boss_knight.headBonePattern);
    const shieldBone =
      bossController.shieldBone ||
      assetLoader.findRigSocketBone(bossController.root, ASSETS.mirror_boss_knight.shieldBonePattern);
    vfxManager.registerEntityRig(bossController.id, {
      root: bossController.root,
      headBone,
      shieldBone,
      height: ASSETS.mirror_boss_knight.targetHeight,
    });
    materialEnhancer.registerEntity(bossController.id, bossController.root);
  };
  registerBossVfxRig();

  // Register live enemy head bones with VFXManager whenever enemies spawn
  bus.on(EVENTS.ENEMY_SPAWNED, (payload) => {
    if (!payload?.id) return;
    const activeList = enemyManager.getActiveEnemies();
    for (let i = 0; i < activeList.length; i++) {
      const e = activeList[i];
      if (e.id === payload.id) {
        const assetDef = ASSETS[e.archetype];
        const headBone =
          e.headBone ||
          (assetDef ? assetLoader.findRigSocketBone(e.root, assetDef.headBonePattern) : null);
        vfxManager.registerEntityRig(e.id, {
          root: e.root,
          headBone,
          height: assetDef?.targetHeight || 1.25,
        });
        materialEnhancer.registerEntity(e.id, e.root);
        break;
      }
    }
  });

  // 13. Connect CameraDirector targets & snap cleanly to Light Sanctuary spawn
  cameraDirector.setTarget(player);
  cameraDirector.setCombatProviders({
    getBoss: () => (bossController.active && !bossController.defeated ? bossController : null),
    getEnemies: () => enemyManager.getActiveEnemies(),
  });
  cameraDirector.snapTo(WORLD_LAYOUT.playerSpawn, WORLD_IDS.LIGHT_SANCTUARY);

  // 14. Gameplay Loop & Progression Orchestration (Dialogue, Portal, Boss, D20, Chest, Victory, Reset)
  const triggerContextInteract = () => {
    if (appState.mode !== GAME_MODES.PLAYING) return;
    const nearest = dualWorld.getNearestInteractable();
    if (!nearest) return;

    if (nearest.type === 'npc_sage') {
      const dlg = appState.relicClaimed
        ? DIALOGUES.sage_victory
        : appState.talkedToSage
          ? DIALOGUES.sage_reminder
          : DIALOGUES.sage_intro;
      bus.emit(EVENTS.DIALOGUE_OPEN, {
        ...dlg,
        npcPos: WORLD_LAYOUT.light.sageNpc,
      });
      return;
    }

    if (nearest.type === 'tavern_stall') {
      combatSystem.restoreFull();
      bus.emit(EVENTS.DIALOGUE_OPEN, {
        ...DIALOGUES.tavern_hearth,
        npcPos: WORLD_LAYOUT.light.tavernStall,
      });
      bus.emit(EVENTS.UI_TOAST, { messageTr: UI_TEXT_TR.combat.healedToast, icon: '⚗️' });
      return;
    }

    if (nearest.type === 'portal_arch') {
      if (nearest.locked) {
        bus.emit(EVENTS.UI_TOAST, { messageTr: UI_TEXT_TR.combat.bossLockedToast, icon: '🛡️' });
        return;
      }
      bus.emit(EVENTS.PORTAL_REQUEST, {
        trigger: 'portal_arch',
        originX: nearest.x,
        originZ: nearest.z,
      });
      return;
    }

    if (nearest.type === 'relic_chest') {
      if (nearest.locked) {
        bus.emit(EVENTS.UI_TOAST, { messageTr: UI_TEXT_TR.prompts.lockedChest, icon: '🔒' });
        return;
      }
      bus.emit(EVENTS.D20_REQUEST, {
        reason: 'chest',
        chestPos: WORLD_LAYOUT.mirror.relicChest,
      });
    }
  };

  bus.on(EVENTS.INPUT_ACTION, (ev) => {
    if (!ev || ev.phase !== 'press') return;
    if (ev.action === INTENTS.INTERACT && appState.mode === GAME_MODES.PLAYING) {
      triggerContextInteract();
    } else if (ev.action === INTENTS.MIRROR && appState.mode === GAME_MODES.PLAYING) {
      bus.emit(EVENTS.PORTAL_REQUEST, { trigger: 'mirror_orb' });
    } else if (ev.action === INTENTS.PAUSE && appState.mode === GAME_MODES.PLAYING && uiManager.getStackDepth() === 0) {
      uiManager.openSettings();
    }
  });

  bus.on(EVENTS.DIALOGUE_OPEN, () => {
    setMode(GAME_MODES.DIALOGUE);
  });

  bus.on(EVENTS.DIALOGUE_CLOSED, (payload) => {
    if (appState.mode === GAME_MODES.DIALOGUE) {
      setMode(GAME_MODES.PLAYING);
    }
    if (payload?.speakerId === 'npc_sage' && !appState.talkedToSage) {
      appState.talkedToSage = true;
      if (!appState.bossDefeated && !appState.relicClaimed) {
        setQuest(QUESTS.ENTER_MIRROR_REALM);
      }
    }
  });

  bus.on(EVENTS.WORLD_TRANSITION_START, () => {
    input.pushLock('portal');
    setMode(GAME_MODES.PORTAL);
  });

  bus.on(EVENTS.WORLD_SWAPPED, (payload) => {
    const nextWorld = payload?.worldId || WORLD_IDS.LIGHT_SANCTUARY;
    appState.activeWorld = nextWorld;
    occlusionFader.setActiveWorld(nextWorld);
    if (nextWorld === WORLD_IDS.SHADOW_MIRROR) {
      registerBossVfxRig();
    }
  });

  bus.on(EVENTS.WORLD_TRANSITION_END, (payload) => {
    input.popLock('portal');
    if (appState.mode === GAME_MODES.PORTAL) {
      setMode(GAME_MODES.PLAYING);
    }
    const worldId = payload?.worldId || appState.activeWorld;
    if (worldId === WORLD_IDS.SHADOW_MIRROR) {
      if (!appState.bossDefeated) {
        setQuest(QUESTS.DEFEAT_MIRROR_BOSS);
      } else if (!appState.relicClaimed) {
        setQuest(QUESTS.OPEN_RELIC_CHEST);
      }
    } else if (appState.relicClaimed) {
      setQuest(QUESTS.VICTORY_COMPLETE);
    }
  });

  bus.on(EVENTS.BOSS_SPAWNED, () => {
    registerBossVfxRig();
    setQuest(QUESTS.DEFEAT_MIRROR_BOSS);
  });

  bus.on(EVENTS.BOSS_DEFEATED, () => {
    appState.bossDefeated = true;
    setQuest(QUESTS.OPEN_RELIC_CHEST);
  });

  bus.on(EVENTS.D20_REQUEST, () => {
    setMode(GAME_MODES.D20);
  });

  bus.on(EVENTS.D20_RESULT, (payload) => {
    if (payload?.roll) appState.lastD20Roll = payload.roll;
    if (appState.mode === GAME_MODES.D20) {
      setMode(GAME_MODES.PLAYING);
    }
    if (payload?.reason === 'chest' || payload?.reason === 'chest_unlock') {
      const cfg = WORLD_LAYOUT.mirror.relicChest;
      const tierObj =
        D20_CONFIG.tiers[payload.tierIndex] ||
        D20_CONFIG.tiers.find((t) => (payload.roll ?? 20) >= t.min && (payload.roll ?? 20) <= t.max) ||
        D20_CONFIG.tiers[D20_CONFIG.tiers.length - 1];
      const bonusGold = Number.isFinite(payload.bonusGold)
        ? payload.bonusGold
        : (tierObj?.bonusGold ?? 120);
      if (bonusGold > 0) {
        bus.emit(EVENTS.LOOT_PICKED_UP, {
          type: 'gold',
          value: bonusGold,
          itemTr: 'Sandık Altını',
          icon: '🪙',
          x: cfg.x,
          y: 1.0,
          z: cfg.z,
        });
      }
      if (payload.isNat20) {
        combatSystem.restoreFull();
      }
      const cState = dualWorld.getChestState();
      if (cState && cState.state !== 'OPENING' && cState.state !== 'OPEN') {
        bus.emit(EVENTS.CHEST_OPEN_START, {
          x: cfg.x,
          y: 0.5,
          z: cfg.z,
          rollValue: payload.roll ?? 20,
          tierIndex: payload.tierIndex ?? 3,
        });
      }
    }
  });

  bus.on(EVENTS.CHEST_OPEN_COMPLETE, () => {
    appState.relicClaimed = true;
    setQuest(QUESTS.VICTORY_COMPLETE);
    setMode(GAME_MODES.VICTORY);
    bus.emit(EVENTS.UI_VICTORY_OPEN, {
      stats: {
        lastRoll: appState.lastD20Roll || 20,
        maxCombo: combatSystem.maxCombo || 0,
        gold: combatSystem.gold || 0,
        shards: combatSystem.shards || 0,
      },
    });
  });

  bus.on(EVENTS.UI_DEFEAT_OPEN, () => {
    setMode(GAME_MODES.DEFEAT);
  });

  let resetting = false;
  const restartGame = () => {
    if (resetting) return;
    resetting = true;
    try {
      hitstop.reset(true);
      input.reset();
      appState.mode = GAME_MODES.PLAYING;
      appState.activeWorld = WORLD_IDS.LIGHT_SANCTUARY;
      appState.questStepId = QUESTS.TALK_TO_SAGE.stepId;
      appState.talkedToSage = false;
      appState.bossDefeated = false;
      appState.relicClaimed = false;
      appState.lastD20Roll = 0;

      // Broadcast canonical GAME_RESET to all listening subsystems cleanly
      bus.emit(EVENTS.GAME_RESET, {});

      occlusionFader.reset();
      occlusionFader.setActiveWorld(WORLD_IDS.LIGHT_SANCTUARY);
      cameraDirector.snapTo(WORLD_LAYOUT.playerSpawn, WORLD_IDS.LIGHT_SANCTUARY);
      loop.resetAccumulator();

      bus.emit(EVENTS.GAME_MODE_CHANGED, { prev: GAME_MODES.VICTORY, next: GAME_MODES.PLAYING });
      setQuest(QUESTS.TALK_TO_SAGE);
      bus.emit(EVENTS.PLAYER_STATS_CHANGED, {
        hp: combatSystem.hp,
        maxHp: combatSystem.maxHp,
        mana: combatSystem.mana,
        maxMana: combatSystem.maxMana,
        gold: combatSystem.gold,
        shards: combatSystem.shards,
        combo: 0,
        d20Charge01: 0,
      });
    } finally {
      resetting = false;
    }
  };

  // Also react if VictoryOverlay emits EVENTS.GAME_RESET directly
  bus.on(EVENTS.GAME_RESET, () => {
    if (resetting) return;
    resetting = true;
    try {
      hitstop.reset(true);
      input.reset();
      appState.mode = GAME_MODES.PLAYING;
      appState.activeWorld = WORLD_IDS.LIGHT_SANCTUARY;
      appState.questStepId = QUESTS.TALK_TO_SAGE.stepId;
      appState.talkedToSage = false;
      appState.bossDefeated = false;
      appState.relicClaimed = false;
      appState.lastD20Roll = 0;

      occlusionFader.reset();
      occlusionFader.setActiveWorld(WORLD_IDS.LIGHT_SANCTUARY);
      cameraDirector.snapTo(WORLD_LAYOUT.playerSpawn, WORLD_IDS.LIGHT_SANCTUARY);
      loop.resetAccumulator();
      setQuest(QUESTS.TALK_TO_SAGE);
    } finally {
      resetting = false;
    }
  });

  // 15. Shader Pre-Warming during LoadingScreen (zero runtime shader compile hitches,
  //     strictly excluding disabled local fallback meshes so program count stays lean <= 25!)
  loadingScreen.setShaderPrewarm(true, false);
  dualWorld.prepareForShaderPrewarm();
  dualWorld.portalController.setPrewarmVisible(false);
  const prevBossVis = bossController.root.visible;
  const prevEnemiesVis = enemyManager._rootGroup.visible;
  bossController.root.visible = true;
  enemyManager._rootGroup.visible = true;
  try {
    const prewarmNodes = [
      ...vfxManager.getPrewarmMeshes(),
      ...portalShader.getPrewarmMeshes(),
    ];
    await sceneManager.prewarmShaders(cameraDirector.camera, prewarmNodes);
  } finally {
    bossController.root.visible = prevBossVis;
    enemyManager._rootGroup.visible = prevEnemiesVis;
    dualWorld.finishShaderPrewarm();
    loadingScreen.setShaderPrewarm(false, true);
  }

  // 16. Fixed 60 Hz Simulation + Unscaled Presentation Loop
  const loop = new GameLoop({
    hitstop,
    renderer: sceneManager.renderer,
    onFixedUpdate(fixedDt) {
      input.advanceSimTime(fixedDt);
      combatSystem.fixedUpdate(fixedDt);
      player.fixedUpdate(fixedDt);
      enemyManager.fixedUpdate(fixedDt);
      bossController.fixedUpdate(fixedDt);
      dualWorld.fixedUpdate(fixedDt);
      cameraDirector.fixedUpdate(fixedDt);
    },
    onRender(realDt, scaledDt, alpha) {
      materialEnhancer.update(realDt, scaledDt);
      lightingDirector.update(realDt, scaledDt);
      lightingDirector.updateShadowFocus(player.x, player.z);
      portalShader.update(realDt, scaledDt);
      telegraphSystem.update(realDt, scaledDt);
      dualWorld.update(realDt, scaledDt, alpha);
      player.update(realDt, scaledDt, alpha);
      combatSystem.update(realDt, scaledDt, alpha);
      enemyManager.update(realDt, scaledDt, alpha);
      bossController.update(realDt, scaledDt, alpha);
      vfxManager.update(realDt, scaledDt);

      // Update CameraDirector BEFORE DiegeticOverlay so 3D->2D projection has ZERO 1-frame lag!
      cameraDirector.update(realDt, scaledDt, alpha);
      diegeticOverlay.update(realDt, cameraDirector.camera);

      uiManager.update(realDt);
      combatHud.update(realDt);
      touchControls.update(realDt);
      audioEngine.update(realDt);
      adaptiveMusic.update(realDt);
      combatSfx.update(realDt);

      sceneManager.render(cameraDirector.camera);
    },
  });

  // Finalize RuntimeBridge bindings with all live subsystems
  runtimeBridge.bind({
    loop,
    assetLoader,
    dualWorld,
    player,
    combatSystem,
    enemyManager,
    bossController,
    registerBossVfxRig,
    restartGame,
  });

  // 17. Launch!
  setMode(GAME_MODES.PLAYING);
  setQuest(QUESTS.TALK_TO_SAGE);
  bus.emit(EVENTS.PLAYER_STATS_CHANGED, {
    hp: combatSystem.hp,
    maxHp: combatSystem.maxHp,
    mana: combatSystem.mana,
    maxMana: combatSystem.maxMana,
    gold: combatSystem.gold,
    shards: combatSystem.shards,
    combo: 0,
    d20Charge01: 0,
  });
  bus.emit(EVENTS.GAME_READY, {
    assetsLoaded: ASSET_KEYS.length,
    worldId: WORLD_IDS.LIGHT_SANCTUARY,
  });

  adaptiveMusic.start();
  loop.start();
  loadingScreen.hide();
}

bootstrap().catch((err) => {
  console.error('[dnd-mirror-realms] Fatal boot error:', err);
});
