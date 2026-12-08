/**
 * BossController — Multi-Phase Shadowfell Mirror Warden `Malakor` (`mirror_boss_knight`).
 *
 * Implements Acornia: Mirror Worlds Traits #7, #8, #9 & #10:
 * - 4K PBR rigged `mirror_boss_knight` + socketed `boss_shadow_greatsword` (RightHand)
 * - Exact 11 canonical skeletal clips: CombatIdle, Walk, Run, Cleave, GroundSlam,
 *   LeapSlam, WhirlwindSpin, SummonCast, Phase2Roar, ShieldBreakStagger, Death
 * - Phase 1 (100%–50% HP): Coral-pink `#FF6B8B` Fresnel Voronoi energy barrier anchored
 *   to `mixamorigSpine2` whose `uCrackAmount` spiderwebs glowing Voronoi cracks as shield HP
 *   drops; summons Shadow Goblin + Drake Hound waves via magenta spawn rings; projects floor
 *   telegraphs detonating into golden shockwave rings + translucent Fresnel explosion domes;
 *   breaking shield (`BOSS_SHIELD_SHATTERED`) explodes spinning crystal glass shards + 95ms
 *   hitstop + 3.5s kneeling `ShieldBreakStagger` with orbiting yellow dizzy-star halo!
 * - Phase 2 (< 50% HP): Invulnerable `Phase2Roar` (1.2s core beat), hot magenta/cyan rim
 *   surge, telegraphed `LeapSlam`, `WhirlwindSpin`, fast `GroundSlam`, and spiral Shadow Orb
 *   barrages!
 * - Defeat: Dramatic `Death` clip + golden-edge dissolve (`uDissolve`) + `BOSS_DEFEATED`
 *   emitting rear-rim chest coordinates to trigger the Victory Chest Dolly & Vine Shatter!
 * - Deterministic QA hooks: `shatterShield()`, `forcePhase2()`, `defeatForTest()`,
 *   `getTelemetry()`, `getMixerTelemetry()`.
 */

import * as THREE from 'three';
import { EVENTS } from '../core/EventBus.js';
import {
  ASSETS,
  COLLISION_LAYERS,
  COMBAT_CONFIG,
  MATERIAL_ROLE_PRESETS,
  PALETTES,
  UI_TEXT_TR,
  VFX_CONFIG,
  WORLD_IDS,
  WORLD_LAYOUT,
} from '../data/gameConfig.js';
import { SquashSpring, StateMachine } from './StateMachine.js';
import {
  angleDiff,
  clampToArena,
  moveTowardsAngle,
  wrapAngle,
} from './Steering.js';

export const BOSS_STATES = Object.freeze({
  INACTIVE: 'INACTIVE',
  ARENA_INTRO: 'ARENA_INTRO',
  PHASE_1: 'PHASE_1',
  P1_PACE: 'P1_PACE',
  P1_CLEAVE: 'P1_CLEAVE',
  P1_GROUND_SLAM: 'P1_GROUND_SLAM',
  P1_ARCANE_VOLLEY: 'P1_ARCANE_VOLLEY',
  P1_MINION_SUMMON: 'P1_MINION_SUMMON',
  STAGGER_VULNERABLE: 'STAGGER_VULNERABLE',
  PHASE2_ENRAGE: 'PHASE2_ENRAGE',
  PHASE_2: 'PHASE_2',
  P2_PACE: 'P2_PACE',
  P2_LEAP_SLAM: 'P2_LEAP_SLAM',
  P2_WHIRLWIND_SPIN: 'P2_WHIRLWIND_SPIN',
  P2_SPIRAL_BARRAGE: 'P2_SPIRAL_BARRAGE',
  P2_GROUND_SLAM: 'P2_GROUND_SLAM',
  STAGGER_VULNERABLE_P2: 'STAGGER_VULNERABLE_P2',
  BOSS_DEFEATED: 'BOSS_DEFEATED',
});

const ONE_SHOT_CLIPS = new Set([
  'Cleave',
  'GroundSlam',
  'LeapSlam',
  'SummonCast',
  'Phase2Roar',
  'Death',
]);

const COLOR_WHITE = new THREE.Color('#ffffff');
const COLOR_RECOIL_RED = new THREE.Color('#ff4466');
const COLOR_CRIT_GOLD = new THREE.Color('#fff3a0');
const COLOR_REDUCED_WARM = new THREE.Color('#ffc78c');
const COLOR_DISSOLVE_GOLD = new THREE.Color('#ffd84d');
const COLOR_PHASE2_MAGENTA = new THREE.Color(PALETTES.mirror.rimMagenta);
const COLOR_PHASE2_CYAN = new THREE.Color(PALETTES.mirror.rimCyan);
const COLOR_PHASE2_BLEND = new THREE.Color();

const BOSS_COLLISION_MASK = COLLISION_LAYERS.WORLD | COLLISION_LAYERS.PROP;
const TIME_WRAP_SEC = VFX_CONFIG.timeWrapSec || 600.0;

// ---- Coral-Pink #FF6B8B Fresnel Voronoi Energy Barrier Shaders (WebGL2 GLSL ES 3.00 safe) ----

const SHIELD_VERT_GLSL = /* glsl */ `
varying vec3 vNormalView;
varying vec3 vViewPos;
varying vec3 vLocalPos;

void main() {
  vLocalPos = position;
  vec4 mvPos = modelViewMatrix * vec4(position, 1.0);
  vViewPos = -mvPos.xyz;
  vNormalView = normalize(normalMatrix * normal);
  gl_Position = projectionMatrix * mvPos;
}
`;

const SHIELD_FRAG_GLSL = /* glsl */ `
uniform float uTime;
uniform float uCrackAmount;
uniform float uHitPulse;
uniform float uOpacity;
uniform vec3 uBaseColor;
uniform vec3 uRimColor;
uniform vec3 uCrackColor;

varying vec3 vNormalView;
varying vec3 vViewPos;
varying vec3 vLocalPos;

vec3 voronoiHash33(vec3 p) {
  p = vec3(
    dot(p, vec3(127.1, 311.7, 74.7)),
    dot(p, vec3(269.5, 183.3, 246.1)),
    dot(p, vec3(113.5, 271.9, 124.6))
  );
  return fract(sin(p) * 43758.5453123);
}

// Returns vec2(F1, F2 - F1) for razor-crisp spiderwebbed Voronoi crystal fracture lines
vec2 voronoiCracks3D(vec3 x) {
  vec3 n = floor(x);
  vec3 f = fract(x);
  float f1 = 8.0;
  float f2 = 8.0;

  for (int k = -1; k <= 1; k++) {
    for (int j = -1; j <= 1; j++) {
      for (int i = -1; i <= 1; i++) {
        vec3 g = vec3(float(i), float(j), float(k));
        vec3 o = voronoiHash33(n + g);
        vec3 r = g + o - f;
        float d = dot(r, r);
        if (d < f1) {
          f2 = f1;
          f1 = d;
        } else if (d < f2) {
          f2 = d;
        }
      }
    }
  }
  return vec2(sqrt(f1), sqrt(f2) - sqrt(f1));
}

void main() {
  vec3 N = normalize(vNormalView);
  vec3 V = normalize(vViewPos);
  float ndotv = clamp(abs(dot(N, V)), 0.0, 1.0);
  float fresnel = pow(1.0 - ndotv, 2.25);

  // Subtle hex-wave energy shimmer
  float shimmer = 0.85 + 0.15 * sin(vLocalPos.y * 5.0 - uTime * 3.6 + vLocalPos.x * 2.5);

  // Glowing spiderweb Voronoi fracture lines driven by uCrackAmount [0..1]
  float crackMask = 0.0;
  float fractureTint = 0.0;
  if (uCrackAmount > 0.01) {
    vec3 p = normalize(vLocalPos) * 3.4;
    vec2 vor = voronoiCracks3D(p);
    float edgeDist = vor.y;
    float crackWidth = mix(0.025, 0.095, uCrackAmount);
    float primaryCrack = 1.0 - smoothstep(0.0, crackWidth, edgeDist);

    // Secondary finer spiderweb branches appear above 0.45 crack level (softened for Boss silhouette clarity)
    vec2 vorFine = voronoiCracks3D(p * 2.1 + vec3(4.3, 1.7, 2.9));
    float fineCrack = (1.0 - smoothstep(0.0, crackWidth * 0.65, vorFine.y)) * smoothstep(0.35, 0.75, uCrackAmount);

    crackMask = clamp(primaryCrack + fineCrack * 0.42, 0.0, 1.0);
    // Slight dark shatter seam beside glowing HDR crack core
    fractureTint = (1.0 - smoothstep(crackWidth, crackWidth + 0.08, edgeDist)) * uCrackAmount;
  }

  // Alarm flicker when shield is critically cracked (> 65%)
  float criticalAlarm = smoothstep(0.60, 0.95, uCrackAmount);
  float flicker = 1.0 + criticalAlarm * (0.28 * sin(uTime * 28.0));

  vec3 shellCol = mix(uBaseColor, uRimColor * 1.65, fresnel) * shimmer * flicker;
  shellCol = mix(shellCol, vec3(0.18, 0.04, 0.14), fractureTint * 0.35);
  shellCol += uCrackColor * crackMask * (1.85 + uCrackAmount * 1.05);
  shellCol += vec3(1.0, 0.96, 0.98) * uHitPulse * 1.65;

  float baseAlpha = (0.12 + fresnel * 0.68 + crackMask * 0.52 + uHitPulse * 0.35) * uOpacity;
  gl_FragColor = vec4(shellCol, clamp(baseAlpha, 0.0, 0.96));
  #include <tonemapping_fragment>
  #include <colorspace_fragment>
}
`;

/**
 * Find bone or named marker matching regex pattern.
 */
function findSocketBone(root, patternStr) {
  if (!root || !patternStr) return null;
  let re;
  try {
    re = new RegExp(patternStr, 'i');
  } catch {
    return null;
  }
  let foundBone = null;
  let fallback = null;
  root.traverse((n) => {
    if (foundBone) return;
    if (!n.name) return;
    if (re.test(n.name)) {
      if (n.isBone) foundBone = n;
      else if (!fallback) fallback = n;
    }
  });
  return foundBone || fallback;
}

/**
 * Normalize clips from Array, Map, or Object into canonical clip map.
 */
function indexClipMap(rawClips, canonicalNames = []) {
  /** @type {Map<string, THREE.AnimationClip>} */
  const map = new Map();
  if (!rawClips) return map;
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
      const clip = rawClips[keys[i]];
      if (clip) {
        map.set(keys[i], clip);
        list.push(clip);
      }
    }
  }
  for (let i = 0; i < canonicalNames.length; i++) {
    const canon = canonicalNames[i];
    if (map.has(canon)) continue;
    const lc = canon.toLowerCase();
    for (let j = 0; j < list.length; j++) {
      const cn = (list[j].name || '').toLowerCase();
      if (cn === lc || cn.endsWith(lc) || cn.includes(lc)) {
        map.set(canon, list[j]);
        break;
      }
    }
  }
  return map;
}

/**
 * Stylized procedural fallback Armored Dark Mirror Knight (used only if GLB absent),
 * exposing `mixamorigSpine2`, `mixamorigHead`, and `mixamorigRightHand`.
 */
function createFallbackBossModel(targetHeight) {
  const group = new THREE.Group();
  group.name = 'fallback_mirror_boss_knight';

  const armorMat = new THREE.MeshStandardMaterial({
    color: 0x262040,
    roughness: 0.38,
    metalness: 0.55,
  });
  const goldMat = new THREE.MeshStandardMaterial({
    color: 0xd9a74a,
    roughness: 0.3,
    metalness: 0.72,
  });
  const coreMat = new THREE.MeshStandardMaterial({
    color: 0xff3377,
    emissive: 0xff3377,
    emissiveIntensity: 1.5,
    roughness: 0.2,
  });
  const cyanMat = new THREE.MeshStandardMaterial({
    color: 0x4ce8ff,
    emissive: 0x4ce8ff,
    emissiveIntensity: 1.6,
    roughness: 0.2,
  });

  // Armored greaves
  const legGeo = new THREE.CylinderGeometry(0.18, 0.22, targetHeight * 0.38, 8);
  const legL = new THREE.Mesh(legGeo, armorMat);
  legL.position.set(-0.28, targetHeight * 0.19, 0);
  legL.castShadow = true;
  const legR = legL.clone();
  legR.position.x = 0.28;
  group.add(legL, legR);

  // Chestplate (`mixamorigSpine2` shield anchor!)
  const spine2 = new THREE.Group();
  spine2.name = 'mixamorigSpine2';
  spine2.position.set(0, targetHeight * 0.58, 0);
  group.add(spine2);

  const chest = new THREE.Mesh(new THREE.CylinderGeometry(0.56, 0.42, targetHeight * 0.36, 8), armorMat);
  chest.castShadow = true;
  chest.receiveShadow = true;
  spine2.add(chest);

  const mirrorCore = new THREE.Mesh(new THREE.OctahedronGeometry(0.22, 0), coreMat);
  mirrorCore.position.set(0, 0.05, 0.45);
  spine2.add(mirrorCore);

  // Spiked pauldrons
  const pauldronGeo = new THREE.DodecahedronGeometry(0.32, 0);
  const pauldronL = new THREE.Mesh(pauldronGeo, goldMat);
  pauldronL.position.set(-0.68, 0.22, 0);
  pauldronL.castShadow = true;
  const pauldronR = pauldronL.clone();
  pauldronR.position.x = 0.68;
  spine2.add(pauldronL, pauldronR);

  // Horned Crowned Visor Helm (`mixamorigHead` dizzy-star halo anchor!)
  const head = new THREE.Group();
  head.name = 'mixamorigHead';
  head.position.set(0, targetHeight * 0.86, 0);
  group.add(head);

  const helm = new THREE.Mesh(new THREE.DodecahedronGeometry(0.32, 0), armorMat);
  helm.castShadow = true;
  head.add(helm);

  const visor = new THREE.Mesh(new THREE.BoxGeometry(0.34, 0.08, 0.12), cyanMat);
  visor.position.set(0, 0.02, 0.28);
  head.add(visor);

  const hornGeo = new THREE.ConeGeometry(0.08, 0.46, 5);
  const hornL = new THREE.Mesh(hornGeo, goldMat);
  hornL.position.set(-0.26, 0.28, 0);
  hornL.rotation.z = 0.45;
  const hornR = new THREE.Mesh(hornGeo, goldMat);
  hornR.position.set(0.26, 0.28, 0);
  hornR.rotation.z = -0.45;
  head.add(hornL, hornR);

  // Right Hand weapon socket (`mixamorigRightHand`)
  const rightHand = new THREE.Object3D();
  rightHand.name = 'mixamorigRightHand';
  rightHand.position.set(-0.78, targetHeight * 0.52, 0.28);
  group.add(rightHand);

  return group;
}

/**
 * Create the Coral-Pink `#FF6B8B` Fresnel Voronoi Energy Barrier Dome + floor ring.
 */
function createVoronoiShieldVisual(shieldRadius) {
  const group = new THREE.Group();
  group.name = 'boss_voronoi_shield';
  group.visible = false;

  const uniforms = {
    uTime: { value: 0.0 },
    uCrackAmount: { value: 0.0 },
    uHitPulse: { value: 0.0 },
    uOpacity: { value: 0.86 },
    uBaseColor: { value: new THREE.Color(PALETTES.mirror.bossShieldCoral) },
    uRimColor: { value: new THREE.Color('#ffd4e2') },
    uCrackColor: { value: new THREE.Color('#fff5cc') },
  };

  const domeGeo = new THREE.IcosahedronGeometry(shieldRadius, 3);
  const domeMat = new THREE.ShaderMaterial({
    vertexShader: SHIELD_VERT_GLSL,
    fragmentShader: SHIELD_FRAG_GLSL,
    uniforms,
    transparent: true,
    depthWrite: false,
    side: THREE.DoubleSide,
  });
  const domeMesh = new THREE.Mesh(domeGeo, domeMat);
  domeMesh.name = 'boss_voronoi_dome';
  domeMesh.renderOrder = 5;
  group.add(domeMesh);

  // Ground energy intersection ring
  const ringGeo = new THREE.RingGeometry(shieldRadius * 0.88, shieldRadius * 1.04, 40);
  ringGeo.rotateX(-Math.PI * 0.5);
  const ringMat = new THREE.MeshBasicMaterial({
    color: PALETTES.mirror.bossShieldCoral,
    transparent: true,
    opacity: 0.55,
    depthWrite: false,
    side: THREE.DoubleSide,
    blending: THREE.AdditiveBlending,
  });
  const floorRing = new THREE.Mesh(ringGeo, ringMat);
  floorRing.name = 'boss_shield_floor_ring';
  floorRing.position.y = 0.045;
  floorRing.renderOrder = 3;
  group.add(floorRing);

  return { group, domeMesh, domeMat, floorRing, ringMat, uniforms };
}

/**
 * Built-in fallback orbiting yellow dizzy-star stun halo for Malakor's head.
 */
function createBossDizzyHalo() {
  const halo = new THREE.Group();
  halo.name = 'boss_dizzy_halo';
  halo.visible = false;

  const radius = 0.62;
  const ringGeo = new THREE.TorusGeometry(radius, 0.03, 6, 24);
  const ringMat = new THREE.MeshBasicMaterial({
    color: 0xffd84d,
    transparent: true,
    opacity: 0.78,
    depthWrite: false,
  });
  const ring = new THREE.Mesh(ringGeo, ringMat);
  ring.rotation.x = Math.PI * 0.5 + 0.15;
  halo.add(ring);

  const starGeo = new THREE.OctahedronGeometry(0.13, 0);
  const starMat = new THREE.MeshBasicMaterial({
    color: 0xffe047,
    depthWrite: false,
  });
  for (let i = 0; i < 3; i++) {
    const a = (i / 3) * Math.PI * 2;
    const star = new THREE.Mesh(starGeo, starMat);
    star.scale.set(1.0, 1.4, 0.55);
    star.position.set(Math.cos(a) * radius, 0.06, Math.sin(a) * radius);
    halo.add(star);
  }

  return halo;
}

/**
 * Lightweight pre-allocated spinning pink/white crystal glass shard burst pool
 * (renders cleanly on shield shatter even when external VFXManager is absent).
 */
function createLocalGlassShardBurst(count = 24) {
  const geo = new THREE.ConeGeometry(0.16, 0.42, 4);
  const mat = new THREE.MeshBasicMaterial({
    color: 0xff9eb8,
    transparent: true,
    opacity: 0.9,
    depthWrite: false,
    blending: THREE.AdditiveBlending,
    side: THREE.DoubleSide,
  });
  const mesh = new THREE.InstancedMesh(geo, mat, count);
  mesh.name = 'boss_shield_glass_shards';
  mesh.visible = false;
  mesh.frustumCulled = false;

  const shards = new Array(count);
  for (let i = 0; i < count; i++) {
    shards[i] = {
      x: 0,
      y: 0,
      z: 0,
      vx: 0,
      vy: 0,
      vz: 0,
      rx: 0,
      ry: 0,
      rz: 0,
      vrx: 0,
      vry: 0,
      vrz: 0,
      scale: 1,
    };
  }
  return { mesh, geo, mat, shards, active: false, elapsed: 0, duration: 0.85 };
}

export class BossController {
  /**
   * @param {object} [options]
   * @param {import('../core/EventBus.js').EventBus | null} [options.bus=null]
   * @param {object} [options.config=COMBAT_CONFIG]
   * @param {THREE.Object3D | null} [options.parent=null]
   * @param {object | null} [options.assetLoader=null]
   * @param {object | null} [options.materialEnhancer=null]
   * @param {object | null} [options.collisionSystem=null]
   * @param {object | null} [options.projectileManager=null]
   * @param {object | null} [options.enemyManager=null]
   * @param {object | null} [options.hitstopManager=null]
   * @param {object | null} [options.vfxManager=null]
   * @param {object | null} [options.combatSystem=null]
   * @param {() => any} [options.getPlayer=null]
   * @param {boolean | 'auto'} [options.ownShieldVisual='auto']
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
    enemyManager = null,
    hitstopManager = null,
    vfxManager = null,
    combatSystem = null,
    getPlayer = null,
    ownShieldVisual = 'auto',
    useLocalStaggerHalo = 'auto',
  } = {}) {
    this._bus = bus;
    this._combatCfg = config?.COMBAT_CONFIG || config || COMBAT_CONFIG;
    this._bossCfg = this._combatCfg.boss || COMBAT_CONFIG.boss;
    this._layout = config?.WORLD_LAYOUT || WORLD_LAYOUT;
    this._parent = parent;
    this._assetLoader = assetLoader;
    this._materialEnhancer = materialEnhancer;
    this._collisionSystem = collisionSystem;
    this._projectileManager = projectileManager;
    this._enemyManager = enemyManager;
    this._hitstopManager = hitstopManager;
    this._vfxManager = vfxManager;
    this._combatSystem = combatSystem;
    this._getPlayer = typeof getPlayer === 'function' ? getPlayer : null;
    this._ownShieldVisual = ownShieldVisual;
    this._useLocalStaggerHalo = useLocalStaggerHalo;

    // Canonical identity & public hurtbox fields (100% compatible with ProjectileManager & CombatSystem)
    this.id = this._bossCfg.id || 'mirror_boss_knight';
    this.nameTr = this._bossCfg.nameTr || 'Malakor, Ayna Muhafızı';
    this.isBoss = true;
    this.active = false;
    this.alive = false;
    this.isAlive = false;
    this.defeated = false;
    this.isDefeated = false;
    this.isTargetable = false;

    const spawn = this._layout.mirror?.bossSpawn || { x: 0, y: 0, z: -2.5, rotationY: 0 };
    this._spawnPos = spawn;
    this._arenaRadius = this._layout.mirrorArenaCombatRadius || 12.6;

    this.x = spawn.x;
    this.y = spawn.y || 0;
    this.z = spawn.z;
    this.prevX = this.x;
    this.prevZ = this.z;
    this.vx = 0;
    this.vz = 0;
    this.yaw = spawn.rotationY || 0;
    this.targetYaw = this.yaw;
    this.position = new THREE.Vector3(this.x, this.y, this.z);
    this.headWorldPos = new THREE.Vector3(this.x, 2.25, this.z);
    this.spineWorldPos = new THREE.Vector3(this.x, 1.45, this.z);

    this.radius = this._bossCfg.colliderRadius || 1.15;
    this.colliderRadius = this.radius;
    this.shieldRadius = this._bossCfg.shieldRadius || 1.85;
    this.height = this._bossCfg.targetHeight || 2.55;
    this.targetHeight = this.height;

    // Combat stats
    this.maxHp = this._bossCfg.maxHp || 420;
    this.hp = this.maxHp;
    this.defense = this._bossCfg.defense || 8;
    this.phase = 1;
    this.maxShieldHp = this._bossCfg.p1ShieldMax || 100;
    this.shieldHp = this.maxShieldHp;
    this.shieldActive = false;
    this.cracked01 = 0;
    this._shieldCrackStage = 0;
    this._shieldHitPulse = 0;
    this.poiseMax = this._bossCfg.p2PoiseMax || 120;
    this.poise = this.poiseMax;
    this.staggered = false;
    this.isStaggered = false;
    this.staggerDamageMult = this._bossCfg.staggerDamageMult || 1.6;
    this.invulnerable = false;
    this.isInvulnerable = false;
    this.knockbackResistance = this._bossCfg.knockbackResistanceP1 || 0.8;

    this.state = BOSS_STATES.INACTIVE;
    this.activeTelegraph = null;

    // Timing & choreography state
    this._simTime = 0;
    this._realTime = 0;
    this._reduceFlash = false;
    this._paceTimer = 0;
    this._nextDecisionDelay = 1.0;
    this._summonCooldown = 6.0;
    this._lastAttackName = '';
    this._attackRepeatCount = 0;
    this._pendingPhase2 = false;
    this._pendingShieldShatter = false;
    this._pendingP2Stagger = false;

    // Move-specific scratch state
    this._moveFlagA = false;
    this._moveFlagB = false;
    this._moveHitApplied = false;
    this._moveSubTimer = 0;
    this._shardsFired = 0;
    this._leapStartX = 0;
    this._leapStartZ = 0;
    this._leapTargetX = 0;
    this._leapTargetZ = 0;
    this._aimLocked = false;
    this._whirlwindTickTimer = 0;
    this._shockwaveActive = false;
    this._shockwaveRadius = 0;
    this._shockwaveMaxRadius = 10.5;
    this._shockwaveSpeed = 6.5;
    this._shockwaveHitPlayer = false;
    this._shockwaveOriginX = 0;
    this._shockwaveOriginZ = 0;
    this._telegraphActive = false;
    this._telegraphId = '';
    this._summonTelegraphIds = ['boss_summon_ring_0', 'boss_summon_ring_1'];
    this._summonCoords = [
      { x: -4.5, z: -1.0 },
      { x: 4.5, z: -1.0 },
    ];

    // Hit-feel, flash, dissolve & spring
    this._spring = new SquashSpring(340, 17);
    this._localFreezeSec = 0;
    this._hitFlashElapsed = 99;
    this._hitFlashHoldSec = 0.085;
    this._hitFlashDecaySec = 0.055;
    this._hitFlashPeak = 1.0;
    this._hitFlashIsCrit = false;
    this._lastFullFlashMs = -1000;
    this._dissolveProgress = 0;
    this._phase2RimActive = false;

    // Player snapshot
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

    // Scene hierarchy
    this.root = new THREE.Group();
    this.root.name = 'BossControllerRoot';
    this.root.visible = false;

    this.animPivot = new THREE.Group();
    this.animPivot.name = 'boss_anim_pivot';
    this.root.add(this.animPivot);

    this._modelBuilt = false;
    this._modelScene = null;
    this._weaponSocket = null;
    this._headBone = null;
    this._spine2Bone = null;
    this._boneCount = 0;
    this._isFallbackModel = false;
    this._clonedMaterials = [];
    this._uniformControllers = [];

    this._mixer = null;
    /** @type {Map<string, THREE.AnimationAction>} */
    this._actions = new Map();
    this._activeAction = null;
    this._activeClipName = null;
    this._hasSkeletalClips = false;

    // Coral-Pink Fresnel Voronoi Shield Dome + Head Dizzy Halo + Local Crystal Glass Shards
    // Skip constructing unused fallback meshes/materials when VFXManager owns them (saves 3-4 WebGL programs!)
    if (this._shouldRenderOwnShield()) {
      this._shieldVisual = createVoronoiShieldVisual(this.shieldRadius);
      this.root.add(this._shieldVisual.group);
      this._glassShards = createLocalGlassShardBurst(24);
      this.root.add(this._glassShards.mesh);
    } else {
      this._shieldVisual = {
        group: null,
        domeMesh: null,
        domeMat: null,
        floorRing: null,
        ringMat: null,
        uniforms: {
          uTime: { value: 0.0 },
          uCrackAmount: { value: 0.0 },
          uHitPulse: { value: 0.0 },
          uOpacity: { value: 0.86 },
        },
      };
      this._glassShards = null;
    }

    if (this._shouldShowLocalDizzyHalo()) {
      this._localDizzyHalo = createBossDizzyHalo();
      this.root.add(this._localDizzyHalo);
    } else {
      this._localDizzyHalo = null;
    }

    if (this._parent) {
      this._parent.add(this.root);
    }

    // Zero-GC scratch objects & reusable telemetry objects
    this._tmpVec = new THREE.Vector3();
    this._tmpDummy = new THREE.Object3D();
    this._clampOut = { x: 0, z: 0, clamped: false };
    this._resolveOut = { x: 0, z: 0, collided: false, hitBoundary: false, normalX: 0, normalZ: 0, colliderId: null };

    this._telegraphPayload = {
      id: '',
      shape: 'circle',
      x: 0,
      z: 0,
      yaw: 0,
      radius: 4.8,
      length: 0,
      angleRad: 0,
      durationSec: 0.85,
      progress: 0,
      colorHex: '#FF4D1A',
    };
    this._cancelTelegraphPayload = { id: '' };
    this._shieldChangedPayload = {
      id: this.id,
      shieldHp: this.maxShieldHp,
      maxShieldHp: this.maxShieldHp,
      cracked01: 0,
      x: this.x,
      y: this.y,
      z: this.z,
      anchorY: 1.45,
      radius: this.shieldRadius,
      hitPulse: 0,
    };
    this._hpPayload = {
      id: this.id,
      hp: this.maxHp,
      maxHp: this.maxHp,
      x: this.x,
      y: this.y,
      z: this.z,
      isStaggered: false,
      isTargeted: true,
    };
    this._staggerPayload = {
      id: this.id,
      durationSec: 3.5,
      x: this.x,
      y: this.y,
      z: this.z,
      headY: 2.6,
      active: true,
    };
    this._vfxPayload = {
      type: '',
      x: 0,
      y: 0,
      z: 0,
      yaw: 0,
      colorHex: '#FFD84D',
      scale: 1,
      count: 16,
    };
    this._spellPayload = {
      casterId: this.id,
      spellId: 'boss_shard',
      x: 0,
      y: 0,
      z: 0,
      dirX: 0,
      dirZ: 1,
      isCrit: false,
      isCharged: false,
      faction: 'enemy',
      speed: 10.5,
      radius: 0.36,
      damage: 12,
      colorHex: PALETTES.mirror.bossShieldCoral,
    };
    this._hitPlayerPayload = {
      attackerId: this.id,
      targetId: 'player',
      damage: 18,
      isCrit: false,
      tier: 'medium',
      damageType: 'shadow',
      x: 0,
      y: 0,
      z: 0,
      dirX: 0,
      dirZ: 1,
      knockback: 8.0,
    };

    this._telemetryCache = {
      id: this.id,
      nameTr: this.nameTr,
      active: false,
      defeated: false,
      phase: 1,
      state: BOSS_STATES.INACTIVE,
      hp: this.maxHp,
      maxHp: this.maxHp,
      shieldHp: this.maxShieldHp,
      maxShieldHp: this.maxShieldHp,
      shieldActive: false,
      cracked01: 0,
      poise: this.poiseMax,
      poiseMax: this.poiseMax,
      staggered: false,
      invulnerable: false,
      activeTelegraph: null,
      pos: { x: this.x, y: this.y, z: this.z },
    };

    this._mixerTelemetryCache = {
      id: this.id,
      time: 0,
      activeClip: null,
      weight: 0,
      boneCount: 0,
      state: BOSS_STATES.INACTIVE,
      hasSkeletalClips: false,
    };

    // Build HFSM
    this._fsm = this._createBossFSM();
    this._fsm.start(BOSS_STATES.INACTIVE, this);

    this._unsubs = [];
    this._bindEvents();

    // Build model immediately if assetLoader is already ready
    if (this._assetLoader) {
      this.ensureModelBuilt();
    }
  }

  get shieldMesh() {
    return this._shieldVisual.domeMesh;
  }

  getShieldUniforms() {
    return this._shieldVisual.uniforms;
  }

  // ---- Dependency Injection Setters ----

  attachToParent(parent) {
    if (!parent || parent === this._parent) return;
    if (this.root.parent) this.root.parent.remove(this.root);
    this._parent = parent;
    this._parent.add(this.root);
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

  setEnemyManager(enemyManager) {
    this._enemyManager = enemyManager;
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

  setOwnShieldVisual(mode) {
    this._ownShieldVisual = mode;
    if (this._shouldRenderOwnShield() && !this._shieldVisual.group) {
      const prevCrack = this._shieldVisual.uniforms.uCrackAmount.value;
      const prevPulse = this._shieldVisual.uniforms.uHitPulse.value;
      this._shieldVisual = createVoronoiShieldVisual(this.shieldRadius);
      this._shieldVisual.uniforms.uCrackAmount.value = prevCrack;
      this._shieldVisual.uniforms.uHitPulse.value = prevPulse;
      this.root.add(this._shieldVisual.group);
      if (!this._glassShards) {
        this._glassShards = createLocalGlassShardBurst(24);
        this.root.add(this._glassShards.mesh);
      }
    }
    this._syncShieldVisibility();
  }

  _shouldRenderOwnShield() {
    if (this._ownShieldVisual === true) return true;
    if (this._ownShieldVisual === false) return false;
    if (this._vfxManager && (this._vfxManager.handlesBossShield || this._vfxManager.bossShieldMesh)) {
      return false;
    }
    return true;
  }

  _shouldShowLocalDizzyHalo() {
    if (this._useLocalStaggerHalo === true) return true;
    if (this._useLocalStaggerHalo === false) return false;
    if (this._vfxManager && (this._vfxManager.handlesDizzyHalos || this._vfxManager.dizzyHalos)) {
      return false;
    }
    return true;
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
        if (nextWorld === WORLD_IDS.SHADOW_MIRROR) {
          this._playerSnap.isAlive = true;
          if (!this.defeated && !this.active) {
            this.activate({ playIntro: true });
          } else if (this.active && !this.defeated) {
            this.root.visible = true;
          }
        } else {
          // Hide cleanly while player visits Light Sanctuary
          this.root.visible = false;
          this._cancelAllTelegraphs();
        }
      }),
      this._bus.on(EVENTS.COMBAT_ARENA_ENTER, (p) => {
        if (p && p.hasBoss && !this.defeated && !this.active) {
          this.activate({ playIntro: p.playIntro !== false });
        }
      }),
      this._bus.on(EVENTS.SETTINGS_CHANGED, (s) => {
        if (s && typeof s.reduceFlash === 'boolean') {
          this._reduceFlash = s.reduceFlash;
        }
      }),
      this._bus.on(EVENTS.GAME_RESET, () => {
        this.reset();
      })
    );
  }

  /**
   * Build or attach the 4K PBR rigged `mirror_boss_knight` + socketed `boss_shadow_greatsword`.
   * Safe to call multiple times (idempotent).
   */
  ensureModelBuilt() {
    if (this._modelBuilt) return;

    const assetCfg = ASSETS.mirror_boss_knight;
    let modelScene = null;
    let rawClips = null;

    if (this._assetLoader) {
      let cloned = null;
      if (typeof this._assetLoader.cloneAsset === 'function') {
        cloned = this._assetLoader.cloneAsset('mirror_boss_knight');
      } else if (typeof this._assetLoader.clone === 'function') {
        cloned = this._assetLoader.clone('mirror_boss_knight');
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
        rawClips = this._assetLoader.getClips('mirror_boss_knight');
      }
    }

    if (!modelScene) {
      modelScene = createFallbackBossModel(this.height);
      this._isFallbackModel = true;
    }

    this._modelScene = modelScene;
    this.animPivot.add(modelScene);

    // Count skeleton bones
    let boneCount = 0;
    modelScene.traverse((n) => {
      if (n.isBone) boneCount += 1;
    });
    this._boneCount = boneCount;

    // Socket 4K PBR `boss_shadow_greatsword` onto `mixamorigRightHand`
    const handBone =
      (this._assetLoader && typeof this._assetLoader.findRigSocketBone === 'function'
        ? this._assetLoader.findRigSocketBone(modelScene, assetCfg.weaponSocket.bonePattern)
        : null) || findSocketBone(modelScene, assetCfg.weaponSocket.bonePattern);

    if (handBone) {
      let weaponClone = null;
      if (this._assetLoader) {
        const wRes =
          typeof this._assetLoader.cloneAsset === 'function'
            ? this._assetLoader.cloneAsset('boss_shadow_greatsword')
            : null;
        weaponClone = wRes?.scene?.isObject3D ? wRes.scene : wRes?.isObject3D ? wRes : null;
      }
      if (!weaponClone) {
        const bladeMat = new THREE.MeshStandardMaterial({
          color: 0x1b122b,
          emissive: 0xff3377,
          emissiveIntensity: 0.75,
          roughness: 0.28,
          metalness: 0.65,
        });
        const guardMat = new THREE.MeshStandardMaterial({
          color: 0xd9a74a,
          roughness: 0.3,
          metalness: 0.75,
        });
        weaponClone = new THREE.Group();
        weaponClone.name = 'fallback_boss_greatsword';
        const blade = new THREE.Mesh(new THREE.BoxGeometry(0.18, 1.85, 0.06), bladeMat);
        blade.position.y = 1.15;
        blade.castShadow = true;
        const guard = new THREE.Mesh(new THREE.BoxGeometry(0.55, 0.1, 0.12), guardMat);
        guard.position.y = 0.28;
        weaponClone.add(blade, guard);
      }

      if (this._assetLoader && typeof this._assetLoader.attachWeaponToHand === 'function') {
        this._weaponSocket = this._assetLoader.attachWeaponToHand(
          modelScene,
          weaponClone,
          assetCfg.weaponSocket
        );
      } else {
        const s = assetCfg.weaponSocket.scale ?? 1.0;
        const off = assetCfg.weaponSocket.offset || [0, 0.06, 0.04];
        const rot = assetCfg.weaponSocket.rotation || [Math.PI * 0.5, 0, 0];
        weaponClone.scale.setScalar(s);
        weaponClone.position.set(off[0], off[1], off[2]);
        weaponClone.rotation.set(rot[0], rot[1], rot[2]);
        handBone.add(weaponClone);
        this._weaponSocket = weaponClone;
      }
    }

    // Clone materials per-instance & apply MaterialEnhancer for solid-white flash, Phase-2 rim & dissolve
    this._prepareMaterials(modelScene);

    // Cache `mixamorigSpine2` (Voronoi shield anchor) and `mixamorigHead` (dizzy-star halo anchor)
    this._spine2Bone =
      (this._assetLoader && typeof this._assetLoader.findRigSocketBone === 'function'
        ? this._assetLoader.findRigSocketBone(modelScene, assetCfg.shieldBonePattern || 'Spine2|Chest|Spine1')
        : null) || findSocketBone(modelScene, assetCfg.shieldBonePattern || 'Spine2|Chest|Spine1');

    this._headBone =
      (this._assetLoader && typeof this._assetLoader.findRigSocketBone === 'function'
        ? this._assetLoader.findRigSocketBone(modelScene, assetCfg.headBonePattern || 'Head|head|Neck')
        : null) || findSocketBone(modelScene, assetCfg.headBonePattern || 'Head|head|Neck');

    // Setup AnimationMixer & bind all 11 canonical Boss clips
    this._mixer = new THREE.AnimationMixer(modelScene);
    const clipMap = indexClipMap(rawClips, assetCfg.clips || []);
    this._actions.clear();
    for (const [name, clip] of clipMap.entries()) {
      const action = this._mixer.clipAction(clip);
      if (ONE_SHOT_CLIPS.has(name)) {
        action.setLoop(THREE.LoopOnce, 1);
        action.clampWhenFinished = true;
      } else {
        action.setLoop(THREE.LoopRepeat, Infinity);
      }
      this._actions.set(name, action);
    }
    this._hasSkeletalClips = this._actions.size > 0;
    this._modelBuilt = true;
  }

  _prepareMaterials(modelScene) {
    this._clonedMaterials.length = 0;
    this._uniformControllers.length = 0;

    modelScene.traverse((node) => {
      if (!node.isMesh || !node.material) return;
      if (node.isSkinnedMesh) {
        node.frustumCulled = false;
      }
      node.castShadow = true;
      node.receiveShadow = true;

      const mats = Array.isArray(node.material) ? node.material : [node.material];
      const nextMats = mats.length > 1 ? new Array(mats.length) : null;

      for (let i = 0; i < mats.length; i++) {
        const src = mats[i];
        if (!src) continue;
        const mat = src.clone();
        if (mat.userData) {
          mat.userData = { ...mat.userData };
          delete mat.userData.__stylizedEnhanced;
          delete mat.userData.stylizedUniforms;
          delete mat.userData.combatUniforms;
        }

        let uniforms = null;
        if (this._materialEnhancer) {
          if (typeof this._materialEnhancer.enhanceMaterial === 'function') {
            uniforms = this._materialEnhancer.enhanceMaterial(mat, {
              role: 'boss',
              supportsDissolve: true,
              pbrProfile: 'meshy-7-pbr',
            });
          } else if (typeof this._materialEnhancer.enhance === 'function') {
            uniforms = this._materialEnhancer.enhance(mat, {
              role: 'boss',
              supportsDissolve: true,
            });
          }
        }

        uniforms =
          uniforms ||
          mat.userData?.stylizedUniforms ||
          mat.userData?.combatUniforms ||
          mat.userData?.uniforms ||
          null;

        this._clonedMaterials.push(mat);
        this._uniformControllers.push({
          material: mat,
          uniforms,
          baseEmissiveHex: mat.emissive ? mat.emissive.getHex() : 0x000000,
          baseEmissiveIntensity: mat.emissiveIntensity !== undefined ? mat.emissiveIntensity : 0,
          baseOpacity: mat.opacity !== undefined ? mat.opacity : 1,
          baseTransparent: Boolean(mat.transparent),
          baseRimStrengthMirror:
            uniforms?.uRimStrengthMirror?.value ?? MATERIAL_ROLE_PRESETS.boss.rimStrengthMirror,
        });

        if (nextMats) nextMats[i] = mat;
        else node.material = mat;
      }

      if (nextMats) {
        node.material = nextMats;
      }
    });
  }

  // ---- Boss HFSM ----

  _createBossFSM() {
    const boss = this;
    const cfg = this._bossCfg;
    const moves = cfg.moves;

    return new StateMachine({
      onTransition: (prev, next) => {
        boss.state = next;
        if (boss._bus) {
          boss._bus.emit(EVENTS.ANIM_STATE_CHANGED, {
            entityId: boss.id,
            prev,
            next,
          });
        }
      },
      sharedExits: [
        {
          target: BOSS_STATES.BOSS_DEFEATED,
          priority: 100,
          guard: () => boss.active && !boss.defeated && boss.hp <= 0,
        },
        {
          target: BOSS_STATES.PHASE2_ENRAGE,
          priority: 90,
          guard: () =>
            boss.active &&
            !boss.defeated &&
            boss.phase === 1 &&
            (boss._pendingPhase2 || boss.hp <= boss.maxHp * (cfg.phase2HpRatio || 0.5)) &&
            boss.state !== BOSS_STATES.ARENA_INTRO &&
            boss.state !== BOSS_STATES.PHASE2_ENRAGE &&
            boss.state !== BOSS_STATES.BOSS_DEFEATED,
        },
        {
          target: BOSS_STATES.STAGGER_VULNERABLE,
          priority: 80,
          guard: () =>
            boss.active &&
            !boss.defeated &&
            boss.phase === 1 &&
            boss._pendingShieldShatter &&
            boss.state !== BOSS_STATES.STAGGER_VULNERABLE &&
            boss.state !== BOSS_STATES.ARENA_INTRO,
        },
        {
          target: BOSS_STATES.STAGGER_VULNERABLE_P2,
          priority: 75,
          guard: () =>
            boss.active &&
            !boss.defeated &&
            boss.phase === 2 &&
            boss._pendingP2Stagger &&
            boss.state !== BOSS_STATES.STAGGER_VULNERABLE_P2 &&
            boss.state !== BOSS_STATES.PHASE2_ENRAGE,
        },
      ],
      states: {
        [BOSS_STATES.INACTIVE]: {
          lockSharedExits: true,
          onEnter() {
            boss.active = false;
            boss.alive = false;
            boss.isAlive = false;
            boss.isTargetable = false;
            boss.shieldActive = false;
            boss.invulnerable = true;
            boss.isInvulnerable = true;
            boss.root.visible = false;
            boss._syncShieldVisibility();
          },
        },

        [BOSS_STATES.ARENA_INTRO]: {
          lockSharedExits: true,
          onEnter() {
            boss.invulnerable = true;
            boss.isInvulnerable = true;
            boss.isTargetable = false;
            boss.shieldActive = false;
            boss.vx = 0;
            boss.vz = 0;
            boss._moveFlagA = false;
            boss._moveFlagB = false;

            boss.root.visible = true;
            boss.animPivot.scale.set(0.1, 0.1, 0.1);
            boss._playClip('CombatIdle', 0.05, 1.0);

            // 0..800ms: Magenta spawn ring burst
            boss._telegraphId = 'boss_intro_spawn';
            boss._telegraphActive = true;
            boss.activeTelegraph = 'spawn_ring';
            boss._emitTelegraph({
              id: boss._telegraphId,
              shape: 'spawn_ring',
              x: boss.x,
              z: boss.z,
              yaw: boss.yaw,
              radius: 2.3,
              length: 0,
              angleRad: 0,
              durationSec: 0.8,
              progress: 0,
              colorHex: PALETTES.mirror.spawnMagenta,
            });

            if (boss._bus) {
              boss._bus.emit(EVENTS.CAMERA_MODE, {
                mode: 'BOSS_REVEAL',
                targetPos: { x: boss.x, y: boss.y + 1.5, z: boss.z },
                durationSec: 1.85,
              });
              boss._bus.emit(EVENTS.UI_BANNER, {
                titleTr: UI_TEXT_TR.banners.bossIntroTitle,
                subtitleTr: UI_TEXT_TR.banners.bossIntroSub,
                tone: 'boss',
                durationMs: 2200,
              });
            }
          },
          onUpdate(_ctx, dt, fsm) {
            const t = fsm.timeInState;
            const total = (cfg.introDurationMs || 2400) * 0.001;

            // Face player smoothly
            const p = boss._playerSnap;
            boss.targetYaw = Math.atan2(p.x - boss.x, p.z - boss.z);
            boss.yaw = moveTowardsAngle(boss.yaw, boss.targetYaw, 6.0 * dt);

            if (t < 0.8) {
              const u = t / 0.8;
              boss._emitTelegraph({
                id: boss._telegraphId,
                shape: 'spawn_ring',
                x: boss.x,
                z: boss.z,
                yaw: boss.yaw,
                radius: 2.3,
                length: 0,
                angleRad: 0,
                durationSec: 0.8,
                progress: u,
                colorHex: PALETTES.mirror.spawnMagenta,
              });
              const s = Math.min(1.0, 0.1 + u * 0.9);
              boss.animPivot.scale.set(s, s, s);
            } else if (!boss._moveFlagA) {
              // 800ms: Materialized -> Hover + Chest-Pound Roar Taunt!
              boss._moveFlagA = true;
              boss._cancelAllTelegraphs();
              boss.animPivot.scale.set(1, 1, 1);
              boss._spring.impulse(1.18, 0.84, 1.18);
              boss._playClip('Phase2Roar', 0.1, 1.0);
              boss._emitVfx('spawn_burst', boss.x, boss.y + 0.6, boss.z, boss.yaw, PALETTES.mirror.spawnMagenta, 1.8, 20);
              if (boss._bus) {
                boss._bus.emit(EVENTS.BOSS_ROAR, { id: boss.id, x: boss.x, y: boss.y, z: boss.z });
                boss._bus.emit(EVENTS.CAMERA_SHAKE, { trauma: 0.35, tier: 'medium' });
              }
            }

            if (t >= 0.8 && t < 1.7) {
              const hoverU = (t - 0.8) / 0.9;
              boss.animPivot.position.y = Math.sin(hoverU * Math.PI) * 0.35;
            }

            if (t >= 1.7 && !boss._moveFlagB) {
              // 1700ms: Coral-pink #FF6B8B Fresnel Voronoi Barrier inflates!
              boss._moveFlagB = true;
              boss.animPivot.position.y = 0;
              boss._activatePhase1Shield(boss.maxShieldHp);
              boss._emitVfx('shockwave_ring', boss.x, 0.05, boss.z, 0, PALETTES.mirror.bossShieldCoral, 1.6, 1);
            }

            if (t >= total) {
              fsm.request(BOSS_STATES.P1_PACE, null, 0, true);
            }
          },
          onExit() {
            boss._cancelAllTelegraphs();
            boss.animPivot.position.y = 0;
            boss.animPivot.scale.set(1, 1, 1);
            boss.invulnerable = false;
            boss.isInvulnerable = false;
            boss.isTargetable = true;
            if (!boss.shieldActive && boss.phase === 1) {
              boss._activatePhase1Shield(boss.maxShieldHp);
            }
          },
        },

        // ---------------- PHASE 1 SUPERSTATE ----------------
        [BOSS_STATES.PHASE_1]: {
          onEnter() {
            boss.phase = 1;
            boss.knockbackResistance = cfg.knockbackResistanceP1 || 0.8;
          },
        },

        [BOSS_STATES.P1_PACE]: {
          parent: BOSS_STATES.PHASE_1,
          minTimeSec: 0.45,
          onEnter() {
            boss._paceTimer = 0;
            boss._nextDecisionDelay = 0.85 + Math.random() * 0.45;
            boss._playClip('CombatIdle', 0.14, 1.0);
          },
          onUpdate(_ctx, dt, fsm) {
            const p = boss._playerSnap;
            const dx = p.x - boss.x;
            const dz = p.z - boss.z;
            const dist = Math.hypot(dx, dz);

            boss.targetYaw = Math.atan2(dx, dz);
            boss.yaw = moveTowardsAngle(boss.yaw, boss.targetYaw, 5.2 * dt);

            // Stride / hover smoothly inside Voronoi barrier
            const spd = cfg.moveSpeedP1 || 2.7;
            if (dist > 4.2) {
              const inv = dist > 1e-4 ? 1 / dist : 0;
              boss.vx = dx * inv * spd;
              boss.vz = dz * inv * spd;
              boss._playClip('Walk', 0.14, 1.0);
            } else {
              // Subtle stalking sidestep
              const inv = dist > 1e-4 ? 1 / dist : 1;
              boss.vx = (-dz * inv) * spd * 0.45;
              boss.vz = (dx * inv) * spd * 0.45;
              boss._playClip('CombatIdle', 0.14, 1.0);
            }

            if (boss.shieldActive) {
              boss.animPivot.position.y = 0.16 + Math.sin(boss._simTime * 2.8) * 0.08;
            } else {
              boss.animPivot.position.y *= Math.exp(-10 * dt);
            }

            boss._paceTimer += dt;
            if (p.isAlive && boss._paceTimer >= boss._nextDecisionDelay) {
              boss._choosePhase1Attack(dist, fsm);
            }
          },
          onExit() {
            boss.vx = 0;
            boss.vz = 0;
            boss.animPivot.position.y = 0;
          },
        },

        [BOSS_STATES.P1_CLEAVE]: {
          parent: BOSS_STATES.PHASE_1,
          onEnter() {
            boss._aimLocked = false;
            boss._moveHitApplied = false;
            boss._moveFlagA = false;
            boss._telegraphId = 'boss_p1_cleave';
            boss._telegraphActive = true;
            boss.activeTelegraph = 'cleave';
            boss._spring.setTarget(1.18, 0.84, 1.18);
            boss._playClip('Cleave', 0.08, 0.4);
          },
          onUpdate(_ctx, dt, fsm) {
            const windupSec = 0.56;
            const activeEnd = windupSec + 0.24;
            const total = activeEnd + 0.58;
            const t = fsm.timeInState;

            if (t < windupSec) {
              if (t < 0.36) {
                const p = boss._playerSnap;
                boss.targetYaw = Math.atan2(p.x - boss.x, p.z - boss.z);
                boss.yaw = moveTowardsAngle(boss.yaw, boss.targetYaw, 8.0 * dt);
              }
              boss._emitTelegraph({
                id: boss._telegraphId,
                shape: 'cone',
                x: boss.x,
                z: boss.z,
                yaw: boss.yaw,
                radius: 3.9,
                length: 3.9,
                angleRad: (120 * Math.PI) / 180,
                durationSec: windupSec,
                progress: t / windupSec,
                colorHex: '#FF3366',
              });
            } else if (t < activeEnd) {
              if (!boss._moveFlagA) {
                boss._moveFlagA = true;
                boss._cancelAllTelegraphs();
                boss._spring.impulse(0.88, 1.12, 1.24);
                boss._setActionTimeScale(1.45);
                boss._emitVfx('slash_arc', boss.x, boss.y + 1.2, boss.z, boss.yaw, '#FF3377', 1.75, 10);
              }
              if (!boss._moveHitApplied && t >= windupSec + 0.04) {
                boss._checkConeHitPlayer(3.9, (125 * Math.PI) / 180, 15, 7.2, 'medium');
              }
            } else if (t >= total) {
              fsm.request(BOSS_STATES.P1_PACE, null, 0, true);
            }
          },
          onExit() {
            boss._spring.setTarget(1, 1, 1);
            boss._cancelAllTelegraphs();
          },
        },

        [BOSS_STATES.P1_GROUND_SLAM]: {
          parent: BOSS_STATES.PHASE_1,
          onEnter() {
            boss._startGroundSlam(false);
          },
          onUpdate(_ctx, dt, fsm) {
            boss._updateGroundSlam(dt, fsm, false, BOSS_STATES.P1_PACE);
          },
          onExit() {
            boss._spring.setTarget(1, 1, 1);
            boss.animPivot.position.y = 0;
            boss._cancelAllTelegraphs();
          },
        },

        [BOSS_STATES.P1_ARCANE_VOLLEY]: {
          parent: BOSS_STATES.PHASE_1,
          onEnter() {
            boss._startArcaneVolley(false);
          },
          onUpdate(_ctx, dt, fsm) {
            boss._updateArcaneVolley(dt, fsm, false, BOSS_STATES.P1_PACE);
          },
          onExit() {
            boss._spring.setTarget(1, 1, 1);
            boss._cancelAllTelegraphs();
          },
        },

        [BOSS_STATES.P1_MINION_SUMMON]: {
          parent: BOSS_STATES.PHASE_1,
          onEnter() {
            boss._moveFlagA = false;
            boss._telegraphActive = true;
            boss.activeTelegraph = 'summon';
            boss._playClip('SummonCast', 0.1, 0.85);
            boss._spring.setTarget(0.92, 1.14, 0.92);

            // Pick 2 flanking arena points cleanly inside combat radius
            const angle = boss.yaw + Math.PI * 0.5;
            const c0 = clampToArena(
              boss.x + Math.sin(angle) * 4.4,
              boss.z + Math.cos(angle) * 4.4,
              1.0,
              boss._arenaRadius - 1.0,
              boss._clampOut
            );
            boss._summonCoords[0].x = c0.x;
            boss._summonCoords[0].z = c0.z;

            const c1 = clampToArena(
              boss.x - Math.sin(angle) * 4.4,
              boss.z - Math.cos(angle) * 4.4,
              1.0,
              boss._arenaRadius - 1.0,
              boss._clampOut
            );
            boss._summonCoords[1].x = c1.x;
            boss._summonCoords[1].z = c1.z;

            if (boss._bus) {
              boss._bus.emit(EVENTS.BOSS_TELEGRAPH, {
                id: boss.id,
                kind: 'summon',
                x: boss.x,
                z: boss.z,
              });
            }
          },
          onUpdate(_ctx, _dt, fsm) {
            const windupSec = (moves.minionSummon.windupMs || 900) * 0.001;
            const activeEnd = windupSec + (moves.minionSummon.activeMs || 300) * 0.001;
            const total = activeEnd + (moves.minionSummon.recoveryMs || 650) * 0.001;
            const t = fsm.timeInState;

            if (t < windupSec) {
              const p = t / windupSec;
              for (let i = 0; i < 2; i++) {
                boss._emitTelegraph({
                  id: boss._summonTelegraphIds[i],
                  shape: 'spawn_ring',
                  x: boss._summonCoords[i].x,
                  z: boss._summonCoords[i].z,
                  yaw: 0,
                  radius: moves.minionSummon.spawnRingRadius || 1.3,
                  length: 0,
                  angleRad: 0,
                  durationSec: windupSec,
                  progress: p,
                  colorHex: PALETTES.mirror.spawnMagenta,
                });
              }
            } else if (!boss._moveFlagA) {
              boss._moveFlagA = true;
              boss._cancelAllTelegraphs();
              boss._spring.impulse(1.2, 0.82, 1.2);
              boss._summonMinionWave();
              boss._summonCooldown = cfg.summonCooldownSec || 14.0;
            }

            if (t >= total) {
              fsm.request(BOSS_STATES.P1_PACE, null, 0, true);
            }
          },
          onExit() {
            boss._spring.setTarget(1, 1, 1);
            boss._cancelAllTelegraphs();
          },
        },

        // ---------------- SHIELD BREAK STAGGER (3.5s) ----------------
        [BOSS_STATES.STAGGER_VULNERABLE]: {
          onEnter() {
            boss._pendingShieldShatter = false;
            boss.staggered = true;
            boss.isStaggered = true;
            boss.shieldActive = false;
            boss.shieldHp = 0;
            boss.cracked01 = 1.0;
            boss.knockbackResistance = cfg.knockbackResistanceStagger || 0.45;
            boss.vx = 0;
            boss.vz = 0;
            boss._cancelAllTelegraphs();
            boss._syncShieldVisibility();

            // Kneel drop + ShieldBreakStagger clip + orbiting yellow dizzy-star halo
            boss.animPivot.position.y = -0.35;
            boss._playClip('ShieldBreakStagger', 0.06, 0.55);
            if (boss._localDizzyHalo) boss._localDizzyHalo.visible = boss._shouldShowLocalDizzyHalo();
            boss._updateBoneAnchors();

            const staggerSec = (cfg.staggerDurationMs || 3500) * 0.001;
            boss._emitStagger(true, staggerSec);
          },
          onUpdate(_ctx, _dt, fsm) {
            const staggerSec = (cfg.staggerDurationMs || 3500) * 0.001;
            boss.animPivot.rotation.z = Math.sin(boss._simTime * 5.2) * 0.07;

            if (fsm.timeInState >= staggerSec) {
              fsm.request(BOSS_STATES.P1_PACE, null, 0, true);
            }
          },
          onExit() {
            boss.staggered = false;
            boss.isStaggered = false;
            boss.animPivot.position.y = 0;
            boss.animPivot.rotation.set(0, 0, 0);
            if (boss._localDizzyHalo) boss._localDizzyHalo.visible = false;
            boss._emitStagger(false, 0);

            // If still in Phase 1 (>50% HP) after stagger ends, recast shield at 60 HP!
            if (boss.active && !boss.defeated && boss.phase === 1 && boss.hp > boss.maxHp * (cfg.phase2HpRatio || 0.5)) {
              boss._activatePhase1Shield(cfg.p1ShieldRecastHp || 60);
            }
          },
        },

        // ---------------- PHASE 2 ENRAGE ROAR (1.2s invulnerable core + 0.9s settle) ----------------
        [BOSS_STATES.PHASE2_ENRAGE]: {
          lockSharedExits: true,
          onEnter() {
            boss._pendingPhase2 = false;
            boss._pendingShieldShatter = false;
            boss.phase = 2;
            boss.shieldActive = false;
            boss.shieldHp = 0;
            boss.staggered = false;
            boss.isStaggered = false;
            boss.invulnerable = true;
            boss.isInvulnerable = true;
            boss.vx = 0;
            boss.vz = 0;
            boss._moveFlagA = false;
            boss._cancelAllTelegraphs();
            boss._syncShieldVisibility();
            if (boss._localDizzyHalo) boss._localDizzyHalo.visible = false;
            boss._emitStagger(false, 0);

            boss.animPivot.position.y = 0;
            boss.animPivot.rotation.set(0, 0, 0);
            boss._spring.impulse(1.26, 0.76, 1.26);
            boss._playClip('Phase2Roar', 0.08, 1.0);
            boss._phase2RimActive = true;
            boss._applyPhase2RimSurge(1.0);

            if (boss._bus) {
              boss._bus.emit(EVENTS.BOSS_PHASE_CHANGED, {
                id: boss.id,
                phase: 2,
                titleTr: UI_TEXT_TR.banners.bossPhase2Title,
                x: boss.x,
                y: boss.y,
                z: boss.z,
              });
              boss._bus.emit(EVENTS.BOSS_ROAR, {
                id: boss.id,
                x: boss.x,
                y: boss.y,
                z: boss.z,
              });
              boss._bus.emit(EVENTS.UI_BANNER, {
                titleTr: UI_TEXT_TR.banners.bossPhase2Title,
                subtitleTr: UI_TEXT_TR.banners.bossPhase2Sub,
                tone: 'boss',
                durationMs: 2400,
              });
              boss._bus.emit(EVENTS.CAMERA_SHAKE, { trauma: 0.65, tier: 'large' });
              boss._bus.emit(EVENTS.CAMERA_FOV_PUNCH, { deltaFov: 4.5, durationSec: 0.3 });
            }
          },
          onUpdate(_ctx, _dt, fsm) {
            const t = fsm.timeInState;
            const total = (cfg.enrageDurationMs || 2100) * 0.001;

            // 1.2s invulnerable roar beat -> non-damaging safe pushback wave at 0.45s
            if (t >= 0.45 && !boss._moveFlagA) {
              boss._moveFlagA = true;
              boss._emitVfx('explosion_dome', boss.x, 0.2, boss.z, 0, PALETTES.mirror.rimMagenta, 2.1, 1);
              boss._emitVfx('shockwave_ring', boss.x, 0.05, boss.z, 0, PALETTES.mirror.rimCyan, 2.6, 1);
            }

            // Invulnerable strictly through the 1.2s Phase2Roar peak
            if (t >= 1.2) {
              boss.invulnerable = false;
              boss.isInvulnerable = false;
            }

            if (t >= total) {
              fsm.request(BOSS_STATES.P2_PACE, null, 0, true);
            }
          },
          onExit() {
            boss.invulnerable = false;
            boss.isInvulnerable = false;
            boss.poise = boss.poiseMax;
          },
        },

        // ---------------- PHASE 2 SUPERSTATE (< 50% HP) ----------------
        [BOSS_STATES.PHASE_2]: {
          onEnter() {
            boss.phase = 2;
            boss._phase2RimActive = true;
            boss.knockbackResistance = 0.72;
          },
        },

        [BOSS_STATES.P2_PACE]: {
          parent: BOSS_STATES.PHASE_2,
          minTimeSec: 0.35,
          onEnter() {
            boss._paceTimer = 0;
            boss._nextDecisionDelay = 0.55 + Math.random() * 0.35;
            boss._playClip('Run', 0.1, 1.18);
          },
          onUpdate(_ctx, dt, fsm) {
            const p = boss._playerSnap;
            const dx = p.x - boss.x;
            const dz = p.z - boss.z;
            const dist = Math.hypot(dx, dz);

            boss.targetYaw = Math.atan2(dx, dz);
            boss.yaw = moveTowardsAngle(boss.yaw, boss.targetYaw, 7.8 * dt);

            const spd = cfg.moveSpeedP2 || 3.4;
            if (dist > 3.2) {
              const inv = dist > 1e-4 ? 1 / dist : 0;
              boss.vx = dx * inv * spd;
              boss.vz = dz * inv * spd;
              boss._playClip('Run', 0.1, 1.22);
            } else {
              const inv = dist > 1e-4 ? 1 / dist : 1;
              boss.vx = (-dz * inv) * spd * 0.65;
              boss.vz = (dx * inv) * spd * 0.65;
              boss._playClip('Walk', 0.1, 1.25);
            }

            boss._paceTimer += dt;
            if (p.isAlive && boss._paceTimer >= boss._nextDecisionDelay) {
              boss._choosePhase2Attack(dist, fsm);
            }
          },
          onExit() {
            boss.vx = 0;
            boss.vz = 0;
          },
        },

        [BOSS_STATES.P2_LEAP_SLAM]: {
          parent: BOSS_STATES.PHASE_2,
          onEnter() {
            const m = moves.leapSlam;
            boss._aimLocked = false;
            boss._moveFlagA = false;
            boss._moveHitApplied = false;
            boss._leapStartX = boss.x;
            boss._leapStartZ = boss.z;
            const clamped = clampToArena(
              boss._playerSnap.x,
              boss._playerSnap.z,
              boss.radius,
              boss._arenaRadius - 0.6,
              boss._clampOut
            );
            boss._leapTargetX = clamped.x;
            boss._leapTargetZ = clamped.z;

            boss._telegraphId = 'boss_p2_leap_slam';
            boss._telegraphActive = true;
            boss.activeTelegraph = 'leap_slam';
            boss._spring.impulse(1.3, 0.65, 1.3);
            boss._playClip('LeapSlam', 0.06, 1.1);

            if (boss._bus) {
              boss._bus.emit(EVENTS.BOSS_TELEGRAPH, {
                id: boss.id,
                kind: 'leap',
                x: boss._leapTargetX,
                z: boss._leapTargetZ,
              });
            }
            boss._emitTelegraph({
              id: boss._telegraphId,
              shape: 'circle',
              x: boss._leapTargetX,
              z: boss._leapTargetZ,
              yaw: boss.yaw,
              radius: m.radius || 4.4,
              length: 0,
              angleRad: Math.PI * 2,
              durationSec: (m.windupMs || 720) * 0.001,
              progress: 0,
              colorHex: '#FF4D1A',
            });
          },
          onUpdate(_ctx, dt, fsm) {
            const m = moves.leapSlam;
            const windupSec = (m.windupMs || 720) * 0.001;
            const aimLockSec = (m.aimLockMs || 460) * 0.001;
            const activeEnd = windupSec + (m.activeMs || 260) * 0.001;
            const total = activeEnd + (m.recoveryMs || 850) * 0.001;
            const t = fsm.timeInState;

            if (t < windupSec) {
              const u = t / windupSec;
              if (!boss._aimLocked) {
                if (t >= aimLockSec) {
                  boss._aimLocked = true;
                } else {
                  const cl = clampToArena(
                    boss._playerSnap.x,
                    boss._playerSnap.z,
                    boss.radius,
                    boss._arenaRadius - 0.6,
                    boss._clampOut
                  );
                  boss._leapTargetX = cl.x;
                  boss._leapTargetZ = cl.z;
                }
              }

              // High parabolic arc from start -> target!
              const easeU = u * u * (3 - 2 * u);
              boss.x = boss._leapStartX + (boss._leapTargetX - boss._leapStartX) * easeU;
              boss.z = boss._leapStartZ + (boss._leapTargetZ - boss._leapStartZ) * easeU;
              boss.animPivot.position.y = Math.sin(u * Math.PI) * (m.leapPeakY || 4.2);
              boss.yaw = moveTowardsAngle(
                boss.yaw,
                Math.atan2(boss._leapTargetX - boss._leapStartX, boss._leapTargetZ - boss._leapStartZ),
                10 * dt
              );

              boss._emitTelegraph({
                id: boss._telegraphId,
                shape: 'circle',
                x: boss._leapTargetX,
                z: boss._leapTargetZ,
                yaw: boss.yaw,
                radius: m.radius || 4.4,
                length: 0,
                angleRad: Math.PI * 2,
                durationSec: windupSec,
                progress: u,
                colorHex: '#FF4D1A',
              });
            } else if (t < activeEnd) {
              if (!boss._moveFlagA) {
                boss._moveFlagA = true;
                boss.x = boss._leapTargetX;
                boss.z = boss._leapTargetZ;
                boss.animPivot.position.y = 0;
                boss._cancelAllTelegraphs();
                boss._spring.impulse(1.38, 0.62, 1.38);

                // Translucent Fresnel explosion dome + double golden shockwave ring!
                boss._emitVfx('explosion_dome', boss.x, 0.1, boss.z, 0, PALETTES.light.sparkleGold, 2.2, 1);
                boss._emitVfx('shockwave_ring', boss.x, 0.04, boss.z, 0, PALETTES.light.sparkleGold, 2.3, 1);
                boss._emitVfx('shockwave_ring', boss.x, 0.05, boss.z, 0, PALETTES.mirror.rimMagenta, 1.6, 1);

                if (boss._bus) {
                  boss._bus.emit(EVENTS.BOSS_SLAM, {
                    id: boss.id,
                    x: boss.x,
                    y: boss.y,
                    z: boss.z,
                    radius: m.radius || 4.4,
                  });
                  boss._bus.emit(EVENTS.CAMERA_SHAKE, { trauma: 0.62, tier: 'large' });
                }
                boss._checkCircleHitPlayer(boss.x, boss.z, m.radius || 4.4, m.damage || 22, 9.8, 'medium');
              }
            } else if (t >= total) {
              fsm.request(BOSS_STATES.P2_PACE, null, 0, true);
            }
          },
          onExit() {
            boss.animPivot.position.y = 0;
            boss._cancelAllTelegraphs();
          },
        },

        [BOSS_STATES.P2_WHIRLWIND_SPIN]: {
          parent: BOSS_STATES.PHASE_2,
          onEnter() {
            boss._moveFlagA = false;
            boss._whirlwindTickTimer = 0;
            boss._telegraphId = 'boss_p2_whirlwind';
            boss._telegraphActive = true;
            boss.activeTelegraph = 'whirlwind';
            boss._spring.setTarget(1.24, 0.78, 1.24);
            boss._playClip('WhirlwindSpin', 0.08, 0.35);

            if (boss._bus) {
              boss._bus.emit(EVENTS.BOSS_TELEGRAPH, {
                id: boss.id,
                kind: 'breath',
                x: boss.x,
                z: boss.z,
              });
            }
          },
          onUpdate(_ctx, dt, fsm) {
            const windupSec = 0.76;
            const activeDur = (moves.breathSweep.activeMs || 950) * 0.001;
            const activeEnd = windupSec + activeDur;
            const total = activeEnd + 0.85;
            const t = fsm.timeInState;
            const spinRadius = 3.85;

            if (t < windupSec) {
              const p = boss._playerSnap;
              boss.targetYaw = Math.atan2(p.x - boss.x, p.z - boss.z);
              boss.yaw = moveTowardsAngle(boss.yaw, boss.targetYaw, 7.0 * dt);
              boss._emitTelegraph({
                id: boss._telegraphId,
                shape: 'circle',
                x: boss.x,
                z: boss.z,
                yaw: boss.yaw,
                radius: spinRadius,
                length: 0,
                angleRad: Math.PI * 2,
                durationSec: windupSec,
                progress: t / windupSec,
                colorHex: PALETTES.mirror.rimMagenta,
              });
            } else if (t < activeEnd) {
              if (!boss._moveFlagA) {
                boss._moveFlagA = true;
                boss._cancelAllTelegraphs();
                boss._spring.impulse(1.18, 0.86, 1.18);
                boss._setActionTimeScale(1.65);
              }

              // Drift relentlessly toward hero while spinning greatsword tempest
              const p = boss._playerSnap;
              const dx = p.x - boss.x;
              const dz = p.z - boss.z;
              const d = Math.hypot(dx, dz) || 1;
              boss.vx = (dx / d) * 3.6;
              boss.vz = (dz / d) * 3.6;
              boss.animPivot.rotation.y += dt * 15.0;

              boss._whirlwindTickTimer -= dt;
              if (boss._whirlwindTickTimer <= 0) {
                boss._whirlwindTickTimer = (moves.breathSweep.tickIntervalMs || 180) * 0.001;
                boss._emitVfx(
                  'slash_arc',
                  boss.x,
                  boss.y + 1.15,
                  boss.z,
                  boss.yaw + boss.animPivot.rotation.y,
                  PALETTES.mirror.rimMagenta,
                  1.95,
                  8
                );
                boss._moveHitApplied = false;
                boss._checkCircleHitPlayer(
                  boss.x,
                  boss.z,
                  spinRadius,
                  moves.breathSweep.damagePerTick || 10,
                  6.5,
                  'small'
                );
              }
            } else {
              boss.vx *= Math.exp(-12 * dt);
              boss.vz *= Math.exp(-12 * dt);
              boss.animPivot.rotation.y *= Math.exp(-10 * dt);
              if (t >= total) {
                fsm.request(BOSS_STATES.P2_PACE, null, 0, true);
              }
            }
          },
          onExit() {
            boss.vx = 0;
            boss.vz = 0;
            boss.animPivot.rotation.set(0, 0, 0);
            boss._spring.setTarget(1, 1, 1);
            boss._cancelAllTelegraphs();
          },
        },

        [BOSS_STATES.P2_SPIRAL_BARRAGE]: {
          parent: BOSS_STATES.PHASE_2,
          onEnter() {
            boss._startArcaneVolley(true);
          },
          onUpdate(_ctx, dt, fsm) {
            boss._updateArcaneVolley(dt, fsm, true, BOSS_STATES.P2_PACE);
          },
          onExit() {
            boss._spring.setTarget(1, 1, 1);
            boss._cancelAllTelegraphs();
          },
        },

        [BOSS_STATES.P2_GROUND_SLAM]: {
          parent: BOSS_STATES.PHASE_2,
          onEnter() {
            boss._startGroundSlam(true);
          },
          onUpdate(_ctx, dt, fsm) {
            boss._updateGroundSlam(dt, fsm, true, BOSS_STATES.P2_PACE);
          },
          onExit() {
            boss._spring.setTarget(1, 1, 1);
            boss.animPivot.position.y = 0;
            boss._cancelAllTelegraphs();
          },
        },

        [BOSS_STATES.STAGGER_VULNERABLE_P2]: {
          onEnter() {
            boss._pendingP2Stagger = false;
            boss.staggered = true;
            boss.isStaggered = true;
            boss.vx = 0;
            boss.vz = 0;
            boss._cancelAllTelegraphs();
            boss.animPivot.position.y = -0.35;
            boss._playClip('ShieldBreakStagger', 0.06, 0.55);
            if (boss._localDizzyHalo) boss._localDizzyHalo.visible = boss._shouldShowLocalDizzyHalo();
            boss._updateBoneAnchors();

            const dur = (cfg.staggerP2DurationMs || 3000) * 0.001;
            boss._emitStagger(true, dur);
          },
          onUpdate(_ctx, _dt, fsm) {
            const dur = (cfg.staggerP2DurationMs || 3000) * 0.001;
            boss.animPivot.rotation.z = Math.sin(boss._simTime * 5.2) * 0.07;
            if (fsm.timeInState >= dur) {
              fsm.request(BOSS_STATES.P2_PACE, null, 0, true);
            }
          },
          onExit() {
            boss.staggered = false;
            boss.isStaggered = false;
            boss.poise = boss.poiseMax;
            boss.animPivot.position.y = 0;
            boss.animPivot.rotation.set(0, 0, 0);
            if (boss._localDizzyHalo) boss._localDizzyHalo.visible = false;
            boss._emitStagger(false, 0);
          },
        },

        // ---------------- DEFEAT & VICTORY CHEST DOLLY HANDOFF ----------------
        [BOSS_STATES.BOSS_DEFEATED]: {
          lockSharedExits: true,
          onEnter() {
            boss.defeated = true;
            boss.isDefeated = true;
            boss.alive = false;
            boss.isAlive = false;
            boss.isTargetable = false;
            boss.shieldActive = false;
            boss.shieldHp = 0;
            boss.staggered = false;
            boss.isStaggered = false;
            boss.invulnerable = true;
            boss.isInvulnerable = true;
            boss.vx = 0;
            boss.vz = 0;
            boss._moveFlagA = false;
            boss._dissolveProgress = 0;
            boss._shockwaveActive = false;

            boss._cancelAllTelegraphs();
            boss._syncShieldVisibility();
            if (boss._localDizzyHalo) boss._localDizzyHalo.visible = false;
            boss._emitStagger(false, 0);

            // 110ms dramatic final blow hitstop + solid-white flash + Death clip in slow-mo!
            boss._triggerHitstop(boss._combatCfg.hitstopSec?.d20Crit || 0.11, 0.02);
            boss._localFreezeSec = 0.11;
            boss._triggerHitFlash(0.11, 0.09, 1.0, true);
            boss._playClip('Death', 0.06, 0.35);

            const chest = boss._layout.mirror?.relicChest || WORLD_LAYOUT.mirror.relicChest;
            if (boss._bus) {
              boss._bus.emit(EVENTS.CAMERA_SHAKE, { trauma: 0.85, tier: 'large' });
              boss._bus.emit(EVENTS.CAMERA_FOV_PUNCH, { deltaFov: 6.5, durationSec: 0.36 });
              boss._bus.emit(EVENTS.BOSS_DEFEATED, {
                id: boss.id,
                x: boss.x,
                y: boss.y,
                z: boss.z,
                chestX: chest.x,
                chestZ: chest.z,
              });
              boss._bus.emit(EVENTS.COMBAT_ARENA_CLEAR, {
                chestX: chest.x,
                chestZ: chest.z,
              });
              boss._bus.emit(EVENTS.UI_BANNER, {
                titleTr: UI_TEXT_TR.banners.arenaClearedTitle,
                subtitleTr: UI_TEXT_TR.banners.arenaClearedSub,
                tone: 'gold',
                durationMs: 2600,
              });
            }
          },
          onUpdate(_ctx, _dt, fsm) {
            const t = fsm.timeInState;
            const dur = (cfg.deathDurationMs || 1400) * 0.001;

            // Ramp up dissolve 0 -> 1 from 0.55s -> 1.4s with golden burn edge
            if (t >= 0.55) {
              const u = Math.min(1, (t - 0.55) / Math.max(0.15, dur - 0.55));
              boss._dissolveProgress = u * u;
              boss._applyDissolveUniform(boss._dissolveProgress);
            }

            // Golden god-ray loot fountain + colossal cream poof at dissolve peak
            if (!boss._moveFlagA && t >= 0.9) {
              boss._moveFlagA = true;
              boss._emitVfx('death_poof', boss.x, boss.y + 1.0, boss.z, 0, PALETTES.light.dustCream, 2.4, 28);
              boss._emitVfx('shockwave_ring', boss.x, 0.05, boss.z, 0, PALETTES.light.sparkleGold, 2.8, 1);
              if (boss._bus) {
                boss._bus.emit(EVENTS.LOOT_SPAWNED, {
                  type: 'gold',
                  rarity: 'relic',
                  value: 100,
                  x: boss.x,
                  y: boss.y + 0.6,
                  z: boss.z,
                });
              }
            }

            if (t >= dur) {
              boss.root.visible = false;
            }
          },
        },
      },
    });
  }

  // ---- Shared Move Helpers (Ground Slam & Arcane/Spiral Volley) ----

  _startGroundSlam(isPhase2) {
    const m = this._bossCfg.moves.groundSlam;
    const windupSec = ((isPhase2 ? m.windupMsP2 : m.windupMsP1) || 850) * 0.001;
    this._moveFlagA = false;
    this._moveHitApplied = false;
    this._telegraphId = isPhase2 ? 'boss_p2_slam' : 'boss_p1_slam';
    this._telegraphActive = true;
    this.activeTelegraph = 'ground_slam';
    this._playClip('GroundSlam', 0.08, isPhase2 ? 1.15 : 0.95);
    this._spring.setTarget(0.88, 1.18, 0.88);

    if (this._bus) {
      this._bus.emit(EVENTS.BOSS_TELEGRAPH, {
        id: this.id,
        kind: 'slam',
        x: this.x,
        z: this.z,
      });
    }
    this._emitTelegraph({
      id: this._telegraphId,
      shape: 'circle',
      x: this.x,
      z: this.z,
      yaw: this.yaw,
      radius: m.radius || 4.8,
      length: 0,
      angleRad: Math.PI * 2,
      durationSec: windupSec,
      progress: 0,
      colorHex: '#FF4D1A',
    });
  }

  _updateGroundSlam(dt, fsm, isPhase2, returnState) {
    const m = this._bossCfg.moves.groundSlam;
    const windupSec = ((isPhase2 ? m.windupMsP2 : m.windupMsP1) || 850) * 0.001;
    const activeEnd = windupSec + (m.activeMs || 280) * 0.001;
    const total = activeEnd + ((isPhase2 ? m.recoveryMsP2 : m.recoveryMsP1) || 750) * 0.001;
    const t = fsm.timeInState;

    if (t < windupSec) {
      const u = t / windupSec;
      this.animPivot.position.y = Math.sin(u * Math.PI * 0.85) * 0.92;
      this._emitTelegraph({
        id: this._telegraphId,
        shape: 'circle',
        x: this.x,
        z: this.z,
        yaw: this.yaw,
        radius: m.radius || 4.8,
        length: 0,
        angleRad: Math.PI * 2,
        durationSec: windupSec,
        progress: u,
        colorHex: '#FF4D1A',
      });
    } else if (t < activeEnd) {
      if (!this._moveFlagA) {
        this._moveFlagA = true;
        this.animPivot.position.y = 0;
        this._cancelAllTelegraphs();
        this._spring.impulse(1.38, 0.62, 1.38);

        // Detonate into golden shockwave ring + translucent Fresnel explosion dome!
        this._emitVfx('explosion_dome', this.x, 0.1, this.z, 0, PALETTES.light.sparkleGold, 2.35, 1);
        this._emitVfx('shockwave_ring', this.x, 0.04, this.z, 0, PALETTES.light.sparkleGold, 2.5, 1);

        // Launch expanding shockwave ring hazard
        this._shockwaveActive = true;
        this._shockwaveRadius = m.radius || 4.8;
        this._shockwaveMaxRadius = m.shockwaveMaxRadius || 10.5;
        this._shockwaveSpeed = (m.shockwaveSpeed || 6.5) * (isPhase2 ? 1.18 : 1.0);
        this._shockwaveOriginX = this.x;
        this._shockwaveOriginZ = this.z;
        this._shockwaveHitPlayer = false;

        if (this._bus) {
          this._bus.emit(EVENTS.BOSS_SLAM, {
            id: this.id,
            x: this.x,
            y: this.y,
            z: this.z,
            radius: m.radius || 4.8,
          });
          this._bus.emit(EVENTS.CAMERA_SHAKE, { trauma: 0.55, tier: 'medium' });
        }

        this._checkCircleHitPlayer(this.x, this.z, m.radius || 4.8, m.damage || 18, 9.0, 'medium');
      }
    } else if (t >= total) {
      fsm.request(returnState, null, 0, true);
    }
  }

  _startArcaneVolley(isPhase2) {
    const m = this._bossCfg.moves.arcaneVolley;
    const windupSec = ((isPhase2 ? m.windupMsP2 : m.windupMsP1) || 700) * 0.001;
    this._moveFlagA = false;
    this._shardsFired = 0;
    this._moveSubTimer = 0;
    this._telegraphId = isPhase2 ? 'boss_p2_spiral' : 'boss_p1_volley';
    this._telegraphActive = true;
    this.activeTelegraph = isPhase2 ? 'spiral_barrage' : 'arcane_volley';
    this._playClip('SummonCast', 0.08, isPhase2 ? 1.25 : 1.0);
    this._spring.setTarget(1.16, 0.88, 1.16);

    if (this._bus) {
      this._bus.emit(EVENTS.BOSS_TELEGRAPH, {
        id: this.id,
        kind: 'volley',
        x: this.x,
        z: this.z,
      });
    }
    this._emitTelegraph({
      id: this._telegraphId,
      shape: 'cone',
      x: this.x,
      z: this.z,
      yaw: this.yaw,
      radius: m.length || 11.0,
      length: m.length || 11.0,
      angleRad: ((m.coneDeg || 70) * Math.PI) / 180,
      durationSec: windupSec,
      progress: 0,
      colorHex: '#FF3377',
    });
  }

  _updateArcaneVolley(dt, fsm, isPhase2, returnState) {
    const m = this._bossCfg.moves.arcaneVolley;
    const windupSec = ((isPhase2 ? m.windupMsP2 : m.windupMsP1) || 700) * 0.001;
    const totalShards = isPhase2 ? (m.shardCountP2 || 7) * 2 : (m.shardCountP1 || 5);
    const staggerSec = ((m.shardStaggerMs || 65) * (isPhase2 ? 0.78 : 1.0)) * 0.001;
    const activeDur = Math.max((m.activeMs || 420) * 0.001, totalShards * staggerSec + 0.08);
    const activeEnd = windupSec + activeDur;
    const total = activeEnd + ((isPhase2 ? m.recoveryMsP2 : m.recoveryMsP1) || 700) * 0.001;
    const t = fsm.timeInState;

    if (t < windupSec) {
      const p = this._playerSnap;
      this.targetYaw = Math.atan2(p.x - this.x, p.z - this.z);
      this.yaw = moveTowardsAngle(this.yaw, this.targetYaw, 6.5 * dt);
      this._emitTelegraph({
        id: this._telegraphId,
        shape: 'cone',
        x: this.x,
        z: this.z,
        yaw: this.yaw,
        radius: m.length || 11.0,
        length: m.length || 11.0,
        angleRad: ((m.coneDeg || 70) * Math.PI) / 180,
        durationSec: windupSec,
        progress: t / windupSec,
        colorHex: '#FF3377',
      });
    } else if (t < activeEnd) {
      if (!this._moveFlagA) {
        this._moveFlagA = true;
        this._cancelAllTelegraphs();
        this._spring.impulse(0.86, 1.1, 1.24);
      }

      this._moveSubTimer -= dt;
      while (this._shardsFired < totalShards && this._moveSubTimer <= 0) {
        this._moveSubTimer += staggerSec;
        this._fireBossOrbShard(this._shardsFired, totalShards, isPhase2);
        this._shardsFired += 1;
      }
    } else if (t >= total) {
      fsm.request(returnState, null, 0, true);
    }
  }

  _fireBossOrbShard(index, totalCount, isSpiralPhase2) {
    const m = this._bossCfg.moves.arcaneVolley;
    const coneRad = ((m.coneDeg || 70) * Math.PI) / 180;
    const speed = isSpiralPhase2 ? (m.shardSpeedP2 || 12.5) : (m.shardSpeedP1 || 10.5);
    const damage = m.damage || 12;

    let yaw;
    if (isSpiralPhase2) {
      // Phase 2 Spiral Shadow Orb Barrage: rotating 360-degree / sweeping twin-spiral fan!
      const waveLen = Math.max(1, Math.floor(totalCount / 2));
      const waveIdx = Math.floor(index / waveLen);
      const localIdx = index % waveLen;
      const frac = waveLen > 1 ? localIdx / (waveLen - 1) - 0.5 : 0;
      const spiralTwist = (waveIdx === 0 ? 1 : -1) * 0.24 + index * 0.14;
      yaw = wrapAngle(this.yaw + frac * (coneRad * 1.45) + spiralTwist);
    } else {
      const frac = totalCount > 1 ? index / (totalCount - 1) - 0.5 : 0;
      yaw = wrapAngle(this.yaw + frac * coneRad);
    }

    const dirX = Math.sin(yaw);
    const dirZ = Math.cos(yaw);
    const originX = this.x + dirX * 1.1;
    const originY = this.y + 1.55;
    const originZ = this.z + dirZ * 1.1;

    if (this._projectileManager && typeof this._projectileManager.spawn === 'function') {
      this._projectileManager.spawn({
        type: isSpiralPhase2 ? 'shadow_orb' : 'boss_shard',
        team: 'enemy',
        ownerId: this.id,
        x: originX,
        y: originY,
        z: originZ,
        dirX,
        dirZ,
        speed,
        radius: 0.36,
        damage,
      });
    }

    if (this._bus) {
      const sp = this._spellPayload;
      sp.casterId = this.id;
      sp.spellId = isSpiralPhase2 ? 'shadow_orb' : 'boss_shard';
      sp.x = originX;
      sp.y = originY;
      sp.z = originZ;
      sp.dirX = dirX;
      sp.dirZ = dirZ;
      sp.speed = speed;
      sp.damage = damage;
      this._bus.emit(EVENTS.COMBAT_SPELL_CAST, sp);
    }
  }

  _choosePhase1Attack(dist, fsm) {
    const livingMinions = this._enemyManager ? this._enemyManager.getLivingEnemyCount() : 0;
    const maxMinions = this._bossCfg.maxLiveMinions || 2;

    let chosen;
    if (this._enemyManager && livingMinions < maxMinions && this._summonCooldown <= 0) {
      chosen = BOSS_STATES.P1_MINION_SUMMON;
    } else if (dist <= 3.7 && this._lastAttackName !== BOSS_STATES.P1_CLEAVE) {
      chosen = BOSS_STATES.P1_CLEAVE;
    } else if (dist <= (this._bossCfg.moves.groundSlam.range || 5.5)) {
      chosen =
        this._lastAttackName === BOSS_STATES.P1_GROUND_SLAM
          ? BOSS_STATES.P1_CLEAVE
          : BOSS_STATES.P1_GROUND_SLAM;
    } else {
      chosen =
        this._lastAttackName === BOSS_STATES.P1_ARCANE_VOLLEY && this._attackRepeatCount >= 2
          ? BOSS_STATES.P1_GROUND_SLAM
          : BOSS_STATES.P1_ARCANE_VOLLEY;
    }

    this._recordChosenAttack(chosen);
    fsm.request(chosen);
  }

  _choosePhase2Attack(dist, fsm) {
    const pool = [];
    if (dist >= (this._bossCfg.moves.leapSlam.minRange || 4.5)) {
      pool.push(BOSS_STATES.P2_LEAP_SLAM, BOSS_STATES.P2_SPIRAL_BARRAGE);
    } else {
      pool.push(BOSS_STATES.P2_WHIRLWIND_SPIN, BOSS_STATES.P2_GROUND_SLAM, BOSS_STATES.P2_SPIRAL_BARRAGE);
    }

    let chosen = pool[Math.floor(Math.random() * pool.length)];
    if (chosen === this._lastAttackName && pool.length > 1) {
      chosen = pool[(pool.indexOf(chosen) + 1) % pool.length];
    }

    this._recordChosenAttack(chosen);
    fsm.request(chosen);
  }

  _recordChosenAttack(name) {
    if (name === this._lastAttackName) {
      this._attackRepeatCount += 1;
    } else {
      this._lastAttackName = name;
      this._attackRepeatCount = 1;
    }
  }

  _summonMinionWave() {
    if (!this._enemyManager || typeof this._enemyManager.spawnEnemy !== 'function') return;
    const maxMinions = this._bossCfg.maxLiveMinions || 2;
    const current = this._enemyManager.getLivingEnemyCount();
    const toSpawn = Math.max(0, maxMinions - current);
    if (toSpawn <= 0) return;

    const archetypes = ['shadow_goblin', 'shadow_drake_hound'];
    for (let i = 0; i < toSpawn && i < 2; i++) {
      const c = this._summonCoords[i];
      this._enemyManager.spawnEnemy(archetypes[i % archetypes.length], c.x, c.z, {
        immediateAggro: true,
      });
    }
  }

  // ---- Activation, Damage, Shield Crack/Shatter & QA Hooks ----

  /**
   * Activate Malakor on the central Mirror Arena altar.
   * @param {object} [opts]
   * @param {boolean} [opts.playIntro=true]
   */
  activate({ playIntro = true } = {}) {
    this.ensureModelBuilt();

    this.active = true;
    this.alive = true;
    this.isAlive = true;
    this.defeated = false;
    this.isDefeated = false;

    this.x = this._spawnPos.x;
    this.y = this._spawnPos.y || 0;
    this.z = this._spawnPos.z;
    this.prevX = this.x;
    this.prevZ = this.z;
    this.vx = 0;
    this.vz = 0;
    this.yaw = this._spawnPos.rotationY || 0;
    this.position.set(this.x, this.y, this.z);

    this.hp = this.maxHp;
    this.phase = 1;
    this.shieldHp = this.maxShieldHp;
    this.cracked01 = 0;
    this._shieldCrackStage = 0;
    this._shieldHitPulse = 0;
    this.poise = this.poiseMax;
    this.staggered = false;
    this.isStaggered = false;
    this._pendingPhase2 = false;
    this._pendingShieldShatter = false;
    this._pendingP2Stagger = false;
    this._phase2RimActive = false;
    this._dissolveProgress = 0;

    this._spring.reset();
    this._applyHitFlashUniform(0, COLOR_WHITE);
    this._applyDissolveUniform(0);
    this._applyPhase2RimSurge(0);

    this.root.position.set(this.x, this.y, this.z);
    this.root.rotation.set(0, this.yaw, 0);
    this.root.visible = true;

    if (playIntro) {
      this._fsm.reset(BOSS_STATES.ARENA_INTRO, this);
    } else {
      this._activatePhase1Shield(this.maxShieldHp);
      this.invulnerable = false;
      this.isInvulnerable = false;
      this.isTargetable = true;
      this._fsm.reset(BOSS_STATES.P1_PACE, this);
    }

    if (this._bus) {
      this._bus.emit(EVENTS.BOSS_SPAWNED, {
        id: this.id,
        nameTr: this.nameTr,
        hp: this.hp,
        maxHp: this.maxHp,
        shieldHp: this.shieldHp,
        maxShieldHp: this.maxShieldHp,
        phase: this.phase,
        x: this.x,
        y: this.y,
        z: this.z,
      });
    }
  }

  /**
   * Pre-calculated hit dispatch from CombatSystem so HP & Shield deltas match
   * DamageMath and floating UI numbers 100% without double-applying reductions.
   * @param {object} hitInfo
   */
  applyCombatHit(hitInfo) {
    if (!hitInfo) return null;
    return this.applyDamage({
      damage: hitInfo.damage ?? hitInfo.hpDamage ?? 0,
      exactHpDamage: Number.isFinite(hitInfo.hpDamage) ? hitInfo.hpDamage : undefined,
      exactShieldDamage: Number.isFinite(hitInfo.shieldDamage) ? hitInfo.shieldDamage : undefined,
      poiseDamage: hitInfo.poiseDamage,
      isCrit: hitInfo.isCrit,
      isNat20: hitInfo.isNat20,
      d20Roll: hitInfo.d20Roll,
      tier: hitInfo.tier,
      alreadyMultiplied: true,
    });
  }

  /**
   * Apply gentle knockback impulse to Malakor (heavily resisted by Boss poise/mass).
   * @param {number} vx
   * @param {number} vz
   */
  applyKnockback(vx, vz) {
    if (!this.active || this.defeated || this.invulnerable) return;
    const resist = 1.0 - (this.staggered ? (this._bossCfg.knockbackResistanceStagger || 0.45) : (this.knockbackResistance || 0.8));
    const stepX = (Number(vx) || 0) * resist * 0.08;
    const stepZ = (Number(vz) || 0) * resist * 0.08;
    const cl = clampToArena(this.x + stepX, this.z + stepZ, this.radius, this._arenaRadius, this._clampOut);
    this.x = cl.x;
    this.z = cl.z;
    this.position.set(this.x, this.y, this.z);
  }

  /**
   * Authoritative damage entry point for CombatSystem / ProjectileManager / D20 Strike.
   * Handles Phase-1 Coral-Pink Voronoi Shield cracking & shatter, Stagger 1.6x bonus,
   * Phase 2 Enrage transition, and Defeat!
   */
  takeDamage(amountOrPayload, maybeOpts = null) {
    return this.applyDamage(amountOrPayload, maybeOpts);
  }

  applyDamage(amountOrPayload, maybeOpts = null) {
    if (!this.active || this.defeated || this.hp <= 0) {
      return { applied: false, damage: 0, shieldDamage: 0, shieldShattered: false, phaseChanged: false, defeated: false };
    }
    if (this.invulnerable) {
      return { applied: false, invulnerable: true, damage: 0, shieldDamage: 0, shieldShattered: false, phaseChanged: false, defeated: false };
    }

    const isObj = typeof amountOrPayload === 'object' && amountOrPayload !== null;
    const rawDamage = isObj ? Number(amountOrPayload.damage ?? amountOrPayload.amount ?? 0) : Number(amountOrPayload || 0);
    const opts = isObj ? amountOrPayload : (maybeOpts || {});

    const isCrit = Boolean(opts.isCrit);
    const isNat20 = Boolean(opts.isNat20 || opts.d20Roll === 20);
    const tier = opts.tier || (isCrit ? 'large' : rawDamage >= 25 ? 'medium' : 'small');
    const shieldMult = Number.isFinite(opts.shieldMult) ? opts.shieldMult : 1.0;
    const poiseDamage = Number.isFinite(opts.poiseDamage) ? opts.poiseDamage : Math.round(rawDamage * 0.75);

    const hasExactHp = Number.isFinite(opts.exactHpDamage);
    const hasExactShield = Number.isFinite(opts.exactShieldDamage);
    let hpDamage = hasExactHp ? Math.max(0, Math.round(opts.exactHpDamage)) : Math.max(1, Math.round(rawDamage));
    let shieldDamage = 0;
    let shieldShattered = false;

    // 1. Phase 1 Coral-Pink Voronoi Barrier absorption & cracking!
    if (this.shieldActive && this.shieldHp > 0) {
      shieldDamage = hasExactShield
        ? Math.max(0, Math.round(opts.exactShieldDamage))
        : (isNat20 ? this.shieldHp : Math.max(1, Math.round(rawDamage * shieldMult)));
      this.shieldHp = Math.max(0, this.shieldHp - shieldDamage);
      this._shieldHitPulse = 1.0;

      if (!hasExactHp) {
        const reduction = this._bossCfg.p1ShieldDamageReduction ?? 0.5;
        hpDamage = Math.max(1, Math.round(rawDamage * (1.0 - reduction)));
      }

      const prevCrackStage = this._shieldCrackStage;
      const ratio = this.maxShieldHp > 0 ? this.shieldHp / this.maxShieldHp : 0;
      const t1 = this._bossCfg.shieldCrackThresholds?.[0] ?? 0.66;
      const t2 = this._bossCfg.shieldCrackThresholds?.[1] ?? 0.33;

      if (this.shieldHp <= 0) {
        this.cracked01 = 1.0;
        this._shieldCrackStage = 3;
        shieldShattered = true;
      } else if (ratio <= t2) {
        this.cracked01 = 0.78;
        this._shieldCrackStage = 2;
      } else if (ratio <= t1) {
        this.cracked01 = 0.38;
        this._shieldCrackStage = 1;
      } else {
        this.cracked01 = Math.max(0.05, (1.0 - ratio) * 0.9);
      }

      this._shieldVisual.uniforms.uCrackAmount.value = this.cracked01;
      this._shieldVisual.uniforms.uHitPulse.value = 1.0;
      this._emitShieldChanged();

      // Emit Voronoi crack milestone flashes + sparks
      if (!shieldShattered && this._shieldCrackStage > prevCrackStage && this._shieldCrackStage <= 2) {
        this._emitVfx('shield_crack', this.x, this.spineWorldPos.y, this.z, 0, PALETTES.mirror.bossShieldCoral, 1.35, 14);
        if (this._bus) {
          this._bus.emit(EVENTS.BOSS_SHIELD_CRACK, {
            id: this.id,
            stage: this._shieldCrackStage,
            shieldHp: this.shieldHp,
            maxShieldHp: this.maxShieldHp,
            cracked01: this.cracked01,
            x: this.x,
            y: this.spineWorldPos.y,
            z: this.z,
          });
          this._bus.emit(EVENTS.CAMERA_FOV_PUNCH, { deltaFov: 2.8, durationSec: 0.18 });
          this._bus.emit(EVENTS.CAMERA_SHAKE, { trauma: 0.38, tier: 'medium' });
        }
      }
    } else if (this.staggered && !opts.alreadyMultiplied && !hasExactHp) {
      hpDamage = Math.max(1, Math.round(hpDamage * this.staggerDamageMult));
    }

    // 2. Apply HP damage
    this.hp = Math.max(0, this.hp - hpDamage);

    // 3. Visual hit-feel: pure solid-white hit-flash + SquashSpring recoil + local hitstop jitter
    const tierCfg = this._combatCfg.hitTiers?.[tier] || COMBAT_CONFIG.hitTiers.small;
    this._triggerHitFlash(
      (tierCfg.flashHoldMs || 80) * 0.001,
      (tierCfg.flashDecayMs || 50) * 0.001,
      1.0,
      isCrit || isNat20
    );
    const sq = tierCfg.squash || [1.14, 0.86, 1.14];
    this._spring.impulse(
      1 + (sq[0] - 1) * 0.7,
      1 + (sq[1] - 1) * 0.7,
      1 + (sq[2] - 1) * 0.7
    );
    this._localFreezeSec = Math.max(this._localFreezeSec, tierCfg.hitstopSec || 0.035);

    // 4. Phase 2 Poise tracking
    if (this.phase === 2 && this.hp > 0 && !this.staggered) {
      this.poise = Math.max(0, this.poise - poiseDamage);
      if (this.poise <= 0) {
        this._pendingP2Stagger = true;
      }
    }

    // 5. Emit live HP update for Boss HUD
    if (this._bus) {
      this._hpPayload.hp = this.hp;
      this._hpPayload.maxHp = this.maxHp;
      this._hpPayload.x = this.x;
      this._hpPayload.y = this.y + this.height + 0.45;
      this._hpPayload.z = this.z;
      this._hpPayload.isStaggered = this.staggered || shieldShattered;
      this._bus.emit(EVENTS.ENEMY_HP_CHANGED, this._hpPayload);
    }

    // 6. Trigger Shield Shatter, Phase 2 Enrage, or Defeat immediately!
    let phaseChanged = false;
    let defeatedNow = false;

    if (this.hp <= 0) {
      defeatedNow = true;
      this._fsm.forceTransition(BOSS_STATES.BOSS_DEFEATED, this);
    } else if (this.phase === 1 && this.hp <= this.maxHp * (this._bossCfg.phase2HpRatio || 0.5)) {
      if (shieldShattered) {
        this._executeShieldShatterEffects();
      }
      this._pendingPhase2 = true;
      phaseChanged = true;
      this._fsm.forceTransition(BOSS_STATES.PHASE2_ENRAGE, this);
    } else if (shieldShattered) {
      this._executeShieldShatterEffects();
      this._pendingShieldShatter = true;
      this._fsm.forceTransition(BOSS_STATES.STAGGER_VULNERABLE, this);
    } else if (this._pendingP2Stagger) {
      this._fsm.forceTransition(BOSS_STATES.STAGGER_VULNERABLE_P2, this);
    }

    return {
      applied: true,
      damage: hpDamage,
      shieldDamage,
      hp: this.hp,
      maxHp: this.maxHp,
      shieldHp: this.shieldHp,
      maxShieldHp: this.maxShieldHp,
      cracked01: this.cracked01,
      shieldShattered,
      phaseChanged,
      defeated: defeatedNow,
    };
  }

  _activatePhase1Shield(shieldHp) {
    this.shieldHp = Math.min(this.maxShieldHp, Math.max(1, shieldHp));
    this.shieldActive = true;
    this.cracked01 = 0;
    this._shieldCrackStage = 0;
    this._shieldHitPulse = 0.5;
    this._shieldVisual.uniforms.uCrackAmount.value = 0;
    this._shieldVisual.uniforms.uHitPulse.value = 0.5;
    this._syncShieldVisibility();
    this._emitShieldChanged();
  }

  _executeShieldShatterEffects() {
    this.shieldActive = false;
    this.shieldHp = 0;
    this.cracked01 = 1.0;
    this._syncShieldVisibility();
    this._emitShieldChanged();

    // 95ms hitstop + spinning pink/white crystal glass shard explosion!
    const shatterHitstop = this._combatCfg.hitstopSec?.shieldShatter || 0.095;
    this._triggerHitstop(shatterHitstop, 0.03);
    this._localFreezeSec = Math.max(this._localFreezeSec, shatterHitstop);
    this._triggerHitFlash(0.09, 0.07, 1.0, true);
    this._launchLocalGlassShards();

    this._emitVfx('shield_shatter', this.x, this.spineWorldPos.y, this.z, 0, PALETTES.mirror.bossShieldCoral, 1.9, 24);
    this._emitVfx('shockwave_ring', this.x, 0.05, this.z, 0, PALETTES.light.sparkleGold, 2.4, 1);

    const staggerSec = (this._bossCfg.staggerDurationMs || 3500) * 0.001;
    if (this._bus) {
      this._bus.emit(EVENTS.BOSS_SHIELD_SHATTERED, {
        id: this.id,
        x: this.x,
        y: this.spineWorldPos.y,
        z: this.z,
        staggerDurationSec: staggerSec,
      });
      this._bus.emit(EVENTS.CAMERA_SHAKE, { trauma: 0.75, tier: 'large' });
      this._bus.emit(EVENTS.CAMERA_FOV_PUNCH, { deltaFov: 6.0, durationSec: 0.34 });
      this._bus.emit(EVENTS.UI_BANNER, {
        titleTr: UI_TEXT_TR.banners.shieldBrokenTitle,
        subtitleTr: UI_TEXT_TR.banners.shieldBrokenSub,
        tone: 'gold',
        durationMs: 2100,
      });
    }
  }

  // ---- Deterministic QA Staging Hooks (Required by RuntimeBridge & verify-game.mjs) ----

  /**
   * Deterministically shatter Malakor's coral-pink Voronoi shield through the real gameplay path,
   * entering 3.5s `STAGGER_VULNERABLE` with crystal shards, 95ms hitstop, and dizzy-star halo.
   */
  shatterShield() {
    if (!this.active) {
      this.activate({ playIntro: false });
    }
    if (this.defeated) return this.getTelemetry();

    this.invulnerable = false;
    this.isInvulnerable = false;
    this.phase = 1;
    if (!this.shieldActive || this.shieldHp <= 0) {
      this._activatePhase1Shield(this.maxShieldHp);
    }
    // Keep HP strictly above Phase 2 threshold so stagger state stays cleanly inspectable
    const minP1Hp = Math.floor(this.maxHp * (this._bossCfg.phase2HpRatio || 0.5)) + 30;
    if (this.hp <= minP1Hp) {
      this.hp = minP1Hp + 20;
    }

    this.applyDamage({
      damage: this.shieldHp,
      shieldMult: 2.0,
      isCrit: true,
      isNat20: true,
      tier: 'large',
    });
    return this.getTelemetry();
  }

  /**
   * Deterministically transition Malakor into Phase 2 (< 50% HP) through the real `PHASE2_ENRAGE` flow.
   */
  forcePhase2() {
    if (!this.active) {
      this.activate({ playIntro: false });
    }
    if (this.defeated) return this.getTelemetry();

    this.invulnerable = false;
    this.isInvulnerable = false;
    this.shieldActive = false;
    this.shieldHp = 0;
    this.cracked01 = 1.0;
    this._syncShieldVisibility();

    const targetHp = Math.floor(this.maxHp * ((this._bossCfg.phase2HpRatio || 0.5) - 0.02));
    this.hp = Math.min(this.hp, targetHp);
    this._pendingPhase2 = true;
    this._fsm.forceTransition(BOSS_STATES.PHASE2_ENRAGE, this);
    return this.getTelemetry();
  }

  /**
   * Deterministically defeat Malakor through the real `BOSS_DEFEATED` flow,
   * emitting rear-rim chest coordinates for the Victory Chest Dolly & Vine Shatter.
   */
  defeatForTest() {
    if (!this.active) {
      this.activate({ playIntro: false });
    }
    if (this.defeated) return this.getTelemetry();

    this.invulnerable = false;
    this.isInvulnerable = false;
    this.shieldActive = false;
    this.shieldHp = 0;
    this.hp = 0;
    this._fsm.forceTransition(BOSS_STATES.BOSS_DEFEATED, this);
    return this.getTelemetry();
  }

  // ---- Fixed-Step & Render Loops ----

  fixedUpdate(fixedDt) {
    if (fixedDt <= 0 || !this.active) return;
    this._simTime += fixedDt;
    this._refreshPlayerSnapshot();

    this.prevX = this.x;
    this.prevZ = this.z;

    if (this._summonCooldown > 0) {
      this._summonCooldown = Math.max(0, this._summonCooldown - fixedDt);
    }

    // Advance expanding Ground Slam ring shockwave hazard
    if (this._shockwaveActive) {
      this._shockwaveRadius += this._shockwaveSpeed * fixedDt;
      if (!this._shockwaveHitPlayer && this._playerSnap.isAlive && (this._playerSnap.y || 0) < 0.65) {
        const d = Math.hypot(
          this._playerSnap.x - this._shockwaveOriginX,
          this._playerSnap.z - this._shockwaveOriginZ
        );
        if (Math.abs(d - this._shockwaveRadius) <= 0.72) {
          this._shockwaveHitPlayer = true;
          this._damagePlayer(14, 7.5, 'small');
        }
      }
      if (this._shockwaveRadius >= this._shockwaveMaxRadius) {
        this._shockwaveActive = false;
      }
    }

    // Tick Boss HFSM (paused while locally frozen during impact hitstop)
    if (this._localFreezeSec <= 0) {
      this._fsm.tick(fixedDt, this);
    }

    // Integrate Boss XZ movement and resolve against Mirror Arena boundary & pillars
    if (this.vx !== 0 || this.vz !== 0) {
      const nextX = this.x + this.vx * fixedDt;
      const nextZ = this.z + this.vz * fixedDt;
      if (this._collisionSystem && typeof this._collisionSystem.resolveCircle === 'function') {
        const res = this._collisionSystem.resolveCircle(
          nextX,
          nextZ,
          this.radius,
          BOSS_COLLISION_MASK,
          this._resolveOut
        );
        this.x = res.x;
        this.z = res.z;
      } else {
        const cl = clampToArena(nextX, nextZ, this.radius, this._arenaRadius, this._clampOut);
        this.x = cl.x;
        this.z = cl.z;
      }
    }

    this.position.set(this.x, this.y, this.z);
  }

  update(realDt, scaledDt, alpha = 1) {
    const rDt = Math.min(Math.max(realDt || 0, 0), 0.05);
    const sDt = Math.min(Math.max(scaledDt !== undefined ? scaledDt : rDt, 0), 0.05);
    const lerpA = alpha >= 0 && alpha <= 1 ? alpha : 1;

    this._realTime += rDt;

    if (!this.active) return;

    // 1. Interpolated root transform
    const rx = this.prevX + (this.x - this.prevX) * lerpA;
    const rz = this.prevZ + (this.z - this.prevZ) * lerpA;
    this.root.position.set(rx, this.y, rz);
    this.root.rotation.y = this.yaw;

    // 2. Hit-flash envelope on unscaled realDt
    this._updateHitFlash(rDt);

    // 3. Per-entity hitstop freeze + kinetic lateral jitter on animPivot ONLY
    let mixerDt = sDt;
    if (this._localFreezeSec > 0) {
      this._localFreezeSec = Math.max(0, this._localFreezeSec - rDt);
      mixerDt = 0;
      const jitter = Math.sin(this._realTime * 340.0) * 0.06;
      this.animPivot.position.x = jitter;
      this.animPivot.position.z = jitter * 0.5;
      if (this._localFreezeSec <= 0) {
        this.animPivot.position.x = 0;
        this.animPivot.position.z = 0;
      }
    }

    // 4. Advance Boss skeletal AnimationMixer
    if (this._mixer) {
      this._mixer.update(mixerDt);
    }

    // 5. SquashSpring (skip while Intro drives scale-in)
    if (this.state !== BOSS_STATES.ARENA_INTRO) {
      this._spring.update(rDt);
      this._spring.applyTo(this.animPivot);
    }

    // 6. Phase 2 hot magenta/cyan rim pulse
    if (this._phase2RimActive && !this.defeated) {
      const pulse = 0.5 + 0.5 * Math.sin(this._realTime * 5.2);
      this._applyPhase2RimSurge(pulse);
    }

    // 7. Update `mixamorigSpine2` (Voronoi shield anchor) & `mixamorigHead` (dizzy-star anchor)
    this._updateBoneAnchors();

    // 8. Animate Coral-Pink Voronoi Energy Barrier anchored to `mixamorigSpine2`
    if (this._shieldVisual.group && this._shieldVisual.group.visible) {
      const u = this._shieldVisual.uniforms;
      u.uTime.value = this._realTime % TIME_WRAP_SEC;
      u.uCrackAmount.value = this.cracked01;
      if (this._shieldHitPulse > 0) {
        this._shieldHitPulse = Math.max(0, this._shieldHitPulse - rDt * 7.0);
        u.uHitPulse.value = this._shieldHitPulse;
      }
      const localSpineY = Math.max(1.1, this.spineWorldPos.y - this.y);
      this._shieldVisual.domeMesh.position.y = localSpineY;
      this._shieldVisual.domeMesh.rotation.y += rDt * (0.45 + this.cracked01 * 0.9);
    } else if (this._shieldHitPulse > 0) {
      this._shieldHitPulse = Math.max(0, this._shieldHitPulse - rDt * 7.0);
      this._shieldVisual.uniforms.uHitPulse.value = this._shieldHitPulse;
    }

    // 9. Orbit yellow dizzy-star halo anchored to `mixamorigHead` when staggered
    if (this.staggered && this._localDizzyHalo && this._localDizzyHalo.visible) {
      const localHeadY = Math.max(1.5, this.headWorldPos.y - this.y) + 0.36;
      this._localDizzyHalo.position.set(0, localHeadY, 0);
      this._localDizzyHalo.rotation.y += rDt * (VFX_CONFIG.dizzyHaloSpeedRad || 5.0);
    }

    // 10. Animate local spinning crystal glass shatter shards
    if (this._glassShards && this._glassShards.active) {
      this._updateLocalGlassShards(rDt);
    }
  }

  // ---- Visual & Utility Helpers ----

  _syncShieldVisibility() {
    if (this._shieldVisual.group) {
      this._shieldVisual.group.visible = Boolean(this.shieldActive && this._shouldRenderOwnShield());
    }
  }

  _updateBoneAnchors() {
    if (this._spine2Bone) {
      this._spine2Bone.getWorldPosition(this._tmpVec);
      if (Number.isFinite(this._tmpVec.y) && this._tmpVec.y > this.y + 0.5) {
        this.spineWorldPos.copy(this._tmpVec);
      } else {
        this.spineWorldPos.set(this.x, this.y + this.height * 0.56, this.z);
      }
    } else {
      this.spineWorldPos.set(this.x, this.y + this.height * 0.56, this.z);
    }

    if (this._headBone) {
      this._headBone.getWorldPosition(this._tmpVec);
      if (Number.isFinite(this._tmpVec.y) && this._tmpVec.y > this.y + 0.8) {
        this.headWorldPos.copy(this._tmpVec);
      } else {
        this.headWorldPos.set(this.x, this.y + this.height * 0.88, this.z);
      }
    } else {
      this.headWorldPos.set(this.x, this.y + this.height * 0.88, this.z);
    }
  }

  _launchLocalGlassShards() {
    const gs = this._glassShards;
    if (!gs || (this._vfxManager && this._vfxManager.handlesBossShield)) return;
    gs.active = true;
    gs.elapsed = 0;
    gs.mesh.visible = true;
    const baseY = Math.max(1.2, this.spineWorldPos.y - this.y);
    const r = this.shieldRadius * 0.72;

    for (let i = 0; i < gs.shards.length; i++) {
      const s = gs.shards[i];
      const theta = (i / gs.shards.length) * Math.PI * 2 + (i % 3) * 0.25;
      const phi = -0.35 + ((i * 7) % 11) * 0.12;
      const cosPhi = Math.cos(phi);
      const dirX = Math.cos(theta) * cosPhi;
      const dirY = Math.sin(phi) + 0.35;
      const dirZ = Math.sin(theta) * cosPhi;
      const spd = 5.5 + (i % 5) * 1.4;

      s.x = dirX * r;
      s.y = baseY + Math.sin(phi) * r * 0.65;
      s.z = dirZ * r;
      s.vx = dirX * spd;
      s.vy = dirY * spd + 2.2;
      s.vz = dirZ * spd;
      s.rx = theta;
      s.ry = phi;
      s.rz = i;
      s.vrx = 8 + (i % 4) * 3;
      s.vry = 10 + (i % 3) * 3;
      s.vrz = 6 + (i % 5) * 2;
      s.scale = 0.8 + (i % 4) * 0.22;
    }
  }

  _updateLocalGlassShards(rDt) {
    const gs = this._glassShards;
    if (!gs) return;
    gs.elapsed += rDt;
    const u = Math.min(1, gs.elapsed / gs.duration);
    const fadeScale = Math.max(0.001, 1.0 - u * u);
    gs.mat.opacity = 0.9 * (1.0 - u);

    const dummy = this._tmpDummy;
    for (let i = 0; i < gs.shards.length; i++) {
      const s = gs.shards[i];
      s.vy -= 14.0 * rDt;
      s.x += s.vx * rDt;
      s.y = Math.max(0.08, s.y + s.vy * rDt);
      s.z += s.vz * rDt;
      s.rx += s.vrx * rDt;
      s.ry += s.vry * rDt;
      s.rz += s.vrz * rDt;

      dummy.position.set(s.x, s.y, s.z);
      dummy.rotation.set(s.rx, s.ry, s.rz);
      dummy.scale.setScalar(s.scale * fadeScale);
      dummy.updateMatrix();
      gs.mesh.setMatrixAt(i, dummy.matrix);
    }
    gs.mesh.instanceMatrix.needsUpdate = true;

    if (gs.elapsed >= gs.duration) {
      gs.active = false;
      gs.mesh.visible = false;
    }
  }

  _playClip(clipName, fadeSec = 0.1, timeScale = 1.0) {
    const nextAction = this._actions.get(clipName) || this._actions.get('CombatIdle');
    if (!nextAction) {
      this._activeClipName = clipName;
      return;
    }

    const isOneShot = ONE_SHOT_CLIPS.has(clipName);
    if (this._activeAction === nextAction && !isOneShot) {
      nextAction.timeScale = timeScale;
      return;
    }

    nextAction.enabled = true;
    nextAction.reset();
    nextAction.setEffectiveWeight(1.0);
    nextAction.timeScale = timeScale;
    nextAction.play();

    if (this._activeAction && this._activeAction !== nextAction) {
      this._activeAction.crossFadeTo(nextAction, fadeSec, false);
    }
    this._activeAction = nextAction;
    this._activeClipName = clipName;
  }

  _setActionTimeScale(scale) {
    if (this._activeAction) {
      this._activeAction.timeScale = scale;
    }
  }

  _triggerHitstop(durationSec, slowScale) {
    if (this._hitstopManager && typeof this._hitstopManager.trigger === 'function') {
      this._hitstopManager.trigger(durationSec, slowScale);
    } else if (this._bus) {
      this._bus.emit(EVENTS.COMBAT_HITSTOP, { durationSec, timeScale: slowScale });
    }
  }

  _triggerHitFlash(holdSec, decaySec, peakIntensity, isCrit) {
    const nowMs = this._realTime * 1000;
    const wcagCooldownMs = this._combatCfg.hitFlash?.wcagCooldownMs || 334;

    this._hitFlashElapsed = 0;
    this._hitFlashHoldSec = holdSec;
    this._hitFlashDecaySec = decaySec;
    this._hitFlashIsCrit = isCrit;

    if (this._reduceFlash || nowMs - this._lastFullFlashMs < wcagCooldownMs) {
      this._hitFlashPeak = 0.4;
      this._applyHitFlashUniform(this._hitFlashPeak, COLOR_REDUCED_WARM);
    } else {
      this._lastFullFlashMs = nowMs;
      this._hitFlashPeak = peakIntensity;
      this._applyHitFlashUniform(this._hitFlashPeak, isCrit ? COLOR_CRIT_GOLD : COLOR_WHITE);
    }
  }

  _updateHitFlash(realDt) {
    const total = this._hitFlashHoldSec + this._hitFlashDecaySec;
    if (this._hitFlashElapsed >= total) return;

    this._hitFlashElapsed += realDt;
    if (this._hitFlashElapsed <= this._hitFlashHoldSec) {
      const col =
        this._hitFlashPeak < 0.8
          ? COLOR_REDUCED_WARM
          : this._hitFlashIsCrit
            ? COLOR_CRIT_GOLD
            : COLOR_WHITE;
      this._applyHitFlashUniform(this._hitFlashPeak, col);
    } else if (this._hitFlashElapsed < total) {
      const u = (this._hitFlashElapsed - this._hitFlashHoldSec) / Math.max(0.001, this._hitFlashDecaySec);
      const val = (1.0 - u) * Math.min(0.65, this._hitFlashPeak);
      this._applyHitFlashUniform(val, this._hitFlashPeak < 0.8 ? COLOR_REDUCED_WARM : COLOR_RECOIL_RED);
    } else {
      this._applyHitFlashUniform(0, COLOR_WHITE);
    }
  }

  _applyHitFlashUniform(value, color) {
    const ctrls = this._uniformControllers;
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

  _applyPhase2RimSurge(pulse01) {
    const ctrls = this._uniformControllers;
    COLOR_PHASE2_BLEND.copy(COLOR_PHASE2_MAGENTA).lerp(COLOR_PHASE2_CYAN, pulse01 * 0.45);
    for (let i = 0; i < ctrls.length; i++) {
      const c = ctrls[i];
      const u = c.uniforms;
      if (!u) continue;
      if (this._phase2RimActive && pulse01 > 0) {
        if (u.uRimColorMirror) u.uRimColorMirror.value.copy(COLOR_PHASE2_BLEND);
        if (u.uRimStrengthMirror) u.uRimStrengthMirror.value = c.baseRimStrengthMirror * (1.45 + pulse01 * 0.35);
      } else {
        if (u.uRimColorMirror) u.uRimColorMirror.value.copy(COLOR_PHASE2_MAGENTA);
        if (u.uRimStrengthMirror) u.uRimStrengthMirror.value = c.baseRimStrengthMirror;
      }
    }
  }

  _applyDissolveUniform(progress) {
    const ctrls = this._uniformControllers;
    for (let i = 0; i < ctrls.length; i++) {
      const c = ctrls[i];
      const u = c.uniforms;
      if (u && u.uDissolve) {
        u.uDissolve.value = progress;
        if (u.uDissolveEdgeColor) u.uDissolveEdgeColor.value.copy(COLOR_DISSOLVE_GOLD);
        else if (u.uDissolveColor) u.uDissolveColor.value.copy(COLOR_DISSOLVE_GOLD);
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

  _checkCircleHitPlayer(cx, cz, radius, damage, knockback, tier) {
    const p = this._playerSnap;
    if (!p.isAlive || this._moveHitApplied) return false;
    const dx = p.x - cx;
    const dz = p.z - cz;
    const maxR = radius + (p.radius || 0.48);
    if (dx * dx + dz * dz > maxR * maxR) return false;
    this._moveHitApplied = true;
    this._damagePlayer(damage, knockback, tier);
    return true;
  }

  _checkConeHitPlayer(range, arcRad, damage, knockback, tier) {
    const p = this._playerSnap;
    if (!p.isAlive || this._moveHitApplied) return false;
    const dx = p.x - this.x;
    const dz = p.z - this.z;
    const maxR = range + (p.radius || 0.48);
    const distSq = dx * dx + dz * dz;
    if (distSq > maxR * maxR) return false;
    if (distSq > 1e-4) {
      const toYaw = Math.atan2(dx, dz);
      if (Math.abs(angleDiff(this.yaw, toYaw)) > arcRad * 0.5) return false;
    }
    this._moveHitApplied = true;
    this._damagePlayer(damage, knockback, tier);
    return true;
  }

  _damagePlayer(damage, knockback, tier = 'medium') {
    const p = this._playerSnap;
    const dx = p.x - this.x;
    const dz = p.z - this.z;
    const d = Math.hypot(dx, dz) || 1;
    const nx = dx / d;
    const nz = dz / d;

    if (this._combatSystem && typeof this._combatSystem.applyPlayerDamage === 'function') {
      this._combatSystem.applyPlayerDamage(damage, {
        attackerId: this.id,
        sourceX: this.x,
        sourceZ: this.z,
        tier,
      });
    } else if (this._combatSystem && typeof this._combatSystem.damagePlayer === 'function') {
      this._combatSystem.damagePlayer({
        attackerId: this.id,
        damage,
        sourceX: this.x,
        sourceZ: this.z,
        dirX: nx,
        dirZ: nz,
        knockback,
        tier,
      });
    } else if (this._bus) {
      const hp = this._hitPlayerPayload;
      hp.damage = damage;
      hp.tier = tier;
      hp.x = p.x;
      hp.y = (p.y || 0) + 0.85;
      hp.z = p.z;
      hp.dirX = nx;
      hp.dirZ = nz;
      hp.knockback = knockback;
      this._bus.emit(EVENTS.COMBAT_HIT, hp);
    }
  }

  _emitTelegraph(cfg) {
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

  _cancelAllTelegraphs() {
    if (this._telegraphActive && this._bus) {
      if (this._telegraphId) {
        this._cancelTelegraphPayload.id = this._telegraphId;
        this._bus.emit(EVENTS.ENEMY_TELEGRAPH_CANCEL, this._cancelTelegraphPayload);
      }
      for (let i = 0; i < this._summonTelegraphIds.length; i++) {
        this._cancelTelegraphPayload.id = this._summonTelegraphIds[i];
        this._bus.emit(EVENTS.ENEMY_TELEGRAPH_CANCEL, this._cancelTelegraphPayload);
      }
    }
    this._telegraphActive = false;
    this._telegraphId = '';
    this.activeTelegraph = null;
  }

  _emitShieldChanged() {
    if (!this._bus) return;
    const p = this._shieldChangedPayload;
    p.id = this.id;
    p.shieldHp = this.shieldHp;
    p.maxShieldHp = this.maxShieldHp;
    p.cracked01 = this.cracked01;
    p.x = this.x;
    p.y = this.y;
    p.z = this.z;
    p.anchorY = this.spineWorldPos.y;
    p.radius = this.shieldRadius;
    p.hitPulse = this._shieldHitPulse;
    this._bus.emit(EVENTS.BOSS_SHIELD_CHANGED, p);
  }

  _emitStagger(active, durationSec) {
    if (!this._bus) return;
    const p = this._staggerPayload;
    p.id = this.id;
    p.durationSec = durationSec;
    p.x = this.x;
    p.y = this.y;
    p.z = this.z;
    p.headY = this.headWorldPos.y + 0.36;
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

  // ---- Telemetry & Lifecycle ----

  /**
   * Zero-GC Boss telemetry snapshot for `RuntimeBridge` (`window.__QA__.getState().boss`).
   */
  getTelemetry() {
    const t = this._telemetryCache;
    t.id = this.id;
    t.nameTr = this.nameTr;
    t.active = this.active;
    t.defeated = this.defeated;
    t.phase = this.phase;
    t.state = this.state;
    t.hp = this.hp;
    t.maxHp = this.maxHp;
    t.shieldHp = this.shieldHp;
    t.maxShieldHp = this.maxShieldHp;
    t.shieldActive = this.shieldActive;
    t.cracked01 = this.cracked01;
    t.poise = this.poise;
    t.poiseMax = this.poiseMax;
    t.staggered = this.staggered;
    t.invulnerable = this.invulnerable;
    t.activeTelegraph = this.activeTelegraph;
    t.pos.x = this.x;
    t.pos.y = this.y;
    t.pos.z = this.z;
    return t;
  }

  /**
   * Zero-GC Mixer telemetry snapshot for `RuntimeBridge` (`window.__QA__.getState().mixers`).
   */
  getMixerTelemetry() {
    const m = this._mixerTelemetryCache;
    m.id = this.id;
    m.time = this._mixer ? this._mixer.time : 0;
    m.activeClip = this._activeClipName;
    m.weight = this._activeAction ? this._activeAction.getEffectiveWeight() : 0;
    m.boneCount = this._boneCount;
    m.state = this.state;
    m.hasSkeletalClips = this._hasSkeletalClips;
    return m;
  }

  /**
   * Clean replay reset (restores full Phase 1 HP, shield, visuals & inactive state with 0 leaks).
   */
  reset() {
    this._cancelAllTelegraphs();
    if (this.staggered) {
      this._emitStagger(false, 0);
    }

    this.active = false;
    this.alive = false;
    this.isAlive = false;
    this.defeated = false;
    this.isDefeated = false;
    this.isTargetable = false;
    this.phase = 1;
    this.hp = this.maxHp;
    this.shieldHp = this.maxShieldHp;
    this.shieldActive = false;
    this.cracked01 = 0;
    this._shieldCrackStage = 0;
    this._shieldHitPulse = 0;
    this.poise = this.poiseMax;
    this.staggered = false;
    this.isStaggered = false;
    this.invulnerable = false;
    this.isInvulnerable = false;

    this._pendingPhase2 = false;
    this._pendingShieldShatter = false;
    this._pendingP2Stagger = false;
    this._phase2RimActive = false;
    this._shockwaveActive = false;
    this._dissolveProgress = 0;
    this._localFreezeSec = 0;
    this._hitFlashElapsed = 99;
    this._summonCooldown = 6.0;
    this._lastAttackName = '';
    this._attackRepeatCount = 0;
    this._playerSnap.isAlive = true;

    this.x = this._spawnPos.x;
    this.y = this._spawnPos.y || 0;
    this.z = this._spawnPos.z;
    this.prevX = this.x;
    this.prevZ = this.z;
    this.vx = 0;
    this.vz = 0;
    this.yaw = this._spawnPos.rotationY || 0;
    this.position.set(this.x, this.y, this.z);

    this._spring.reset();
    this._applyHitFlashUniform(0, COLOR_WHITE);
    this._applyDissolveUniform(0);
    this._applyPhase2RimSurge(0);

    this.animPivot.position.set(0, 0, 0);
    this.animPivot.rotation.set(0, 0, 0);
    this.animPivot.scale.set(1, 1, 1);
    this._shieldVisual.uniforms.uCrackAmount.value = 0;
    this._shieldVisual.uniforms.uHitPulse.value = 0;
    if (this._shieldVisual.group) this._shieldVisual.group.visible = false;
    if (this._localDizzyHalo) this._localDizzyHalo.visible = false;
    if (this._glassShards) {
      this._glassShards.active = false;
      this._glassShards.mesh.visible = false;
    }
    this.root.visible = false;

    this._fsm.reset(BOSS_STATES.INACTIVE, this);
  }

  /**
   * Full GPU & EventBus teardown.
   */
  dispose() {
    for (let i = 0; i < this._unsubs.length; i++) {
      this._unsubs[i]?.();
    }
    this._unsubs.length = 0;

    this._cancelAllTelegraphs();

    if (this._mixer && this._modelScene) {
      this._mixer.stopAllAction();
      this._mixer.uncacheRoot(this._modelScene);
    }

    for (let i = 0; i < this._clonedMaterials.length; i++) {
      this._clonedMaterials[i]?.dispose?.();
    }
    this._clonedMaterials.length = 0;
    this._uniformControllers.length = 0;

    if (this._isFallbackModel && this._modelScene) {
      this._modelScene.traverse((n) => {
        if (n.isMesh) n.geometry?.dispose?.();
      });
    }

    this._shieldVisual.domeMesh?.geometry?.dispose?.();
    this._shieldVisual.domeMat?.dispose?.();
    this._shieldVisual.floorRing?.geometry?.dispose?.();
    this._shieldVisual.ringMat?.dispose?.();

    if (this._localDizzyHalo) {
      this._localDizzyHalo.traverse((n) => {
        if (n.isMesh) {
          n.geometry?.dispose?.();
          n.material?.dispose?.();
        }
      });
    }

    if (this._glassShards) {
      this._glassShards.geo?.dispose?.();
      this._glassShards.mat?.dispose?.();
    }

    if (this.root.parent) {
      this.root.parent.remove(this.root);
    }
  }
}

export default BossController;
