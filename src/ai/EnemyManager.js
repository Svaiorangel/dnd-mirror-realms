/**
 * EnemyManager — Wave & Pool Manager for Shadowfell Mirror Arena enemies.
 *
 * Supports both canonical Meshy rigged archetypes:
 *  - `shadow_goblin` (biped: CombatIdle, Walk, Run, Attack1, AttackFlurry, HitReact, Knockback, Death
 *    + socketed `boss_shadow_greatsword` at 0.42x on RightHand)
 *  - `shadow_drake_hound` (quadruped: Idle, Walk, Run, Pounce, TailWhip, Roar, HitReact, Death)
 *
 * Implements Acornia: Mirror Worlds Traits #7 & #8:
 *  - Pulsing magenta-pink spawn rings (`ENEMY_TELEGRAPH` `spawn_ring`) + starburst burst
 *  - 0.35s Alert state emitting `ENEMY_AGGRO` for yellow `!` popup badge
 *  - Floor telegraph decals before every lunge / flurry / pounce / tailwhip / spit volley
 *  - Solid-white emissive hit-flash (`uHitFlash`) with WCAG 2.3.1 <= 3Hz photosensitivity cap
 *  - Directional knockback + volume-preserving `SquashSpring` recoil + hitstop local freeze jitter
 *  - Orbiting yellow dizzy-star stun halo anchored to `mixamorigHead` on stagger (`ENEMY_STAGGERED`)
 *  - Glowing-edge dissolve death (`uDissolve`) + cream poof + parabolic coin/heart/mana drops
 */

import * as THREE from 'three';
import { EVENTS } from '../core/EventBus.js';
import { ObjectPool } from '../core/ObjectPool.js';
import {
  ASSETS,
  COLLISION_LAYERS,
  COMBAT_CONFIG,
  MATERIAL_ROLE_PRESETS,
  PALETTES,
  VFX_CONFIG,
  WORLD_IDS,
  WORLD_LAYOUT,
} from '../data/gameConfig.js';
import { HysteresisGate, SquashSpring, StateMachine } from './StateMachine.js';
import {
  SteeringEngine,
  angleDiff,
  clampToArena,
  moveTowardsAngle,
  wrapAngle,
} from './Steering.js';

export const ENEMY_STATES = Object.freeze({
  SPAWN_BURST: 'SPAWN_BURST',
  IDLE: 'IDLE',
  ALERT: 'ALERT',
  CHASE: 'CHASE',
  WINDUP_TELEGRAPH: 'WINDUP_TELEGRAPH',
  ATTACK_ACTIVE: 'ATTACK_ACTIVE',
  RECOVERY: 'RECOVERY',
  HIT_REACT: 'HIT_REACT',
  STAGGERED: 'STAGGERED',
  DEAD: 'DEAD',
});

const ALERT_DURATION_SEC = 0.35;
const ONE_SHOT_CLIPS = new Set([
  'Attack1',
  'AttackFlurry',
  'Pounce',
  'TailWhip',
  'Roar',
  'HitReact',
  'Knockback',
  'Death',
]);

const COLOR_WHITE = new THREE.Color('#ffffff');
const COLOR_RECOIL_RED = new THREE.Color('#ff4466');
const COLOR_CRIT_GOLD = new THREE.Color('#fff3a0');
const COLOR_REDUCED_WARM = new THREE.Color('#ffc78c');
const COLOR_DISSOLVE_MAGENTA = new THREE.Color('#ff4fd8');

const ENEMY_COLLISION_MASK = COLLISION_LAYERS.WORLD | COLLISION_LAYERS.PROP;

function easeOutBack(t) {
  const c1 = 1.70158;
  const c3 = c1 + 1;
  const x = Math.max(0, Math.min(1, t)) - 1;
  return 1 + c3 * x * x * x + c1 * x * x;
}

/**
 * Find a bone or named Object3D matching a regex pattern (case-insensitive).
 * @param {THREE.Object3D} root
 * @param {string} patternStr
 * @returns {THREE.Object3D | null}
 */
function findSocketBone(root, patternStr) {
  if (!root || !patternStr) return null;
  let re;
  try {
    re = new RegExp(patternStr, 'i');
  } catch {
    return null;
  }
  let exactBone = null;
  let fallbackObj = null;
  root.traverse((node) => {
    if (exactBone) return;
    if (!node.name) return;
    if (re.test(node.name)) {
      if (node.isBone) {
        exactBone = node;
      } else if (!fallbackObj) {
        fallbackObj = node;
      }
    }
  });
  return exactBone || fallbackObj;
}

/**
 * Normalize clips from Array, Map, or plain Object into a name -> AnimationClip map,
 * prioritizing canonical clip names from `ASSETS[archetype].clips`.
 */
function indexClipMap(rawClips, canonicalNames = []) {
  /** @type {Map<string, THREE.AnimationClip>} */
  const map = new Map();
  if (!rawClips) return map;

  /** @type {THREE.AnimationClip[]} */
  const list = [];
  if (rawClips instanceof Map) {
    for (const [k, v] of rawClips.entries()) {
      if (v) {
        map.set(k, v);
        list.push(v);
      }
    }
  } else if (Array.isArray(rawClips)) {
    for (let i = 0; i < rawClips.length; i++) {
      const clip = rawClips[i];
      if (clip) {
        if (clip.name) map.set(clip.name, clip);
        list.push(clip);
      }
    }
  } else if (typeof rawClips === 'object') {
    const keys = Object.keys(rawClips);
    for (let i = 0; i < keys.length; i++) {
      const k = keys[i];
      const clip = rawClips[k];
      if (clip) {
        map.set(k, clip);
        list.push(clip);
      }
    }
  }

  // Case-insensitive & substring fallback binding for canonical names
  for (let i = 0; i < canonicalNames.length; i++) {
    const canon = canonicalNames[i];
    if (map.has(canon)) continue;
    const lowerCanon = canon.toLowerCase();
    for (let j = 0; j < list.length; j++) {
      const cName = (list[j].name || '').toLowerCase();
      if (cName === lowerCanon || cName.endsWith(lowerCanon) || cName.includes(lowerCanon)) {
        map.set(canon, list[j]);
        break;
      }
    }
  }

  return map;
}

/**
 * Build a stylized procedural fallback enemy mesh when GLBs aren't loaded (e.g., headless tests),
 * complete with `mixamorigHead` and `mixamorigRightHand` socket markers.
 */
function createFallbackEnemyModel(archetype, targetHeight) {
  const group = new THREE.Group();
  group.name = `fallback_${archetype}`;

  const isHound = archetype === 'shadow_drake_hound';
  const bodyColor = isHound ? 0x261d48 : 0x3b2663;
  const accentColor = isHound ? 0x4ce8ff : 0xff3377;
  const eyeColor = isHound ? 0xff7b3b : 0xffe047;

  const bodyMat = new THREE.MeshStandardMaterial({
    color: bodyColor,
    roughness: 0.48,
    metalness: 0.1,
  });
  const accentMat = new THREE.MeshStandardMaterial({
    color: accentColor,
    emissive: accentColor,
    emissiveIntensity: 0.55,
    roughness: 0.35,
    metalness: 0.15,
  });
  const eyeMat = new THREE.MeshStandardMaterial({
    color: eyeColor,
    emissive: eyeColor,
    emissiveIntensity: 1.2,
    roughness: 0.2,
  });

  if (isHound) {
    // Stylized quadruped silhouette (obsidian drake-hound)
    const torso = new THREE.Mesh(new THREE.CapsuleGeometry(0.28, 0.62, 6, 12), bodyMat);
    torso.rotation.x = Math.PI * 0.5;
    torso.position.set(0, targetHeight * 0.52, 0);
    torso.castShadow = true;
    torso.receiveShadow = true;
    group.add(torso);

    const head = new THREE.Mesh(new THREE.DodecahedronGeometry(0.26, 0), bodyMat);
    head.name = 'mixamorigHead';
    head.position.set(0, targetHeight * 0.72, 0.52);
    head.castShadow = true;
    group.add(head);

    const eyeL = new THREE.Mesh(new THREE.SphereGeometry(0.055, 8, 6), eyeMat);
    eyeL.position.set(-0.11, 0.06, 0.18);
    const eyeR = eyeL.clone();
    eyeR.position.x = 0.11;
    head.add(eyeL, eyeR);

    // Crystal ridge spines along back
    for (let i = 0; i < 3; i++) {
      const spine = new THREE.Mesh(new THREE.ConeGeometry(0.08, 0.26, 5), accentMat);
      spine.position.set(0, targetHeight * 0.82 - i * 0.04, 0.25 - i * 0.28);
      spine.rotation.x = -0.35;
      group.add(spine);
    }

    // 4 sturdy legs
    const legGeo = new THREE.CylinderGeometry(0.075, 0.06, targetHeight * 0.48, 8);
    const legOffsets = [
      [-0.2, 0.26],
      [0.2, 0.26],
      [-0.2, -0.28],
      [0.2, -0.28],
    ];
    for (let i = 0; i < legOffsets.length; i++) {
      const leg = new THREE.Mesh(legGeo, bodyMat);
      leg.position.set(legOffsets[i][0], targetHeight * 0.24, legOffsets[i][1]);
      leg.castShadow = true;
      group.add(leg);
    }

    const tail = new THREE.Mesh(new THREE.ConeGeometry(0.08, 0.58, 6), bodyMat);
    tail.rotation.x = -Math.PI * 0.42;
    tail.position.set(0, targetHeight * 0.56, -0.62);
    group.add(tail);
  } else {
    // Stylized biped shadow goblin raider
    const torso = new THREE.Mesh(new THREE.CapsuleGeometry(0.24, 0.36, 6, 12), bodyMat);
    torso.position.set(0, targetHeight * 0.48, 0);
    torso.castShadow = true;
    torso.receiveShadow = true;
    group.add(torso);

    const scarf = new THREE.Mesh(new THREE.TorusGeometry(0.24, 0.065, 8, 16), accentMat);
    scarf.rotation.x = Math.PI * 0.5;
    scarf.position.set(0, targetHeight * 0.68, 0);
    group.add(scarf);

    const head = new THREE.Mesh(new THREE.SphereGeometry(0.24, 12, 10), bodyMat);
    head.name = 'mixamorigHead';
    head.position.set(0, targetHeight * 0.84, 0);
    head.castShadow = true;
    group.add(head);

    // Oversized goblin ears
    const earGeo = new THREE.ConeGeometry(0.075, 0.3, 5);
    const earL = new THREE.Mesh(earGeo, bodyMat);
    earL.position.set(-0.26, 0.04, 0);
    earL.rotation.z = Math.PI * 0.42;
    const earR = new THREE.Mesh(earGeo, bodyMat);
    earR.position.set(0.26, 0.04, 0);
    earR.rotation.z = -Math.PI * 0.42;
    head.add(earL, earR);

    const eyeL = new THREE.Mesh(new THREE.SphereGeometry(0.052, 8, 6), eyeMat);
    eyeL.position.set(-0.09, 0.03, 0.2);
    const eyeR = eyeL.clone();
    eyeR.position.x = 0.09;
    head.add(eyeL, eyeR);

    const rightHand = new THREE.Object3D();
    rightHand.name = 'mixamorigRightHand';
    rightHand.position.set(-0.34, targetHeight * 0.52, 0.14);
    group.add(rightHand);
  }

  return group;
}

/**
 * Create a lightweight orbiting 3-star yellow dizzy-star stun halo mesh
 * (used as built-in fallback when an external VFXManager dizzy halo isn't suppressing it).
 */
function createLocalDizzyHalo() {
  const halo = new THREE.Group();
  halo.name = 'enemy_dizzy_halo';
  halo.visible = false;

  const ringGeo = new THREE.TorusGeometry(VFX_CONFIG.dizzyHaloRadius || 0.42, 0.022, 6, 20);
  const ringMat = new THREE.MeshBasicMaterial({
    color: 0xffd84d,
    transparent: true,
    opacity: 0.72,
    depthWrite: false,
  });
  const ring = new THREE.Mesh(ringGeo, ringMat);
  ring.rotation.x = Math.PI * 0.5 + 0.18;
  halo.add(ring);

  const starGeo = new THREE.OctahedronGeometry(0.095, 0);
  const starMat = new THREE.MeshBasicMaterial({
    color: 0xffe047,
    depthWrite: false,
  });

  const radius = VFX_CONFIG.dizzyHaloRadius || 0.42;
  for (let i = 0; i < 3; i++) {
    const angle = (i / 3) * Math.PI * 2;
    const star = new THREE.Mesh(starGeo, starMat);
    star.scale.set(1.0, 1.35, 0.5);
    star.position.set(Math.cos(angle) * radius, 0.04, Math.sin(angle) * radius);
    halo.add(star);
  }

  return halo;
}

/**
 * Clone materials on an enemy instance so `uHitFlash` & `uDissolve` are 100% independent
 * per enemy, and collect all shader uniform handles + fallback emissive refs.
 */
function prepareInstanceMaterials(root, role, materialEnhancer) {
  const clonedMaterials = [];
  const uniformControllers = [];
  const preset = MATERIAL_ROLE_PRESETS[role] || MATERIAL_ROLE_PRESETS.enemy;

  root.traverse((node) => {
    if (!node.isMesh || !node.material) return;
    if (node.isSkinnedMesh) {
      node.frustumCulled = false;
    }
    node.castShadow = true;
    node.receiveShadow = true;

    const mats = Array.isArray(node.material) ? node.material : [node.material];
    const nextMats = mats.length > 1 ? new Array(mats.length) : null;

    for (let i = 0; i < mats.length; i++) {
      const srcMat = mats[i];
      if (!srcMat) continue;
      const mat = srcMat.clone();
      // Preserve clean flag so materialEnhancer can inject per-instance uniforms
      if (mat.userData) {
        mat.userData = { ...mat.userData };
        delete mat.userData.__stylizedEnhanced;
        delete mat.userData.stylizedUniforms;
        delete mat.userData.combatUniforms;
      }

      // Run injected W7 MaterialEnhancer if available
      let uniforms = null;
      if (materialEnhancer) {
        if (typeof materialEnhancer.enhanceMaterial === 'function') {
          uniforms = materialEnhancer.enhanceMaterial(mat, { role, supportsDissolve: true });
        } else if (typeof materialEnhancer.enhanceStylizedMaterial === 'function') {
          uniforms = materialEnhancer.enhanceStylizedMaterial(mat, { role, supportsDissolve: true });
        } else if (typeof materialEnhancer.enhance === 'function') {
          uniforms = materialEnhancer.enhance(mat, { role, supportsDissolve: true });
        }
      }

      uniforms =
        uniforms ||
        mat.userData?.stylizedUniforms ||
        mat.userData?.combatUniforms ||
        mat.userData?.uniforms ||
        null;

      clonedMaterials.push(mat);
      uniformControllers.push({
        material: mat,
        uniforms,
        baseEmissiveHex: mat.emissive ? mat.emissive.getHex() : 0x000000,
        baseEmissiveIntensity: mat.emissiveIntensity !== undefined ? mat.emissiveIntensity : 0,
        baseOpacity: mat.opacity !== undefined ? mat.opacity : 1,
        baseTransparent: Boolean(mat.transparent),
        dissolveEdgeColor: preset?.dissolveEdgeColor || '#ff4fd8',
      });

      if (nextMats) nextMats[i] = mat;
      else node.material = mat;
    }

    if (nextMats) {
      node.material = nextMats;
    }
  });

  return { clonedMaterials, uniformControllers };
}

export class EnemyManager {
  /**
   * @param {object} [options]
   * @param {import('../core/EventBus.js').EventBus | null} [options.bus=null]
   * @param {object} [options.config=COMBAT_CONFIG]
   * @param {THREE.Object3D | null} [options.parent=null] Scene or Mirror world root group
   * @param {object | null} [options.assetLoader=null]
   * @param {object | null} [options.materialEnhancer=null]
   * @param {object | null} [options.collisionSystem=null]
   * @param {object | null} [options.projectileManager=null]
   * @param {object | null} [options.hitstopManager=null]
   * @param {object | null} [options.vfxManager=null]
   * @param {object | null} [options.combatSystem=null]
   * @param {() => { x: number, y?: number, z: number, vx?: number, vz?: number, radius?: number, isAlive?: boolean, isInvulnerable?: boolean } | null} [options.getPlayer=null]
   * @param {() => { x: number, z: number, radius?: number, isBoss?: boolean, isAlive?: boolean } | null} [options.getBoss=null]
   * @param {number} [options.maxPerArchetype=6]
   * @param {boolean | 'auto'} [options.useLocalStaggerHalo='auto']
   */
  constructor({
    bus = null,
    config = null,
    parent = null,
    assetLoader = null,
    materialEnhancer = null,
    collisionSystem = null,
    projectileManager = null,
    hitstopManager = null,
    vfxManager = null,
    combatSystem = null,
    getPlayer = null,
    getBoss = null,
    maxPerArchetype = 6,
    useLocalStaggerHalo = 'auto',
  } = {}) {
    this._bus = bus;
    this._combatCfg = config?.COMBAT_CONFIG || config || COMBAT_CONFIG;
    this._layout = config?.WORLD_LAYOUT || WORLD_LAYOUT;
    this._parent = parent;
    this._assetLoader = assetLoader;
    this._materialEnhancer = materialEnhancer;
    this._collisionSystem = collisionSystem;
    this._projectileManager = projectileManager;
    this._hitstopManager = hitstopManager;
    this._vfxManager = vfxManager;
    this._combatSystem = combatSystem;
    this._getPlayer = typeof getPlayer === 'function' ? getPlayer : null;
    this._getBoss = typeof getBoss === 'function' ? getBoss : null;
    this._useLocalStaggerHalo = useLocalStaggerHalo;

    this._rootGroup = new THREE.Group();
    this._rootGroup.name = 'EnemyManagerRoot';
    this._rootGroup.visible = false;
    if (this._parent) {
      this._parent.add(this._rootGroup);
    }

    this._arenaRadius = this._layout.mirrorArenaCombatRadius || 12.6;
    this._steering = new SteeringEngine({
      arenaRadius: this._arenaRadius,
      separationRadius: this._combatCfg.ai?.separationRadius || 1.6,
    });

    this._activeWorld = WORLD_IDS.LIGHT_SANCTUARY;
    this._mirrorActive = false;
    this._waveSpawnedOnce = false;
    this._waveCleared = false;
    this._bossDefeated = false;
    this._reduceFlash = false;
    this._simTime = 0;
    this._realTime = 0;
    this._nextIdSeq = 1;

    // Last observed player snapshot (updated via getPlayer() or EVENTS.PLAYER_MOVED)
    this._playerSnap = {
      x: 0,
      y: 0,
      z: 6.8,
      vx: 0,
      vz: 0,
      radius: 0.48,
      isAlive: true,
      isInvulnerable: false,
    };

    // Per-archetype ObjectPools (pre-warmed lazily on first spawn or via prewarm())
    this._maxPerArchetype = maxPerArchetype;
    /** @type {Map<string, ObjectPool>} */
    this._pools = new Map();
    this._initPool('shadow_goblin');
    this._initPool('shadow_drake_hound');

    /** @type {any[]} Flat live list returned by getActiveEnemies() */
    this._activeList = [];
    /** @type {Map<string, any>} */
    this._activeById = new Map();

    // Zero-GC scratch objects for fixedUpdate & EventBus payloads
    this._steerForce = { x: 0, z: 0 };
    this._goalScratch = {
      mode: 'flank',
      targetX: 0,
      targetZ: 0,
      targetVx: 0,
      targetVz: 0,
      maxSpeed: 3.8,
      maxForce: 24,
      desiredDist: 2.2,
      kiteBackDist: 0,
      orbitDir: 1,
      slotIndex: 0,
      totalSlots: 1,
      slowRadius: 1.2,
      stopRadius: 0.3,
    };
    this._clampOut = { x: 0, z: 0, clamped: false };
    this._resolveOut = { x: 0, z: 0, collided: false, hitBoundary: false, normalX: 0, normalZ: 0, colliderId: null };
    this._tmpHeadWorld = new THREE.Vector3();

    this._telegraphPayload = {
      id: '',
      shape: 'line',
      x: 0,
      z: 0,
      yaw: 0,
      radius: 1,
      length: 4,
      angleRad: 0,
      durationSec: 0.5,
      progress: 0,
      colorHex: '#FF3366',
    };
    this._cancelTelegraphPayload = { id: '' };
    this._hpPayload = { id: '', hp: 0, maxHp: 0, x: 0, y: 0, z: 0, isStaggered: false, isTargeted: false };
    this._staggerPayload = { id: '', durationSec: 0, x: 0, y: 0, z: 0, headY: 1.5, active: true };
    this._aggroPayload = { id: '', x: 0, y: 0, z: 0 };
    this._vfxPayload = { type: '', x: 0, y: 0, z: 0, yaw: 0, colorHex: '#FFF6E5', scale: 1, count: 12 };
    this._lootPayload = { type: 'gold', rarity: 'common', value: 12, x: 0, y: 0, z: 0 };
    this._spellPayload = {
      casterId: '',
      spellId: 'shadow_orb',
      x: 0,
      y: 0,
      z: 0,
      dirX: 0,
      dirZ: 1,
      isCrit: false,
      isCharged: false,
      faction: 'enemy',
      speed: 9.5,
      radius: 0.32,
      damage: 9,
      colorHex: '#FF3B9A',
    };
    this._enemyHitPlayerPayload = {
      attackerId: '',
      targetId: 'player',
      damage: 10,
      isCrit: false,
      tier: 'small',
      damageType: 'shadow',
      x: 0,
      y: 0,
      z: 0,
      dirX: 0,
      dirZ: 1,
      knockback: 4.5,
    };

    // Reusable telemetry arrays
    this._mixersTelemetry = [];
    this._enemiesTelemetry = [];

    this._unsubs = [];
    this._bindEvents();
  }

  get rootGroup() {
    return this._rootGroup;
  }

  // ---- Dependency Setters (clean Wave-2 wiring regardless of constructor order) ----

  attachToParent(parent) {
    if (!parent || parent === this._parent) return;
    if (this._rootGroup.parent) {
      this._rootGroup.parent.remove(this._rootGroup);
    }
    this._parent = parent;
    this._parent.add(this._rootGroup);
  }

  setAssetLoader(assetLoader) {
    this._assetLoader = assetLoader;
  }

  setMaterialEnhancer(materialEnhancer) {
    this._materialEnhancer = materialEnhancer;
  }

  setCollisionSystem(collisionSystem) {
    this._collisionSystem = collisionSystem;
  }

  setProjectileManager(projectileManager) {
    this._projectileManager = projectileManager;
  }

  setHitstopManager(hitstopManager) {
    this._hitstopManager = hitstopManager;
  }

  setVFXManager(vfxManager) {
    this._vfxManager = vfxManager;
  }

  setCombatSystem(combatSystem) {
    this._combatSystem = combatSystem;
  }

  setPlayerProvider(fn) {
    this._getPlayer = typeof fn === 'function' ? fn : null;
  }

  setBossProvider(fn) {
    this._getBoss = typeof fn === 'function' ? fn : null;
  }

  /**
   * Pre-warm both enemy archetype pools during loading screen so Mirror Arena
   * entry & Boss minion summons have zero runtime allocation or hitch.
   */
  prewarm(goblinCount = 3, houndCount = 2) {
    this._pools.get('shadow_goblin')?.prewarm(Math.min(goblinCount, this._maxPerArchetype));
    this._pools.get('shadow_drake_hound')?.prewarm(Math.min(houndCount, this._maxPerArchetype));
  }

  _bindEvents() {
    if (!this._bus) return;

    this._unsubs.push(
      this._bus.on(EVENTS.PLAYER_MOVED, (p) => {
        if (!p) return;
        this._playerSnap.x = p.x;
        this._playerSnap.y = p.y || 0;
        this._playerSnap.z = p.z;
        this._playerSnap.vx = p.vx || 0;
        this._playerSnap.vz = p.vz || 0;
      }),
      this._bus.on(EVENTS.PLAYER_DIED, () => {
        this._playerSnap.isAlive = false;
      }),
      this._bus.on(EVENTS.WORLD_SWAPPED, (p) => {
        const nextWorld = p?.worldId || WORLD_IDS.LIGHT_SANCTUARY;
        this._activeWorld = nextWorld;
        const enteringMirror = nextWorld === WORLD_IDS.SHADOW_MIRROR;
        this._mirrorActive = enteringMirror;
        this._rootGroup.visible = enteringMirror;

        if (enteringMirror) {
          this._playerSnap.isAlive = true;
          if (!this._waveSpawnedOnce && !this._bossDefeated && this.getLivingEnemyCount() === 0) {
            this.spawnWave(0);
          }
        } else {
          // Cancel active telegraphs cleanly when leaving Mirror World
          for (let i = 0; i < this._activeList.length; i++) {
            this._cancelEnemyTelegraph(this._activeList[i]);
          }
        }
      }),
      this._bus.on(EVENTS.SETTINGS_CHANGED, (s) => {
        if (s && typeof s.reduceFlash === 'boolean') {
          this._reduceFlash = s.reduceFlash;
        }
      }),
      this._bus.on(EVENTS.BOSS_DEFEATED, () => {
        this._bossDefeated = true;
        // Auto-poof all remaining living minions dramatically on Boss defeat!
        this.clearAllEnemies(true);
      }),
      this._bus.on(EVENTS.GAME_RESET, () => {
        this.reset();
      })
    );
  }

  _initPool(archetype) {
    const pool = new ObjectPool(
      () => this._createEnemyInstance(archetype),
      0,
      {
        maxSize: this._maxPerArchetype,
        onRelease: (enemy) => {
          this._deactivateEnemy(enemy);
        },
        onDispose: (enemy) => {
          this._disposeEnemyInstance(enemy);
        },
      }
    );
    this._pools.set(archetype, pool);
  }

  _shouldShowLocalDizzyHalo() {
    if (this._useLocalStaggerHalo === true) return true;
    if (this._useLocalStaggerHalo === false) return false;
    // Auto mode: show local fallback halo only if VFXManager does not declare dizzy-halo handling
    if (this._vfxManager && (this._vfxManager.handlesDizzyHalos || this._vfxManager.dizzyHalos)) {
      return false;
    }
    return true;
  }

  _createEnemyInstance(archetype) {
    const assetCfg = ASSETS[archetype] || ASSETS.shadow_goblin;
    const statsCfg = this._combatCfg.enemies?.[archetype] || COMBAT_CONFIG.enemies.shadow_goblin;

    const root = new THREE.Group();
    root.name = `enemy_root_${archetype}`;
    root.visible = false;

    const animPivot = new THREE.Group();
    animPivot.name = `enemy_pivot_${archetype}`;
    root.add(animPivot);

    // Clone rigged GLB via AssetLoader if present, else stylized procedural fallback
    let modelScene = null;
    let rawClips = null;
    if (this._assetLoader) {
      let cloned = null;
      if (typeof this._assetLoader.cloneAsset === 'function') {
        cloned = this._assetLoader.cloneAsset(archetype);
      } else if (typeof this._assetLoader.clone === 'function') {
        cloned = this._assetLoader.clone(archetype);
      }
      if (cloned) {
        if (cloned.scene && cloned.scene.isObject3D) {
          modelScene = cloned.scene;
          rawClips = cloned.clips || cloned.animations || null;
        } else if (cloned.isObject3D) {
          modelScene = cloned;
        }
      }
      if (!rawClips && typeof this._assetLoader.getClips === 'function') {
        rawClips = this._assetLoader.getClips(archetype);
      }
    }

    let isFallbackModel = false;
    if (!modelScene) {
      modelScene = createFallbackEnemyModel(archetype, assetCfg.targetHeight || 1.25);
      isFallbackModel = true;
    }

    animPivot.add(modelScene);

    // Count skeleton bones for RuntimeBridge mixer telemetry
    let boneCount = 0;
    modelScene.traverse((n) => {
      if (n.isBone) boneCount += 1;
    });

    // Socket scaled `boss_shadow_greatsword` (0.42x) onto `shadow_goblin`'s RightHand bone
    let weaponObject = null;
    if (assetCfg.weaponKey && assetCfg.weaponSocket) {
      const handBone =
        (this._assetLoader && typeof this._assetLoader.findRigSocketBone === 'function'
          ? this._assetLoader.findRigSocketBone(modelScene, assetCfg.weaponSocket.bonePattern)
          : null) || findSocketBone(modelScene, assetCfg.weaponSocket.bonePattern);

      if (handBone) {
        let weaponClone = null;
        if (this._assetLoader) {
          const wRes =
            typeof this._assetLoader.cloneAsset === 'function'
              ? this._assetLoader.cloneAsset(assetCfg.weaponKey)
              : null;
          weaponClone = wRes?.scene?.isObject3D ? wRes.scene : wRes?.isObject3D ? wRes : null;
        }
        if (!weaponClone) {
          // Compact stylized fallback obsidian dagger/greatsword for goblin
          const bladeMat = new THREE.MeshStandardMaterial({
            color: 0x26183b,
            emissive: 0xff3377,
            emissiveIntensity: 0.45,
            roughness: 0.35,
            metalness: 0.5,
          });
          const blade = new THREE.Mesh(new THREE.BoxGeometry(0.11, 0.95, 0.04), bladeMat);
          blade.position.y = 0.52;
          blade.castShadow = true;
          weaponClone = new THREE.Group();
          weaponClone.name = 'fallback_goblin_sword';
          weaponClone.add(blade);
        }

        if (this._assetLoader && typeof this._assetLoader.attachWeaponToHand === 'function') {
          this._assetLoader.attachWeaponToHand(modelScene, weaponClone, assetCfg.weaponSocket);
        } else {
          const s = assetCfg.weaponSocket.scale ?? 0.42;
          const off = assetCfg.weaponSocket.offset || [0, 0.03, 0.02];
          const rot = assetCfg.weaponSocket.rotation || [Math.PI * 0.5, 0, 0];
          weaponClone.scale.setScalar(s);
          weaponClone.position.set(off[0], off[1], off[2]);
          weaponClone.rotation.set(rot[0], rot[1], rot[2]);
          handBone.add(weaponClone);
        }
        weaponObject = weaponClone;
      }
    }

    // Clone materials per-instance so hit-flash & dissolve never leak across enemies
    const { clonedMaterials, uniformControllers } = prepareInstanceMaterials(
      modelScene,
      'enemy',
      this._materialEnhancer
    );

    // Find head bone (`mixamorigHead` / Head / Neck) for orbiting dizzy-star stun halo
    const headBone =
      (this._assetLoader && typeof this._assetLoader.findRigSocketBone === 'function'
        ? this._assetLoader.findRigSocketBone(modelScene, assetCfg.headBonePattern || 'Head|head|Neck')
        : null) || findSocketBone(modelScene, assetCfg.headBonePattern || 'Head|head|Neck');

    let localDizzyHalo = null;
    if (this._shouldShowLocalDizzyHalo()) {
      localDizzyHalo = createLocalDizzyHalo();
      root.add(localDizzyHalo);
    }

    // Build AnimationMixer & clip action map
    const mixer = new THREE.AnimationMixer(modelScene);
    const clipMap = indexClipMap(rawClips, assetCfg.clips || []);
    /** @type {Map<string, THREE.AnimationAction>} */
    const actions = new Map();
    for (const [name, clip] of clipMap.entries()) {
      const action = mixer.clipAction(clip);
      if (ONE_SHOT_CLIPS.has(name)) {
        action.setLoop(THREE.LoopOnce, 1);
        action.clampWhenFinished = true;
      } else {
        action.setLoop(THREE.LoopRepeat, Infinity);
      }
      actions.set(name, action);
    }

    this._rootGroup.add(root);

    const enemy = {
      id: '',
      archetype,
      nameTr: statsCfg.nameTr || archetype,
      isBoss: false,
      isElite: false,
      isAlive: false,
      alive: false,
      isDead: true,
      isTargetable: false,
      inPool: true,

      // Spatial & physics state (plain numbers + synced Vector3 for zero-GC consumers)
      x: 0,
      y: 0,
      z: 0,
      prevX: 0,
      prevZ: 0,
      vx: 0,
      vz: 0,
      kbVx: 0,
      kbVz: 0,
      yaw: 0,
      targetYaw: 0,
      position: new THREE.Vector3(),
      headWorldPos: new THREE.Vector3(),
      radius: statsCfg.colliderRadius || 0.55,
      colliderRadius: statsCfg.colliderRadius || 0.55,
      height: assetCfg.targetHeight || 1.25,
      targetHeight: assetCfg.targetHeight || 1.25,

      // Combat stats
      hp: statsCfg.maxHp,
      maxHp: statsCfg.maxHp,
      defense: statsCfg.defense || 4,
      poise: statsCfg.poiseMax || 40,
      poiseMax: statsCfg.poiseMax || 40,
      staggered: false,
      isStaggered: false,
      staggerDamageMult: this._combatCfg.ai?.staggerDamageMult || 1.5,
      knockbackResistance: statsCfg.knockbackResistance || 0,
      stats: statsCfg,
      assetCfg,

      // AI perception, attack cadence & timers
      state: ENEMY_STATES.IDLE,
      aggroGate: new HysteresisGate(
        this._combatCfg.ai?.aggroEnterRadius || 10.5,
        this._combatCfg.ai?.aggroExitRadius || 15.0,
        false
      ),
      hasAlerted: false,
      perceptionTimer: 0,
      distToPlayer: 99,
      distToPlayerSq: 9801,
      attackCooldown: 0,
      attackCount: 0,
      attackKind: 'Attack1', // 'Attack1' | 'AttackFlurry' | 'Roar' | 'Pounce' | 'TailWhip'
      aimLocked: false,
      attackDirX: 0,
      attackDirZ: 1,
      attackHitApplied: false,
      flurrySecondHitApplied: false,
      orbitDir: 1,
      slotIndex: 0,
      _slotSeed: Math.random() * 100,
      _slotPhase: (Math.random() - 0.5) * 0.6,

      // Hit-feel, flash, dissolve & spring state
      spring: new SquashSpring(380, 18),
      localFreezeSec: 0,
      hitFlashElapsed: 99,
      hitFlashHoldSec: 0.08,
      hitFlashDecaySec: 0.05,
      hitFlashPeak: 1.0,
      hitFlashIsCrit: false,
      lastFullFlashMs: -1000,
      dissolveProgress: 0,
      deathPoofFired: false,
      deathLootFired: false,
      pendingHitReact: false,
      pendingHitHeavy: false,
      pendingStagger: false,
      telegraphActive: false,
      telegraphId: '',
      proceduralPhase: Math.random() * Math.PI * 2,

      // Scene & animation handles
      root,
      animPivot,
      modelScene,
      weaponObject,
      headBone,
      localDizzyHalo,
      mixer,
      actions,
      activeAction: null,
      activeClipName: null,
      boneCount,
      hasSkeletalClips: actions.size > 0,
      isFallbackModel,
      clonedMaterials,
      uniformControllers,

      // FSM bound below
      fsm: null,

      // Direct combat damage & knockback methods for CombatSystem / ProjectileManager
      takeDamage: null,
      applyDamage: null,
      applyKnockback: null,
    };

    const damageFn = (amountOrPayload, maybeOpts) => {
      return this._applyDamageToEnemy(enemy, amountOrPayload, maybeOpts);
    };
    enemy.takeDamage = damageFn;
    enemy.applyDamage = damageFn;
    enemy.applyKnockback = (vx, vz) => {
      const resist = 1.0 - (enemy.knockbackResistance || 0);
      enemy.kbVx += (Number(vx) || 0) * resist;
      enemy.kbVz += (Number(vz) || 0) * resist;
    };

    enemy.fsm = this._createEnemyFSM(enemy);
    return enemy;
  }

  _createEnemyFSM(enemy) {
    const manager = this;
    const isHound = enemy.archetype === 'shadow_drake_hound';
    const minMoveSec = this._combatCfg.ai?.minMoveStateSec || 0.35;
    const spawnSec = (this._combatCfg.ai?.spawnBurstMs || 450) * 0.001;
    const deathSec = (this._combatCfg.ai?.deathDissolveMs || 480) * 0.001;

    return new StateMachine({
      onTransition: (prev, next, e) => {
        e.state = next;
        if (manager._bus) {
          manager._bus.emit(EVENTS.ANIM_STATE_CHANGED, {
            entityId: e.id,
            prev,
            next,
          });
        }
      },
      sharedExits: [
        {
          target: ENEMY_STATES.DEAD,
          priority: 100,
          guard: (e) => e.hp <= 0 && e.state !== ENEMY_STATES.DEAD,
        },
        {
          target: ENEMY_STATES.STAGGERED,
          priority: 80,
          guard: (e) =>
            e.hp > 0 &&
            e.pendingStagger &&
            e.state !== ENEMY_STATES.SPAWN_BURST &&
            e.state !== ENEMY_STATES.DEAD,
        },
        {
          target: ENEMY_STATES.HIT_REACT,
          priority: 60,
          allowReenter: true,
          guard: (e) =>
            e.hp > 0 &&
            e.pendingHitReact &&
            !e.staggered &&
            e.state !== ENEMY_STATES.SPAWN_BURST &&
            e.state !== ENEMY_STATES.STAGGERED &&
            e.state !== ENEMY_STATES.DEAD,
        },
      ],
      states: {
        [ENEMY_STATES.SPAWN_BURST]: {
          lockSharedExits: true,
          onEnter(e) {
            e.isTargetable = false;
            e.vx = 0;
            e.vz = 0;
            e.animPivot.scale.set(0.05, 0.05, 0.05);
            e.telegraphId = `${e.id}_spawn`;
            e.telegraphActive = true;
            manager._emitTelegraph(e, {
              id: e.telegraphId,
              shape: 'spawn_ring',
              x: e.x,
              z: e.z,
              yaw: e.yaw,
              radius: 1.15,
              length: 0,
              angleRad: 0,
              durationSec: spawnSec,
              progress: 0,
              colorHex: PALETTES.mirror.spawnMagenta,
            });
            manager._playClip(e, isHound ? 'Idle' : 'CombatIdle', 0.05, 1.0);
          },
          onUpdate(e, _dt, fsm) {
            const p = Math.min(1, fsm.timeInState / spawnSec);
            manager._emitTelegraph(e, {
              id: e.telegraphId,
              shape: 'spawn_ring',
              x: e.x,
              z: e.z,
              yaw: e.yaw,
              radius: 1.15,
              length: 0,
              angleRad: 0,
              durationSec: spawnSec,
              progress: p,
              colorHex: PALETTES.mirror.spawnMagenta,
            });

            // Scale pop from 0.05 -> overshoot -> 1.0 during second half of magenta burst
            const popT = Math.max(0, (p - 0.35) / 0.65);
            const s = popT <= 0 ? 0.05 : Math.max(0.05, easeOutBack(popT));
            e.animPivot.scale.set(s, s, s);

            if (fsm.timeInState >= spawnSec) {
              e.animPivot.scale.set(1, 1, 1);
              e.spring.impulse(1.18, 0.82, 1.18);
              manager._emitVfx('spawn_burst', e.x, e.y + 0.35, e.z, e.yaw, PALETTES.mirror.spawnMagenta, 1.0, 12);
              fsm.request(ENEMY_STATES.IDLE, null, 0, true);
            }
          },
          onExit(e) {
            e.isTargetable = true;
            e.animPivot.scale.set(1, 1, 1);
            manager._cancelEnemyTelegraph(e);
          },
        },

        [ENEMY_STATES.IDLE]: {
          minTimeSec: 0.2,
          onEnter(e) {
            e.vx = 0;
            e.vz = 0;
            manager._playClip(e, isHound ? 'Idle' : 'CombatIdle', 0.14, 1.0);
          },
          onUpdate(e, dt, fsm) {
            e.vx *= Math.exp(-10 * dt);
            e.vz *= Math.exp(-10 * dt);
            if (e.aggroGate.active && manager._playerSnap.isAlive) {
              if (!e.hasAlerted) {
                fsm.request(ENEMY_STATES.ALERT);
              } else {
                fsm.request(ENEMY_STATES.CHASE);
              }
            }
          },
        },

        [ENEMY_STATES.ALERT]: {
          onEnter(e) {
            e.hasAlerted = true;
            e.vx = 0;
            e.vz = 0;
            // Yellow `!` aggro badge pop + alert hop!
            if (manager._bus) {
              manager._aggroPayload.id = e.id;
              manager._aggroPayload.x = e.x;
              manager._aggroPayload.y = e.y + e.height + 0.35;
              manager._aggroPayload.z = e.z;
              manager._bus.emit(EVENTS.ENEMY_AGGRO, manager._aggroPayload);
            }
            e.spring.impulse(1.18, 0.82, 1.18);
            manager._playClip(e, isHound ? 'Roar' : 'CombatIdle', 0.08, 1.35);
          },
          onUpdate(e, dt, fsm) {
            const toX = manager._playerSnap.x - e.x;
            const toZ = manager._playerSnap.z - e.z;
            e.targetYaw = Math.atan2(toX, toZ);
            e.yaw = moveTowardsAngle(e.yaw, e.targetYaw, 14.0 * dt);

            const u = Math.min(1, fsm.timeInState / ALERT_DURATION_SEC);
            e.animPivot.position.y = Math.sin(u * Math.PI) * 0.24;

            if (fsm.timeInState >= ALERT_DURATION_SEC) {
              e.animPivot.position.y = 0;
              fsm.request(ENEMY_STATES.CHASE, null, 0, true);
            }
          },
          onExit(e) {
            e.animPivot.position.y = 0;
          },
        },

        [ENEMY_STATES.CHASE]: {
          minTimeSec: minMoveSec,
          onEnter(e) {
            manager._playClip(e, 'Run', 0.12, 1.0);
          },
          onUpdate(e, dt, fsm) {
            if (!manager._playerSnap.isAlive || !e.aggroGate.active) {
              fsm.request(ENEMY_STATES.IDLE);
              return;
            }

            const p = manager._playerSnap;
            const stats = e.stats;
            const g = manager._goalScratch;
            g.targetX = p.x;
            g.targetZ = p.z;
            g.targetVx = p.vx;
            g.targetVz = p.vz;
            g.maxSpeed = stats.moveSpeed;
            g.maxForce = stats.moveSpeed * 6.8;

            if (isHound) {
              g.mode = 'orbit';
              g.desiredDist = (stats.preferredRangeMin + stats.preferredRangeMax) * 0.5;
              g.kiteBackDist = stats.kiteBackDist || 3.5;
              g.orbitDir = e.orbitDir;
            } else {
              g.mode = 'flank';
              g.desiredDist = Math.max(1.8, (stats.attackRange || 3.6) * 0.65);
              g.slotIndex = e.slotIndex;
              g.totalSlots = Math.max(1, manager._activeList.length);
            }

            manager._steering.compute(e, g, manager._steerForce);
            e.vx += manager._steerForce.x * dt;
            e.vz += manager._steerForce.z * dt;

            const speed = Math.hypot(e.vx, e.vz);
            if (speed > stats.moveSpeed) {
              const inv = stats.moveSpeed / speed;
              e.vx *= inv;
              e.vz *= inv;
            }

            // Face velocity when moving briskly, or track player when orbiting closely
            if (isHound && e.distToPlayer < stats.preferredRangeMax) {
              e.targetYaw = Math.atan2(p.x - e.x, p.z - e.z);
            } else if (speed > 0.35) {
              e.targetYaw = Math.atan2(e.vx, e.vz);
            } else {
              e.targetYaw = Math.atan2(p.x - e.x, p.z - e.z);
            }
            e.yaw = moveTowardsAngle(e.yaw, e.targetYaw, 10.5 * dt);

            // Switch Walk vs Run cleanly based on actual horizontal speed
            if (speed < 0.35) {
              manager._playClip(e, isHound ? 'Idle' : 'CombatIdle', 0.14, 1.0);
            } else if (speed < stats.moveSpeed * 0.58) {
              manager._playClip(e, 'Walk', 0.12, Math.max(0.75, speed / 2.2));
            } else {
              manager._playClip(e, 'Run', 0.12, Math.max(0.85, speed / 3.4));
            }

            // Evaluate attack readiness
            if (e.attackCooldown <= 0) {
              if (isHound) {
                if (e.distToPlayer <= 2.55) {
                  e.attackKind = 'TailWhip';
                  fsm.request(ENEMY_STATES.WINDUP_TELEGRAPH);
                } else if (e.distToPlayer <= 4.7 && e.attackCount % 2 === 1) {
                  e.attackKind = 'Pounce';
                  fsm.request(ENEMY_STATES.WINDUP_TELEGRAPH);
                } else if (e.distToPlayer <= (stats.telegraphLength || 11.0) * 0.92) {
                  e.attackKind = 'Roar'; // Shadow Orb Spit Volley
                  fsm.request(ENEMY_STATES.WINDUP_TELEGRAPH);
                }
              } else if (e.distToPlayer <= (stats.attackRange || 3.6)) {
                e.attackKind = e.isElite || e.attackCount % 3 === 2 ? 'AttackFlurry' : 'Attack1';
                fsm.request(ENEMY_STATES.WINDUP_TELEGRAPH);
              }
            }
          },
        },

        [ENEMY_STATES.WINDUP_TELEGRAPH]: {
          onEnter(e) {
            e.vx = 0;
            e.vz = 0;
            e.aimLocked = false;
            e.attackHitApplied = false;
            e.flurrySecondHitApplied = false;

            const p = manager._playerSnap;
            e.targetYaw = Math.atan2(p.x - e.x, p.z - e.z);
            e.yaw = e.targetYaw;
            e.attackDirX = Math.sin(e.yaw);
            e.attackDirZ = Math.cos(e.yaw);

            const windupSec = manager._getWindupDurationSec(e);
            e.telegraphId = `${e.id}_atk`;
            e.telegraphActive = true;

            if (e.attackKind === 'Roar') {
              e.spring.setTarget(1.22, 0.86, 1.22);
              manager._playClip(e, 'Roar', 0.08, 0.55);
            } else if (e.attackKind === 'TailWhip') {
              e.spring.setTarget(1.18, 0.82, 1.18);
              manager._playClip(e, 'TailWhip', 0.07, 0.4);
            } else if (e.attackKind === 'Pounce') {
              e.spring.setTarget(1.24, 0.72, 1.24);
              manager._playClip(e, 'Pounce', 0.07, 0.35);
            } else if (e.attackKind === 'AttackFlurry') {
              e.spring.setTarget(1.24, 0.72, 1.24);
              manager._playClip(e, 'AttackFlurry', 0.07, 0.35);
            } else {
              e.spring.setTarget(1.24, 0.72, 1.24);
              manager._playClip(e, 'Attack1', 0.07, 0.35);
            }

            manager._emitAttackTelegraph(e, 0, windupSec);
          },
          onUpdate(e, dt, fsm) {
            const windupSec = manager._getWindupDurationSec(e);
            const aimLockSec = manager._getAimLockSec(e);
            const progress = Math.min(1, fsm.timeInState / windupSec);

            if (!e.aimLocked) {
              if (fsm.timeInState >= aimLockSec) {
                e.aimLocked = true;
              } else {
                const p = manager._playerSnap;
                e.targetYaw = Math.atan2(p.x - e.x, p.z - e.z);
                e.yaw = moveTowardsAngle(e.yaw, e.targetYaw, 11.0 * dt);
                e.attackDirX = Math.sin(e.yaw);
                e.attackDirZ = Math.cos(e.yaw);
              }
            }

            // Hound spit puff vibration (6Hz) matching 03-combat-boss-animation.md §6.2
            if (e.attackKind === 'Roar') {
              const puff = 1.0 + progress * 0.26;
              const vib = Math.sin(manager._simTime * 38.0) * 0.03 * progress;
              e.spring.setTarget(puff + vib, 1.0 - progress * 0.12, puff - vib);
            }

            manager._emitAttackTelegraph(e, progress, windupSec);

            if (fsm.timeInState >= windupSec) {
              fsm.request(ENEMY_STATES.ATTACK_ACTIVE, null, 0, true);
            }
          },
          onExit(e) {
            e.spring.setTarget(1, 1, 1);
            manager._cancelEnemyTelegraph(e);
          },
        },

        [ENEMY_STATES.ATTACK_ACTIVE]: {
          onEnter(e) {
            e.attackCount += 1;
            const stats = e.stats;

            if (e.attackKind === 'Roar') {
              // Spit Volley (Shadow Orb burst + recoil tilt!)
              e.spring.impulse(0.82, 1.12, 1.32);
              manager._setActiveActionTimeScale(e, 1.5);
              manager._fireHoundVolley(e);
              // Recoil slide backward
              e.vx = -e.attackDirX * 3.2;
              e.vz = -e.attackDirZ * 3.2;
              e.animPivot.rotation.x = -0.32;
            } else if (e.attackKind === 'TailWhip') {
              e.spring.impulse(1.24, 0.82, 1.24);
              manager._setActiveActionTimeScale(e, 1.6);
              manager._emitVfx('slash_arc', e.x, e.y + 0.55, e.z, e.yaw, '#FF3377', 1.15, 6);
            } else if (e.attackKind === 'Pounce') {
              e.spring.impulse(0.8, 1.16, 1.32);
              manager._setActiveActionTimeScale(e, 1.55);
              e.vx = e.attackDirX * 10.5;
              e.vz = e.attackDirZ * 10.5;
            } else {
              // Goblin Attack1 or AttackFlurry forward lunge
              e.spring.impulse(0.8, 1.1, 1.35);
              manager._setActiveActionTimeScale(e, 1.55);
              const lungeSpd = stats.lungeSpeed || 9.5;
              e.vx = e.attackDirX * lungeSpd;
              e.vz = e.attackDirZ * lungeSpd;
              manager._emitVfx('slash_arc', e.x, e.y + 0.72, e.z, e.yaw, '#FF3366', 0.9, 6);
            }
          },
          onUpdate(e, dt, fsm) {
            const activeSec = manager._getAttackActiveSec(e);
            const t = fsm.timeInState;

            if (e.attackKind === 'Roar') {
              e.vx *= Math.exp(-9 * dt);
              e.vz *= Math.exp(-9 * dt);
              e.animPivot.rotation.x *= Math.exp(-10 * dt);
            } else if (e.attackKind === 'TailWhip') {
              const u = Math.min(1, t / activeSec);
              e.animPivot.rotation.y = u * Math.PI * 2;
              if (!e.attackHitApplied && t >= 0.04 && t <= activeSec * 0.8) {
                manager._checkMeleeHitPlayer(e, 2.55, Math.PI * 2, e.stats.attackDamage, 6.2);
              }
            } else if (e.attackKind === 'Pounce') {
              const u = Math.min(1, t / activeSec);
              e.animPivot.position.y = Math.sin(u * Math.PI) * 0.75;
              e.vx *= Math.exp(-3.5 * dt);
              e.vz *= Math.exp(-3.5 * dt);
              if (!e.attackHitApplied && t >= 0.04 && t <= activeSec * 0.85) {
                manager._checkMeleeHitPlayer(e, 1.85, Math.PI * 0.85, e.stats.attackDamage + 2, 6.8);
              }
            } else if (e.attackKind === 'AttackFlurry') {
              e.vx *= Math.exp(-5.0 * dt);
              e.vz *= Math.exp(-5.0 * dt);
              // Double-strike hit windows for elite / flurry attacks
              if (!e.attackHitApplied && t >= 0.04 && t <= 0.14) {
                manager._checkMeleeHitPlayer(e, 2.05, Math.PI * 0.85, Math.round(e.stats.attackDamage * 0.75), 4.2);
              }
              if (!e.flurrySecondHitApplied && t >= 0.19 && t <= 0.30) {
                e.attackHitApplied = false;
                manager._emitVfx('slash_arc', e.x, e.y + 0.72, e.z, e.yaw + 0.25, '#FF3B9A', 1.0, 6);
                if (manager._checkMeleeHitPlayer(e, 2.2, Math.PI * 0.95, Math.round(e.stats.attackDamage * 0.85), 5.6)) {
                  e.flurrySecondHitApplied = true;
                }
              }
            } else {
              // Standard Goblin Lunge (hitbox live 40..180ms)
              e.vx *= Math.exp(-4.5 * dt);
              e.vz *= Math.exp(-4.5 * dt);
              if (!e.attackHitApplied && t >= 0.04 && t <= 0.19) {
                manager._checkMeleeHitPlayer(e, 1.95, Math.PI * 0.85, e.stats.attackDamage, 5.2);
              }
            }

            if (t >= activeSec) {
              fsm.request(ENEMY_STATES.RECOVERY, null, 0, true);
            }
          },
          onExit(e) {
            e.animPivot.position.y = 0;
            e.animPivot.rotation.set(0, 0, 0);
            e.attackCooldown = (e.stats.attackCooldownMs || 1400) * 0.001;
            // Alternate orbit direction after attack for lively movement variety
            if (isHound && e.attackCount % 2 === 0) {
              e.orbitDir = -e.orbitDir;
            }
          },
        },

        [ENEMY_STATES.RECOVERY]: {
          onEnter(e) {
            e.spring.impulse(1.15, 0.86, 1.15);
            manager._playClip(e, isHound ? 'Idle' : 'CombatIdle', 0.12, 0.95);
          },
          onUpdate(e, dt, fsm) {
            const recovSec = (e.stats.recoveryMs || 550) * 0.001;
            e.vx *= Math.exp(-14 * dt);
            e.vz *= Math.exp(-14 * dt);

            // Hound drifts laterally during cooldown drift
            if (isHound && fsm.timeInState > recovSec * 0.35) {
              const p = manager._playerSnap;
              const toX = p.x - e.x;
              const toZ = p.z - e.z;
              const d = Math.hypot(toX, toZ) || 1;
              const tx = (-toZ / d) * e.orbitDir;
              const tz = (toX / d) * e.orbitDir;
              e.vx = tx * e.stats.moveSpeed * 0.55;
              e.vz = tz * e.stats.moveSpeed * 0.55;
              e.yaw = moveTowardsAngle(e.yaw, Math.atan2(toX, toZ), 8.0 * dt);
            }

            if (fsm.timeInState >= recovSec) {
              fsm.request(ENEMY_STATES.CHASE, null, 0, true);
            }
          },
        },

        [ENEMY_STATES.HIT_REACT]: {
          onEnter(e) {
            e.pendingHitReact = false;
            const heavy = e.pendingHitHeavy;
            e.pendingHitHeavy = false;
            e.vx = 0;
            e.vz = 0;
            manager._cancelEnemyTelegraph(e);

            const clip = !isHound && heavy && e.actions.has('Knockback') ? 'Knockback' : 'HitReact';
            manager._playClip(e, clip, 0.04, 1.25);
          },
          onUpdate(e, _dt, fsm) {
            const dur = (e.stats.hitReactMs || 200) * 0.001;
            if (fsm.timeInState >= dur) {
              fsm.request(e.aggroGate.active ? ENEMY_STATES.CHASE : ENEMY_STATES.ALERT, null, 0, true);
            }
          },
        },

        [ENEMY_STATES.STAGGERED]: {
          onEnter(e) {
            e.pendingStagger = false;
            e.pendingHitReact = false;
            e.staggered = true;
            e.isStaggered = true;
            e.vx = 0;
            e.vz = 0;
            manager._cancelEnemyTelegraph(e);

            const clip = !isHound && e.actions.has('Knockback') ? 'Knockback' : 'HitReact';
            manager._playClip(e, clip, 0.06, 0.65);

            // Slouch posture + orbiting yellow dizzy-star stun halo anchored to mixamorigHead
            e.animPivot.rotation.x = 0.22;
            if (e.localDizzyHalo) e.localDizzyHalo.visible = manager._shouldShowLocalDizzyHalo();
            manager._updateHeadWorldPos(e);
            manager._emitStagger(e, true, (e.stats.staggerMs || 1800) * 0.001);
          },
          onUpdate(e, _dt, fsm) {
            const dur = (e.stats.staggerMs || 1800) * 0.001;
            e.animPivot.rotation.z = Math.sin(manager._simTime * 6.5 + e.proceduralPhase) * 0.09;
            if (fsm.timeInState >= dur) {
              fsm.request(ENEMY_STATES.CHASE, null, 0, true);
            }
          },
          onExit(e) {
            e.staggered = false;
            e.isStaggered = false;
            e.poise = e.poiseMax;
            e.animPivot.rotation.set(0, 0, 0);
            if (e.localDizzyHalo) e.localDizzyHalo.visible = false;
            manager._emitStagger(e, false, 0);
          },
        },

        [ENEMY_STATES.DEAD]: {
          lockSharedExits: true,
          onEnter(e) {
            e.isAlive = false;
            e.alive = false;
            e.isDead = true;
            e.isTargetable = false;
            e.vx = 0;
            e.vz = 0;
            e.dissolveProgress = 0;
            e.deathPoofFired = false;
            e.deathLootFired = false;
            manager._cancelEnemyTelegraph(e);

            if (e.staggered) {
              e.staggered = false;
              e.isStaggered = false;
              if (e.localDizzyHalo) e.localDizzyHalo.visible = false;
              manager._emitStagger(e, false, 0);
            }

            manager._playClip(e, 'Death', 0.05, 1.1);
            manager._triggerHitFlash(e, 0.065, 0.04, 1.0, false);

            // Emit ENEMY_DIED immediately so wave/HUD counters react without delay
            if (manager._bus) {
              manager._bus.emit(EVENTS.ENEMY_DIED, {
                id: e.id,
                archetype: e.archetype,
                x: e.x,
                y: e.y,
                z: e.z,
                isElite: e.isElite,
              });
            }
          },
          onUpdate(e, _dt, fsm) {
            const t = fsm.timeInState;

            // 65ms..360ms: Glowing-edge dissolve (`uDissolve` 0 -> 1, EaseInQuad) + deflate
            if (t >= 0.065) {
              const u = Math.min(1, (t - 0.065) / Math.max(0.12, deathSec - 0.12));
              e.dissolveProgress = u * u;
              manager._applyDissolveUniform(e, e.dissolveProgress);
              const flatY = Math.max(0.22, 1.0 - u * 0.75);
              const wideXZ = 1.0 + u * 0.32;
              e.animPivot.scale.set(wideXZ, flatY, wideXZ);
              e.animPivot.position.y = -u * 0.15;
            }

            // 300ms: Acornia cream poof + starburst peak
            if (!e.deathPoofFired && t >= 0.30) {
              e.deathPoofFired = true;
              manager._emitVfx('death_poof', e.x, e.y + 0.5, e.z, e.yaw, PALETTES.light.dustCream, 1.15, 16);
              manager._emitVfx('shockwave_ring', e.x, 0.04, e.z, 0, PALETTES.mirror.spawnMagenta, 1.25, 1);
            }

            // 340ms: Parabolic coin / heart / mana loot drops
            if (!e.deathLootFired && t >= 0.34) {
              e.deathLootFired = true;
              manager._spawnEnemyLoot(e);
            }

            if (t >= deathSec) {
              manager._releaseEnemy(e);
            }
          },
        },
      },
    });
  }

  // ---- Spawning & Waves ----

  /**
   * Spawn a pooled enemy at `(x, z)` with pulsing magenta-pink spawn ring.
   * @param {'shadow_goblin'|'shadow_drake_hound'} archetype
   * @param {number} x
   * @param {number} z
   * @param {object} [opts]
   * @param {boolean} [opts.isElite=false]
   * @param {boolean} [opts.immediateAggro=false]
   * @returns {object | null}
   */
  spawnEnemy(archetype, x, z, opts = {}) {
    const resolvedArchetype =
      archetype === 'shadow_drake_hound' ? 'shadow_drake_hound' : 'shadow_goblin';
    const pool = this._pools.get(resolvedArchetype);
    if (!pool) return null;

    const enemy = pool.acquire();
    if (!enemy) return null;

    const clamped = clampToArena(x, z, enemy.radius, this._arenaRadius, this._clampOut);
    const stats = enemy.stats;
    const isElite = Boolean(opts.isElite);
    const hpScale = isElite ? 1.45 : 1.0;

    enemy.id = `enemy_${resolvedArchetype}_${this._nextIdSeq++}`;
    enemy.isElite = isElite;
    enemy.isAlive = true;
    enemy.alive = true;
    enemy.isDead = false;
    enemy.isTargetable = false;
    enemy.inPool = false;

    enemy.x = clamped.x;
    enemy.y = 0;
    enemy.z = clamped.z;
    enemy.prevX = clamped.x;
    enemy.prevZ = clamped.z;
    enemy.vx = 0;
    enemy.vz = 0;
    enemy.kbVx = 0;
    enemy.kbVz = 0;
    enemy.yaw = Math.atan2(this._playerSnap.x - enemy.x, this._playerSnap.z - enemy.z);
    enemy.targetYaw = enemy.yaw;
    enemy.position.set(enemy.x, enemy.y, enemy.z);

    enemy.maxHp = Math.round(stats.maxHp * hpScale);
    enemy.hp = enemy.maxHp;
    enemy.poiseMax = Math.round(stats.poiseMax * (isElite ? 1.35 : 1.0));
    enemy.poise = enemy.poiseMax;
    enemy.staggered = false;
    enemy.isStaggered = false;
    enemy.hasAlerted = Boolean(opts.immediateAggro);
    enemy.aggroGate.reset(Boolean(opts.immediateAggro));
    enemy.perceptionTimer = Math.random() * (1 / (this._combatCfg.ai?.perceptionHz || 7.5));
    enemy.attackCooldown = 0.45 + Math.random() * 0.4;
    enemy.attackCount = 0;
    enemy.orbitDir = Math.random() < 0.5 ? 1 : -1;
    enemy.slotIndex = this._activeList.length;

    // Reset visuals, uniforms & springs cleanly
    enemy.spring.reset();
    enemy.localFreezeSec = 0;
    enemy.hitFlashElapsed = 99;
    enemy.dissolveProgress = 0;
    enemy.pendingHitReact = false;
    enemy.pendingHitHeavy = false;
    enemy.pendingStagger = false;
    enemy.telegraphActive = false;
    enemy.telegraphId = '';
    if (enemy.localDizzyHalo) enemy.localDizzyHalo.visible = false;

    this._applyHitFlashUniform(enemy, 0, COLOR_WHITE);
    this._applyDissolveUniform(enemy, 0);

    const scaleMult = isElite ? 1.15 : 1.0;
    enemy.root.scale.setScalar(scaleMult);
    enemy.root.position.set(enemy.x, enemy.y, enemy.z);
    enemy.root.rotation.set(0, enemy.yaw, 0);
    enemy.animPivot.position.set(0, 0, 0);
    enemy.animPivot.rotation.set(0, 0, 0);
    enemy.animPivot.scale.set(0.05, 0.05, 0.05);
    enemy.root.visible = true;
    this._rootGroup.visible = true;

    this._activeList.push(enemy);
    this._activeById.set(enemy.id, enemy);

    enemy.fsm.reset(ENEMY_STATES.SPAWN_BURST, enemy);

    if (this._bus) {
      this._bus.emit(EVENTS.ENEMY_SPAWNED, {
        id: enemy.id,
        archetype: enemy.archetype,
        x: enemy.x,
        y: enemy.y,
        z: enemy.z,
        hp: enemy.hp,
        maxHp: enemy.maxHp,
        height: enemy.height * scaleMult,
        isElite: enemy.isElite,
      });
    }

    return enemy;
  }

  /**
   * Spawn a wave definition (index into `COMBAT_CONFIG.waves` or custom `{ spawns: [...] }`).
   * @param {number | object} [waveIndexOrDef=0]
   * @returns {any[]} Spawned enemy handles
   */
  spawnWave(waveIndexOrDef = 0) {
    const waveDef =
      typeof waveIndexOrDef === 'number'
        ? this._combatCfg.waves?.[waveIndexOrDef] || COMBAT_CONFIG.waves[0]
        : waveIndexOrDef;

    if (!waveDef || !Array.isArray(waveDef.spawns)) return [];

    const spawnPoints = this._layout.mirror?.minionSpawns || WORLD_LAYOUT.mirror.minionSpawns;
    const spawned = [];
    for (let i = 0; i < waveDef.spawns.length; i++) {
      const entry = waveDef.spawns[i];
      const pt = spawnPoints[entry.spawnIdx % spawnPoints.length] || { x: -4 + i * 4, z: 0 };
      const enemy = this.spawnEnemy(entry.archetype, pt.x, pt.z, {
        isElite: Boolean(entry.isElite),
      });
      if (enemy) spawned.push(enemy);
    }

    this._waveSpawnedOnce = true;
    this._waveCleared = false;
    return spawned;
  }

  // ---- Damage, Hit-Flash, Knockback & Stagger ----

  /**
   * Exact pre-calculated hit dispatch from CombatSystem so HP delta matches
   * floating UI damage numbers 100% without double-multiplying stagger bonuses.
   * @param {string} id
   * @param {object} hitInfo
   */
  applyCombatHit(id, hitInfo) {
    const enemy = this._activeById.get(id);
    if (!enemy || !hitInfo) return null;
    return this._applyDamageToEnemy(enemy, hitInfo.damage ?? 0, {
      ...hitInfo,
      alreadyMultiplied: true,
      knockback: hitInfo.knockbackSpeed ?? hitInfo.knockback,
    });
  }

  /**
   * Authoritative damage entry point called by CombatSystem or ProjectileManager.
   * @param {string} id
   * @param {number | object} payload
   * @param {object} [opts]
   */
  damageEnemy(id, payload, opts) {
    const enemy = this._activeById.get(id);
    if (!enemy) return null;
    return this._applyDamageToEnemy(enemy, payload, opts);
  }

  _applyDamageToEnemy(enemy, amountOrPayload, maybeOpts = null) {
    if (!enemy || !enemy.isAlive || enemy.state === ENEMY_STATES.DEAD) {
      return { applied: false, damage: 0, killed: false, staggered: false };
    }

    const isObj = typeof amountOrPayload === 'object' && amountOrPayload !== null;
    const rawDamage = isObj ? Number(amountOrPayload.damage ?? amountOrPayload.amount ?? 0) : Number(amountOrPayload || 0);
    const opts = isObj ? amountOrPayload : (maybeOpts || {});

    const isCrit = Boolean(opts.isCrit);
    const tier = opts.tier || (isCrit ? 'large' : rawDamage >= 25 ? 'medium' : 'small');
    const poiseDamage = Number.isFinite(opts.poiseDamage) ? opts.poiseDamage : Math.round(rawDamage * 0.9);
    const dirX = Number.isFinite(opts.dirX) ? opts.dirX : enemy.x - this._playerSnap.x;
    const dirZ = Number.isFinite(opts.dirZ) ? opts.dirZ : enemy.z - this._playerSnap.z;
    const dirLen = Math.hypot(dirX, dirZ) || 1;
    const nx = dirX / dirLen;
    const nz = dirZ / dirLen;

    // Apply stagger bonus multiplier unless caller already included it
    let finalDamage = Math.max(1, Math.round(rawDamage));
    if (enemy.staggered && !opts.alreadyMultiplied) {
      finalDamage = Math.max(1, Math.round(finalDamage * enemy.staggerDamageMult));
    }

    enemy.hp = Math.max(0, enemy.hp - finalDamage);

    // Tier visual & feel tuning
    const tierCfg = this._combatCfg.hitTiers?.[tier] || COMBAT_CONFIG.hitTiers.small;
    const flashHoldSec = (tierCfg.flashHoldMs || 75) * 0.001;
    const flashDecaySec = (tierCfg.flashDecayMs || 45) * 0.001;
    this._triggerHitFlash(enemy, flashHoldSec, flashDecaySec, 1.0, isCrit);

    // Volume-preserving SquashSpring recoil impulse
    const sq = tierCfg.squash || [1.18, 0.8, 1.18];
    enemy.spring.impulse(sq[0], sq[1], sq[2]);

    // Per-entity hitstop freeze + lateral jitter
    enemy.localFreezeSec = Math.max(enemy.localFreezeSec, tierCfg.hitstopSec || 0.035);

    // Directional knockback velocity
    const kbSpeed =
      (Number.isFinite(opts.knockback) ? opts.knockback : tierCfg.knockbackSpeed || 4.5) *
      (1.0 - enemy.knockbackResistance);
    enemy.kbVx += nx * kbSpeed;
    enemy.kbVz += nz * kbSpeed;

    // Immediate alert on ambush hit
    if (!enemy.aggroGate.active) {
      enemy.aggroGate.active = true;
    }

    // Poise & Stagger check
    let triggeredStagger = false;
    if (enemy.hp > 0 && !enemy.staggered) {
      enemy.poise = Math.max(0, enemy.poise - poiseDamage);
      if (enemy.poise <= 0) {
        enemy.pendingStagger = true;
        triggeredStagger = true;
      } else {
        enemy.pendingHitReact = true;
        enemy.pendingHitHeavy = tier !== 'small' || kbSpeed >= 7.0;
      }
    }

    // Emit live HP update for DiegeticOverlay enemy HP bars
    if (this._bus) {
      this._hpPayload.id = enemy.id;
      this._hpPayload.hp = enemy.hp;
      this._hpPayload.maxHp = enemy.maxHp;
      this._hpPayload.x = enemy.x;
      this._hpPayload.y = enemy.y + enemy.height + 0.3;
      this._hpPayload.z = enemy.z;
      this._hpPayload.isStaggered = enemy.staggered || triggeredStagger;
      this._hpPayload.isTargeted = true;
      this._bus.emit(EVENTS.ENEMY_HP_CHANGED, this._hpPayload);
    }

    const killed = enemy.hp <= 0;
    // Immediately advance shared exits if lethal or staggered so callers observe state cleanly
    if (killed) {
      enemy.fsm.forceTransition(ENEMY_STATES.DEAD, enemy);
    } else if (triggeredStagger) {
      enemy.fsm.forceTransition(ENEMY_STATES.STAGGERED, enemy);
    }

    return {
      applied: true,
      damage: finalDamage,
      hp: enemy.hp,
      maxHp: enemy.maxHp,
      killed,
      staggered: triggeredStagger || enemy.staggered,
    };
  }

  _triggerHitFlash(enemy, holdSec, decaySec, peakIntensity, isCrit) {
    const nowMs = this._realTime * 1000;
    const wcagCooldownMs = this._combatCfg.hitFlash?.wcagCooldownMs || 334;

    enemy.hitFlashElapsed = 0;
    enemy.hitFlashHoldSec = holdSec;
    enemy.hitFlashDecaySec = decaySec;
    enemy.hitFlashIsCrit = isCrit;

    // Enforce WCAG 2.3.1 <= 3 full-white flashes/sec per target & reduceFlash setting
    if (this._reduceFlash || nowMs - enemy.lastFullFlashMs < wcagCooldownMs) {
      enemy.hitFlashPeak = 0.4;
      this._applyHitFlashUniform(enemy, enemy.hitFlashPeak, COLOR_REDUCED_WARM);
    } else {
      enemy.lastFullFlashMs = nowMs;
      enemy.hitFlashPeak = peakIntensity;
      this._applyHitFlashUniform(enemy, enemy.hitFlashPeak, isCrit ? COLOR_CRIT_GOLD : COLOR_WHITE);
    }
  }

  _updateHitFlash(enemy, realDt) {
    const total = enemy.hitFlashHoldSec + enemy.hitFlashDecaySec;
    if (enemy.hitFlashElapsed >= total) return;

    enemy.hitFlashElapsed += realDt;
    if (enemy.hitFlashElapsed <= enemy.hitFlashHoldSec) {
      const col =
        enemy.hitFlashPeak < 0.8
          ? COLOR_REDUCED_WARM
          : enemy.hitFlashIsCrit
            ? COLOR_CRIT_GOLD
            : COLOR_WHITE;
      this._applyHitFlashUniform(enemy, enemy.hitFlashPeak, col);
    } else if (enemy.hitFlashElapsed < total) {
      const u = (enemy.hitFlashElapsed - enemy.hitFlashHoldSec) / Math.max(0.001, enemy.hitFlashDecaySec);
      const val = (1.0 - u) * Math.min(0.65, enemy.hitFlashPeak);
      this._applyHitFlashUniform(enemy, val, enemy.hitFlashPeak < 0.8 ? COLOR_REDUCED_WARM : COLOR_RECOIL_RED);
    } else {
      this._applyHitFlashUniform(enemy, 0, COLOR_WHITE);
    }
  }

  _applyHitFlashUniform(enemy, value, color) {
    const ctrls = enemy.uniformControllers;
    for (let i = 0; i < ctrls.length; i++) {
      const c = ctrls[i];
      const u = c.uniforms;
      if (u && u.uHitFlash) {
        u.uHitFlash.value = value;
        if (u.uHitFlashColor && color) {
          u.uHitFlashColor.value.copy(color);
        }
      } else if (c.material && c.material.emissive) {
        if (value > 0.01) {
          c.material.emissive.copy(color);
          c.material.emissiveIntensity = value * 1.45;
        } else {
          c.material.emissive.setHex(c.baseEmissiveHex);
          c.material.emissiveIntensity = c.baseEmissiveIntensity;
        }
      }
    }
  }

  _applyDissolveUniform(enemy, progress) {
    const ctrls = enemy.uniformControllers;
    for (let i = 0; i < ctrls.length; i++) {
      const c = ctrls[i];
      const u = c.uniforms;
      if (u && u.uDissolve) {
        u.uDissolve.value = progress;
        if (u.uDissolveEdgeColor) {
          u.uDissolveEdgeColor.value.copy(COLOR_DISSOLVE_MAGENTA);
        } else if (u.uDissolveColor) {
          u.uDissolveColor.value.copy(COLOR_DISSOLVE_MAGENTA);
        }
      } else if (c.material) {
        if (progress > 0.005) {
          c.material.transparent = true;
          c.material.opacity = Math.max(0, 1.0 - progress) * c.baseOpacity;
        } else {
          c.material.transparent = c.baseTransparent;
          c.material.opacity = c.baseOpacity;
        }
      }
    }
  }

  // ---- Simulation & Render Loops ----

  /**
   * Fixed-timestep 60 Hz AI simulation (perception, HFSM, steering, knockback, collisions).
   * @param {number} fixedDt
   */
  fixedUpdate(fixedDt) {
    if (fixedDt <= 0) return;
    this._simTime += fixedDt;

    this._refreshPlayerSnapshot();

    const list = this._activeList;
    const count = list.length;
    if (count === 0) return;

    // Sync live obstacles from CollisionSystem if available in Mirror World
    if (this._collisionSystem && this._collisionSystem.colliders && this._mirrorActive) {
      this._steering.setObstacles(this._collisionSystem.colliders);
    }

    const boss = this._getBoss ? this._getBoss() : null;
    this._steering.beginStep(list, boss);

    const perceptionInterval = 1.0 / (this._combatCfg.ai?.perceptionHz || 7.5);
    const p = this._playerSnap;

    // Iterate backward so death releases never skip elements
    let livingSlot = 0;
    for (let i = count - 1; i >= 0; i--) {
      const e = list[i];
      e.prevX = e.x;
      e.prevZ = e.z;

      if (e.isAlive) {
        e.slotIndex = livingSlot++;
      }

      if (e.attackCooldown > 0) {
        e.attackCooldown = Math.max(0, e.attackCooldown - fixedDt);
      }

      // Staggered 7.5 Hz perception sensor with enter/exit squared-distance hysteresis
      e.perceptionTimer -= fixedDt;
      if (e.perceptionTimer <= 0) {
        e.perceptionTimer += perceptionInterval;
        const dx = p.x - e.x;
        const dz = p.z - e.z;
        e.distToPlayerSq = dx * dx + dz * dz;
        e.distToPlayer = Math.sqrt(e.distToPlayerSq);
        e.aggroGate.evaluateSq(e.distToPlayerSq);
      }

      // Advance HFSM (paused while locally frozen on impact hitstop)
      if (e.localFreezeSec <= 0) {
        e.fsm.tick(fixedDt, e);
      }

      // Skip further movement if released during DEAD transition
      if (e.inPool) continue;

      // Integrate velocity + knockback with exponential drag
      const totalVx = e.vx + e.kbVx;
      const totalVz = e.vz + e.kbVz;
      const nextX = e.x + totalVx * fixedDt;
      const nextZ = e.z + totalVz * fixedDt;

      // Exponential knockback decay
      const kbDrag = Math.exp(-12.0 * fixedDt);
      e.kbVx *= kbDrag;
      e.kbVz *= kbDrag;
      if (e.kbVx * e.kbVx + e.kbVz * e.kbVz < 0.0025) {
        e.kbVx = 0;
        e.kbVz = 0;
      }

      // Resolve against arena boundary & obstacles
      if (this._collisionSystem && typeof this._collisionSystem.resolveCircle === 'function') {
        const res = this._collisionSystem.resolveCircle(
          nextX,
          nextZ,
          e.radius,
          ENEMY_COLLISION_MASK,
          this._resolveOut
        );
        e.x = res.x;
        e.z = res.z;
        if (res.collided && (e.kbVx * e.kbVx + e.kbVz * e.kbVz > 4.0)) {
          // Wall-bonk dust puff on heavy knockback slam
          this._emitVfx('dust_puff', e.x, 0.25, e.z, 0, PALETTES.mirror.dustRose, 0.85, 5);
          e.kbVx *= 0.25;
          e.kbVz *= 0.25;
        }
      } else {
        const clamped = clampToArena(nextX, nextZ, e.radius, this._arenaRadius, this._clampOut);
        e.x = clamped.x;
        e.z = clamped.z;
      }

      e.position.set(e.x, e.y, e.z);
    }

    // Track initial wave clearance cleanly
    if (this._waveSpawnedOnce && !this._waveCleared && this.getLivingEnemyCount() === 0) {
      this._waveCleared = true;
    }
  }

  /**
   * Per-frame visual update: render interpolation, skeletal AnimationMixers,
   * real-time hitstop freeze jitter, SquashSpring, hit-flash, and dizzy-star halo orbit.
   *
   * @param {number} realDt Unscaled wall delta (seconds)
   * @param {number} scaledDt Hitstop-scaled delta (seconds)
   * @param {number} [alpha=1] Fixed-timestep interpolation alpha [0..1]
   */
  update(realDt, scaledDt, alpha = 1) {
    const rDt = Math.min(Math.max(realDt || 0, 0), 0.05);
    const sDt = Math.min(Math.max(scaledDt !== undefined ? scaledDt : rDt, 0), 0.05);
    const lerpA = alpha >= 0 && alpha <= 1 ? alpha : 1;

    this._realTime += rDt;

    const list = this._activeList;
    const haloSpin = VFX_CONFIG.dizzyHaloSpeedRad || 5.0;

    for (let i = 0; i < list.length; i++) {
      const e = list[i];

      // 1. Interpolated world transform
      const rx = e.prevX + (e.x - e.prevX) * lerpA;
      const rz = e.prevZ + (e.z - e.prevZ) * lerpA;
      e.root.position.set(rx, e.y, rz);
      e.root.rotation.y = e.yaw;

      // 2. Hit-flash envelope ALWAYS ticks on realDt so it stays snappy during hitstop
      this._updateHitFlash(e, rDt);

      // 3. Per-entity hitstop freeze & lateral kinetic hit-jitter on animPivot ONLY
      let mixerDt = sDt;
      if (e.localFreezeSec > 0) {
        e.localFreezeSec = Math.max(0, e.localFreezeSec - rDt);
        mixerDt = 0;
        const jitter = Math.sin(this._realTime * 340.0 + e.proceduralPhase) * 0.055;
        e.animPivot.position.x = jitter;
        e.animPivot.position.z = jitter * 0.5;
        if (e.localFreezeSec <= 0) {
          e.animPivot.position.x = 0;
          e.animPivot.position.z = 0;
        }
      }

      // 4. Advance skeletal AnimationMixer
      e.mixer.update(mixerDt);

      // 5. Advance SquashSpring (skip while SPAWN_BURST / DEAD drive explicit scale curves)
      if (e.state !== ENEMY_STATES.SPAWN_BURST && e.state !== ENEMY_STATES.DEAD) {
        e.spring.update(rDt);
        e.spring.applyTo(e.animPivot);

        // Subtle lively rig-free locomotion bob when fallback model has no skeletal clips
        if (!e.hasSkeletalClips && e.state === ENEMY_STATES.CHASE) {
          const spd = Math.hypot(e.vx, e.vz);
          e.proceduralPhase += sDt * (6.0 + spd * 1.4);
          e.animPivot.position.y = Math.abs(Math.sin(e.proceduralPhase)) * 0.12;
          e.animPivot.rotation.z = Math.sin(e.proceduralPhase) * 0.07;
        } else if (!e.hasSkeletalClips && e.state === ENEMY_STATES.IDLE) {
          e.proceduralPhase += sDt * 2.4;
          e.animPivot.position.y = 0;
          e.animPivot.rotation.z = 0;
        }
      }

      // 6. Track live `mixamorigHead` world pos & orbit local dizzy-star halo when staggered
      if (e.staggered) {
        this._updateHeadWorldPos(e);
        if (e.localDizzyHalo && e.localDizzyHalo.visible) {
          const localHeadY = Math.max(0.85, e.headWorldPos.y - e.y) + 0.32;
          e.localDizzyHalo.position.set(0, localHeadY, 0);
          e.localDizzyHalo.rotation.y += rDt * haloSpin;
        }
      }
    }
  }

  // ---- Combat & VFX Helpers ----

  _refreshPlayerSnapshot() {
    if (!this._getPlayer) return;
    const p = this._getPlayer();
    if (!p) return;
    this._playerSnap.x = p.x ?? p.position?.x ?? this._playerSnap.x;
    this._playerSnap.y = p.y ?? p.position?.y ?? 0;
    this._playerSnap.z = p.z ?? p.position?.z ?? this._playerSnap.z;
    this._playerSnap.vx = p.vx ?? p.velocity?.x ?? 0;
    this._playerSnap.vz = p.vz ?? p.velocity?.z ?? 0;
    this._playerSnap.radius = p.radius ?? 0.48;
    if (typeof p.isAlive === 'boolean') this._playerSnap.isAlive = p.isAlive;
    if (typeof p.isInvulnerable === 'boolean') this._playerSnap.isInvulnerable = p.isInvulnerable;
  }

  _playClip(enemy, clipName, fadeSec = 0.1, timeScale = 1.0) {
    const nextAction = enemy.actions.get(clipName) || enemy.actions.get('CombatIdle') || enemy.actions.get('Idle');
    if (!nextAction) {
      enemy.activeClipName = clipName;
      return;
    }

    const isOneShot = ONE_SHOT_CLIPS.has(clipName);
    if (enemy.activeAction === nextAction && !isOneShot) {
      nextAction.timeScale = timeScale;
      return;
    }

    nextAction.enabled = true;
    nextAction.reset();
    nextAction.setEffectiveWeight(1.0);
    nextAction.timeScale = timeScale;
    nextAction.play();

    if (enemy.activeAction && enemy.activeAction !== nextAction) {
      enemy.activeAction.crossFadeTo(nextAction, fadeSec, false);
    }

    enemy.activeAction = nextAction;
    enemy.activeClipName = clipName;
  }

  _setActiveActionTimeScale(enemy, timeScale) {
    if (enemy.activeAction) {
      enemy.activeAction.timeScale = timeScale;
    }
  }

  _getWindupDurationSec(enemy) {
    if (enemy.attackKind === 'Roar') return (enemy.stats.chargeMs || 680) * 0.001;
    if (enemy.attackKind === 'TailWhip') return 0.44;
    if (enemy.attackKind === 'Pounce') return 0.50;
    return (enemy.stats.windupMs || 520) * 0.001;
  }

  _getAimLockSec(enemy) {
    if (enemy.attackKind === 'Roar') return (enemy.stats.aimLockMs || 480) * 0.001;
    if (enemy.attackKind === 'TailWhip') return 0.30;
    if (enemy.attackKind === 'Pounce') return 0.34;
    return (enemy.stats.aimLockMs || 340) * 0.001;
  }

  _getAttackActiveSec(enemy) {
    if (enemy.attackKind === 'Roar') return (enemy.stats.volleyMs || 220) * 0.001;
    if (enemy.attackKind === 'TailWhip') return 0.28;
    if (enemy.attackKind === 'Pounce') return 0.30;
    if (enemy.attackKind === 'AttackFlurry') return 0.34;
    return (enemy.stats.lungeMs || 240) * 0.001;
  }

  _emitAttackTelegraph(enemy, progress, durationSec) {
    const stats = enemy.stats;
    if (enemy.attackKind === 'TailWhip') {
      this._emitTelegraph(enemy, {
        id: enemy.telegraphId,
        shape: 'circle',
        x: enemy.x,
        z: enemy.z,
        yaw: enemy.yaw,
        radius: 2.55,
        length: 0,
        angleRad: Math.PI * 2,
        durationSec,
        progress,
        colorHex: '#FF3366',
      });
    } else if (enemy.attackKind === 'Roar') {
      this._emitTelegraph(enemy, {
        id: enemy.telegraphId,
        shape: 'line',
        x: enemy.x,
        z: enemy.z,
        yaw: enemy.yaw,
        radius: (stats.telegraphWidth || 0.7) * 0.5,
        length: stats.telegraphLength || 11.0,
        angleRad: 0,
        durationSec,
        progress,
        colorHex: '#FF3377',
      });
    } else {
      const width = enemy.attackKind === 'AttackFlurry' ? 1.45 : (stats.telegraphWidth || 1.1);
      const length = enemy.attackKind === 'Pounce' ? 4.8 : (stats.telegraphLength || 4.2);
      this._emitTelegraph(enemy, {
        id: enemy.telegraphId,
        shape: 'line',
        x: enemy.x,
        z: enemy.z,
        yaw: enemy.yaw,
        radius: width * 0.5,
        length,
        angleRad: 0,
        durationSec,
        progress,
        colorHex: '#FF3366',
      });
    }
  }

  _emitTelegraph(enemy, cfg) {
    if (!this._bus) return;
    const p = this._telegraphPayload;
    p.id = cfg.id;
    p.shape = cfg.shape;
    p.x = cfg.x;
    p.z = cfg.z;
    p.yaw = cfg.yaw;
    p.radius = cfg.radius;
    p.length = cfg.length;
    p.angleRad = cfg.angleRad;
    p.durationSec = cfg.durationSec;
    p.progress = cfg.progress;
    p.colorHex = cfg.colorHex;
    this._bus.emit(EVENTS.ENEMY_TELEGRAPH, p);
  }

  _cancelEnemyTelegraph(enemy) {
    if (!enemy.telegraphActive) return;
    enemy.telegraphActive = false;
    if (this._bus && enemy.telegraphId) {
      this._cancelTelegraphPayload.id = enemy.telegraphId;
      this._bus.emit(EVENTS.ENEMY_TELEGRAPH_CANCEL, this._cancelTelegraphPayload);
    }
  }

  _fireHoundVolley(enemy) {
    const stats = enemy.stats;
    const spreadAngles = enemy.isElite ? [-0.26, 0, 0.26] : [0];
    const originX = enemy.x + enemy.attackDirX * 0.7;
    const originY = enemy.y + enemy.height * 0.68;
    const originZ = enemy.z + enemy.attackDirZ * 0.7;
    const baseYaw = Math.atan2(enemy.attackDirX, enemy.attackDirZ);
    const speed = stats.projectileSpeed || 9.5;
    const radius = stats.projectileRadius || 0.32;
    const damage = stats.attackDamage || 9;

    for (let i = 0; i < spreadAngles.length; i++) {
      const yaw = wrapAngle(baseYaw + spreadAngles[i]);
      const dirX = Math.sin(yaw);
      const dirZ = Math.cos(yaw);

      if (this._projectileManager) {
        if (typeof this._projectileManager.spawnEnemyOrb === 'function') {
          this._projectileManager.spawnEnemyOrb({
            casterId: enemy.id,
            x: originX,
            y: originY,
            z: originZ,
            dirX,
            dirZ,
            speed,
            radius,
            damage,
            colorHex: PALETTES.mirror.spawnMagenta,
          });
        } else if (typeof this._projectileManager.spawn === 'function') {
          this._projectileManager.spawn({
            type: 'shadow_orb',
            team: 'enemy',
            ownerId: enemy.id,
            x: originX,
            y: originY,
            z: originZ,
            dirX,
            dirZ,
            speed,
            radius,
            damage,
          });
        }
      }

      if (this._bus) {
        const sp = this._spellPayload;
        sp.casterId = enemy.id;
        sp.spellId = 'shadow_orb';
        sp.x = originX;
        sp.y = originY;
        sp.z = originZ;
        sp.dirX = dirX;
        sp.dirZ = dirZ;
        sp.speed = speed;
        sp.radius = radius;
        sp.damage = damage;
        this._bus.emit(EVENTS.COMBAT_SPELL_CAST, sp);
      }
    }
  }

  _checkMeleeHitPlayer(enemy, range, arcRad, damage, knockback) {
    const p = this._playerSnap;
    if (!p.isAlive) return false;

    const dx = p.x - enemy.x;
    const dz = p.z - enemy.z;
    const maxDist = range + (p.radius || 0.48);
    const distSq = dx * dx + dz * dz;
    if (distSq > maxDist * maxDist) return false;

    if (arcRad < Math.PI * 1.99 && distSq > 1e-4) {
      const toYaw = Math.atan2(dx, dz);
      if (Math.abs(angleDiff(enemy.yaw, toYaw)) > arcRad * 0.5) {
        return false;
      }
    }

    enemy.attackHitApplied = true;
    const dist = Math.sqrt(distSq) || 1;
    const nx = dx / dist;
    const nz = dz / dist;

    if (this._combatSystem && typeof this._combatSystem.applyPlayerDamage === 'function') {
      this._combatSystem.applyPlayerDamage(damage, {
        attackerId: enemy.id,
        sourceX: enemy.x,
        sourceZ: enemy.z,
        tier: 'small',
      });
    } else if (this._combatSystem && typeof this._combatSystem.damagePlayer === 'function') {
      this._combatSystem.damagePlayer({
        attackerId: enemy.id,
        damage,
        sourceX: enemy.x,
        sourceZ: enemy.z,
        dirX: nx,
        dirZ: nz,
        knockback,
        tier: 'small',
      });
    } else if (this._bus) {
      const payload = this._enemyHitPlayerPayload;
      payload.attackerId = enemy.id;
      payload.damage = damage;
      payload.x = p.x;
      payload.y = p.y + 0.8;
      payload.z = p.z;
      payload.dirX = nx;
      payload.dirZ = nz;
      payload.knockback = knockback;
      this._bus.emit(EVENTS.COMBAT_HIT, payload);
    }
    return true;
  }

  _updateHeadWorldPos(enemy) {
    if (enemy.headBone) {
      enemy.headBone.getWorldPosition(this._tmpHeadWorld);
      if (
        Number.isFinite(this._tmpHeadWorld.x) &&
        Number.isFinite(this._tmpHeadWorld.y) &&
        Number.isFinite(this._tmpHeadWorld.z) &&
        this._tmpHeadWorld.y > enemy.y + 0.35
      ) {
        enemy.headWorldPos.copy(this._tmpHeadWorld);
        return;
      }
    }
    enemy.headWorldPos.set(enemy.x, enemy.y + enemy.height * 0.88, enemy.z);
  }

  _emitStagger(enemy, active, durationSec) {
    if (!this._bus) return;
    const p = this._staggerPayload;
    p.id = enemy.id;
    p.durationSec = durationSec;
    p.x = enemy.x;
    p.y = enemy.y;
    p.z = enemy.z;
    p.headY = enemy.headWorldPos.y + 0.32;
    p.active = active;
    this._bus.emit(EVENTS.ENEMY_STAGGERED, p);
  }

  _emitVfx(type, x, y, z, yaw, colorHex, scale, count) {
    if (!this._bus) return;
    const v = this._vfxPayload;
    v.type = type;
    v.x = x;
    v.y = y;
    v.z = z;
    v.yaw = yaw;
    v.colorHex = colorHex;
    v.scale = scale;
    v.count = count;
    this._bus.emit(EVENTS.VFX_SPAWN, v);
  }

  _spawnEnemyLoot(enemy) {
    if (!this._bus) return;
    const lp = this._lootPayload;
    // Guaranteed gold coin drop
    lp.type = 'gold';
    lp.rarity = enemy.isElite ? 'rare' : 'common';
    lp.value = enemy.stats.goldDrop || 12;
    lp.x = enemy.x;
    lp.y = enemy.y + 0.45;
    lp.z = enemy.z;
    this._bus.emit(EVENTS.LOOT_SPAWNED, lp);

    // Bonus heart or mana orb drop for Acornia arena sustain
    const dropRoll = (enemy._slotSeed + enemy.attackCount) % 1.0;
    lp.type = dropRoll < 0.55 ? 'heal' : 'mana';
    lp.rarity = 'common';
    lp.value = lp.type === 'heal'
      ? (this._combatCfg.destructibles?.healAmount || 25)
      : (this._combatCfg.destructibles?.manaAmount || 20);
    lp.x = enemy.x + 0.35;
    lp.y = enemy.y + 0.5;
    lp.z = enemy.z - 0.25;
    this._bus.emit(EVENTS.LOOT_SPAWNED, lp);
  }

  _releaseEnemy(enemy) {
    if (enemy.inPool) return;
    const idx = this._activeList.indexOf(enemy);
    if (idx !== -1) {
      const lastIdx = this._activeList.length - 1;
      if (idx !== lastIdx) {
        this._activeList[idx] = this._activeList[lastIdx];
      }
      this._activeList.pop();
    }
    this._activeById.delete(enemy.id);

    const pool = this._pools.get(enemy.archetype);
    if (pool) {
      pool.release(enemy);
    } else {
      this._deactivateEnemy(enemy);
    }
  }

  _deactivateEnemy(enemy) {
    this._cancelEnemyTelegraph(enemy);
    if (enemy.staggered) {
      enemy.staggered = false;
      enemy.isStaggered = false;
      this._emitStagger(enemy, false, 0);
    }
    enemy.isAlive = false;
    enemy.alive = false;
    enemy.isDead = true;
    enemy.isTargetable = false;
    enemy.inPool = true;
    enemy.root.visible = false;
    if (enemy.localDizzyHalo) enemy.localDizzyHalo.visible = false;
    enemy.animPivot.position.set(0, 0, 0);
    enemy.animPivot.rotation.set(0, 0, 0);
    enemy.animPivot.scale.set(1, 1, 1);
    enemy.spring.reset();
    this._applyHitFlashUniform(enemy, 0, COLOR_WHITE);
    this._applyDissolveUniform(enemy, 0);
  }

  /**
   * Clear all living enemies (e.g., on Boss defeat with poof, or quiet reset).
   * @param {boolean} [withPoof=false]
   */
  clearAllEnemies(withPoof = false) {
    for (let i = this._activeList.length - 1; i >= 0; i--) {
      const e = this._activeList[i];
      if (withPoof && e.isAlive) {
        e.hp = 0;
        e.fsm.forceTransition(ENEMY_STATES.DEAD, e);
      } else {
        this._releaseEnemy(e);
      }
    }
  }

  // ---- Telemetry & Query API ----

  /**
   * Return array of currently active enemy instances (including spawning/dying until pooled).
   * CombatSystem can filter by `e.isAlive && e.isTargetable`.
   */
  getActiveEnemies() {
    return this._activeList;
  }

  getLivingEnemyCount() {
    let n = 0;
    for (let i = 0; i < this._activeList.length; i++) {
      if (this._activeList[i].isAlive) n += 1;
    }
    return n;
  }

  getEnemyById(id) {
    return this._activeById.get(id) || null;
  }

  /**
   * Zero-GC mixer telemetry array for `RuntimeBridge` (`window.__QA__.getState().mixers`).
   */
  getMixersTelemetry() {
    const out = this._mixersTelemetry;
    const list = this._activeList;
    out.length = list.length;
    for (let i = 0; i < list.length; i++) {
      const e = list[i];
      let row = out[i];
      if (!row) {
        row = {
          id: '',
          archetype: '',
          time: 0,
          activeClip: null,
          weight: 0,
          boneCount: 0,
          state: '',
          hasSkeletalClips: false,
        };
        out[i] = row;
      }
      row.id = e.id;
      row.archetype = e.archetype;
      row.time = e.mixer.time;
      row.activeClip = e.activeClipName;
      row.weight = e.activeAction ? e.activeAction.getEffectiveWeight() : 0;
      row.boneCount = e.boneCount;
      row.state = e.state;
      row.hasSkeletalClips = e.hasSkeletalClips;
    }
    return out;
  }

  /**
   * Zero-GC enemy state snapshot for `RuntimeBridge` (`window.__QA__.getState().enemies`).
   */
  getEnemiesTelemetry() {
    const out = this._enemiesTelemetry;
    const list = this._activeList;
    out.length = list.length;
    for (let i = 0; i < list.length; i++) {
      const e = list[i];
      let row = out[i];
      if (!row) {
        row = {
          id: '',
          archetype: '',
          state: '',
          hp: 0,
          maxHp: 0,
          staggered: false,
          pos: { x: 0, y: 0, z: 0 },
        };
        out[i] = row;
      }
      row.id = e.id;
      row.archetype = e.archetype;
      row.state = e.state;
      row.hp = e.hp;
      row.maxHp = e.maxHp;
      row.staggered = e.staggered;
      row.pos.x = e.x;
      row.pos.y = e.y;
      row.pos.z = e.z;
    }
    return out;
  }

  /**
   * Clean replay reset: returns all active enemies to pool without leaking GPU resources.
   */
  reset() {
    this.clearAllEnemies(false);
    this._waveSpawnedOnce = false;
    this._waveCleared = false;
    this._bossDefeated = false;
    this._mirrorActive = false;
    this._activeWorld = WORLD_IDS.LIGHT_SANCTUARY;
    this._rootGroup.visible = false;
    this._playerSnap.isAlive = true;
    this._playerSnap.isInvulnerable = false;
  }

  _disposeEnemyInstance(enemy) {
    enemy.mixer.stopAllAction();
    enemy.mixer.uncacheRoot(enemy.modelScene);

    // Dispose cloned per-instance materials (never shared asset textures)
    for (let i = 0; i < enemy.clonedMaterials.length; i++) {
      enemy.clonedMaterials[i]?.dispose?.();
    }
    enemy.clonedMaterials.length = 0;

    // Dispose fallback procedural geometry if created locally
    if (enemy.isFallbackModel) {
      enemy.modelScene.traverse((n) => {
        if (n.isMesh) {
          n.geometry?.dispose?.();
        }
      });
    }

    if (enemy.localDizzyHalo) {
      enemy.localDizzyHalo.traverse((n) => {
        if (n.isMesh) {
          n.geometry?.dispose?.();
          n.material?.dispose?.();
        }
      });
    }

    if (enemy.root.parent) {
      enemy.root.parent.remove(enemy.root);
    }
  }

  /**
   * Full teardown for scene disposal.
   */
  dispose() {
    for (let i = 0; i < this._unsubs.length; i++) {
      this._unsubs[i]?.();
    }
    this._unsubs.length = 0;

    this.clearAllEnemies(false);
    for (const pool of this._pools.values()) {
      pool.dispose();
    }
    this._pools.clear();

    if (this._rootGroup.parent) {
      this._rootGroup.parent.remove(this._rootGroup);
    }
  }
}

export default EnemyManager;
