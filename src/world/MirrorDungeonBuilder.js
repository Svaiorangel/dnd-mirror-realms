/**
 * Elevated Circular/Octagonal Shadowfell Mirror Arena ("Gölge Aynası Zindanı", 16m radius).
 * Delivers Acornia: Mirror Worlds Traits #3, #10, #11 & #13 under strict 60FPS WebGL2 budgets:
 *  - Deep crimson-indigo (#130D24 / #5A2438) stepped octagonal arena slab over void abyss
 *  - Cracked obsidian runestone floor with glowing golden perimeter rim & arcane rune rings
 *    reusing W7 MaterialEnhancer `stylized-ground-v2` (0 extra floor programs!)
 *  - 6 canonical Meshy `shadowfell_rune_pillar` perimeter obelisks (clear 8.5m combat ring)
 *  - 4 flickering soulfire & warm-amber `arcane_brazier` sconces with instanced flames & floor pools
 *  - 16 instanced crimson-rimmed corrupted briars (1 draw call, 0 shadow pass, boss-slam shudder)
 *  - Central walkable Boss Altar dais (0, -2.5) with rotating arcane rune texture (0 extra programs!)
 *  - Rear-rim North pedestal (0, -7.8) holding the vine-bound `arcane_runed_chest`
 *  - Monumental North `mirror_rift_arch` (0, -10.5) + low non-occluding South-rim Return Mirror Seal (0, 10.6)
 *  - 4 shatterable amethyst crystal clusters (2 InstancedMeshes total, 0 shadow pass!)
 */

import * as THREE from 'three';
import { EVENTS } from '../core/EventBus.js';
import {
  ASSETS,
  COLLISION_LAYERS,
  PALETTES,
  UI_TEXT_TR,
  WORLD_IDS,
  WORLD_LAYOUT,
} from '../data/gameConfig.js';
import {
  cloneMeshyAsset,
  createFallbackBrazier,
  createFallbackMirrorArch,
  createInstancedBrazierFlames,
  createPortalVortexMaterial,
  createSharedDecorMaterial,
  createSoftGlowTexture,
  disposeObjectTree,
  enhanceWorldObjectMaterials,
  ensurePropNormalized,
  mergeColoredGeometries,
  setMaterialsHighlight,
  updateInstancedBrazierFlames,
} from './SanctuaryBuilder.js';

const _scratchMatrix = new THREE.Matrix4();
const _scratchPos = new THREE.Vector3();
const _scratchQuat = new THREE.Quaternion();
const _scratchEuler = new THREE.Euler();
const _scratchScale = new THREE.Vector3();
const _scratchUp = new THREE.Vector3(0, 1, 0);

function seededRandom(seed) {
  let s = seed >>> 0;
  return () => {
    s = (s * 1664525 + 1013904223) >>> 0;
    return s / 4294967296;
  };
}

function clamp01(v) {
  return v < 0 ? 0 : v > 1 ? 1 : v;
}

// ============================================================================
// Shadowfell Procedural Textures (SRGBColorSpace, 0 Extra Shader Programs!)
// ============================================================================

function createMirrorArenaFloorTexture() {
  const size = 1024;
  const canvas = document.createElement('canvas');
  canvas.width = size;
  canvas.height = size;
  const ctx = canvas.getContext('2d');
  const cx = size * 0.5;
  const cy = size * 0.5;
  const radiusM = WORLD_LAYOUT.mirrorRadius || 16.0;
  const worldToPx = (size * 0.5) / radiusM;
  const rand = seededRandom(88421);

  const baseGrad = ctx.createRadialGradient(cx, cy, 18, cx, cy, size * 0.5);
  baseGrad.addColorStop(0.0, '#6B2B45');
  baseGrad.addColorStop(0.38, PALETTES.mirror.groundCrimsonWood);
  baseGrad.addColorStop(0.74, PALETTES.mirror.groundSlateIndigo);
  baseGrad.addColorStop(0.94, '#241838');
  baseGrad.addColorStop(1.0, PALETTES.mirror.shadowObsidian);
  ctx.fillStyle = baseGrad;
  ctx.fillRect(0, 0, size, size);

  ctx.strokeStyle = 'rgba(18, 9, 28, 0.65)';
  ctx.lineWidth = 4;
  for (const r of [2.8, 5.5, 8.6, 11.4, 12.6, 14.5]) {
    ctx.beginPath();
    ctx.arc(cx, cy, r * worldToPx, 0, Math.PI * 2);
    ctx.stroke();
  }

  ctx.strokeStyle = 'rgba(18, 9, 28, 0.52)';
  ctx.lineWidth = 3;
  for (let i = 0; i < 16; i++) {
    const a = (i / 16) * Math.PI * 2 + Math.PI / 16;
    ctx.beginPath();
    ctx.moveTo(cx + Math.cos(a) * 2.8 * worldToPx, cy + Math.sin(a) * 2.8 * worldToPx);
    ctx.lineTo(cx + Math.cos(a) * 15.2 * worldToPx, cy + Math.sin(a) * 15.2 * worldToPx);
    ctx.stroke();
  }

  for (let i = 0; i < 220; i++) {
    const px = rand() * size;
    const py = rand() * size;
    ctx.fillStyle = rand() > 0.5 ? 'rgba(90, 36, 56, 0.16)' : 'rgba(20, 11, 36, 0.2)';
    ctx.beginPath();
    ctx.arc(px, py, 8 + rand() * 24, 0, Math.PI * 2);
    ctx.fill();
  }

  // Cracked obsidian fissures radiating from Boss Altar (0, -2.5)
  const altarX = cx;
  const altarY = cy - 2.5 * worldToPx;
  ctx.strokeStyle = 'rgba(23, 11, 30, 0.8)';
  ctx.lineWidth = 2.6;
  for (let c = 0; c < 14; c++) {
    let ang = (c / 14) * Math.PI * 2 + (rand() - 0.5) * 0.2;
    let curX = altarX + Math.cos(ang) * 2.4 * worldToPx;
    let curY = altarY + Math.sin(ang) * 2.4 * worldToPx;
    ctx.beginPath();
    ctx.moveTo(curX, curY);
    const segs = 4 + Math.floor(rand() * 4);
    for (let s = 0; s < segs; s++) {
      ang += (rand() - 0.5) * 0.45;
      const step = (1.1 + rand() * 1.4) * worldToPx;
      curX += Math.cos(ang) * step;
      curY += Math.sin(ang) * step;
      ctx.lineTo(curX, curY);
    }
    ctx.stroke();
  }

  // Luminous etched arcane arena rings (cyan inner + bright golden-amber #FFD84D perimeter rim!)
  ctx.strokeStyle = 'rgba(92, 235, 255, 0.58)';
  ctx.lineWidth = 4.5;
  ctx.beginPath();
  ctx.arc(cx, cy, 5.5 * worldToPx, 0, Math.PI * 2);
  ctx.stroke();

  ctx.strokeStyle = 'rgba(255, 216, 77, 0.85)';
  ctx.lineWidth = 6.5;
  ctx.beginPath();
  ctx.arc(cx, cy, 12.25 * worldToPx, 0, Math.PI * 2);
  ctx.stroke();

  ctx.strokeStyle = 'rgba(255, 170, 59, 0.78)';
  ctx.lineWidth = 3.5;
  const runeR = 11.8 * worldToPx;
  for (let r = 0; r < 32; r++) {
    const a = (r / 32) * Math.PI * 2;
    ctx.beginPath();
    ctx.moveTo(cx + Math.cos(a) * (runeR - 9), cy + Math.sin(a) * (runeR - 9));
    ctx.lineTo(cx + Math.cos(a) * (runeR + 9), cy + Math.sin(a) * (runeR + 9));
    ctx.stroke();
  }

  const tex = new THREE.CanvasTexture(canvas);
  tex.colorSpace = THREE.SRGBColorSpace;
  tex.anisotropy = 4;
  tex.needsUpdate = true;
  return tex;
}

/**
 * Procedural rotating Boss Altar arcane summoning seal CanvasTexture (SRGBColorSpace).
 */
function createBossAltarSealTexture() {
  const size = 256;
  const canvas = document.createElement('canvas');
  canvas.width = size;
  canvas.height = size;
  const ctx = canvas.getContext('2d');
  const c = size * 0.5;

  const grad = ctx.createRadialGradient(c, c, 8, c, c, c);
  grad.addColorStop(0.0, 'rgba(255, 51, 119, 0.22)');
  grad.addColorStop(0.65, 'rgba(168, 85, 255, 0.14)');
  grad.addColorStop(1.0, 'rgba(0, 0, 0, 0)');
  ctx.fillStyle = grad;
  ctx.fillRect(0, 0, size, size);

  ctx.strokeStyle = '#FF3377';
  ctx.lineWidth = 6;
  ctx.beginPath();
  ctx.arc(c, c, 110, 0, Math.PI * 2);
  ctx.stroke();

  ctx.strokeStyle = '#5CEBFF';
  ctx.lineWidth = 4;
  ctx.beginPath();
  ctx.arc(c, c, 72, 0, Math.PI * 2);
  ctx.stroke();

  // Octagram arcane spokes
  ctx.strokeStyle = 'rgba(255, 107, 139, 0.78)';
  ctx.lineWidth = 3;
  for (let i = 0; i < 8; i++) {
    const a = (i / 8) * Math.PI * 2;
    ctx.beginPath();
    ctx.moveTo(c + Math.cos(a) * 30, c + Math.sin(a) * 30);
    ctx.lineTo(c + Math.cos(a) * 110, c + Math.sin(a) * 110);
    ctx.stroke();
  }

  const tex = new THREE.CanvasTexture(canvas);
  tex.colorSpace = THREE.SRGBColorSpace;
  tex.needsUpdate = true;
  return tex;
}

// ============================================================================
// Merged Lean Decor Geometry Builders (1 shared decorMat, 0 extra programs!)
// ============================================================================

function createMergedArenaPlinthGeo(radius = 16.0) {
  const cliff = new THREE.CylinderGeometry(radius, radius * 0.86, 4.8, 8, 1, true);
  cliff.rotateY(Math.PI / 8);

  const rim = new THREE.TorusGeometry(radius - 0.15, 0.34, 5, 8);
  rim.rotateX(Math.PI * 0.5);
  rim.rotateY(Math.PI / 8);

  const voidFloor = new THREE.CircleGeometry(56, 16);
  voidFloor.rotateX(-Math.PI * 0.5);

  return mergeColoredGeometries([
    { geo: cliff, color: '#1E1330', pos: [0, -2.42, 0] },
    { geo: rim, color: '#2F1F4A', pos: [0, 0.04, 0] },
    { geo: voidFloor, color: PALETTES.mirror.skyTop, pos: [0, -5.2, 0] },
  ]);
}

function createMergedCorruptedBriarGeo() {
  // Multi-stem spiky crimson-rimmed corrupted thorny briar cluster (Acornia f23 Duramen silhouette!)
  const stemCenter = new THREE.CatmullRomCurve3([
    new THREE.Vector3(0.0, 0.0, 0.0),
    new THREE.Vector3(-0.18, 0.58, 0.14),
    new THREE.Vector3(0.16, 1.18, -0.08),
    new THREE.Vector3(-0.08, 1.62, 0.12),
  ]);
  const stemLeft = new THREE.CatmullRomCurve3([
    new THREE.Vector3(-0.22, 0.0, 0.06),
    new THREE.Vector3(-0.62, 0.45, 0.24),
    new THREE.Vector3(-0.92, 0.98, -0.04),
    new THREE.Vector3(-1.12, 1.24, 0.14),
  ]);
  const stemRight = new THREE.CatmullRomCurve3([
    new THREE.Vector3(0.24, 0.0, -0.06),
    new THREE.Vector3(0.66, 0.52, -0.18),
    new THREE.Vector3(0.96, 1.06, 0.16),
    new THREE.Vector3(1.16, 1.18, -0.08),
  ]);

  const crimson = PALETTES.mirror.briarCrimsonRim;
  const hotPink = PALETTES.mirror.rimMagenta;

  return mergeColoredGeometries([
    // Gnarled obsidian-plum root mass anchoring thicket to arena floor
    { geo: new THREE.DodecahedronGeometry(0.46, 0), color: '#220816', pos: [0, 0.22, 0], scale: [1.55, 0.7, 1.05] },
    // 3 twisting dark-plum thorny main stems
    { geo: new THREE.TubeGeometry(stemCenter, 8, 0.115, 5, false), color: '#2E0B1D' },
    { geo: new THREE.TubeGeometry(stemLeft, 7, 0.095, 5, false), color: '#380D23' },
    { geo: new THREE.TubeGeometry(stemRight, 7, 0.095, 5, false), color: '#2A091A' },
    // Bold spiky crimson-rimmed thorns & sharp claw tips framing the silhouette
    { geo: new THREE.ConeGeometry(0.12, 0.48, 4), color: crimson, pos: [-0.09, 1.78, 0.13], rot: [0.18, 0.2, 0.15] },
    { geo: new THREE.ConeGeometry(0.11, 0.44, 4), color: crimson, pos: [-1.2, 1.34, 0.16], rot: [0.15, 0, 0.72] },
    { geo: new THREE.ConeGeometry(0.11, 0.44, 4), color: crimson, pos: [1.24, 1.28, -0.1], rot: [-0.15, 0, -0.78] },
    { geo: new THREE.ConeGeometry(0.11, 0.42, 4), color: hotPink, pos: [-0.42, 0.92, 0.22], rot: [0.35, 0.1, 0.52] },
    { geo: new THREE.ConeGeometry(0.11, 0.42, 4), color: hotPink, pos: [0.44, 0.96, -0.16], rot: [-0.32, -0.1, -0.48] },
    { geo: new THREE.ConeGeometry(0.1, 0.36, 4), color: crimson, pos: [0.24, 1.24, 0.1], rot: [0.45, 0, -0.35] },
    { geo: new THREE.ConeGeometry(0.1, 0.36, 4), color: crimson, pos: [-0.74, 0.62, -0.14], rot: [-0.35, 0, 0.85] },
    { geo: new THREE.ConeGeometry(0.1, 0.36, 4), color: crimson, pos: [0.76, 0.68, 0.22], rot: [0.38, 0, -0.82] },
    { geo: new THREE.ConeGeometry(0.09, 0.34, 4), color: hotPink, pos: [0.02, 0.66, 0.32], rot: [0.78, 0, 0.08] },
    { geo: new THREE.ConeGeometry(0.09, 0.34, 4), color: hotPink, pos: [-0.08, 0.62, -0.3], rot: [-0.76, 0, -0.12] },
  ]);
}

function createMergedCrystalBaseGeo() {
  return mergeColoredGeometries([
    { geo: new THREE.ConeGeometry(0.36, 1.15, 6), color: '#9D4EFF', pos: [0, 0.56, 0] },
    { geo: new THREE.ConeGeometry(0.22, 0.75, 5), color: '#7D35E6', pos: [-0.3, 0.35, 0.18], rot: [0, 0, 0.34] },
    { geo: new THREE.ConeGeometry(0.2, 0.68, 5), color: '#5CEBFF', pos: [0.28, 0.32, -0.14], rot: [0, 0, -0.3] },
  ]);
}

function createFallbackRunePillar() {
  const geo = mergeColoredGeometries([
    { geo: new THREE.CylinderGeometry(0.75, 0.92, 0.5, 6), color: '#2A2246', pos: [0, 0.25, 0] },
    { geo: new THREE.CylinderGeometry(0.42, 0.62, 3.3, 6), color: '#2E254C', pos: [0, 2.1, 0] },
    { geo: new THREE.ConeGeometry(0.44, 0.72, 6), color: '#382B5E', pos: [0, 4.08, 0] },
    { geo: new THREE.TorusGeometry(0.56, 0.055, 5, 6), color: '#5CEBFF', pos: [0, 2.65, 0], rot: [Math.PI * 0.5, 0, 0] },
  ]);
  const g = new THREE.Group();
  g.add(new THREE.Mesh(geo, createSharedDecorMaterial(0.58, 0.24)));
  return g;
}

// ============================================================================
// Main MirrorDungeonBuilder Class
// ============================================================================

export class MirrorDungeonBuilder {
  constructor(options = {}) {
    this._bus = options.bus || null;
    this._config = options.config || null;
    this._layout = options.config?.WORLD_LAYOUT || WORLD_LAYOUT;
    this._assetLoader = options.assetLoader || null;
    this._collisionSystem = options.collisionSystem || null;
    this._materialEnhancer = options.materialEnhancer || null;
    this._portalShader = options.portalShader || null;

    this.root = new THREE.Group();
    this.root.name = 'shadow_mirror_root';
    this.root.visible = false;

    this.interactables = [];
    this.occluders = [];
    this.crystals = [];

    this.chestPedestalAnchor = {
      x: this._layout.mirror.relicChest.x,
      y: 0.08,
      z: this._layout.mirror.relicChest.z,
    };

    this._decorMat = null;
    this._bossAltarSeal = null;
    this._bossAltarLight = null;
    this._chestPedestalRing = null;
    this._briarsInst = null;
    this._briarTransforms = [];
    this._brazierBundle = null;
    this._crystalBaseInst = null;
    this._crystalShardInst = null;
    this._portalVortexMat = null;
    this._southReturn = null;

    this._bossLocked = false;
    this._bossDefeated = false;
    this._slamShudder = 0;

    this._amberGlowTex = null;
    this._elapsed = 0;
    this._unsubs = [];

    this._bindEvents();
  }

  /**
   * Build the complete Shadowfell Mirror Arena into `this.root`.
   * @returns {THREE.Group}
   */
  build() {
    this._amberGlowTex = createSoftGlowTexture('#FFE9A8', PALETTES.mirror.sconceAmber);
    this._decorMat = createSharedDecorMaterial(0.64, 0.14);

    // 1. Elevated 16m octagonal Shadowfell obsidian arena platform (reusing W7 stylized-ground-v2!)
    this._buildArenaPlatform();

    // 2. Central walkable Boss Altar Dais at (0, -2.5)
    this._buildBossAltar();

    // 3. Rear-Rim North Pedestal at (0, -7.8) for vine-bound arcane_runed_chest
    this._buildChestPedestal();

    // 4. Monumental North Mirror Rift Arch + low non-occluding South-Rim Return Seal
    this._buildReturnPortals();

    // 5. 6 Canonical Shadowfell Rune Pillar Obelisks framing the arena perimeter
    this._buildRunePillars();

    // 6. 4 Flickering Soulfire & Warm-Amber Arcane Brazier Sconces (instanced flames & floor pools)
    this._buildBraziers();

    // 7. 16 Instanced Red-Rimmed Corrupted Briars (1 draw call, 0 shadow pass!)
    this._buildCorruptedBriars();

    // 8. 4 Hovering Shatterable Amethyst Arcane Crystal Clusters (2 InstancedMeshes total!)
    this._buildCrystals();

    return this.root;
  }

  update(realDt, _scaledDt, playerPos, archSwirlSpeed = 1.45) {
    const dt = Math.min(Math.max(realDt || 0, 0), 0.05);
    this._elapsed = (this._elapsed + dt) % 600.0;

    const isVisible = this.root.visible;

    // 1. Instanced flickering soulfire & warm-amber wall sconces (lights auto-muted when hidden)
    updateInstancedBrazierFlames(this._brazierBundle, this._elapsed, 1.0, isVisible);

    // 2. Boss Altar focal light & rotating arcane rune seal
    if (this._bossAltarLight) {
      this._bossAltarLight.intensity = isVisible
        ? (this._bossDefeated ? 0.6 : 2.3 + Math.sin(this._elapsed * 3.1) * 0.35)
        : 0.0;
    }

    if (!isVisible) return;

    if (this._bossAltarSeal) {
      this._bossAltarSeal.rotation.z += dt * (this._bossDefeated ? 0.25 : 0.65);
      this._bossAltarSeal.material.opacity = this._bossDefeated
        ? 0.26
        : 0.62 + Math.sin(this._elapsed * 3.2) * 0.16;
    }

    // 3. Briar slam shudder decay (zero extra shader program!)
    if (this._slamShudder > 0 && this._briarsInst) {
      this._slamShudder = Math.max(0, this._slamShudder - dt * 2.8);
      for (let i = 0; i < this._briarTransforms.length; i++) {
        const b = this._briarTransforms[i];
        const j = Math.sin(this._elapsed * 36.0 + i) * this._slamShudder * 0.14;
        _scratchPos.set(b.x + j, 0, b.z);
        _scratchQuat.setFromAxisAngle(_scratchUp, b.rotY);
        _scratchScale.set(b.sx, b.sy, b.sz);
        _scratchMatrix.compose(_scratchPos, _scratchQuat, _scratchScale);
        this._briarsInst.setMatrixAt(i, _scratchMatrix);
      }
      this._briarsInst.instanceMatrix.needsUpdate = true;
    }

    // 4. Mirror Rift Arch & South-Rim Return Seal vortex shaders (dual W7 + fallback contract!)
    const lockVal = this._bossLocked ? 1.0 : 0.0;
    const chargeBoost = Math.max(0, (archSwirlSpeed - 1.45) * 0.35);
    if (this._portalVortexMat) {
      const arch = this._layout.mirrorArch;
      const dist = playerPos ? Math.hypot(playerPos.x - arch.x, playerPos.z - arch.z) : 99;
      const prox = clamp01(1.0 - (dist - 2.2) / 4.2);
      const u = this._portalVortexMat.uniforms;
      if (u) {
        if (u.uHeroProximity) u.uHeroProximity.value = prox;
        if (u.uProximity) u.uProximity.value = prox;
        if (u.uSwirlSpeed) u.uSwirlSpeed.value = archSwirlSpeed;
        if (u.uChargeBoost) u.uChargeBoost.value = chargeBoost;
        if (u.uLocked) u.uLocked.value = lockVal;
      }
    }
    if (this._southReturn) {
      const sPos = this._southReturn.group.position;
      const distS = playerPos ? Math.hypot(playerPos.x - sPos.x, playerPos.z - sPos.z) : 99;
      const proxS = clamp01(1.0 - (distS - 1.8) / 3.8);
      const us = this._southReturn.vortexMat?.uniforms;
      if (us) {
        if (us.uHeroProximity) us.uHeroProximity.value = proxS;
        if (us.uProximity) us.uProximity.value = proxS;
        if (us.uSwirlSpeed) us.uSwirlSpeed.value = archSwirlSpeed;
        if (us.uChargeBoost) us.uChargeBoost.value = chargeBoost;
        if (us.uLocked) us.uLocked.value = lockVal;
      }
    }

    // 5. Rear-rim chest pedestal lock/unlock sigil pulse
    if (this._chestPedestalRing) {
      this._chestPedestalRing.rotation.z -= dt * (this._bossDefeated ? 0.9 : 0.4);
      this._chestPedestalRing.material.opacity = 0.45 + 0.3 * (0.5 + 0.5 * Math.sin(this._elapsed * 3.4));
    }

    // 6. Sync crystal cluster broken visibility + orbit hovering shards (1 InstancedMesh!)
    if (this._crystalBaseInst && this._crystalShardInst) {
      let baseDirty = false;
      for (let i = 0; i < this.crystals.length; i++) {
        const cr = this.crystals[i];
        if (cr._lastBroken !== cr.broken) {
          cr._lastBroken = cr.broken;
          baseDirty = true;
          if (cr.broken) {
            _scratchMatrix.makeScale(0, 0, 0);
          } else {
            _scratchPos.set(cr.x, 0, cr.z);
            _scratchQuat.setFromAxisAngle(_scratchUp, cr.phase);
            _scratchScale.setScalar(1.0);
            _scratchMatrix.compose(_scratchPos, _scratchQuat, _scratchScale);
          }
          this._crystalBaseInst.setMatrixAt(i, _scratchMatrix);
        }

        for (let j = 0; j < 2; j++) {
          const idx = i * 2 + j;
          if (cr.broken) {
            _scratchMatrix.makeScale(0, 0, 0);
          } else {
            const orbitA = this._elapsed * 0.95 + cr.phase + j * Math.PI;
            _scratchPos.set(
              cr.x + Math.cos(orbitA) * 0.46,
              1.15 + Math.sin(this._elapsed * 2.5 + cr.phase + j * 1.7) * 0.14,
              cr.z + Math.sin(orbitA) * 0.46
            );
            _scratchQuat.setFromAxisAngle(_scratchUp, this._elapsed * 1.4 + j);
            _scratchScale.set(0.7, 1.4, 0.7);
            _scratchMatrix.compose(_scratchPos, _scratchQuat, _scratchScale);
          }
          this._crystalShardInst.setMatrixAt(idx, _scratchMatrix);
        }
      }
      if (baseDirty) this._crystalBaseInst.instanceMatrix.needsUpdate = true;
      this._crystalShardInst.instanceMatrix.needsUpdate = true;
    }
  }

  setChestUnlockedVisual(unlocked) {
    if (!this._chestPedestalRing) return;
    this._chestPedestalRing.material.color.set(
      unlocked ? PALETTES.light.sparkleGold : PALETTES.mirror.briarCrimsonRim
    );
  }

  reset() {
    this._bossLocked = false;
    this._bossDefeated = false;
    this._slamShudder = 0;
    this.setChestUnlockedVisual(false);

    for (let i = 0; i < this.crystals.length; i++) {
      this.crystals[i].broken = false;
      this.crystals[i]._lastBroken = null;
      this.crystals[i].group.visible = true;
      this.crystals[i].group.scale.setScalar(1.0);
    }

    for (let i = 0; i < this.interactables.length; i++) {
      this.interactables[i].highlight = 0;
      setMaterialsHighlight(this.interactables[i].materials, 0);
    }
  }

  dispose() {
    for (let i = 0; i < this._unsubs.length; i++) {
      this._unsubs[i]();
    }
    this._unsubs.length = 0;

    if (this._amberGlowTex) {
      this._amberGlowTex.dispose();
      this._amberGlowTex = null;
    }
    disposeObjectTree(this.root);
    this.interactables.length = 0;
    this.occluders.length = 0;
    this.crystals.length = 0;
  }

  // --------------------------------------------------------------------------
  // Internal Builders
  // --------------------------------------------------------------------------

  _buildArenaPlatform() {
    const radius = this._layout.mirrorRadius || 16.0;

    const topGeo = new THREE.CircleGeometry(radius, 8);
    topGeo.rotateX(-Math.PI * 0.5);
    topGeo.rotateY(Math.PI / 8);

    const floorTex = createMirrorArenaFloorTexture();
    const floorMat = new THREE.MeshStandardMaterial({
      map: floorTex,
      roughness: 0.72,
      metalness: 0.16,
    });

    // Reuse W7 MaterialEnhancer `stylized-ground-v2` (0 extra floor programs!)
    if (this._materialEnhancer && typeof this._materialEnhancer.enhanceGroundMaterial === 'function') {
      this._materialEnhancer.enhanceGroundMaterial(floorMat, {
        enableGobo: false,
        mirrorFloorTint: PALETTES.mirror.groundCrimsonWood,
      });
    }

    const topMesh = new THREE.Mesh(topGeo, floorMat);
    topMesh.name = 'mirror_arena_floor';
    topMesh.receiveShadow = true;
    topMesh.castShadow = false;
    this.root.add(topMesh);

    // Merged cliff + octagonal curb + abyssal void floor (1 draw call, shared decorMat!)
    const plinth = new THREE.Mesh(createMergedArenaPlinthGeo(radius), this._decorMat);
    plinth.name = 'mirror_arena_plinth';
    plinth.castShadow = false;
    plinth.receiveShadow = false;
    this.root.add(plinth);

    // 14 floating abyssal monolith shards (1 InstancedMesh, shared decorMat, 0 shadow pass!)
    const shardGeo = mergeColoredGeometries([
      { geo: new THREE.OctahedronGeometry(1.0, 0), color: '#2A1846' },
    ]);
    const rand = seededRandom(31415);
    const shardCount = 14;
    const shards = new THREE.InstancedMesh(shardGeo, this._decorMat, shardCount);
    shards.name = 'mirror_void_shards';
    shards.castShadow = false;
    let placed = 0;
    for (let i = 0; i < 24 && placed < shardCount; i++) {
      const a = (i / 24) * Math.PI * 2;
      const dist = 20.5 + rand() * 7.5;
      const sx = Math.cos(a) * dist;
      const sz = Math.sin(a) * dist;
      if (sz > 6.0 && Math.abs(sx) < 11.0) continue;
      _scratchPos.set(sx, -1.6 + rand() * 5.2, sz);
      _scratchEuler.set(rand() * 0.4, rand() * Math.PI * 2, rand() * 0.4);
      _scratchQuat.setFromEuler(_scratchEuler);
      _scratchScale.set(1.2 + rand() * 1.6, 2.4 + rand() * 3.8, 1.2 + rand() * 1.4);
      _scratchMatrix.compose(_scratchPos, _scratchQuat, _scratchScale);
      shards.setMatrixAt(placed, _scratchMatrix);
      placed += 1;
    }
    shards.count = placed;
    shards.instanceMatrix.needsUpdate = true;
    this.root.add(shards);
  }

  _buildBossAltar() {
    const dais = this._layout.centerDais;
    const r = dais.bossAltarRadius || 2.6;
    const group = new THREE.Group();
    group.name = 'mirror_boss_altar';
    group.position.set(dais.x, 0, dais.z);

    const baseGeo = mergeColoredGeometries([
      { geo: new THREE.CylinderGeometry(r, r + 0.24, 0.08, 8), color: '#331E50', pos: [0, 0.02, 0] },
    ]);
    const base = new THREE.Mesh(baseGeo, this._decorMat);
    base.receiveShadow = true;
    base.castShadow = false;
    group.add(base);

    // Rotating Boss summoning seal using SRGBCanvasTexture on shared additive basic material!
    const sealTex = createBossAltarSealTexture();
    const sealMat = new THREE.MeshBasicMaterial({
      map: sealTex,
      fog: true,
      transparent: true,
      vertexColors: false,
      opacity: 0.72,
      blending: THREE.AdditiveBlending,
      depthWrite: false,
      side: THREE.DoubleSide,
    });
    this._bossAltarSeal = new THREE.Mesh(new THREE.CircleGeometry(r - 0.14, 24), sealMat);
    this._bossAltarSeal.rotation.x = -Math.PI * 0.5;
    this._bossAltarSeal.position.y = 0.07;
    group.add(this._bossAltarSeal);

    this._bossAltarLight = null; // LightingDirector owns constant-count Mirror PointLights

    this.root.add(group);
  }

  _buildChestPedestal() {
    const cfg = this._layout.mirror.relicChest;
    const group = new THREE.Group();
    group.name = 'mirror_chest_pedestal';
    group.position.set(cfg.x, 0, cfg.z);

    const pedGeo = mergeColoredGeometries([
      { geo: new THREE.CylinderGeometry(1.62, 1.82, 0.08, 6), color: '#2F2046', pos: [0, 0.04, 0] },
      { geo: new THREE.TorusGeometry(1.58, 0.045, 5, 6), color: '#D8A644', pos: [0, 0.08, 0], rot: [Math.PI * 0.5, 0, 0] },
    ]);
    const ped = new THREE.Mesh(pedGeo, this._decorMat);
    ped.receiveShadow = true;
    ped.castShadow = false;
    group.add(ped);

    const ringMat = new THREE.MeshBasicMaterial({
      map: this._amberGlowTex,
      color: PALETTES.mirror.briarCrimsonRim,
      fog: true,
      transparent: true,
      vertexColors: false,
      opacity: 0.65,
      blending: THREE.AdditiveBlending,
      depthWrite: false,
      side: THREE.DoubleSide,
    });
    this._chestPedestalRing = new THREE.Mesh(new THREE.RingGeometry(1.42, 1.72, 24), ringMat);
    this._chestPedestalRing.rotation.x = -Math.PI * 0.5;
    this._chestPedestalRing.position.y = 0.09;
    group.add(this._chestPedestalRing);

    this.root.add(group);
  }

  _buildReturnPortals() {
    const cfg = this._layout.mirrorArch;
    const container = new THREE.Group();
    container.name = 'mirror_north_arch';
    container.position.set(cfg.x, 0, cfg.z);
    container.rotation.y = cfg.rotationY || 0;

    const model = cloneMeshyAsset(this._assetLoader, cfg.assetKey) || createFallbackMirrorArch(true);
    ensurePropNormalized(model, ASSETS.mirror_rift_arch.targetHeight, cfg.scaleMultiplier || 1.05);
    const mats = enhanceWorldObjectMaterials(model, {
      role: 'prop',
      worldId: WORLD_IDS.SHADOW_MIRROR,
      cloneMaterials: true,
      castShadow: true,
      receiveShadow: true,
      materialEnhancer: this._materialEnhancer,
    });
    container.add(model);

    const vortexMat =
      this._portalShader?.createVortexMaterial?.(1.0) || createPortalVortexMaterial(1.0);
    this._portalVortexMat = vortexMat;
    const vortexMesh = new THREE.Mesh(
      new THREE.PlaneGeometry(cfg.vortexSize.width, cfg.vortexSize.height, 1, 1),
      vortexMat
    );
    vortexMesh.name = 'mirror_portal_vortex';
    vortexMesh.position.set(0, cfg.vortexCenter.y, 0.05);
    vortexMesh.renderOrder = 5;
    container.add(vortexMesh);
    this.root.add(container);

    this.interactables.push({
      id: 'mirror_arch_return',
      type: 'portal_arch',
      object: container,
      materials: mats,
      x: cfg.x,
      y: 3.1,
      z: cfg.z + 1.2,
      interactRadius: cfg.interactRadius,
      labelTr: UI_TEXT_TR.prompts.returnLight,
      keyHint: 'E',
      highlight: 0,
    });

    if (this._collisionSystem) {
      const pillars = cfg.pillarColliders || [];
      for (let i = 0; i < pillars.length; i++) {
        const p = pillars[i];
        this._collisionSystem.addCircle(`mirror_${cfg.id}_col_${i}`, p.x, p.z, p.radius, {
          worldId: WORLD_IDS.SHADOW_MIRROR,
          layer: COLLISION_LAYERS.WORLD,
          tag: 'portal_pillar',
        });
      }
    }

    this.occluders.push({
      id: 'mirror_north_arch',
      object: container,
      x: cfg.x,
      z: cfg.z,
      radius: 2.3,
      height: 4.8,
      isArch: true,
    });

    // Low, non-occluding South-Rim Return Mirror Seal at (0, 10.6) reusing W7 PortalShader!
    const southGroup = new THREE.Group();
    southGroup.name = 'mirror_return_south';
    southGroup.position.set(0, 0, 10.6);

    const southGeo = mergeColoredGeometries([
      { geo: new THREE.CylinderGeometry(1.75, 1.95, 0.09, 8), color: '#2D224A', pos: [0, 0.045, 0] },
      { geo: new THREE.OctahedronGeometry(0.24, 0), color: '#5CEBFF', pos: [-1.55, 0.34, 0], scale: [0.85, 1.5, 0.85] },
      { geo: new THREE.OctahedronGeometry(0.24, 0), color: '#5CEBFF', pos: [1.55, 0.34, 0], scale: [0.85, 1.5, 0.85] },
    ]);
    const southMesh = new THREE.Mesh(southGeo, this._decorMat);
    southMesh.receiveShadow = true;
    southMesh.castShadow = false;
    southGroup.add(southMesh);

    const southVortexMat =
      this._portalShader?.createVortexMaterial?.(0.25) || createPortalVortexMaterial(0.25);
    const southDisc = new THREE.Mesh(new THREE.CircleGeometry(1.45, 24), southVortexMat);
    southDisc.rotation.x = -Math.PI * 0.5;
    southDisc.position.y = 0.105;
    southDisc.renderOrder = 4;
    southGroup.add(southDisc);

    this.root.add(southGroup);
    this._southReturn = { group: southGroup, vortexMat: southVortexMat };

    this.interactables.push({
      id: 'mirror_return_south',
      type: 'portal_arch',
      object: southGroup,
      materials: [this._decorMat],
      x: 0,
      y: 1.15,
      z: 10.6,
      interactRadius: 2.8,
      labelTr: UI_TEXT_TR.prompts.returnLight,
      keyHint: 'E',
      highlight: 0,
    });
  }

  _buildRunePillars() {
    // 6 canonical perimeter pillars (saves 12k tris & 2 shadow casters vs 8!)
    const pillars = this._layout.mirror.pillars || [];
    for (let i = 0; i < pillars.length; i++) {
      const cfg = pillars[i];
      const container = new THREE.Group();
      container.name = cfg.id;
      container.position.set(cfg.x, 0, cfg.z);
      container.rotation.y = cfg.rotationY || 0;

      const model = cloneMeshyAsset(this._assetLoader, cfg.assetKey) || createFallbackRunePillar();
      ensurePropNormalized(model, ASSETS.shadowfell_rune_pillar.targetHeight, cfg.scaleMultiplier || 1.0);
      enhanceWorldObjectMaterials(model, {
        role: 'prop',
        worldId: WORLD_IDS.SHADOW_MIRROR,
        castShadow: true,
        receiveShadow: true,
        materialEnhancer: this._materialEnhancer,
      });
      container.add(model);
      this.root.add(container);

      if (this._collisionSystem) {
        this._collisionSystem.addCircle(cfg.id, cfg.x, cfg.z, cfg.colliderRadius, {
          worldId: WORLD_IDS.SHADOW_MIRROR,
          layer: COLLISION_LAYERS.WORLD,
          tag: 'pillar',
        });
      }

      this.occluders.push({
        id: cfg.id,
        object: container,
        x: cfg.x,
        z: cfg.z,
        radius: 1.2,
        height: ASSETS.shadowfell_rune_pillar.targetHeight * (cfg.scaleMultiplier || 1.0),
      });
    }
  }

  _buildBraziers() {
    const braziers = this._layout.mirror.braziers || [];
    const flameSpecs = [];

    for (let i = 0; i < braziers.length; i++) {
      const cfg = braziers[i];
      const container = new THREE.Group();
      container.name = cfg.id;
      container.position.set(cfg.x, 0, cfg.z);
      container.rotation.y = cfg.rotationY || 0;

      const model = cloneMeshyAsset(this._assetLoader, cfg.assetKey) || createFallbackBrazier();
      ensurePropNormalized(model, ASSETS.arcane_brazier.targetHeight, 1.0);
      enhanceWorldObjectMaterials(model, {
        role: 'prop',
        worldId: WORLD_IDS.SHADOW_MIRROR,
        castShadow: false,
        receiveShadow: true,
        materialEnhancer: this._materialEnhancer,
      });
      container.add(model);
      this.root.add(container);

      const isSoul = cfg.flameType === 'soul';
      flameSpecs.push({
        x: cfg.x,
        y: 1.25,
        z: cfg.z,
        outerHex: isSoul ? PALETTES.mirror.soulFlameViolet : PALETTES.mirror.sconceAmber,
        coreHex: isSoul ? PALETTES.mirror.riftCyan : '#FFF0B8',
        hasLight: false, // LightingDirector owns constant-count Mirror PointLights!
        phase: i * 1.7 + 0.6,
      });

      if (this._collisionSystem) {
        this._collisionSystem.addCircle(cfg.id, cfg.x, cfg.z, cfg.colliderRadius, {
          worldId: WORLD_IDS.SHADOW_MIRROR,
          layer: COLLISION_LAYERS.WORLD,
          tag: 'brazier',
        });
      }
    }

    this._brazierBundle = createInstancedBrazierFlames(flameSpecs, this.root);

    // Merged floor glow pools into 1 static mesh (reuses mapped MeshBasicMaterial WebGLProgram!)
    if (braziers.length > 0) {
      const pPos = [];
      const pUv = [];
      const pIdx = [];
      for (let i = 0; i < braziers.length; i++) {
        const px = braziers[i].x;
        const pz = braziers[i].z;
        const h = 1.7;
        const b = i * 4;
        pPos.push(px - h, 0.03, pz - h, px + h, 0.03, pz - h, px + h, 0.03, pz + h, px - h, 0.03, pz + h);
        pUv.push(0, 0, 1, 0, 1, 1, 0, 1);
        pIdx.push(b, b + 2, b + 1, b, b + 3, b + 2);
      }
      const poolGeo = new THREE.BufferGeometry();
      poolGeo.setAttribute('position', new THREE.Float32BufferAttribute(pPos, 3));
      poolGeo.setAttribute('uv', new THREE.Float32BufferAttribute(pUv, 2));
      poolGeo.setIndex(pIdx);
      const poolMat = new THREE.MeshBasicMaterial({
        map: this._amberGlowTex,
        color: PALETTES.mirror.sconceAmber,
        fog: true,
        transparent: true,
        vertexColors: false,
        opacity: 0.34,
        blending: THREE.AdditiveBlending,
        depthWrite: false,
        side: THREE.DoubleSide,
      });
      const pools = new THREE.Mesh(poolGeo, poolMat);
      pools.name = 'mirror_brazier_glow_pools';
      pools.castShadow = false;
      this.root.add(pools);
    }
  }

  _buildCorruptedBriars() {
    const count = this._layout.mirror.corruptedBrambleCount || 16;
    const rand = seededRandom(55109);
    const corridor = this._layout.southCameraCorridor || { minX: -6.5, maxX: 6.5, minZ: 5.5 };
    const rMin = this._layout.mirror.corruptedBrambleRadiusMin || 12.6;
    const rMax = this._layout.mirror.corruptedBrambleRadiusMax || 14.0;

    const briarGeo = createMergedCorruptedBriarGeo();
    this._briarsInst = new THREE.InstancedMesh(briarGeo, this._decorMat, count);
    this._briarsInst.name = 'mirror_corrupted_briars';
    this._briarsInst.castShadow = false;
    this._briarsInst.receiveShadow = true;

    let placed = 0;
    for (let i = 0; i < count * 2 && placed < count; i++) {
      const a = (i / (count * 1.25)) * Math.PI * 2 + 0.12;
      const rad = rMin + rand() * (rMax - rMin);
      const bx = Math.cos(a) * rad;
      const bz = Math.sin(a) * rad;
      if (bz > corridor.minZ && bx > corridor.minX && bx < corridor.maxX) continue;
      if (bz < -9.2 && Math.abs(bx) < 3.6) continue;

      const rotY = -a + Math.PI * 0.5 + (rand() - 0.5) * 0.45;
      const sc = 0.85 + rand() * 0.55;
      const sy = sc * (0.9 + rand() * 0.35);
      this._briarTransforms.push({ x: bx, z: bz, rotY, sx: sc, sy, sz: sc });

      _scratchPos.set(bx, 0, bz);
      _scratchQuat.setFromAxisAngle(_scratchUp, rotY);
      _scratchScale.set(sc, sy, sc);
      _scratchMatrix.compose(_scratchPos, _scratchQuat, _scratchScale);
      this._briarsInst.setMatrixAt(placed, _scratchMatrix);
      placed += 1;
    }
    this._briarsInst.count = placed;
    this._briarsInst.instanceMatrix.needsUpdate = true;
    this.root.add(this._briarsInst);
  }

  _buildCrystals() {
    const crystals = this._layout.mirror.crystals || [];
    if (crystals.length === 0) return;

    this._crystalBaseInst = new THREE.InstancedMesh(createMergedCrystalBaseGeo(), this._decorMat, crystals.length);
    this._crystalBaseInst.name = 'mirror_crystals_bases';
    this._crystalBaseInst.castShadow = false;
    this._crystalBaseInst.receiveShadow = true;
    this.root.add(this._crystalBaseInst);

    const shardGeo = mergeColoredGeometries([
      { geo: new THREE.OctahedronGeometry(0.16, 0), color: '#5CEBFF' },
    ]);
    this._crystalShardInst = new THREE.InstancedMesh(shardGeo, this._decorMat, crystals.length * 2);
    this._crystalShardInst.name = 'mirror_crystals_shards';
    this._crystalShardInst.castShadow = false;
    this._crystalShardInst.frustumCulled = false;
    this.root.add(this._crystalShardInst);

    for (let i = 0; i < crystals.length; i++) {
      const cfg = crystals[i];
      // Lightweight anchor group for InteractiveProps compatibility (0 extra draw calls!)
      const anchor = new THREE.Group();
      anchor.name = cfg.id;
      anchor.position.set(cfg.x, 0, cfg.z);

      this.crystals.push({
        id: cfg.id,
        group: anchor,
        x: cfg.x,
        z: cfg.z,
        colliderRadius: cfg.colliderRadius || 0.7,
        phase: i * 1.55,
        broken: false,
        _lastBroken: null,
      });

      if (this._collisionSystem) {
        this._collisionSystem.addCircle(cfg.id, cfg.x, cfg.z, cfg.colliderRadius || 0.7, {
          worldId: WORLD_IDS.SHADOW_MIRROR,
          layer: COLLISION_LAYERS.PROP,
          tag: 'crystal',
          userData: { propId: cfg.id, destructible: true },
        });
      }
    }
  }

  _bindEvents() {
    if (!this._bus) return;
    this._unsubs.push(
      this._bus.on(EVENTS.BOSS_SPAWNED, () => {
        this._bossLocked = true;
        this._bossDefeated = false;
      }),
      this._bus.on(EVENTS.BOSS_SLAM, () => {
        this._slamShudder = 1.0;
      }),
      this._bus.on(EVENTS.BOSS_DEFEATED, () => {
        this._bossLocked = false;
        this._bossDefeated = true;
        this.setChestUnlockedVisual(true);
      })
    );
  }
}

export default MirrorDungeonBuilder;
