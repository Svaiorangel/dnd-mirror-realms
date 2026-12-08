import * as THREE from 'three';
import { GLTFLoader } from 'three/addons/loaders/GLTFLoader.js';
import { MeshoptDecoder } from 'three/addons/libs/meshopt_decoder.module.js';
import * as SkeletonUtils from 'three/addons/utils/SkeletonUtils.js';
import { ASSETS, MATERIAL_ROLE_PRESETS, PALETTES } from '../data/gameConfig.js';
import { EVENTS } from '../core/EventBus.js';

const DEFAULT_HAND_PATTERN = /RightHand|Hand_R|hand\.r|wrist_r/i;
const DEFAULT_HEAD_PATTERN = /Head|head|Neck/i;
const DEFAULT_SHIELD_PATTERN = /Spine2|Chest|Spine1/i;

const _tmpHandScale = new THREE.Vector3();
const _tmpRootScale = new THREE.Vector3();
const _tmpWeaponBox = new THREE.Box3();

/**
 * Compiles a string or RegExp into a case-insensitive RegExp for bone socket matching.
 * @param {RegExp|string} pattern
 * @returns {RegExp}
 */
function toRegex(pattern) {
  if (pattern instanceof RegExp) return pattern;
  return new RegExp(String(pattern), 'i');
}

/**
 * Finds a bone (or fallback socket Object3D on procedural rigs) matching `pattern`.
 * Searches real `THREE.Bone` nodes first and respects declared `|` priority order
 * (e.g. `Head|Neck` prefers `mixamorig:Head` over parent `mixamorig:Neck`;
 * `Spine2|Chest|Spine1` prefers `mixamorig:Spine2` over parent `mixamorig:Spine1`;
 * `RightHand` prefers `mixamorig:RightHand` over `mixamorig:RightHandMiddle4`).
 *
 * @param {THREE.Object3D} characterRoot
 * @param {RegExp|string} pattern
 * @returns {THREE.Object3D | null}
 */
export function findRigSocketBone(characterRoot, pattern) {
  if (!characterRoot || !pattern) return null;

  const bones = [];
  const others = [];
  characterRoot.traverse((obj) => {
    if (obj === characterRoot) return;
    if (obj.isBone) bones.push(obj);
    else others.push(obj);
  });

  // Extract top-level `|` alternatives when safe (no grouping parentheses) so priority order is honored
  const src = pattern instanceof RegExp ? pattern.source : String(pattern);
  const parts = !/[()]/.test(src) && src.includes('|')
    ? src.split('|').filter(Boolean).map((p) => new RegExp(p, 'i'))
    : [toRegex(pattern)];

  const boneStemLen = (name) =>
    String(name || '').replace(/^(?:Armature[|/:._-]?|mixamorig\d*[:_]?)+/i, '').length;

  const searchList = (list) => {
    for (let p = 0; p < parts.length; p++) {
      const rx = parts[p];
      let best = null;
      let bestLen = Infinity;
      for (let i = 0; i < list.length; i++) {
        const obj = list[i];
        if (!rx.test(obj.name)) continue;
        // Prefer canonical bone stem (e.g. mixamorig:Head -> "Head") over headfront / HeadTop_End / RightHandMiddle4
        const stemLen = boneStemLen(obj.name);
        if (!best || stemLen < bestLen) {
          best = obj;
          bestLen = stemLen;
        }
      }
      if (best) return best;
    }
    return null;
  };

  return searchList(bones) || searchList(others);
}

/**
 * Convenience lookup for orbiting dizzy-star stun halo socket (`mixamorigHead`).
 * @param {THREE.Object3D} characterRoot
 * @param {RegExp|string} [pattern]
 */
export function findHeadSocketBone(characterRoot, pattern = DEFAULT_HEAD_PATTERN) {
  return findRigSocketBone(characterRoot, pattern);
}

/**
 * Convenience lookup for Boss Voronoi barrier anchor (`mixamorigSpine2`).
 * @param {THREE.Object3D} characterRoot
 * @param {RegExp|string} [pattern]
 */
export function findShieldSocketBone(characterRoot, pattern = DEFAULT_SHIELD_PATTERN) {
  return findRigSocketBone(characterRoot, pattern);
}

const DEFAULT_WEAPON_GRIP_Y = Object.freeze({
  hero_arcane_staff: 0.62,
  boss_shadow_greatsword: 0.36,
});

/**
 * Attaches a weapon scene to a character's hand bone socket (`mixamorig:RightHand` etc.),
 * automatically compensating for cm-vs-m rig scale (e.g. Mixamo `0.01` Armature scale),
 * shifting the weapon along its shaft/hilt by `-gripY` so the hand grips the leather handle
 * instead of the bottom pommel, and placing `weaponBase` / `weaponTip` Object3D markers
 * cleanly along the real upper shaft/blade axis for curved 3D slash ribbons & spell spawns!
 *
 * Returns the created `THREE.Group` socket (`weapon_socket_right`) with convenience
 * properties `.weaponBase`, `.weaponTip`, `.handBone`, `.weaponPivot` (also mirrored on `socket.userData`).
 *
 * @param {THREE.Object3D} characterRoot
 * @param {THREE.Object3D} weaponScene
 * @param {object} [opts]
 * @param {RegExp|string} [opts.bonePattern]
 * @param {[number, number, number]} [opts.offset]
 * @param {[number, number, number]} [opts.rotation]
 * @param {number} [opts.scale]
 * @param {number} [opts.gripY]
 * @param {boolean} [opts.flipY]
 * @param {number} [opts.baseY]
 * @param {number} [opts.tipY]
 * @param {string} [opts.weaponKey]
 * @param {boolean} [opts.preserveBoneScale=false]
 * @returns {THREE.Group | null}
 */
export function attachWeaponToHand(characterRoot, weaponScene, opts = {}) {
  if (!characterRoot || !weaponScene) return null;

  const charKey = characterRoot.userData?.assetKey;
  const charSocketCfg = charKey ? ASSETS[charKey]?.weaponSocket : null;
  const weaponKey =
    opts.weaponKey || weaponScene.userData?.assetKey || (charKey && ASSETS[charKey]?.weaponKey);
  const weaponDef = weaponKey ? ASSETS[weaponKey] : null;

  const bonePattern = opts.bonePattern || charSocketCfg?.bonePattern || DEFAULT_HAND_PATTERN;
  const offset = opts.offset || charSocketCfg?.offset || [0, 0.05, 0.02];
  const rotation = opts.rotation || charSocketCfg?.rotation || [0, -0.32, -Math.PI * 0.5];
  const scale = opts.scale !== undefined ? opts.scale : (charSocketCfg?.scale ?? 1.0);
  const gripY =
    opts.gripY ??
    charSocketCfg?.gripY ??
    weaponDef?.gripY ??
    weaponScene.userData?.gripY ??
    (weaponKey ? DEFAULT_WEAPON_GRIP_Y[weaponKey] : 0) ??
    0;

  const handBone = findRigSocketBone(characterRoot, bonePattern);
  if (!handBone) return null;

  // Remove any previously attached right-hand socket on this bone (safe for resets/re-equips)
  const existing = handBone.getObjectByName('weapon_socket_right');
  if (existing && existing.parent === handBone) {
    handBone.remove(existing);
  }

  // Compensate accumulated skeleton scale (e.g., Mixamo 0.01 Armature) so weapon stays exact meter scale
  let relScale = 1.0;
  if (!opts.preserveBoneScale) {
    characterRoot.updateMatrixWorld(true);
    handBone.getWorldScale(_tmpHandScale);
    characterRoot.getWorldScale(_tmpRootScale);
    const rootAvg =
      (Math.abs(_tmpRootScale.x) + Math.abs(_tmpRootScale.y) + Math.abs(_tmpRootScale.z)) / 3 || 1;
    const handAvg =
      (Math.abs(_tmpHandScale.x) + Math.abs(_tmpHandScale.y) + Math.abs(_tmpHandScale.z)) / 3;
    if (handAvg > 1e-5) {
      relScale = handAvg / rootAvg;
    }
  }

  // Measure unshifted weapon bounds along +Y before applying grip pivot offset
  let baseY = opts.baseY ?? weaponDef?.weaponMarkers?.baseY;
  let tipY = opts.tipY ?? weaponDef?.weaponMarkers?.tipY;

  if (baseY === undefined || tipY === undefined) {
    weaponScene.updateMatrixWorld(true);
    _tmpWeaponBox.setFromObject(weaponScene);
    const minY = Number.isFinite(_tmpWeaponBox.min.y) ? _tmpWeaponBox.min.y : 0;
    const maxY = Number.isFinite(_tmpWeaponBox.max.y)
      ? _tmpWeaponBox.max.y
      : (weaponDef?.targetHeight || 1.4);
    const span = Math.max(0.1, maxY - minY);
    if (baseY === undefined) baseY = Math.max(gripY + 0.06, minY + span * 0.34);
    if (tipY === undefined) tipY = maxY - span * 0.04;
  }

  const socket = new THREE.Group();
  socket.name = 'weapon_socket_right';
  socket.position.set(offset[0] / relScale, offset[1] / relScale, offset[2] / relScale);
  socket.rotation.set(rotation[0], rotation[1], rotation[2]);
  socket.scale.setScalar(scale / relScale);

  // Shift weapon along its vertical axis by -gripY inside a dedicated pivot so the fist wraps
  // the real leather handle while leaving weaponScene.position clean for detach/re-attach.
  const weaponPivot = new THREE.Group();
  weaponPivot.name = 'weapon_grip_pivot';

  // Optional runtime flip ONLY if caller requests flipY on an unflipped custom mesh
  // (real boss_shadow_greatsword.glb is already canonically flipped in _normalizeModel!)
  const needsRuntimeFlip = opts.flipY === true && !weaponScene.userData?.flippedY;
  if (needsRuntimeFlip) {
    const h = weaponDef?.targetHeight || weaponScene.userData?.targetHeight || 1.5;
    weaponPivot.rotation.z = Math.PI;
    weaponPivot.position.set(0, h - gripY, 0);
  } else {
    weaponPivot.position.set(0, -gripY, 0);
  }

  weaponScene.position.set(0, 0, 0);
  weaponPivot.add(weaponScene);
  socket.add(weaponPivot);

  const weaponBase = new THREE.Object3D();
  weaponBase.name = 'weaponBase';
  weaponBase.position.set(0, baseY - gripY, 0);

  const weaponTip = new THREE.Object3D();
  weaponTip.name = 'weaponTip';
  weaponTip.position.set(0, tipY - gripY, 0);

  socket.add(weaponBase);
  socket.add(weaponTip);

  socket.weaponBase = weaponBase;
  socket.weaponTip = weaponTip;
  socket.handBone = handBone;
  socket.weaponPivot = weaponPivot;
  socket.userData = {
    ...socket.userData,
    weaponKey: weaponKey || null,
    gripY,
    weaponBase,
    weaponTip,
    handBone,
    weaponPivot,
  };

  handBone.add(socket);
  socket.updateMatrixWorld(true);
  return socket;
}

/**
 * Shared GLTF + Meshopt asset loader for all 16 canonical Meshy Pro assets.
 *
 * Responsibilities:
 * - Single shared GLTFLoader + MeshoptDecoder + THREE.LoadingManager reporting progress
 * - Loads all 16 GLBs from `ASSETS` in gameConfig.js (always preferring real Meshy GLBs;
 *   falls back to a clean stylized procedural mesh ONLY if a GLB fails to load)
 * - Normalizes bounding box to `targetHeight`, centers X/Z on pivot, seats base at `y = 0`
 * - Repairs degenerate/NaN normals (`_repairGeometryNormals`)
 * - Enforces `THREE.SRGBColorSpace` on diffuse/emissive maps and `THREE.NoColorSpace` on
 *   normal/roughness/metalness/ao maps
 * - Calibrates `meshy-n1` vs `meshy-7` 4K PBR materials per `08-meshy-asset-plan.md` §5.4
 * - Exposes `cloneAsset(key)` (`SkeletonUtils.clone` + `frustumCulled = false`), `clone(key)`,
 *   `getClips(key)`, `getClipMap(key)`, `findRigSocketBone`, and `attachWeaponToHand`
 */
export class AssetLoader {
  /**
   * @param {object} [options]
   * @param {import('../core/EventBus.js').EventBus} [options.bus]
   * @param {object} [options.config]
   * @param {Record<string, any>} [options.assetsMap]
   * @param {(material: THREE.Material, assetDef: object, mesh: THREE.Mesh) => void} [options.materialEnhancer]
   */
  constructor(options = {}) {
    this.bus = options.bus || null;
    this.config = options.config || null;
    this.defaultAssetsMap = options.assetsMap || options.config?.ASSETS || ASSETS;
    this._materialEnhancer = options.materialEnhancer || null;

    this.manager = new THREE.LoadingManager();
    this.gltfLoader = new GLTFLoader(this.manager);
    this.gltfLoader.setMeshoptDecoder(MeshoptDecoder);

    /** @type {Map<string, any>} */
    this.cache = new Map();
    this._tempBox = new THREE.Box3();
    this._tempSize = new THREE.Vector3();
    this._tempCenter = new THREE.Vector3();
  }

  /**
   * Optional hook invoked on cloned materials (e.g. wired to MaterialEnhancer in Wave 2).
   * @param {(material: THREE.Material, assetDef: object, mesh: THREE.Mesh) => void | null} fn
   */
  setMaterialEnhancer(fn) {
    this._materialEnhancer = typeof fn === 'function' ? fn : null;
  }

  /**
   * Loads every asset declared in `assetsMap` (defaults to canonical 16 ASSETS).
   * Never crashes the game if a GLB file is temporarily unavailable — logs a warning
   * and constructs a stylized procedural fallback while ALWAYS preferring real Meshy GLBs.
   *
   * @param {Record<string, any>} [assetsMap=this.defaultAssetsMap]
   * @param {(progress: number, loaded: number, total: number, labelTr: string) => void} [onProgress]
   * @returns {Promise<Map<string, any>>}
   */
  async loadAll(assetsMap = this.defaultAssetsMap, onProgress = () => {}) {
    // Allow calling loadAll(onProgress) shorthand
    if (typeof assetsMap === 'function') {
      onProgress = assetsMap;
      assetsMap = this.defaultAssetsMap;
    }

    const entries = Object.values(assetsMap || this.defaultAssetsMap);
    const total = entries.length;
    if (total === 0) {
      onProgress(1, 0, 0, '');
      this._emitProgress(1, 0, 0, '');
      return this.cache;
    }

    const perItemProgress = new Map();
    let completedCount = 0;
    let activeLabel = entries[0]?.labelTr || entries[0]?.key || '';

    const reportProgress = () => {
      let sum = 0;
      for (let i = 0; i < entries.length; i++) {
        sum += perItemProgress.get(entries[i].key) || 0;
      }
      const ratio = Math.min(1, sum / total);
      onProgress(ratio, completedCount, total, activeLabel);
      this._emitProgress(ratio, completedCount, total, activeLabel);
    };

    this.manager.onProgress = (_url, itemsLoaded, itemsTotal) => {
      if (itemsTotal > 0 && completedCount < total) {
        reportProgress();
      }
    };

    reportProgress();

    const loadPromises = entries.map(async (assetDef) => {
      if (this.cache.has(assetDef.key)) {
        perItemProgress.set(assetDef.key, 1);
        completedCount += 1;
        activeLabel = assetDef.labelTr || assetDef.key;
        reportProgress();
        return;
      }

      perItemProgress.set(assetDef.key, 0);

      try {
        const entry = await this.loadAsset(assetDef, (frac) => {
          perItemProgress.set(assetDef.key, frac);
          activeLabel = assetDef.labelTr || assetDef.key;
          reportProgress();
        });
        this.cache.set(assetDef.key, entry);
      } catch (err) {
        console.warn(
          `[AssetLoader] Real GLB failed for "${assetDef.key}" (${assetDef.url}); activating stylized procedural fallback:`,
          err?.message || err
        );
        const fallbackEntry = this._createProceduralFallbackEntry(assetDef);
        this.cache.set(assetDef.key, fallbackEntry);
      }

      perItemProgress.set(assetDef.key, 1);
      completedCount += 1;
      activeLabel = assetDef.labelTr || assetDef.key;
      reportProgress();
    });

    await Promise.all(loadPromises);
    onProgress(1, total, total, '');
    this._emitProgress(1, total, total, '');
    return this.cache;
  }

  /**
   * Loads and normalizes a single GLB asset.
   * @param {object} assetDef
   * @param {(frac: number) => void} [onItemProgress]
   */
  async loadAsset(assetDef, onItemProgress = () => {}) {
    const resolvedUrl = this._resolveUrl(assetDef.url);

    const gltf = await new Promise((resolve, reject) => {
      this.gltfLoader.load(
        resolvedUrl,
        (result) => resolve(result),
        (xhr) => {
          if (xhr && xhr.lengthComputable && xhr.total > 0) {
            onItemProgress(Math.min(0.95, xhr.loaded / xhr.total));
          }
        },
        (err) => reject(err)
      );
    });

    return this._normalizeModel(gltf, assetDef, false);
  }

  _resolveUrl(url) {
    if (!url) return '';
    if (/^(https?:|blob:|data:)/i.test(url)) return url;
    const base =
      (typeof import.meta !== 'undefined' && import.meta.env && import.meta.env.BASE_URL) || '/';
    if (url.startsWith('/')) {
      const cleanBase = base.endsWith('/') ? base : `${base}/`;
      return `${cleanBase}${url.slice(1)}`;
    }
    return url;
  }

  _emitProgress(progress01, loaded, total, labelTr) {
    if (this.bus) {
      this.bus.emit(EVENTS.LOADING_PROGRESS, {
        loaded,
        total,
        progress01,
        labelTr,
      });
    }
  }

  /**
   * Normalizes a loaded GLTF scene to `targetHeight`, centers X/Z, seats pivot at `y = 0`,
   * repairs degenerate normals, enforces linear/sRGB texture colorSpaces, and calibrates
   * `meshy-n1` vs `meshy-7` 4K PBR materials.
   */
  _normalizeModel(gltf, assetDef, isFallback = false) {
    const model = gltf.scene;
    const targetHeight = assetDef.targetHeight || 1.0;
    const yOffset = assetDef.yOffset || 0;
    const facingOffsetY = assetDef.facingOffsetY || 0;
    // Real Meshy boss_shadow_greatsword.glb was exported upside-down (blade tip at -Y, hilt/pommel at +Y).
    // Flip 180° around Z before normalization so every weapon obeys canonical +Y tip-up / y=0 pommel orientation.
    const shouldFlipY =
      !isFallback &&
      (assetDef.flipY === true ||
        (assetDef.key === 'boss_shadow_greatsword' && assetDef.flipY !== false));

    if (shouldFlipY) {
      model.rotation.z += Math.PI;
    }
    if (facingOffsetY !== 0) {
      model.rotation.y += facingOffsetY;
    }

    // Ensure skeleton bind matrices & skinned bounding boxes are up to date before measuring
    model.updateMatrixWorld(true);
    let hasSkinnedMesh = false;
    const bones = new Set();

    model.traverse((node) => {
      if (node.isBone) bones.add(node);
      if (node.isSkinnedMesh) {
        hasSkinnedMesh = true;
        node.frustumCulled = false;
        if (node.skeleton) {
          node.skeleton.update();
          for (const b of node.skeleton.bones) bones.add(b);
        }
        if (typeof node.computeBoundingBox === 'function') {
          node.computeBoundingBox();
        }
      }
      if (node.isMesh && node.geometry) {
        this._repairGeometryNormals(node.geometry);
        node.geometry.computeBoundingBox();
      }
    });

    this._computeReliableBounds(model, this._tempBox);
    this._tempBox.getSize(this._tempSize);

    const sourceHeight =
      Number.isFinite(this._tempSize.y) && this._tempSize.y > 1e-4 ? this._tempSize.y : 1.0;
    const scaleFactor = targetHeight / sourceHeight;
    model.scale.multiplyScalar(scaleFactor);

    // Recompute bounds after uniform scaling for exact X/Z centering & y = 0 pivot seating
    model.updateMatrixWorld(true);
    this._computeReliableBounds(model, this._tempBox);
    this._tempBox.getCenter(this._tempCenter);
    this._tempBox.getSize(this._tempSize);

    if (Number.isFinite(this._tempCenter.x)) model.position.x -= this._tempCenter.x;
    if (Number.isFinite(this._tempCenter.z)) model.position.z -= this._tempCenter.z;
    if (Number.isFinite(this._tempBox.min.y)) model.position.y -= this._tempBox.min.y - yOffset;

    // Configure shadows & calibrate Meshy materials (meshy-n1 vs meshy-7 4K PBR)
    model.traverse((node) => {
      if (node.isSkinnedMesh) {
        node.frustumCulled = false;
      }
      if (node.isMesh) {
        node.castShadow = assetDef.castShadow !== undefined ? Boolean(assetDef.castShadow) : true;
        node.receiveShadow =
          assetDef.receiveShadow !== undefined ? Boolean(assetDef.receiveShadow) : true;

        const rawMats = Array.isArray(node.material) ? node.material : [node.material];
        const processed = rawMats.map((origMat) => this._calibrateMaterial(origMat, assetDef));
        node.material = Array.isArray(node.material) ? processed : processed[0];
      }
    });

    const wrapper = new THREE.Group();
    wrapper.name = `asset_${assetDef.key}`;
    wrapper.add(model);
    wrapper.updateMatrixWorld(true);

    const animations = gltf.animations ? gltf.animations.slice() : [];
    const clipsByName = new Map();
    for (let i = 0; i < animations.length; i++) {
      const clip = animations[i];
      if (clip?.name) clipsByName.set(clip.name, clip);
    }

    const size = this._tempSize.clone();
    const boneCount = bones.size;

    wrapper.userData = {
      ...wrapper.userData,
      assetKey: assetDef.key,
      tier: assetDef.tier || 'C',
      role: assetDef.role || 'prop',
      pbrProfile: assetDef.pbrProfile || 'meshy-n1',
      targetHeight,
      size: size.clone(),
      hasSkinnedMesh,
      boneCount,
      isFallback,
      scaleFactor,
      flippedY: shouldFlipY,
      gripY: assetDef.gripY ?? DEFAULT_WEAPON_GRIP_Y[assetDef.key] ?? 0,
      weaponMarkers: assetDef.weaponMarkers || null,
    };

    return {
      key: assetDef.key,
      def: assetDef,
      root: wrapper,
      animations,
      clipsByName,
      hasSkinnedMesh,
      boneCount,
      targetHeight,
      size,
      isFallback,
    };
  }

  /**
   * Computes a finite bounding box across meshes, safely falling back to raw mesh geometry
   * bounds if a SkinnedMesh reports non-finite bounds before its first frame update.
   */
  _computeReliableBounds(root, targetBox) {
    targetBox.makeEmpty();
    root.updateMatrixWorld(true);
    targetBox.setFromObject(root);

    const valid =
      !targetBox.isEmpty() &&
      Number.isFinite(targetBox.min.y) &&
      Number.isFinite(targetBox.max.y) &&
      targetBox.max.y - targetBox.min.y > 1e-4;

    if (valid) return targetBox;

    // Fallback: transform each mesh's geometry boundingBox directly into root space
    targetBox.makeEmpty();
    const meshBox = new THREE.Box3();
    root.traverse((node) => {
      if (node.isMesh && node.geometry) {
        if (!node.geometry.boundingBox) node.geometry.computeBoundingBox();
        if (node.geometry.boundingBox && !node.geometry.boundingBox.isEmpty()) {
          meshBox.copy(node.geometry.boundingBox).applyMatrix4(node.matrixWorld);
          targetBox.union(meshBox);
        }
      }
    });
    return targetBox;
  }

  /**
   * Enforces strict sRGB/Linear ColorSpace hygiene and calibrates `meshy-n1` baseColor-only
   * materials vs `meshy-7` 4K PBR materials per `08-meshy-asset-plan.md` §5.4 and `gameConfig.js`.
   */
  _calibrateMaterial(origMat, assetDef) {
    if (!origMat) return origMat;
    let mat = origMat;

    const rolePreset = MATERIAL_ROLE_PRESETS[assetDef.role] || MATERIAL_ROLE_PRESETS.prop;

    // Upgrade any unlit MeshBasicMaterial to MeshStandardMaterial for unified PBR + rim/hit-flash
    if (mat.isMeshBasicMaterial) {
      mat = new THREE.MeshStandardMaterial({
        name: mat.name,
        color: mat.color ? mat.color.clone() : new THREE.Color(0xffffff),
        map: mat.map || null,
        transparent: mat.transparent,
        opacity: mat.opacity,
        alphaTest: mat.alphaTest,
        side: mat.side,
        roughness: rolePreset.n1Roughness ?? 0.66,
        metalness: rolePreset.n1Metalness ?? 0.05,
      });
    }

    // Strict ColorSpace hygiene (QA Gate G2: colorMapsNotSRGB.length === 0)
    if (mat.map && mat.map.colorSpace !== THREE.SRGBColorSpace) {
      mat.map.colorSpace = THREE.SRGBColorSpace;
      mat.map.needsUpdate = true;
    }
    if (mat.emissiveMap && mat.emissiveMap.colorSpace !== THREE.SRGBColorSpace) {
      mat.emissiveMap.colorSpace = THREE.SRGBColorSpace;
      mat.emissiveMap.needsUpdate = true;
    }

    // Data maps MUST remain linear (THREE.NoColorSpace)
    const linearMaps = [
      mat.normalMap,
      mat.roughnessMap,
      mat.metalnessMap,
      mat.aoMap,
      mat.alphaMap,
      mat.bumpMap,
      mat.displacementMap,
    ];
    for (let i = 0; i < linearMaps.length; i++) {
      const tex = linearMaps[i];
      if (tex && tex.colorSpace !== THREE.NoColorSpace) {
        tex.colorSpace = THREE.NoColorSpace;
        tex.needsUpdate = true;
      }
    }

    if (mat.isMeshStandardMaterial || mat.isMeshPhysicalMaterial) {
      const hasPbrMaps = Boolean(mat.roughnessMap || mat.metalnessMap || mat.normalMap);

      if (!hasPbrMaps) {
        // meshy-n1 baseColor-only calibration (08-meshy-asset-plan.md §5.4 + MATERIAL_ROLE_PRESETS)
        const targetRough = rolePreset?.n1Roughness ?? 0.66;
        const targetMetal = rolePreset?.n1Metalness ?? 0.05;

        if (mat.roughness >= 0.92 || mat.roughness <= 0.08) {
          mat.roughness = THREE.MathUtils.clamp(targetRough, 0.36, 0.74);
        } else {
          mat.roughness = THREE.MathUtils.clamp(mat.roughness, 0.54, 0.74);
        }

        // Prevent glTF default metallicFactor=1.0 making stylized cloth/wood render pitch black
        if (mat.metalness > 0.4) {
          mat.metalness = THREE.MathUtils.clamp(targetMetal, 0.03, 0.18);
        } else {
          mat.metalness = THREE.MathUtils.clamp(mat.metalness, 0.03, Math.max(0.08, targetMetal));
        }

        mat.envMapIntensity = rolePreset?.envMapIntensity ?? 0.78;
      } else {
        // meshy-7 4K PBR calibration: preserve authored maps, refine normalScale & envMapIntensity
        if (mat.normalMap && mat.normalScale) {
          mat.normalScale.set(0.85, 0.85);
        }
        // Keep authored roughness/metalness factors intact when driven by textures,
        // guarding only against degenerate 0 roughness that causes specular aliasing.
        if (mat.roughness < 0.05) {
          mat.roughness = 0.25;
        }
        mat.envMapIntensity = Math.max(rolePreset?.envMapIntensity ?? 1.0, 0.95);
      }

      mat.userData = {
        ...mat.userData,
        assetKey: assetDef.key,
        assetRole: assetDef.role || 'prop',
        pbrProfile: hasPbrMaps ? 'meshy-7-pbr' : 'meshy-n1',
        windSway: Boolean(assetDef.windSway),
      };
      mat.needsUpdate = true;
    }

    return mat;
  }

  /**
   * Repairs any zero-length or NaN vertex normals exported by 3D generators (e.g. foliage/vines)
   * which otherwise cause NaN -> jet-black triangles in Three.js PBR shaders.
   * Preserves all valid authored vertex normals untouched.
   */
  _repairGeometryNormals(geometry) {
    const posAttr = geometry.attributes.position;
    if (!posAttr) return;

    const normAttr = geometry.attributes.normal;
    if (!normAttr) {
      geometry.computeVertexNormals();
      return;
    }

    const count = normAttr.count;
    const badIndices = [];
    for (let i = 0; i < count; i++) {
      const nx = normAttr.getX(i);
      const ny = normAttr.getY(i);
      const nz = normAttr.getZ(i);
      const lenSq = nx * nx + ny * ny + nz * nz;
      if (!Number.isFinite(lenSq) || lenSq < 1e-4) {
        badIndices.push(i);
      }
    }

    if (badIndices.length === 0) return;

    const accum = new Float32Array(count * 3);
    const index = geometry.index;
    const triCount = index ? Math.floor(index.count / 3) : Math.floor(posAttr.count / 3);

    for (let t = 0; t < triCount; t++) {
      const i0 = index ? index.getX(t * 3) : t * 3;
      const i1 = index ? index.getX(t * 3 + 1) : t * 3 + 1;
      const i2 = index ? index.getX(t * 3 + 2) : t * 3 + 2;

      const ax = posAttr.getX(i0),
        ay = posAttr.getY(i0),
        az = posAttr.getZ(i0);
      const bx = posAttr.getX(i1),
        by = posAttr.getY(i1),
        bz = posAttr.getZ(i1);
      const cx = posAttr.getX(i2),
        cy = posAttr.getY(i2),
        cz = posAttr.getZ(i2);

      const e1x = bx - ax,
        e1y = by - ay,
        e1z = bz - az;
      const e2x = cx - ax,
        e2y = cy - ay,
        e2z = cz - az;

      const fx = e1y * e2z - e1z * e2y;
      const fy = e1z * e2x - e1x * e2z;
      const fz = e1x * e2y - e1y * e2x;

      accum[i0 * 3] += fx;
      accum[i0 * 3 + 1] += fy;
      accum[i0 * 3 + 2] += fz;
      accum[i1 * 3] += fx;
      accum[i1 * 3 + 1] += fy;
      accum[i1 * 3 + 2] += fz;
      accum[i2 * 3] += fx;
      accum[i2 * 3 + 1] += fy;
      accum[i2 * 3 + 2] += fz;
    }

    for (let k = 0; k < badIndices.length; k++) {
      const i = badIndices[k];
      const fx = accum[i * 3];
      const fy = accum[i * 3 + 1];
      const fz = accum[i * 3 + 2];
      const len = Math.hypot(fx, fy, fz);
      if (len > 1e-6) {
        normAttr.setXYZ(i, fx / len, fy / len, fz / len);
      } else {
        normAttr.setXYZ(i, 0, 1, 0);
      }
    }

    normAttr.needsUpdate = true;
  }

  /**
   * Clean stylized procedural fallback meshes synthesized ONLY if a GLB file fails to load.
   * Matches exact targetHeight, palette, and socket naming (`mixamorigRightHand`, `mixamorigHead`,
   * `mixamorigSpine2`) so every gameplay/VFX subsystem runs cleanly without crashing.
   */
  _createProceduralFallbackEntry(assetDef) {
    const group = new THREE.Group();
    group.name = `fallback_${assetDef.key}`;

    const mkMat = (hex, roughness = 0.62, metalness = 0.08, emissiveHex = 0x000000, emissiveIntensity = 0) =>
      new THREE.MeshStandardMaterial({
        color: hex,
        roughness,
        metalness,
        emissive: emissiveHex,
        emissiveIntensity,
      });

    const addPart = (geo, mat, x = 0, y = 0, z = 0, name = '') => {
      const mesh = new THREE.Mesh(geo, mat);
      mesh.position.set(x, y, z);
      if (name) mesh.name = name;
      group.add(mesh);
      return mesh;
    };

    const addSocket = (name, x, y, z) => {
      const sock = new THREE.Object3D();
      sock.name = name;
      sock.position.set(x, y, z);
      group.add(sock);
      return sock;
    };

    switch (assetDef.key) {
      case 'hero_battlemage': {
        addPart(new THREE.CylinderGeometry(0.18, 0.28, 0.72, 12), mkMat(PALETTES.light.heroRobe, 0.56, 0.06), 0, 0.52, 0);
        addPart(new THREE.SphereGeometry(0.2, 12, 10), mkMat(0xffdfc4, 0.65, 0.02), 0, 1.02, 0);
        addPart(new THREE.CylinderGeometry(0.34, 0.34, 0.05, 14), mkMat(PALETTES.light.heroRobe, 0.52, 0.08), 0, 1.16, 0);
        addPart(new THREE.ConeGeometry(0.24, 0.48, 12), mkMat(PALETTES.light.heroRobe, 0.52, 0.08), 0, 1.42, 0);
        addPart(new THREE.TorusGeometry(0.21, 0.035, 8, 16), mkMat(PALETTES.light.sparkleGold, 0.38, 0.5), 0, 1.19, 0).rotation.x = Math.PI * 0.5;
        addPart(new THREE.CapsuleGeometry(0.08, 0.22, 4, 8), mkMat(0x5c3a21, 0.7, 0.05), -0.11, 0.16, 0);
        addPart(new THREE.CapsuleGeometry(0.08, 0.22, 4, 8), mkMat(0x5c3a21, 0.7, 0.05), 0.11, 0.16, 0);
        addSocket('mixamorigHips', 0, 0.58, 0);
        addSocket('mixamorigSpine2', 0, 0.82, 0);
        addSocket('mixamorigHead', 0, 1.06, 0);
        addSocket('mixamorigRightHand', -0.34, 0.72, 0.12);
        break;
      }

      case 'shadow_goblin': {
        addPart(new THREE.CapsuleGeometry(0.2, 0.38, 6, 10), mkMat(0x4c2d73, 0.52, 0.08), 0, 0.52, 0);
        addPart(new THREE.SphereGeometry(0.21, 12, 10), mkMat(0x5a368a, 0.5, 0.08), 0, 0.94, 0);
        const earL = addPart(new THREE.ConeGeometry(0.08, 0.28, 6), mkMat(0x5a368a, 0.5, 0.08), 0.24, 0.98, 0);
        earL.rotation.z = -1.1;
        const earR = addPart(new THREE.ConeGeometry(0.08, 0.28, 6), mkMat(0x5a368a, 0.5, 0.08), -0.24, 0.98, 0);
        earR.rotation.z = 1.1;
        addPart(new THREE.SphereGeometry(0.045, 8, 8), mkMat(0xffd84d, 0.2, 0.1, 0xffd84d, 0.8), 0.08, 0.97, 0.18);
        addPart(new THREE.SphereGeometry(0.045, 8, 8), mkMat(0xffd84d, 0.2, 0.1, 0xffd84d, 0.8), -0.08, 0.97, 0.18);
        addPart(new THREE.TorusGeometry(0.21, 0.05, 6, 12), mkMat(PALETTES.mirror.rimMagenta, 0.6, 0.05), 0, 0.74, 0).rotation.x = Math.PI * 0.5;
        addSocket('mixamorigHips', 0, 0.45, 0);
        addSocket('mixamorigHead', 0, 0.98, 0);
        addSocket('mixamorigRightHand', -0.28, 0.56, 0.1);
        break;
      }

      case 'shadow_drake_hound': {
        const body = addPart(new THREE.CapsuleGeometry(0.26, 0.65, 6, 12), mkMat(0x281a44, 0.46, 0.14), 0, 0.62, 0);
        body.rotation.x = Math.PI * 0.5;
        addPart(new THREE.BoxGeometry(0.32, 0.26, 0.36), mkMat(0x311e54, 0.46, 0.14), 0, 0.78, 0.5);
        addPart(new THREE.ConeGeometry(0.08, 0.26, 6), mkMat(PALETTES.mirror.rimCyan, 0.25, 0.2, PALETTES.mirror.rimCyan, 0.6), 0, 0.96, 0.1);
        addPart(new THREE.ConeGeometry(0.07, 0.22, 6), mkMat(PALETTES.mirror.rimMagenta, 0.25, 0.2, PALETTES.mirror.rimMagenta, 0.6), 0, 0.92, -0.18);
        const legMat = mkMat(0x1f1438, 0.5, 0.1);
        addPart(new THREE.CylinderGeometry(0.07, 0.06, 0.5, 8), legMat, -0.18, 0.25, 0.28);
        addPart(new THREE.CylinderGeometry(0.07, 0.06, 0.5, 8), legMat, 0.18, 0.25, 0.28);
        addPart(new THREE.CylinderGeometry(0.07, 0.06, 0.5, 8), legMat, -0.18, 0.25, -0.28);
        addPart(new THREE.CylinderGeometry(0.07, 0.06, 0.5, 8), legMat, 0.18, 0.25, -0.28);
        addSocket('Hips', 0, 0.62, 0);
        addSocket('Head', 0, 0.85, 0.55);
        break;
      }

      case 'mirror_boss_knight': {
        const armorMat = mkMat(0x363759, 0.34, 0.65);
        const goldMat = mkMat(0xd4a44a, 0.32, 0.72);
        const coreMat = mkMat(PALETTES.mirror.rimMagenta, 0.2, 0.2, PALETTES.mirror.rimMagenta, 0.95);
        addPart(new THREE.CylinderGeometry(0.42, 0.34, 1.05, 10), armorMat, 0, 1.38, 0);
        addPart(new THREE.OctahedronGeometry(0.18, 0), coreMat, 0, 1.48, 0.35);
        addPart(new THREE.SphereGeometry(0.32, 12, 10), armorMat, 0, 2.15, 0);
        addPart(new THREE.ConeGeometry(0.1, 0.42, 8), goldMat, -0.26, 2.45, 0).rotation.z = 0.35;
        addPart(new THREE.ConeGeometry(0.1, 0.42, 8), goldMat, 0.26, 2.45, 0).rotation.z = -0.35;
        addPart(new THREE.SphereGeometry(0.26, 10, 8), goldMat, -0.58, 1.82, 0);
        addPart(new THREE.SphereGeometry(0.26, 10, 8), goldMat, 0.58, 1.82, 0);
        addPart(new THREE.CylinderGeometry(0.16, 0.14, 0.85, 8), armorMat, -0.22, 0.45, 0);
        addPart(new THREE.CylinderGeometry(0.16, 0.14, 0.85, 8), armorMat, 0.22, 0.45, 0);
        addSocket('mixamorigHips', 0, 1.0, 0);
        addSocket('mixamorigSpine2', 0, 1.5, 0);
        addSocket('mixamorigHead', 0, 2.22, 0);
        addSocket('mixamorigRightHand', -0.74, 1.28, 0.18);
        break;
      }

      case 'sanctuary_sage': {
        addPart(new THREE.CylinderGeometry(0.24, 0.34, 0.65, 12), mkMat(0x2a8c74, 0.64, 0.04), 0, 0.48, 0);
        addPart(new THREE.SphereGeometry(0.24, 12, 10), mkMat(0xffdfc4, 0.66, 0.02), 0, 0.96, 0);
        addPart(new THREE.ConeGeometry(0.22, 0.32, 10), mkMat(0xf8f4ec, 0.72, 0.02), 0, 0.76, 0.14).rotation.x = Math.PI;
        addPart(new THREE.CylinderGeometry(0.12, 0.1, 0.24, 8), mkMat(0x6b4423, 0.7, 0.04), -0.14, 0.12, 0);
        addPart(new THREE.CylinderGeometry(0.12, 0.1, 0.24, 8), mkMat(0x6b4423, 0.7, 0.04), 0.14, 0.12, 0);
        addSocket('mixamorigHips', 0, 0.45, 0);
        addSocket('mixamorigHead', 0, 1.02, 0);
        addSocket('mixamorigRightHand', -0.34, 0.62, 0.1);
        break;
      }

      case 'mirror_rift_arch': {
        const stoneMat = mkMat(0x6a6e8c, 0.64, 0.14);
        const goldMat = mkMat(0xdca84a, 0.36, 0.65);
        const crystalMat = mkMat(PALETTES.mirror.riftCyan, 0.2, 0.15, PALETTES.mirror.riftCyan, 0.75);
        // Hollow portal archway: left/right pillars + upper arch ring
        addPart(new THREE.BoxGeometry(0.75, 3.1, 0.85), stoneMat, -1.65, 1.55, 0);
        addPart(new THREE.BoxGeometry(0.75, 3.1, 0.85), stoneMat, 1.65, 1.55, 0);
        const arch = addPart(new THREE.TorusGeometry(1.65, 0.42, 10, 20, Math.PI), stoneMat, 0, 2.95, 0);
        arch.rotation.z = 0;
        addPart(new THREE.OctahedronGeometry(0.45, 0), crystalMat, 0, 4.55, 0);
        addPart(new THREE.BoxGeometry(0.9, 0.32, 1.05), goldMat, -1.65, 0.16, 0);
        addPart(new THREE.BoxGeometry(0.9, 0.32, 1.05), goldMat, 1.65, 0.16, 0);
        break;
      }

      case 'arcane_runed_chest': {
        const woodMat = mkMat(PALETTES.light.groundWood, 0.56, 0.08);
        const goldMat = mkMat(0xdca84a, 0.32, 0.72);
        const gemMat = mkMat(PALETTES.light.fountainCyan, 0.2, 0.1, PALETTES.light.fountainCyan, 0.7);
        addPart(new THREE.BoxGeometry(1.35, 0.68, 0.9), woodMat, 0, 0.34, 0, 'chest_base');
        const lid = addPart(new THREE.CylinderGeometry(0.45, 0.45, 1.35, 12, 1, false, 0, Math.PI), woodMat, 0, 0.68, 0, 'chest_lid');
        lid.rotation.z = Math.PI * 0.5;
        addPart(new THREE.BoxGeometry(1.4, 0.12, 0.94), goldMat, 0, 0.68, 0);
        addPart(new THREE.IcosahedronGeometry(0.16, 0), gemMat, 0, 0.66, 0.48, 'd20_clasp');
        break;
      }

      case 'dragon_egg_relic': {
        const egg = addPart(
          new THREE.SphereGeometry(0.32, 18, 16),
          mkMat(0x45d6c8, 0.28, 0.24, 0x268f8a, 0.25),
          0,
          0.39,
          0
        );
        egg.scale.set(0.84, 1.22, 0.84);
        addPart(new THREE.TorusGeometry(0.27, 0.03, 8, 18), mkMat(0xe6b84a, 0.28, 0.78), 0, 0.36, 0).rotation.x = Math.PI * 0.5;
        break;
      }

      case 'sanctuary_fountain': {
        const stoneMat = mkMat(0xdfd5c4, 0.62, 0.08);
        const tileMat = mkMat(PALETTES.light.fountainCyan, 0.36, 0.12);
        const goldMat = mkMat(0xdca84a, 0.32, 0.72);
        addPart(new THREE.TorusGeometry(1.55, 0.34, 10, 8), stoneMat, 0, 0.42, 0).rotation.x = Math.PI * 0.5;
        addPart(new THREE.CylinderGeometry(1.45, 1.6, 0.24, 8), tileMat, 0, 0.12, 0);
        addPart(new THREE.CylinderGeometry(0.38, 0.52, 1.65, 8), stoneMat, 0, 1.05, 0);
        addPart(new THREE.ConeGeometry(0.35, 0.78, 8), goldMat, 0, 2.25, 0);
        break;
      }

      case 'hero_arcane_staff': {
        addPart(new THREE.CylinderGeometry(0.042, 0.036, 1.24, 8), mkMat(0x6e3f24, 0.56, 0.1), 0, 0.62, 0);
        addPart(new THREE.TorusGeometry(0.14, 0.03, 8, 16, Math.PI * 1.35), mkMat(0xe6b84a, 0.3, 0.78), 0, 1.36, 0);
        addPart(new THREE.OctahedronGeometry(0.11, 0), mkMat(PALETTES.mirror.riftCyan, 0.18, 0.2, PALETTES.mirror.riftCyan, 0.9), 0, 1.38, 0);
        break;
      }

      case 'boss_shadow_greatsword': {
        addPart(new THREE.CylinderGeometry(0.04, 0.04, 0.42, 8), mkMat(0x2a1b2e, 0.6, 0.2), 0, 0.21, 0);
        addPart(new THREE.BoxGeometry(0.56, 0.1, 0.12), mkMat(0xd4a44a, 0.32, 0.75), 0, 0.44, 0);
        addPart(new THREE.BoxGeometry(0.24, 1.58, 0.07), mkMat(0x261a38, 0.32, 0.68, PALETTES.mirror.rimMagenta, 0.35), 0, 1.26, 0);
        break;
      }

      case 'sunlit_storybook_tree': {
        addPart(new THREE.CylinderGeometry(0.34, 0.56, 2.3, 10), mkMat(0x8c5939, 0.74, 0.03), 0, 1.15, 0);
        const leaf1 = mkMat(PALETTES.light.foliageMint, 0.66, 0.03);
        const leaf2 = mkMat(0x76cc8a, 0.64, 0.03);
        addPart(new THREE.DodecahedronGeometry(1.55, 1), leaf1, 0, 3.4, 0);
        addPart(new THREE.DodecahedronGeometry(1.15, 1), leaf2, 0.9, 3.05, 0.5);
        addPart(new THREE.DodecahedronGeometry(1.1, 1), leaf2, -0.85, 3.15, -0.45);
        break;
      }

      case 'tavern_stall_prop': {
        addPart(new THREE.BoxGeometry(2.1, 0.95, 1.15), mkMat(PALETTES.light.groundWood, 0.68, 0.04), 0, 0.48, 0);
        addPart(new THREE.CylinderGeometry(0.08, 0.08, 2.0, 8), mkMat(0x7d4c2c, 0.7, 0.04), -0.95, 1.2, -0.45);
        addPart(new THREE.CylinderGeometry(0.08, 0.08, 2.0, 8), mkMat(0x7d4c2c, 0.7, 0.04), 0.95, 1.2, -0.45);
        addPart(new THREE.BoxGeometry(2.35, 0.26, 1.45), mkMat(PALETTES.light.berryPop, 0.62, 0.04), 0, 2.22, 0);
        break;
      }

      case 'shadowfell_rune_pillar': {
        addPart(new THREE.CylinderGeometry(0.45, 0.68, 3.7, 6), mkMat(PALETTES.mirror.groundSlateIndigo, 0.58, 0.16), 0, 1.85, 0);
        addPart(new THREE.OctahedronGeometry(0.42, 0), mkMat(PALETTES.mirror.rimCyan, 0.22, 0.2, PALETTES.mirror.rimCyan, 0.8), 0, 4.05, 0);
        break;
      }

      case 'arcane_brazier': {
        addPart(new THREE.CylinderGeometry(0.32, 0.46, 0.92, 8), mkMat(0x5f5a6e, 0.66, 0.14), 0, 0.46, 0);
        addPart(new THREE.CylinderGeometry(0.55, 0.3, 0.48, 10), mkMat(0xb07c3e, 0.38, 0.68), 0, 1.15, 0);
        break;
      }

      case 'destructible_loot_crate':
      default: {
        addPart(new THREE.CylinderGeometry(0.36, 0.34, 0.96, 10), mkMat(PALETTES.light.groundWood, 0.68, 0.06), -0.26, 0.48, 0);
        addPart(new THREE.BoxGeometry(0.68, 0.68, 0.68), mkMat(0xb67b42, 0.68, 0.06), 0.32, 0.34, 0.14);
        break;
      }
    }

    return this._normalizeModel({ scene: group, animations: [] }, assetDef, true);
  }

  has(key) {
    return this.cache.has(key);
  }

  get(key) {
    return this.cache.get(key) || null;
  }

  /**
   * Returns a shallow copy of the loaded AnimationClip array for `key`.
   * @param {string} key
   * @returns {THREE.AnimationClip[]}
   */
  getClips(key) {
    const entry = this.cache.get(key);
    return entry ? entry.animations.slice() : [];
  }

  /**
   * Returns a Map<clipName, THREE.AnimationClip> for `key`.
   * @param {string} key
   * @returns {Map<string, THREE.AnimationClip>}
   */
  getClipMap(key) {
    const entry = this.cache.get(key);
    return entry ? new Map(entry.clipsByName) : new Map();
  }

  /**
   * Clones a loaded asset and returns the cloned THREE.Group directly.
   * Automatically uses `SkeletonUtils.clone` + `frustumCulled = false` for SkinnedMeshes,
   * and shallow-clones materials (keeping shared GPU geometries & textures) so per-instance
   * uniforms (`uHitFlash`, `uDissolve`, `uHighlight`, occlusion fade) never bleed across clones.
   *
   * @param {string} key
   * @param {object} [options]
   * @param {boolean} [options.cloneMaterials=true]
   * @returns {THREE.Group}
   */
  cloneAsset(key, options = {}) {
    const entry = this.cache.get(key);
    if (!entry) {
      throw new Error(`[AssetLoader] Asset "${key}" is not loaded.`);
    }

    const cloneMaterials = options.cloneMaterials !== false;
    const object = entry.hasSkinnedMesh
      ? SkeletonUtils.clone(entry.root)
      : entry.root.clone(true);

    object.traverse((node) => {
      if (node.isSkinnedMesh) {
        node.frustumCulled = false;
      }
      if (node.isMesh && node.material) {
        if (cloneMaterials) {
          node.material = Array.isArray(node.material)
            ? node.material.map((m) => (m ? m.clone() : m))
            : node.material.clone();
        }
        if (this._materialEnhancer) {
          const mats = Array.isArray(node.material) ? node.material : [node.material];
          for (let i = 0; i < mats.length; i++) {
            if (mats[i]) this._materialEnhancer(mats[i], entry.def, node);
          }
        }
      }
    });

    object.userData = {
      ...entry.root.userData,
      size: entry.size.clone(),
      animations: entry.animations,
      clips: entry.clipsByName,
    };

    return object;
  }

  /**
   * Baseline-compatible structured clone wrapper returning `{ object, root, animations, clips, ... }`.
   * @param {string} key
   * @param {object} [options]
   */
  clone(key, options = {}) {
    const entry = this.cache.get(key);
    if (!entry) {
      throw new Error(`[AssetLoader] Asset "${key}" is not loaded.`);
    }
    const object = this.cloneAsset(key, options);
    return {
      object,
      root: object,
      animations: entry.animations,
      clips: entry.clipsByName,
      hasSkinnedMesh: entry.hasSkinnedMesh,
      boneCount: entry.boneCount,
      targetHeight: entry.targetHeight,
      size: entry.size.clone(),
      isFallback: entry.isFallback,
    };
  }

  /**
   * Instance delegate to `findRigSocketBone`.
   */
  findRigSocketBone(characterRoot, pattern) {
    return findRigSocketBone(characterRoot, pattern);
  }

  /**
   * Instance delegate to `attachWeaponToHand`.
   */
  attachWeaponToHand(characterRoot, weaponScene, opts = {}) {
    return attachWeaponToHand(characterRoot, weaponScene, opts);
  }

  /**
   * Returns summary telemetry of loaded real vs fallback assets for RuntimeBridge & QA.
   */
  getStats() {
    const fallbackKeys = [];
    const realKeys = [];
    let totalClips = 0;
    for (const [key, entry] of this.cache) {
      if (entry.isFallback) fallbackKeys.push(key);
      else realKeys.push(key);
      totalClips += entry.animations.length;
    }
    return {
      total: this.cache.size,
      loadedReal: realKeys.length,
      loadedFallback: fallbackKeys.length,
      realKeys,
      fallbackKeys,
      totalClips,
    };
  }

  /**
   * Cleanly disposes all cached geometries, materials, textures, and skeletons.
   */
  dispose() {
    const disposedTextures = new Set();
    const disposedGeos = new Set();
    const disposedMats = new Set();

    for (const entry of this.cache.values()) {
      entry.root.traverse((node) => {
        if (node.isSkinnedMesh && node.skeleton) {
          node.skeleton.dispose?.();
        }
        if (node.isMesh) {
          if (node.geometry && !disposedGeos.has(node.geometry)) {
            disposedGeos.add(node.geometry);
            node.geometry.dispose?.();
          }
          const mats = Array.isArray(node.material) ? node.material : [node.material];
          for (let i = 0; i < mats.length; i++) {
            const mat = mats[i];
            if (!mat || disposedMats.has(mat)) continue;
            disposedMats.add(mat);
            for (const value of Object.values(mat)) {
              if (value && value.isTexture && !disposedTextures.has(value)) {
                disposedTextures.add(value);
                value.dispose?.();
              }
            }
            mat.dispose?.();
          }
        }
      });
    }

    this.cache.clear();
  }
}
