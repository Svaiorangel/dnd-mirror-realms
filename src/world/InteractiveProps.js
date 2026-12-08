/**
 * Interactive World Props: Vine-Bound Rear-Rim Relic Chest, Dragon Egg Relic,
 * Destructible Crates/Crystals, Pooled Tumbling Splinters, and Parabolic Bouncy Loot Arcs!
 *
 * Delivers Acornia: Mirror Worlds Traits #10, #11 & #13 under strict 60FPS WebGL2 budgets:
 *  1. Vine-Bound Rear-Rim Relic Chest (`arcane_runed_chest` + `dragon_egg_relic`):
 *     - Merged thorny dark-plum/crimson briar vine coils (1 shared material, 0 extra shader programs!)
 *     - On BOSS_DEFEATED: white flash/cracks shatter vines (CHEST_VINES_SHATTER + VFX_SPAWN)
 *     - Guaranteed 3-tier hinged lid opener (embedded clip / named lid / 1-time geometry height split)
 *     - On D20 reveal (CHEST_OPEN_START / D20_RESULT): anticipation wiggle + squash-pop lid fling +
 *       vertical golden god-ray loot pillar (zero-ShaderMaterial additive gradient texture!) +
 *       rising spinning `dragon_egg_relic`!
 *  2. Destructible Crates (`destructible_loot_crate`) & Shadowfell Crystals:
 *     - Pure solid-white hit-flash (`uHitFlash`) + directional knock-tilt wobble (`castShadow = false`)
 *     - Burst into tumbling stylized wooden splinters (64-instance InstancedMesh pool, 1 draw call)
 *     - Eject coins, mana shards & healing hearts in high bouncy parabolic arcs (24-slot pool
 *       sharing 1 baked-vertex-color standard material, squash-and-stretch floor landing & magnetic pickup!)
 */

import * as THREE from 'three';
import { EVENTS } from '../core/EventBus.js';
import {
  ASSETS,
  COLLISION_LAYERS,
  COMBAT_CONFIG,
  PALETTES,
  UI_TEXT_TR,
  VFX_CONFIG,
  WORLD_IDS,
  WORLD_LAYOUT,
} from '../data/gameConfig.js';
import {
  cloneMeshyAsset,
  collectUniqueMaterials,
  createSharedDecorMaterial,
  disposeObjectTree,
  enhanceWorldObjectMaterials,
  ensurePropNormalized,
  mergeColoredGeometries,
  setMaterialsHighlight,
  setMaterialsHitFlash,
} from './SanctuaryBuilder.js';

export const CHEST_STATES = Object.freeze({
  VINE_LOCKED: 'VINE_LOCKED',
  VINE_BREAK: 'VINE_BREAK',
  CLOSED_READY: 'CLOSED_READY',
  OPENING: 'OPENING',
  OPEN: 'OPEN',
});

const DEBRIS_POOL_SIZE = VFX_CONFIG.pools.debrisShards || 64;
const LOOT_POOL_SIZE = VFX_CONFIG.pools.lootPickups || 24;

const COLOR_VINE_CRIMSON = new THREE.Color(PALETTES.mirror.briarCrimsonRim);
const COLOR_CRACK_WHITE = new THREE.Color('#FFFFFF');

// Pre-allocated scratch math (zero GC in update/fixedUpdate)
const _m4 = new THREE.Matrix4();
const _vPos = new THREE.Vector3();
const _vScale = new THREE.Vector3();
const _qRot = new THREE.Quaternion();
const _euler = new THREE.Euler();
const _clampPos = { x: 0, z: 0 };

function clamp01(v) {
  return v < 0 ? 0 : v > 1 ? 1 : v;
}

function easeOutCubic(t) {
  const u = 1 - t;
  return 1 - u * u * u;
}

function easeOutBack(t) {
  const c1 = 1.70158;
  const c3 = c1 + 1;
  return 1 + c3 * Math.pow(t - 1, 3) + c1 * Math.pow(t - 1, 2);
}

// ============================================================================
// Procedural Fallback Meshes (only used when Meshy GLBs are absent)
// ============================================================================

function createFallbackChest() {
  const g = new THREE.Group();
  const baseMat = createSharedDecorMaterial(0.56, 0.24);
  const baseGeo = mergeColoredGeometries([
    { geo: new THREE.BoxGeometry(1.36, 0.62, 0.92), color: '#9E6234', pos: [0, 0.31, 0] },
    { geo: new THREE.BoxGeometry(1.42, 0.12, 0.96), color: '#E3B34C', pos: [0, 0.56, 0] },
  ]);
  const base = new THREE.Mesh(baseGeo, baseMat);
  base.name = 'chest_base';
  g.add(base);

  const lidGroup = new THREE.Group();
  lidGroup.name = 'chest_lid';
  lidGroup.position.set(0, 0.62, -0.46);

  const lidGeo = mergeColoredGeometries([
    { geo: new THREE.CylinderGeometry(0.46, 0.46, 1.36, 10, 1, false, 0, Math.PI), color: '#9E6234', pos: [0, 0, 0.46], rot: [0, 0, Math.PI * 0.5] },
    { geo: new THREE.CylinderGeometry(0.485, 0.485, 0.18, 10, 1, false, 0, Math.PI), color: '#E3B34C', pos: [0, 0, 0.46], rot: [0, 0, Math.PI * 0.5] },
    { geo: new THREE.IcosahedronGeometry(0.14, 0), color: '#3CE0D0', pos: [0, 0.04, 0.92] },
  ]);
  lidGroup.add(new THREE.Mesh(lidGeo, baseMat));
  g.add(lidGroup);
  return g;
}

function createFallbackDragonEgg() {
  const geo = mergeColoredGeometries([
    { geo: new THREE.SphereGeometry(0.29, 12, 10), color: '#4CE0D6', pos: [0, 0.39, 0], scale: [1.0, 1.34, 1.0] },
    { geo: new THREE.TorusGeometry(0.28, 0.025, 6, 14), color: '#FFD84D', pos: [0, 0.38, 0], rot: [Math.PI * 0.5, 0, 0] },
    { geo: new THREE.TorusGeometry(0.22, 0.02, 6, 14), color: '#FFD84D', pos: [0, 0.56, 0], rot: [Math.PI * 0.5, 0, 0] },
  ]);
  const g = new THREE.Group();
  g.add(new THREE.Mesh(geo, createSharedDecorMaterial(0.26, 0.45)));
  return g;
}

function createFallbackCrate() {
  const geo = mergeColoredGeometries([
    { geo: new THREE.BoxGeometry(0.84, 0.84, 0.84), color: '#A56A3D', pos: [0, 0.42, 0] },
    { geo: new THREE.BoxGeometry(0.88, 0.1, 0.88), color: '#4B4457', pos: [0, 0.7, 0] },
    { geo: new THREE.BoxGeometry(0.88, 0.1, 0.88), color: '#4B4457', pos: [0, 0.15, 0] },
  ]);
  const g = new THREE.Group();
  g.add(new THREE.Mesh(geo, createSharedDecorMaterial(0.74, 0.14)));
  return g;
}

// ============================================================================
// Guaranteed 3-Tier Hinged Lid Rig for Single-Mesh or Multi-Mesh Chest GLBs
// ============================================================================

function ensureChestLidRig(chestRoot) {
  let existingLid = null;
  chestRoot.traverse((node) => {
    if (!existingLid && node !== chestRoot && /lid|top|cover|cap|kapak/i.test(node.name)) {
      existingLid = node;
    }
  });
  if (existingLid) {
    return { lidPivot: existingLid, baseRotX: existingLid.rotation.x, didSplit: false };
  }

  chestRoot.updateMatrixWorld(true);
  const fullBox = new THREE.Box3().setFromObject(chestRoot);
  const height = Math.max(0.4, fullBox.max.y - fullBox.min.y);
  const depth = Math.max(0.4, fullBox.max.z - fullBox.min.z);
  const splitY = fullBox.min.y + height * 0.54;
  const hingeZ = fullBox.min.z + depth * 0.08;

  const invRoot = new THREE.Matrix4().copy(chestRoot.matrixWorld).invert();
  const lidPivot = new THREE.Group();
  lidPivot.name = 'chest_split_lid_pivot';
  lidPivot.position.set(0, splitY - fullBox.min.y, hingeZ);

  const meshesToSplit = [];
  chestRoot.traverse((node) => {
    if (node.isMesh && node.geometry && !node.isSkinnedMesh) {
      meshesToSplit.push(node);
    }
  });

  let splitAny = false;
  for (let m = 0; m < meshesToSplit.length; m++) {
    const mesh = meshesToSplit[m];
    const geo = mesh.geometry;
    if (!geo.attributes.position) continue;

    const toRoot = new THREE.Matrix4().multiplyMatrices(invRoot, mesh.matrixWorld);
    const nonIndexed = geo.index ? geo.toNonIndexed() : geo.clone();
    const pAttr = nonIndexed.attributes.position;
    const nAttr = nonIndexed.attributes.normal;
    const uvAttr = nonIndexed.attributes.uv;
    const triCount = Math.floor(pAttr.count / 3);

    const basePos = [];
    const baseNorm = nAttr ? [] : null;
    const baseUv = uvAttr ? [] : null;
    const lidPos = [];
    const lidNorm = nAttr ? [] : null;
    const lidUv = uvAttr ? [] : null;

    const vA = new THREE.Vector3();
    const vB = new THREE.Vector3();
    const vC = new THREE.Vector3();
    const nA = new THREE.Vector3();
    const normalMat = new THREE.Matrix3().getNormalMatrix(toRoot);

    for (let t = 0; t < triCount; t++) {
      const i0 = t * 3;
      vA.fromBufferAttribute(pAttr, i0).applyMatrix4(toRoot);
      vB.fromBufferAttribute(pAttr, i0 + 1).applyMatrix4(toRoot);
      vC.fromBufferAttribute(pAttr, i0 + 2).applyMatrix4(toRoot);

      const isLid = (vA.y + vB.y + vC.y) / 3.0 >= splitY - fullBox.min.y;
      const targetPos = isLid ? lidPos : basePos;
      const targetNorm = isLid ? lidNorm : baseNorm;
      const targetUv = isLid ? lidUv : baseUv;
      const verts = [vA, vB, vC];

      for (let k = 0; k < 3; k++) {
        targetPos.push(
          verts[k].x,
          isLid ? verts[k].y - lidPivot.position.y : verts[k].y,
          isLid ? verts[k].z - lidPivot.position.z : verts[k].z
        );
        if (nAttr && targetNorm) {
          nA.fromBufferAttribute(nAttr, i0 + k).applyMatrix3(normalMat).normalize();
          targetNorm.push(nA.x, nA.y, nA.z);
        }
        if (uvAttr && targetUv) {
          targetUv.push(uvAttr.getX(i0 + k), uvAttr.getY(i0 + k));
        }
      }
    }
    nonIndexed.dispose();

    if (lidPos.length > 0 && basePos.length > 0) {
      const makeGeo = (posArr, normArr, uvArr) => {
        const g = new THREE.BufferGeometry();
        g.setAttribute('position', new THREE.Float32BufferAttribute(posArr, 3));
        if (normArr) g.setAttribute('normal', new THREE.Float32BufferAttribute(normArr, 3));
        else g.computeVertexNormals();
        if (uvArr) g.setAttribute('uv', new THREE.Float32BufferAttribute(uvArr, 2));
        return g;
      };

      const baseMesh = new THREE.Mesh(makeGeo(basePos, baseNorm, baseUv), mesh.material);
      baseMesh.castShadow = true;
      baseMesh.receiveShadow = true;
      chestRoot.add(baseMesh);

      const lidMesh = new THREE.Mesh(makeGeo(lidPos, lidNorm, lidUv), mesh.material);
      lidMesh.castShadow = false;
      lidMesh.receiveShadow = true;
      lidPivot.add(lidMesh);

      mesh.visible = false;
      splitAny = true;
    }
  }

  if (splitAny) {
    chestRoot.add(lidPivot);
    return { lidPivot, baseRotX: 0, didSplit: true };
  }
  return { lidPivot: null, baseRotX: 0, didSplit: false };
}

// ============================================================================
// Merged Briar Vine Cage (1 shared material, 0 custom ShaderMaterials, 0 shadows!)
// ============================================================================

function createChestVineCage() {
  const group = new THREE.Group();
  group.name = 'chest_briar_vines';

  const vineMat = new THREE.MeshStandardMaterial({
    color: '#FFFFFF',
    vertexColors: true,
    emissive: COLOR_VINE_CRIMSON.clone(),
    emissiveIntensity: 0.45,
    roughness: 0.56,
    metalness: 0.1,
  });

  const coils = [];
  const coilSpecs = [
    { yBase: 0.22, yTop: 1.08, twist: 1.85, rx: 0.82, rz: 0.62, phase: 0.0 },
    { yBase: 0.18, yTop: 1.12, twist: -2.05, rx: 0.86, rz: 0.66, phase: 1.6 },
    { yBase: 0.3, yTop: 1.04, twist: 1.45, rx: 0.78, rz: 0.58, phase: 3.15 },
    { yBase: 0.12, yTop: 0.96, twist: -1.6, rx: 0.88, rz: 0.68, phase: 4.7 },
  ];

  for (let c = 0; c < coilSpecs.length; c++) {
    const sp = coilSpecs[c];
    const pts = [];
    const steps = 14;
    for (let s = 0; s <= steps; s++) {
      const t = s / steps;
      const ang = sp.phase + t * Math.PI * sp.twist;
      const radScale = 1.0 - Math.sin(t * Math.PI) * 0.06;
      pts.push(
        new THREE.Vector3(
          Math.cos(ang) * sp.rx * radScale,
          sp.yBase + (sp.yTop - sp.yBase) * t,
          Math.sin(ang) * sp.rz * radScale
        )
      );
    }

    const parts = [
      { geo: new THREE.TubeGeometry(new THREE.CatmullRomCurve3(pts), 16, 0.058, 5, false), color: '#240915' },
    ];
    for (let k = 2; k < steps - 1; k += 3) {
      const pt = pts[k];
      parts.push({
        geo: new THREE.ConeGeometry(0.05, 0.16, 4),
        color: PALETTES.mirror.briarCrimsonRim,
        pos: [pt.x, pt.y, pt.z],
        rot: [0.35, sp.phase + k, 0.55],
      });
    }

    const coilMesh = new THREE.Mesh(mergeColoredGeometries(parts), vineMat);
    coilMesh.castShadow = false;
    coilMesh.receiveShadow = false;
    group.add(coilMesh);
    coils.push({ group: coilMesh, dirAngle: sp.phase });
  }

  return { group, coils, mat: vineMat };
}

/**
 * Lightweight zero-ShaderMaterial Vertical Golden God-Ray Pillar (#FFE57F) using
 * a vertical gradient SRGBCanvasTexture on a shared additive MeshBasicMaterial!
 */
function createGodRayGradientTexture() {
  const canvas = document.createElement('canvas');
  canvas.width = 64;
  canvas.height = 256;
  const ctx = canvas.getContext('2d');
  const grad = ctx.createLinearGradient(0, 256, 0, 0);
  grad.addColorStop(0.0, 'rgba(255, 229, 127, 0.0)');
  grad.addColorStop(0.16, 'rgba(255, 240, 175, 0.88)');
  grad.addColorStop(0.55, 'rgba(255, 229, 127, 0.42)');
  grad.addColorStop(1.0, 'rgba(255, 229, 127, 0.0)');
  ctx.fillStyle = grad;
  ctx.fillRect(0, 0, 64, 256);
  const tex = new THREE.CanvasTexture(canvas);
  tex.colorSpace = THREE.SRGBColorSpace;
  tex.needsUpdate = true;
  return tex;
}

function createGoldenGodRayPillar(height = 4.8, radius = 0.72) {
  const group = new THREE.Group();
  group.name = 'chest_golden_god_ray';
  group.visible = false;

  const tex = createGodRayGradientTexture();
  const mat = new THREE.MeshBasicMaterial({
    map: tex,
    color: PALETTES.mirror.godRayGold,
    fog: true,
    transparent: true,
    vertexColors: false,
    opacity: 0.0,
    blending: THREE.AdditiveBlending,
    depthWrite: false,
    side: THREE.DoubleSide,
  });

  const outerGeo = new THREE.CylinderGeometry(radius * 1.2, radius * 0.68, height, 14, 1, true);
  outerGeo.translate(0, height * 0.5, 0);
  const outer = new THREE.Mesh(outerGeo, mat);
  outer.renderOrder = 10;
  group.add(outer);

  const innerGeo = new THREE.CylinderGeometry(radius * 0.5, radius * 0.28, height * 1.05, 12, 1, true);
  innerGeo.translate(0, height * 0.52, 0);
  const inner = new THREE.Mesh(innerGeo, mat);
  inner.renderOrder = 10;
  group.add(inner);

  return { group, mat };
}

// ============================================================================
// Main InteractiveProps Class
// ============================================================================

export class InteractiveProps {
  constructor(options = {}) {
    this._bus = options.bus || null;
    this._config = options.config || null;
    this._layout = options.config?.WORLD_LAYOUT || WORLD_LAYOUT;
    this._combatCfg = options.config?.COMBAT_CONFIG || COMBAT_CONFIG;
    this._assetLoader = options.assetLoader || null;
    this._collisionSystem = options.collisionSystem || null;
    this._materialEnhancer = options.materialEnhancer || null;
    this._lightRoot = options.lightRoot || null;
    this._mirrorRoot = options.mirrorRoot || null;
    this._sharedRoot = options.sharedRoot || null;

    this._activeWorld = WORLD_IDS.LIGHT_SANCTUARY;
    this._reduceFlash = false;
    this._elapsed = 0;
    this._playerPos = { x: this._layout.playerSpawn.x, y: 0, z: this._layout.playerSpawn.z };

    this._chestState = CHEST_STATES.VINE_LOCKED;
    this._chestStateTimer = 0;
    this._chestRoot = null;
    this._chestBodyPivot = null;
    this._chestMaterials = [];
    this._chestLidRig = null;
    this._chestMixer = null;
    this._chestOpenAction = null;
    this._vineCage = null;
    this._godRay = null;
    this._chestLight = null;
    this._eggRoot = null;
    this._eggVisible = false;
    this._chestCrackEmitted = false;
    this._chestShatterEmitted = false;
    this._chestHopPhase = 0;
    this._chestLastRoll = 20;
    this.chestInteractable = null;

    this._destructibles = [];
    this._destructibleById = new Map();

    this._debrisInstanced = null;
    this._debrisSlots = [];
    this._debrisCursor = 0;

    this._lootGroup = new THREE.Group();
    this._lootGroup.name = 'interactive_loot_pool';
    this._lootSlots = [];

    this._unsubs = [];
    this._bindEvents();
  }

  get chestState() {
    return this._chestState;
  }

  get vinesIntact() {
    return this._chestState === CHEST_STATES.VINE_LOCKED;
  }

  get eggVisible() {
    return this._eggVisible;
  }

  get destructibles() {
    return this._destructibles;
  }

  build(anchors = {}) {
    this._buildRelicChest(anchors.chestPedestalAnchor);
    this._buildDestructibleCrates();
    if (Array.isArray(anchors.mirrorCrystals)) {
      this._registerMirrorCrystals(anchors.mirrorCrystals);
    }
    this._buildDebrisPool();
    this._buildLootPool();
  }

  setActiveWorld(worldId) {
    const normalized = worldId === WORLD_IDS.SHADOW_MIRROR ? WORLD_IDS.SHADOW_MIRROR : WORLD_IDS.LIGHT_SANCTUARY;
    this._activeWorld = normalized;
    for (let i = 0; i < this._lootSlots.length; i++) {
      const slot = this._lootSlots[i];
      if (slot.active) {
        slot.group.visible = slot.worldId === normalized;
      }
    }
  }

  setPlayerPosition(x, y, z) {
    this._playerPos.x = x;
    this._playerPos.y = y || 0;
    this._playerPos.z = z;
  }

  getChestState() {
    const cfg = this._layout.mirror.relicChest;
    return {
      state: this._chestState,
      vinesIntact: this._chestState === CHEST_STATES.VINE_LOCKED,
      eggVisible: this._eggVisible,
      unlocked: this._chestState !== CHEST_STATES.VINE_LOCKED && this._chestState !== CHEST_STATES.VINE_BREAK,
      opened: this._chestState === CHEST_STATES.OPEN || this._chestState === CHEST_STATES.OPENING,
      pos: { x: cfg.x, y: 0.08, z: cfg.z },
    };
  }

  unlockVines() {
    if (this._chestState !== CHEST_STATES.VINE_LOCKED) return false;
    this._chestState = CHEST_STATES.VINE_BREAK;
    this._chestStateTimer = 0;
    this._chestCrackEmitted = false;
    this._chestShatterEmitted = false;
    return true;
  }

  openChest(rollValue = 20, tierIndex = 3, emitEvent = true) {
    if (this._chestState === CHEST_STATES.OPENING || this._chestState === CHEST_STATES.OPEN) {
      return false;
    }
    if (this._chestState === CHEST_STATES.VINE_LOCKED || this._chestState === CHEST_STATES.VINE_BREAK) {
      if (this._vineCage) this._vineCage.group.visible = false;
    }

    this._chestState = CHEST_STATES.OPENING;
    this._chestStateTimer = 0;
    this._chestLastRoll = rollValue;
    this._eggVisible = false;

    const cfg = this._layout.mirror.relicChest;
    if (emitEvent && this._bus) {
      this._bus.emit(EVENTS.CHEST_OPEN_START, {
        x: cfg.x,
        y: 0.5,
        z: cfg.z,
        rollValue,
        tierIndex,
      });
    }
    return true;
  }

  hitProp(id, damage = 20, dirX = 0, dirZ = 1) {
    const prop = this._destructibleById.get(id);
    if (!prop || prop.broken) return false;
    if (prop.hitCooldown > 0) return false;

    prop.hitCooldown = 0.03;
    prop.hp = Math.max(0, prop.hp - Math.max(1, damage));
    prop.hitFlashTimer = 0.095;
    if (prop.materials.length > 0) {
      setMaterialsHitFlash(prop.materials, 1.0, this._reduceFlash);
    }

    const len = Math.hypot(dirX, dirZ) || 1;
    prop.tiltX = (dirZ / len) * 0.24;
    prop.tiltZ = -(dirX / len) * 0.24;
    prop.squashY = 0.76;
    prop.squashVel = 4.4;

    if (prop.hp <= 0) {
      this._breakProp(prop, dirX / len, dirZ / len);
    } else {
      this._spawnDebrisBurst(prop.x, 0.55, prop.z, 3);
    }
    return true;
  }

  damageProp(id, damage = 20, dirX = 0, dirZ = 1) {
    return this.hitProp(id, damage, dirX, dirZ);
  }

  damageCrate(id, damage = 20, dirX = 0, dirZ = 1) {
    return this.hitProp(id, damage, dirX, dirZ);
  }

  getDestructibles(worldId = this._activeWorld) {
    const out = [];
    for (let i = 0; i < this._destructibles.length; i++) {
      const p = this._destructibles[i];
      if (!p.broken && p.worldId === worldId) {
        out.push(p);
      }
    }
    return out;
  }

  getActiveCrates(worldId = this._activeWorld) {
    return this.getDestructibles(worldId);
  }

  damageDestructiblesInRadius(x, z, radius, damage = 20, dirX = 0, dirZ = 1, worldId = this._activeWorld) {
    let hits = 0;
    for (let i = 0; i < this._destructibles.length; i++) {
      const p = this._destructibles[i];
      if (p.broken || p.worldId !== worldId) continue;
      const dx = p.x - x;
      const dz = p.z - z;
      const sumR = radius + p.radius;
      if (dx * dx + dz * dz <= sumR * sumR) {
        const len = Math.hypot(dx, dz) || 1;
        if (this.hitProp(p.id, damage, dirX || dx / len, dirZ || dz / len)) {
          hits += 1;
        }
      }
    }
    return hits;
  }

  damageDestructiblesInArc(x, z, yaw, range, arcRad, damage = 20, worldId = this._activeWorld) {
    const fwdX = Math.sin(yaw);
    const fwdZ = Math.cos(yaw);
    const cosHalf = Math.cos(arcRad * 0.5);
    let hits = 0;

    for (let i = 0; i < this._destructibles.length; i++) {
      const p = this._destructibles[i];
      if (p.broken || p.worldId !== worldId) continue;
      const dx = p.x - x;
      const dz = p.z - z;
      const dist = Math.hypot(dx, dz);
      if (dist > range + p.radius) continue;
      if (dist > 0.05) {
        const dot = (dx * fwdX + dz * fwdZ) / dist;
        if (dot < cosHalf) continue;
      }
      if (this.hitProp(p.id, damage, fwdX, fwdZ)) {
        hits += 1;
      }
    }
    return hits;
  }

  spawnParabolicLoot({ type = 'gold', value = 15, x = 0, y = 0.55, z = 0, worldId = this._activeWorld } = {}) {
    let slot = null;
    for (let i = 0; i < this._lootSlots.length; i++) {
      if (!this._lootSlots[i].active) {
        slot = this._lootSlots[i];
        break;
      }
    }
    if (!slot) return null;

    const dCfg = this._combatCfg.destructibles;
    const toCenterAng = Math.atan2(-z, -x);
    const spread = (Math.random() - 0.5) * 2.1;
    const launchAng = Math.hypot(x, z) > 4.0 ? toCenterAng + spread : Math.random() * Math.PI * 2;
    const horizSpeed = dCfg.lootLaunchVxzMin + Math.random() * (dCfg.lootLaunchVxzMax - dCfg.lootLaunchVxzMin);
    const upSpeed = dCfg.lootLaunchVyMin + Math.random() * (dCfg.lootLaunchVyMax - dCfg.lootLaunchVyMin);

    slot.active = true;
    slot.type = type;
    slot.value = value;
    slot.worldId = worldId;
    slot.x = x;
    slot.y = y;
    slot.z = z;
    slot.vx = Math.cos(launchAng) * horizSpeed;
    slot.vy = upSpeed;
    slot.vz = Math.sin(launchAng) * horizSpeed;
    slot.bounces = 0;
    slot.age = 0;
    slot.settled = false;
    slot.squashY = 1.15;
    slot.squashVel = 0;
    slot.phase = Math.random() * Math.PI * 2;

    for (const key in slot.visuals) {
      slot.visuals[key].visible = key === type;
    }
    slot.beamMesh.visible = type !== 'gold';
    slot.group.visible = worldId === this._activeWorld;
    slot.group.position.set(x, y, z);

    if (this._bus) {
      this._bus.emit(EVENTS.LOOT_SPAWNED, {
        type,
        rarity: type === 'gold' ? 'common' : 'rare',
        value,
        x,
        y,
        z,
      });
    }
    return slot;
  }

  fixedUpdate(fixedDt) {
    const dt = Math.min(Math.max(fixedDt || 0, 0), 0.05);
    this._updateDebrisPhysics(dt);
    this._updateLootPhysics(dt);
  }

  update(realDt, scaledDt) {
    const dt = Math.min(Math.max(realDt || 0, 0), 0.05);
    const sDt = Math.min(Math.max(scaledDt || 0, 0), 0.05);
    this._elapsed = (this._elapsed + dt) % 600.0;

    this._updateRelicChest(dt, sDt);
    this._updateDestructibleVisuals(dt);
  }

  reset() {
    this._chestState = CHEST_STATES.VINE_LOCKED;
    this._chestStateTimer = 0;
    this._chestCrackEmitted = false;
    this._chestShatterEmitted = false;
    this._eggVisible = false;

    if (this._chestBodyPivot) {
      this._chestBodyPivot.position.set(0, 0, 0);
      this._chestBodyPivot.rotation.set(0, 0, 0);
      this._chestBodyPivot.scale.set(1, 1, 1);
    }
    if (this._chestLidRig?.lidPivot) {
      this._chestLidRig.lidPivot.rotation.x = this._chestLidRig.baseRotX;
    }
    if (this._chestMixer) {
      this._chestMixer.stopAllAction();
    }
    if (this._vineCage) {
      this._vineCage.group.visible = true;
      this._vineCage.mat.emissive.copy(COLOR_VINE_CRIMSON);
      this._vineCage.mat.emissiveIntensity = 0.45;
      for (let i = 0; i < this._vineCage.coils.length; i++) {
        const c = this._vineCage.coils[i];
        c.group.position.set(0, 0, 0);
        c.group.rotation.set(0, 0, 0);
        c.group.scale.setScalar(1.0);
      }
    }
    if (this._godRay) {
      this._godRay.group.visible = false;
      this._godRay.mat.opacity = 0;
    }
    if (this._eggRoot) {
      this._eggRoot.visible = false;
      this._eggRoot.position.y = this._layout.mirror.relicChest.eggHiddenY || 0.42;
      this._eggRoot.scale.setScalar(0.01);
    }
    if (this.chestInteractable) {
      this.chestInteractable.labelTr = UI_TEXT_TR.prompts.lockedChest;
      this.chestInteractable.highlight = 0;
      setMaterialsHighlight(this._chestMaterials, 0);
    }

    for (let i = 0; i < this._destructibles.length; i++) {
      const p = this._destructibles[i];
      p.broken = false;
      p.hp = p.maxHp;
      p.hitFlashTimer = 0;
      p.hitCooldown = 0;
      p.tiltX = 0;
      p.tiltZ = 0;
      p.squashY = 1.0;
      p.squashVel = 0;
      p.object.visible = true;
      p.object.rotation.set(0, p.baseRotY, 0);
      p.object.scale.setScalar(p.baseScale);
      if (p.crystalRef) {
        p.crystalRef.broken = false;
      }
      if (p.materials.length > 0) {
        setMaterialsHitFlash(p.materials, 0, false);
      }
      if (this._collisionSystem) {
        this._collisionSystem.setColliderActive(p.id, true, p.worldId);
      }
    }

    for (let i = 0; i < this._debrisSlots.length; i++) {
      this._debrisSlots[i].active = false;
      _m4.makeScale(0, 0, 0);
      this._debrisInstanced.setMatrixAt(i, _m4);
    }
    if (this._debrisInstanced) {
      this._debrisInstanced.instanceMatrix.needsUpdate = true;
    }

    for (let i = 0; i < this._lootSlots.length; i++) {
      this._lootSlots[i].active = false;
      this._lootSlots[i].group.visible = false;
    }
  }

  dispose() {
    for (let i = 0; i < this._unsubs.length; i++) {
      this._unsubs[i]();
    }
    this._unsubs.length = 0;

    if (this._chestMixer) {
      this._chestMixer.stopAllAction();
      this._chestMixer = null;
    }
    if (this._chestRoot) {
      if (this._chestRoot.parent) this._chestRoot.parent.remove(this._chestRoot);
      disposeObjectTree(this._chestRoot);
    }
    for (let i = 0; i < this._destructibles.length; i++) {
      const p = this._destructibles[i];
      if (!p.isCrystal && p.object) {
        if (p.object.parent) p.object.parent.remove(p.object);
        disposeObjectTree(p.object);
      }
    }
    if (this._debrisInstanced) {
      if (this._debrisInstanced.parent) this._debrisInstanced.parent.remove(this._debrisInstanced);
      this._debrisInstanced.geometry.dispose();
      this._debrisInstanced.material.dispose();
    }
    if (this._lootGroup) {
      if (this._lootGroup.parent) this._lootGroup.parent.remove(this._lootGroup);
      disposeObjectTree(this._lootGroup);
    }
    this._destructibles.length = 0;
    this._destructibleById.clear();
  }

  // --------------------------------------------------------------------------
  // Internal Builders
  // --------------------------------------------------------------------------

  _buildRelicChest(pedestalAnchor) {
    const cfg = this._layout.mirror.relicChest;
    const px = pedestalAnchor?.x ?? cfg.x;
    const py = pedestalAnchor?.y ?? 0.08;
    const pz = pedestalAnchor?.z ?? cfg.z;

    const root = new THREE.Group();
    root.name = cfg.id;
    root.position.set(px, py, pz);
    root.rotation.y = cfg.rotationY || 0;

    const bodyPivot = new THREE.Group();
    bodyPivot.name = 'chest_body_pivot';
    root.add(bodyPivot);

    const model = cloneMeshyAsset(this._assetLoader, cfg.assetKey) || createFallbackChest();
    ensurePropNormalized(model, ASSETS.arcane_runed_chest.targetHeight, 1.0);
    this._chestMaterials = enhanceWorldObjectMaterials(model, {
      role: 'relic',
      worldId: WORLD_IDS.SHADOW_MIRROR,
      cloneMaterials: true,
      castShadow: true,
      receiveShadow: true,
      materialEnhancer: this._materialEnhancer,
    });
    bodyPivot.add(model);

    const clips = this._assetLoader?.getClips?.(cfg.assetKey) || model.userData?.__clips || [];
    if (clips.length > 0) {
      this._chestMixer = new THREE.AnimationMixer(model);
      this._chestOpenAction = this._chestMixer.clipAction(clips[0]);
      this._chestOpenAction.setLoop(THREE.LoopOnce, 1);
      this._chestOpenAction.clampWhenFinished = true;
    } else {
      this._chestLidRig = ensureChestLidRig(model);
    }

    // Procedural thorny briar vine cage (1 shared material, 0 extra shader programs!)
    this._vineCage = createChestVineCage();
    bodyPivot.add(this._vineCage.group);

    // Rising Dragon Egg Relic nested cleanly inside chest
    const eggModel = cloneMeshyAsset(this._assetLoader, 'dragon_egg_relic') || createFallbackDragonEgg();
    ensurePropNormalized(eggModel, ASSETS.dragon_egg_relic.targetHeight, 1.0);
    enhanceWorldObjectMaterials(eggModel, {
      role: 'relic',
      worldId: WORLD_IDS.SHADOW_MIRROR,
      castShadow: false,
      receiveShadow: false,
      materialEnhancer: this._materialEnhancer,
    });
    eggModel.name = 'dragon_egg_relic_instance';
    eggModel.position.set(0, cfg.eggHiddenY || 0.42, 0);
    eggModel.scale.setScalar(0.01);
    eggModel.visible = false;
    root.add(eggModel);
    this._eggRoot = eggModel;

    // Vertical golden god-ray loot pillar (zero custom ShaderMaterial!)
    this._godRay = createGoldenGodRayPillar(VFX_CONFIG.godRayHeight || 4.8, 0.72);
    this._godRay.group.position.set(0, 0.45, 0);
    root.add(this._godRay.group);

    this._chestLight = null; // LightingDirector owns constant-count PointLights so numPointLights stays invariant!

    this._chestRoot = root;
    this._chestBodyPivot = bodyPivot;
    if (this._mirrorRoot) {
      this._mirrorRoot.add(root);
    }

    this.chestInteractable = {
      id: cfg.id,
      type: 'relic_chest',
      object: root,
      materials: this._chestMaterials,
      x: px,
      y: py + 1.45,
      z: pz,
      interactRadius: cfg.interactRadius || 3.1,
      labelTr: UI_TEXT_TR.prompts.lockedChest,
      keyHint: 'E',
      highlight: 0,
    };

    if (this._collisionSystem) {
      this._collisionSystem.addCircle(cfg.id, px, pz, cfg.colliderRadius || 0.95, {
        worldId: WORLD_IDS.SHADOW_MIRROR,
        layer: COLLISION_LAYERS.WORLD,
        tag: 'relic_chest',
      });
    }
  }

  _buildDestructibleCrates() {
    const groups = [
      { worldId: WORLD_IDS.LIGHT_SANCTUARY, parent: this._lightRoot, list: this._layout.light.destructibles || [] },
      { worldId: WORLD_IDS.SHADOW_MIRROR, parent: this._mirrorRoot, list: this._layout.mirror.destructibles || [] },
    ];

    for (let g = 0; g < groups.length; g++) {
      const { worldId, parent, list } = groups[g];
      if (!parent) continue;

      for (let i = 0; i < list.length; i++) {
        const cfg = list[i];
        const container = new THREE.Group();
        container.name = cfg.id;
        container.position.set(cfg.x, 0, cfg.z);
        container.rotation.y = cfg.rotationY || 0;

        const model = cloneMeshyAsset(this._assetLoader, cfg.assetKey) || createFallbackCrate();
        ensurePropNormalized(model, ASSETS.destructible_loot_crate.targetHeight, cfg.scaleMultiplier || 1.0);
        const mats = enhanceWorldObjectMaterials(model, {
          role: 'destructible',
          worldId,
          cloneMaterials: true,
          castShadow: false, // Trim 11 small shadow casters for crisp 60FPS SwiftShader & mobile!
          receiveShadow: true,
          materialEnhancer: this._materialEnhancer,
        });
        container.add(model);
        parent.add(container);

        const entry = {
          id: cfg.id,
          worldId,
          object: container,
          materials: mats,
          x: cfg.x,
          z: cfg.z,
          radius: cfg.colliderRadius || 0.56,
          hp: cfg.hp || this._combatCfg.destructibles.defaultHp,
          maxHp: cfg.hp || this._combatCfg.destructibles.defaultHp,
          lootType: cfg.lootType || 'gold',
          isCrystal: false,
          broken: false,
          baseRotY: cfg.rotationY || 0,
          baseScale: 1.0,
          hitFlashTimer: 0,
          hitCooldown: 0,
          tiltX: 0,
          tiltZ: 0,
          squashY: 1.0,
          squashVel: 0,
        };
        this._destructibles.push(entry);
        this._destructibleById.set(entry.id, entry);

        if (this._collisionSystem) {
          this._collisionSystem.addCircle(cfg.id, cfg.x, cfg.z, entry.radius, {
            worldId,
            layer: COLLISION_LAYERS.PROP,
            tag: 'destructible',
            userData: { propId: cfg.id, destructible: true },
          });
        }
      }
    }
  }

  _registerMirrorCrystals(crystals) {
    for (let i = 0; i < crystals.length; i++) {
      const cr = crystals[i];
      const mats = collectUniqueMaterials(cr.group, false);
      const entry = {
        id: cr.id,
        worldId: WORLD_IDS.SHADOW_MIRROR,
        object: cr.group,
        crystalRef: cr,
        materials: mats,
        x: cr.x,
        z: cr.z,
        radius: cr.colliderRadius || 0.7,
        hp: 10,
        maxHp: 10,
        lootType: 'mana',
        isCrystal: true,
        broken: false,
        baseRotY: 0,
        baseScale: 1.0,
        hitFlashTimer: 0,
        hitCooldown: 0,
        tiltX: 0,
        tiltZ: 0,
        squashY: 1.0,
        squashVel: 0,
      };
      this._destructibles.push(entry);
      this._destructibleById.set(entry.id, entry);
    }
  }

  _buildDebrisPool() {
    // 64 chunky splinters sharing vertex-colored standard material (1 draw call, 0 shadow pass, 0 extra program!)
    const geo = mergeColoredGeometries([
      { geo: new THREE.BoxGeometry(0.14, 0.08, 0.34), color: '#B57442' },
    ]);
    const mat = createSharedDecorMaterial(0.72, 0.08);
    const inst = new THREE.InstancedMesh(geo, mat, DEBRIS_POOL_SIZE);
    inst.name = 'destructible_debris_pool';
    inst.castShadow = false;
    inst.receiveShadow = false;
    inst.frustumCulled = false;

    const zeroMat = new THREE.Matrix4().makeScale(0, 0, 0);
    for (let i = 0; i < DEBRIS_POOL_SIZE; i++) {
      inst.setMatrixAt(i, zeroMat);
      this._debrisSlots.push({
        active: false,
        x: 0, y: 0, z: 0,
        vx: 0, vy: 0, vz: 0,
        rx: 0, ry: 0, rz: 0,
        vrx: 0, vry: 0, vrz: 0,
        age: 0, maxAge: 0.9, scale: 1.0,
      });
    }
    inst.instanceMatrix.needsUpdate = true;

    this._debrisInstanced = inst;
    if (this._sharedRoot) {
      this._sharedRoot.add(inst);
    }
  }

  _buildLootPool() {
    // All 4 loot silhouettes share ONE single vertex-colored MeshStandardMaterial (0 extra programs!)
    const sharedLootMat = createSharedDecorMaterial(0.28, 0.45);
    const coinGeo = mergeColoredGeometries([
      { geo: new THREE.CylinderGeometry(0.18, 0.18, 0.06, 10), color: '#FFD84D', rot: [Math.PI * 0.5, 0, 0] },
    ]);
    const manaGeo = mergeColoredGeometries([
      { geo: new THREE.OctahedronGeometry(0.18, 0), color: '#5CEBFF', scale: [0.8, 1.35, 0.8] },
    ]);
    const healGeo = mergeColoredGeometries([
      { geo: new THREE.DodecahedronGeometry(0.18, 0), color: '#FF4D79' },
    ]);
    const shardGeo = mergeColoredGeometries([
      { geo: new THREE.IcosahedronGeometry(0.19, 0), color: '#C084FC' },
    ]);

    const shadowGeo = new THREE.CircleGeometry(0.24, 10);
    shadowGeo.rotateX(-Math.PI * 0.5);
    const beamTex = this._godRay?.mat?.map || createGodRayGradientTexture();
    const shadowMat = new THREE.MeshBasicMaterial({
      map: beamTex,
      color: '#170B1E',
      fog: true,
      transparent: true,
      vertexColors: false,
      opacity: 0.36,
      depthWrite: false,
      side: THREE.DoubleSide,
    });

    const beamGeo = new THREE.CylinderGeometry(0.12, 0.22, 3.0, 8, 1, true);
    beamGeo.translate(0, 1.5, 0);
    const beamMat = new THREE.MeshBasicMaterial({
      map: beamTex,
      color: PALETTES.mirror.godRayGold,
      fog: true,
      transparent: true,
      vertexColors: false,
      opacity: 0.42,
      blending: THREE.AdditiveBlending,
      depthWrite: false,
      side: THREE.DoubleSide,
    });

    for (let i = 0; i < LOOT_POOL_SIZE; i++) {
      const group = new THREE.Group();
      group.visible = false;

      const bodyPivot = new THREE.Group();
      const goldMesh = new THREE.Mesh(coinGeo, sharedLootMat);
      const manaMesh = new THREE.Mesh(manaGeo, sharedLootMat);
      const healMesh = new THREE.Mesh(healGeo, sharedLootMat);
      const shardMesh = new THREE.Mesh(shardGeo, sharedLootMat);
      manaMesh.visible = false;
      healMesh.visible = false;
      shardMesh.visible = false;

      bodyPivot.add(goldMesh, manaMesh, healMesh, shardMesh);
      group.add(bodyPivot);

      const shadowMesh = new THREE.Mesh(shadowGeo, shadowMat);
      shadowMesh.position.y = 0.03;
      group.add(shadowMesh);

      const beamMesh = new THREE.Mesh(beamGeo, beamMat);
      beamMesh.visible = false;
      group.add(beamMesh);

      this._lootGroup.add(group);
      this._lootSlots.push({
        active: false,
        type: 'gold',
        value: 15,
        worldId: WORLD_IDS.LIGHT_SANCTUARY,
        group,
        bodyPivot,
        shadowMesh,
        beamMesh,
        visuals: { gold: goldMesh, mana: manaMesh, heal: healMesh, shard: shardMesh },
        x: 0, y: 0, z: 0,
        vx: 0, vy: 0, vz: 0,
        bounces: 0, age: 0, settled: false,
        squashY: 1.0, squashVel: 0, phase: 0,
      });
    }

    if (this._sharedRoot) {
      this._sharedRoot.add(this._lootGroup);
    }
  }

  // --------------------------------------------------------------------------
  // Runtime Updates (Zero GC)
  // --------------------------------------------------------------------------

  _breakProp(prop, dirX, dirZ) {
    prop.broken = true;
    prop.object.visible = false;
    if (prop.crystalRef) {
      prop.crystalRef.broken = true;
    }
    if (this._collisionSystem) {
      this._collisionSystem.setColliderActive(prop.id, false, prop.worldId);
    }

    const shardCount = this._combatCfg.destructibles.shardCount || 7;
    this._spawnDebrisBurst(prop.x, 0.52, prop.z, shardCount, dirX, dirZ);

    if (this._bus) {
      this._bus.emit(EVENTS.VFX_SPAWN, {
        type: prop.isCrystal ? 'crystal_shatter' : 'crate_dust_burst',
        x: prop.x,
        y: 0.45,
        z: prop.z,
        colorHex: prop.isCrystal ? '#A855FF' : PALETTES.light.dustCream,
        scale: 1.05,
        count: 10,
      });
      this._bus.emit(EVENTS.CAMERA_SHAKE, { trauma: 0.14, tier: 'small' });
      this._bus.emit(EVENTS.PROP_BROKEN, {
        id: prop.id,
        x: prop.x,
        y: 0.4,
        z: prop.z,
        lootType: prop.lootType,
      });
    }

    const dCfg = this._combatCfg.destructibles;
    const valueMap = {
      heal: dCfg.healAmount || 25,
      mana: dCfg.manaAmount || 20,
      gold: dCfg.goldAmount || 15,
      shard: dCfg.shardAmount || 1,
    };

    this.spawnParabolicLoot({
      type: prop.lootType,
      value: valueMap[prop.lootType] || 15,
      x: prop.x,
      y: 0.58,
      z: prop.z,
      worldId: prop.worldId,
    });

    const extraCoins = prop.lootType === 'gold' ? 2 : 1;
    for (let c = 0; c < extraCoins; c++) {
      this.spawnParabolicLoot({
        type: 'gold',
        value: dCfg.goldAmount || 15,
        x: prop.x,
        y: 0.52,
        z: prop.z,
        worldId: prop.worldId,
      });
    }
  }

  _spawnDebrisBurst(x, y, z, count, biasX = 0, biasZ = 0) {
    if (!this._debrisInstanced) return;
    for (let i = 0; i < count; i++) {
      const slot = this._debrisSlots[this._debrisCursor];
      this._debrisCursor = (this._debrisCursor + 1) % DEBRIS_POOL_SIZE;

      const ang = (i / Math.max(1, count)) * Math.PI * 2 + (Math.random() - 0.5) * 0.6;
      const spd = 2.4 + Math.random() * 2.2;
      slot.active = true;
      slot.x = x + (Math.random() - 0.5) * 0.25;
      slot.y = y + Math.random() * 0.25;
      slot.z = z + (Math.random() - 0.5) * 0.25;
      slot.vx = Math.cos(ang) * spd + biasX * 1.4;
      slot.vy = 3.6 + Math.random() * 2.2;
      slot.vz = Math.sin(ang) * spd + biasZ * 1.4;
      slot.rx = Math.random() * Math.PI * 2;
      slot.ry = Math.random() * Math.PI * 2;
      slot.rz = Math.random() * Math.PI * 2;
      slot.vrx = (Math.random() - 0.5) * 16.0;
      slot.vry = (Math.random() - 0.5) * 16.0;
      slot.vrz = (Math.random() - 0.5) * 16.0;
      slot.age = 0;
      slot.maxAge = 0.78 + Math.random() * 0.2;
      slot.scale = 0.78 + Math.random() * 0.55;
    }
  }

  _updateDebrisPhysics(dt) {
    if (!this._debrisInstanced) return;
    let dirty = false;

    for (let i = 0; i < DEBRIS_POOL_SIZE; i++) {
      const s = this._debrisSlots[i];
      if (!s.active) continue;
      dirty = true;

      s.age += dt;
      if (s.age >= s.maxAge) {
        s.active = false;
        _m4.makeScale(0, 0, 0);
        this._debrisInstanced.setMatrixAt(i, _m4);
        continue;
      }

      s.vy -= 18.0 * dt;
      s.x += s.vx * dt;
      s.y += s.vy * dt;
      s.z += s.vz * dt;

      if (s.y < 0.08) {
        s.y = 0.08;
        s.vy = Math.abs(s.vy) * 0.34;
        s.vx *= 0.72;
        s.vz *= 0.72;
      }

      s.rx += s.vrx * dt;
      s.ry += s.vry * dt;
      s.rz += s.vrz * dt;

      const fadeT = clamp01((s.age - s.maxAge * 0.68) / (s.maxAge * 0.32));
      const sc = s.scale * (1.0 - fadeT);
      _vPos.set(s.x, s.y, s.z);
      _euler.set(s.rx, s.ry, s.rz);
      _qRot.setFromEuler(_euler);
      _vScale.setScalar(Math.max(0.001, sc));
      _m4.compose(_vPos, _qRot, _vScale);
      this._debrisInstanced.setMatrixAt(i, _m4);
    }

    if (dirty) {
      this._debrisInstanced.instanceMatrix.needsUpdate = true;
    }
  }

  _updateLootPhysics(dt) {
    const dCfg = this._combatCfg.destructibles;
    const gravity = dCfg.lootGravity ?? -16.5;
    const restit = dCfg.lootBounceRestitution ?? 0.45;
    const graceSec = dCfg.lootGraceSec ?? 0.38;
    const magnetR = dCfg.lootMagnetRadius ?? 2.6;
    const pickupR = dCfg.lootPickupRadius ?? 0.58;
    const magnetSpeed = dCfg.lootMagnetSpeed ?? 11.5;

    for (let i = 0; i < this._lootSlots.length; i++) {
      const slot = this._lootSlots[i];
      if (!slot.active) continue;

      slot.age += dt;
      const inCurrentWorld = slot.worldId === this._activeWorld;
      slot.group.visible = inCurrentWorld;

      const accY = -220.0 * (slot.squashY - 1.0) - 16.0 * slot.squashVel;
      slot.squashVel += accY * dt;
      slot.squashY += slot.squashVel * dt;

      if (!slot.settled) {
        slot.vy += gravity * dt;
        slot.x += slot.vx * dt;
        slot.y += slot.vy * dt;
        slot.z += slot.vz * dt;

        if (this._collisionSystem) {
          _clampPos.x = slot.x;
          _clampPos.z = slot.z;
          this._collisionSystem.clampInsideArena(_clampPos, 1.45);
          slot.x = _clampPos.x;
          slot.z = _clampPos.z;
        }

        if (slot.y <= 0.18) {
          slot.y = 0.18;
          slot.bounces += 1;
          if (slot.bounces === 1) {
            slot.vy = Math.abs(slot.vy) * restit;
            slot.vx *= 0.62;
            slot.vz *= 0.62;
            slot.squashY = 0.62;
            slot.squashVel = 5.4;
          } else {
            slot.vy = 0;
            slot.vx = 0;
            slot.vz = 0;
            slot.settled = true;
            slot.squashY = 0.78;
            slot.squashVel = 3.2;
          }
        }
      }

      if (inCurrentWorld && slot.age >= graceSec) {
        const dx = this._playerPos.x - slot.x;
        const dz = this._playerPos.z - slot.z;
        const dist = Math.hypot(dx, dz);

        if (dist <= pickupR) {
          this._collectLoot(slot);
          continue;
        } else if (dist <= magnetR && dist > 0.001) {
          slot.settled = true;
          const pull = Math.min(dist, magnetSpeed * dt);
          slot.x += (dx / dist) * pull;
          slot.z += (dz / dist) * pull;
          slot.y += ((this._playerPos.y + 0.65) - slot.y) * Math.min(1, dt * 10.0);
        }
      }

      const hoverY = slot.settled ? 0.28 + Math.sin(this._elapsed * 3.8 + slot.phase) * 0.075 : slot.y;
      slot.group.position.set(slot.x, 0, slot.z);

      const sy = Math.max(0.55, Math.min(1.45, slot.squashY));
      const sxz = 1.0 / Math.sqrt(sy);
      slot.bodyPivot.position.y = hoverY;
      slot.bodyPivot.rotation.y += dt * 2.4;
      slot.bodyPivot.scale.set(sxz, sy, sxz);
      slot.shadowMesh.scale.setScalar(Math.max(0.45, 1.0 - hoverY * 0.22));
    }
  }

  _collectLoot(slot) {
    slot.active = false;
    slot.group.visible = false;

    const copyMap = {
      gold: { itemTr: `+${slot.value} Altın`, icon: '🪙' },
      heal: { itemTr: `+${slot.value} Can`, icon: '❤️' },
      mana: { itemTr: `+${slot.value} Mana`, icon: '💧' },
      shard: { itemTr: `Ejderha Rünü +${slot.value}`, icon: '✨' },
    };
    const meta = copyMap[slot.type] || copyMap.gold;

    if (this._bus) {
      this._bus.emit(EVENTS.LOOT_PICKED_UP, {
        type: slot.type,
        value: slot.value,
        itemTr: meta.itemTr,
        icon: meta.icon,
        x: slot.x,
        y: slot.y + 0.4,
        z: slot.z,
      });
    }
  }

  _updateDestructibleVisuals(dt) {
    for (let i = 0; i < this._destructibles.length; i++) {
      const p = this._destructibles[i];
      if (p.hitCooldown > 0) p.hitCooldown = Math.max(0, p.hitCooldown - dt);
      if (p.broken || p.isCrystal) continue;

      if (p.hitFlashTimer > 0) {
        p.hitFlashTimer = Math.max(0, p.hitFlashTimer - dt);
        setMaterialsHitFlash(p.materials, clamp01(p.hitFlashTimer / 0.095), this._reduceFlash);
      }

      if (Math.abs(p.tiltX) > 0.001 || Math.abs(p.tiltZ) > 0.001 || Math.abs(p.squashY - 1.0) > 0.002 || Math.abs(p.squashVel) > 0.002) {
        const decay = Math.exp(-14.0 * dt);
        p.tiltX *= decay;
        p.tiltZ *= decay;
        const acc = -240.0 * (p.squashY - 1.0) - 16.0 * p.squashVel;
        p.squashVel += acc * dt;
        p.squashY += p.squashVel * dt;
        const sy = Math.max(0.65, Math.min(1.3, p.squashY));
        const sxz = 1.0 / Math.sqrt(sy);
        p.object.rotation.set(p.tiltX, p.baseRotY, p.tiltZ);
        p.object.scale.set(p.baseScale * sxz, p.baseScale * sy, p.baseScale * sxz);
      }
    }
  }

  _updateRelicChest(realDt, scaledDt) {
    if (!this._chestRoot) return;
    const isMirrorVisible = Boolean(this._mirrorRoot?.visible);
    const cfg = this._layout.mirror.relicChest;

    if (this._chestMixer) {
      this._chestMixer.update(scaledDt);
    }

    if (this._chestState === CHEST_STATES.VINE_LOCKED) {
      if (this._vineCage) {
        this._vineCage.group.scale.setScalar(1.0 + Math.sin(this._elapsed * 2.4) * 0.025);
        this._vineCage.mat.emissiveIntensity = 0.4 + Math.sin(this._elapsed * 3.0) * 0.14;
      }
      if (this._chestLight) this._chestLight.intensity = 0;
      return;
    }

    if (this._chestState === CHEST_STATES.VINE_BREAK) {
      this._chestStateTimer += realDt;
      const t = this._chestStateTimer;

      if (t < 0.34) {
        if (!this._chestCrackEmitted) {
          this._chestCrackEmitted = true;
          this._emit(EVENTS.CHEST_VINES_CRACK, { x: cfg.x, y: 0.7, z: cfg.z });
        }
        const cp = clamp01(t / 0.34);
        if (this._vineCage) {
          this._vineCage.mat.emissive.copy(COLOR_VINE_CRIMSON).lerp(COLOR_CRACK_WHITE, cp);
          this._vineCage.mat.emissiveIntensity = 0.5 + cp * 3.6;
          this._vineCage.group.rotation.z = Math.sin(t * 58.0) * 0.055 * cp;
        }
        this._chestBodyPivot.rotation.z = Math.sin(t * 48.0) * 0.035 * cp;
      } else if (t < 0.74) {
        if (!this._chestShatterEmitted) {
          this._chestShatterEmitted = true;
          this._emit(EVENTS.CHEST_VINES_SHATTER, { x: cfg.x, y: 0.8, z: cfg.z });
          this._emit(EVENTS.CAMERA_SHAKE, { trauma: 0.42, tier: 'medium' });
          this._emit(EVENTS.VFX_SPAWN, {
            type: 'vine_shatter',
            x: cfg.x,
            y: 0.85,
            z: cfg.z,
            colorHex: '#FFFFFF',
            scale: 1.35,
            count: 24,
          });
          this._spawnDebrisBurst(cfg.x, 0.8, cfg.z, 12);
        }

        const sp = clamp01((t - 0.34) / 0.4);
        if (this._vineCage) {
          for (let i = 0; i < this._vineCage.coils.length; i++) {
            const c = this._vineCage.coils[i];
            const expand = 1.0 + sp * 0.42;
            c.group.scale.set(expand * (1.0 - sp), Math.max(0.001, 1.0 - sp), expand * (1.0 - sp));
            c.group.rotation.y = sp * 3.8 * (i % 2 === 0 ? 1 : -1);
            c.group.position.y = -sp * 0.95;
          }
        }
      } else {
        if (this._vineCage) this._vineCage.group.visible = false;
        const hp = clamp01((t - 0.74) / 0.2);
        const hopY = Math.sin(hp * Math.PI) * 0.24;
        const squash = hp > 0.72 ? 1.0 - Math.sin(((hp - 0.72) / 0.28) * Math.PI) * 0.22 : 1.0 + Math.sin(hp * Math.PI) * 0.14;
        this._chestBodyPivot.position.y = hopY;
        this._chestBodyPivot.rotation.z = 0;
        this._chestBodyPivot.scale.set(1 / Math.sqrt(squash), squash, 1 / Math.sqrt(squash));

        if (t >= 0.94) {
          this._chestState = CHEST_STATES.CLOSED_READY;
          this._chestStateTimer = 0;
          this._chestBodyPivot.position.y = 0;
          this._chestBodyPivot.scale.set(1, 1, 1);
          if (this.chestInteractable) {
            this.chestInteractable.labelTr = UI_TEXT_TR.prompts.openChest;
          }
        }
      }
      return;
    }

    if (this._chestState === CHEST_STATES.CLOSED_READY) {
      this._chestHopPhase = (this._chestHopPhase + realDt) % 2.4;
      if (this._chestHopPhase < 0.34) {
        const p = this._chestHopPhase / 0.34;
        const sy = 1.0 + Math.sin(p * Math.PI) * 0.1;
        this._chestBodyPivot.position.y = Math.sin(p * Math.PI) * 0.11;
        this._chestBodyPivot.rotation.z = Math.sin(p * Math.PI * 3) * 0.045;
        this._chestBodyPivot.scale.set(1 / Math.sqrt(sy), sy, 1 / Math.sqrt(sy));
      } else {
        this._chestBodyPivot.position.y = 0;
        this._chestBodyPivot.rotation.z = 0;
        this._chestBodyPivot.scale.set(1, 1, 1);
      }
      if (this._chestLight) {
        this._chestLight.intensity = isMirrorVisible ? 1.65 + Math.sin(this._elapsed * 3.4) * 0.45 : 0.0;
      }
      return;
    }

    if (this._chestState === CHEST_STATES.OPENING) {
      this._chestStateTimer += realDt;
      const t = this._chestStateTimer;

      if (t < 0.34) {
        const p = clamp01(t / 0.34);
        const sy = 1.0 - p * 0.22;
        this._chestBodyPivot.scale.set(1 / Math.sqrt(sy), sy, 1 / Math.sqrt(sy));
        this._chestBodyPivot.rotation.z = Math.sin(t * 42.0) * 0.1 * p;
        if (this._chestLight && isMirrorVisible) this._chestLight.intensity = 1.8 + p * 2.2;
      } else {
        if (!this._eggVisible) {
          this._eggVisible = true;
          if (this._eggRoot) this._eggRoot.visible = true;
          if (this._godRay) this._godRay.group.visible = true;
          if (this._chestOpenAction) this._chestOpenAction.reset().play();
          this._emit(EVENTS.CAMERA_SHAKE, { trauma: 0.32, tier: 'medium' });
          this._emit(EVENTS.VFX_SPAWN, {
            type: 'chest_starburst',
            x: cfg.x,
            y: 1.0,
            z: cfg.z,
            colorHex: PALETTES.light.sparkleGold,
            scale: 1.5,
            count: 48,
          });
        }

        const popT = clamp01((t - 0.34) / 0.42);
        const popScaleY = popT < 0.5 ? 1.0 + Math.sin(popT * Math.PI) * 0.24 : 1.0;
        this._chestBodyPivot.position.y = Math.sin(popT * Math.PI) * 0.18;
        this._chestBodyPivot.rotation.z = 0;
        this._chestBodyPivot.scale.set(1 / Math.sqrt(popScaleY), popScaleY, 1 / Math.sqrt(popScaleY));

        if (this._chestLidRig?.lidPivot) {
          const lidT = clamp01((t - 0.34) / 0.44);
          this._chestLidRig.lidPivot.rotation.x = this._chestLidRig.baseRotX - easeOutBack(lidT) * 1.82;
        }

        if (this._godRay) {
          const rayT = clamp01((t - 0.34) / 0.35);
          this._godRay.mat.opacity = rayT * 0.78;
          this._godRay.group.scale.set(0.6 + rayT * 0.45, 0.25 + rayT * 0.75, 0.6 + rayT * 0.45);
          this._godRay.group.rotation.y += realDt * 0.6;
        }

        if (this._eggRoot) {
          const eggT = clamp01((t - 0.4) / 1.45);
          const startY = cfg.eggHiddenY || 0.42;
          const endY = cfg.eggRevealY || 1.95;
          this._eggRoot.position.y = startY + easeOutCubic(eggT) * (endY - startY);
          const scaleT = clamp01((t - 0.4) / 0.55);
          this._eggRoot.scale.setScalar(Math.max(0.05, easeOutBack(scaleT)));
          this._eggRoot.rotation.y += realDt * (3.4 - eggT * 2.1);
        }

        if (this._chestLight && isMirrorVisible) {
          this._chestLight.intensity = 3.6 + Math.sin(this._elapsed * 6.0) * 0.4;
        }

        if (t >= 1.9) {
          this._chestState = CHEST_STATES.OPEN;
          this._chestBodyPivot.position.y = 0;
          this._chestBodyPivot.scale.set(1, 1, 1);
          this._emit(EVENTS.CHEST_OPEN_COMPLETE, { x: cfg.x, y: cfg.eggRevealY || 1.95, z: cfg.z });
        }
      }
      return;
    }

    if (this._chestState === CHEST_STATES.OPEN) {
      if (this._eggRoot) {
        const baseY = cfg.eggRevealY || 1.95;
        this._eggRoot.position.y = baseY + Math.sin(this._elapsed * 2.2) * 0.1;
        this._eggRoot.rotation.y += realDt * 1.15;
      }
      if (this._godRay) {
        this._godRay.mat.opacity = 0.36 + Math.sin(this._elapsed * 2.4) * 0.08;
        this._godRay.group.rotation.y += realDt * 0.35;
      }
      if (this._chestLight) {
        this._chestLight.intensity = isMirrorVisible ? 2.4 + Math.sin(this._elapsed * 2.8) * 0.35 : 0.0;
      }
    }
  }

  _bindEvents() {
    if (!this._bus) return;
    this._unsubs.push(
      this._bus.on(EVENTS.BOSS_DEFEATED, () => {
        this.unlockVines();
      }),
      this._bus.on(EVENTS.D20_RESULT, (payload) => {
        if (payload?.reason === 'chest') {
          this.openChest(payload.roll ?? 20, payload.tierIndex ?? 3, true);
        }
      }),
      this._bus.on(EVENTS.CHEST_OPEN_START, (payload) => {
        if (this._chestState !== CHEST_STATES.OPENING && this._chestState !== CHEST_STATES.OPEN) {
          this.openChest(payload?.rollValue ?? 20, payload?.tierIndex ?? 3, false);
        }
      }),
      this._bus.on(EVENTS.PROP_HIT, (payload) => {
        if (!payload) return;
        if (payload.id) {
          this.hitProp(payload.id, payload.damage ?? 20, payload.dirX ?? 0, payload.dirZ ?? 1);
        } else if (typeof payload.x === 'number' && typeof payload.z === 'number') {
          this.damageDestructiblesInRadius(
            payload.x,
            payload.z,
            payload.radius ?? 1.4,
            payload.damage ?? 20,
            payload.dirX ?? 0,
            payload.dirZ ?? 1,
            this._activeWorld
          );
        }
      }),
      this._bus.on(EVENTS.PLAYER_MOVED, (payload) => {
        if (!payload) return;
        this._playerPos.x = payload.x;
        this._playerPos.y = payload.y || 0;
        this._playerPos.z = payload.z;
      }),
      this._bus.on(EVENTS.SETTINGS_CHANGED, (settings) => {
        if (settings && typeof settings.reduceFlash === 'boolean') {
          this._reduceFlash = settings.reduceFlash;
        }
      })
    );
  }

  _emit(event, payload) {
    if (this._bus) {
      this._bus.emit(event, payload);
    }
  }
}

export default InteractiveProps;
