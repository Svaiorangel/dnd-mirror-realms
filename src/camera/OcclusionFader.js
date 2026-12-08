/**
 * Zero-GC Foreground Occlusion Fader (`src/camera/OcclusionFader.js`)
 *
 * Keeps the hero 100% legible behind tall foreground trees, pillars, and
 * doorway-safe arches without per-frame high-poly triangle raycasting overhead.
 *
 * Features:
 * - Analytical cylinder & AABB lintel vs sightline-segment tests at 10 Hz
 *   (plus optional zero-GC raycast mode per entry)
 * - Doorway-safe multi-volume arch registration (left pillar + right pillar +
 *   upper lintel, leaving the central doorway clear)
 * - Hero-trim guard (`0.75 m`) so props behind the hero never fade
 * - Anti-flicker `0.12 s` hold hysteresis + asymmetric fade-out/fade-in damping
 * - Dual shading path:
 *     1) Primary: 4x4 Bayer screen-door dither via `uOccludeFade` uniform
 *        (mesh stays opaque & depth-writing — zero alpha sorting glitches)
 *     2) Fallback: isolated per-instance cloned material opacity fade, restoring
 *        original opaque flags cleanly when fade returns to 1.0
 */

import * as THREE from 'three';
import { CAMERA_CONFIG } from '../data/gameConfig.js';

const DEFAULT_CFG = CAMERA_CONFIG.occlusion;

/**
 * Checks whether an Object3D and all of its ancestors are visible (zero allocations).
 * @param {THREE.Object3D | null} obj
 * @returns {boolean}
 */
function isHierarchyVisible(obj) {
  let cur = obj;
  while (cur) {
    if (!cur.visible) return false;
    cur = cur.parent;
  }
  return true;
}

/**
 * Locate an existing per-material `uOccludeFade` shader uniform attached by MaterialEnhancer.
 * @param {THREE.Material} mat
 * @returns {{ value: number } | null}
 */
function findOccludeUniform(mat) {
  if (!mat) return null;
  const ud = mat.userData;
  if (ud) {
    if (ud.occludeUniform && typeof ud.occludeUniform.value === 'number') {
      return ud.occludeUniform;
    }
    if (ud.uniforms && ud.uniforms.uOccludeFade && typeof ud.uniforms.uOccludeFade.value === 'number') {
      return ud.uniforms.uOccludeFade;
    }
    if (ud.shaderUniforms && ud.shaderUniforms.uOccludeFade && typeof ud.shaderUniforms.uOccludeFade.value === 'number') {
      return ud.shaderUniforms.uOccludeFade;
    }
  }
  if (mat.uniforms && mat.uniforms.uOccludeFade && typeof mat.uniforms.uOccludeFade.value === 'number') {
    return mat.uniforms.uOccludeFade;
  }
  return null;
}

/**
 * Segment-vs-padded-AABB slab test for `t in [tMin, tMax]` (zero allocations).
 * Segment P(t) = A + t * D.
 */
function segmentIntersectsBox(ax, ay, az, dx, dy, dz, tMin, tMax, vol, padXZ, padY) {
  let t0 = tMin;
  let t1 = tMax;

  // X slab
  const minX = vol.minX - padXZ;
  const maxX = vol.maxX + padXZ;
  if (Math.abs(dx) < 1e-6) {
    if (ax < minX || ax > maxX) return false;
  } else {
    const inv = 1.0 / dx;
    let ta = (minX - ax) * inv;
    let tb = (maxX - ax) * inv;
    if (ta > tb) {
      const tmp = ta;
      ta = tb;
      tb = tmp;
    }
    if (ta > t0) t0 = ta;
    if (tb < t1) t1 = tb;
    if (t0 > t1) return false;
  }

  // Y slab
  const minY = vol.minY - padY;
  const maxY = vol.maxY + padY;
  if (Math.abs(dy) < 1e-6) {
    if (ay < minY || ay > maxY) return false;
  } else {
    const inv = 1.0 / dy;
    let ta = (minY - ay) * inv;
    let tb = (maxY - ay) * inv;
    if (ta > tb) {
      const tmp = ta;
      ta = tb;
      tb = tmp;
    }
    if (ta > t0) t0 = ta;
    if (tb < t1) t1 = tb;
    if (t0 > t1) return false;
  }

  // Z slab
  const minZ = vol.minZ - padXZ;
  const maxZ = vol.maxZ + padXZ;
  if (Math.abs(dz) < 1e-6) {
    if (az < minZ || az > maxZ) return false;
  } else {
    const inv = 1.0 / dz;
    let ta = (minZ - az) * inv;
    let tb = (maxZ - az) * inv;
    if (ta > tb) {
      const tmp = ta;
      ta = tb;
      tb = tmp;
    }
    if (ta > t0) t0 = ta;
    if (tb < t1) t1 = tb;
    if (t0 > t1) return false;
  }

  return t1 >= t0;
}

export class OcclusionFader {
  /**
   * @param {object} [options]
   * @param {object} [options.config] Optional CAMERA_CONFIG.occlusion override
   * @param {string | null} [options.activeWorld=null] Optional active world filter
   */
  constructor({ config = null, activeWorld = null } = {}) {
    const cfg = config || DEFAULT_CFG;

    this.checkHz = cfg.checkHz ?? DEFAULT_CFG.checkHz ?? 10;
    this._checkInterval = this.checkHz > 0 ? 1.0 / this.checkHz : 0;
    this._checkAccum = this._checkInterval; // Check immediately on first update

    this.minFade = cfg.minFade ?? DEFAULT_CFG.minFade ?? 0.24;
    this.fadeOutRate = cfg.fadeOutRate ?? DEFAULT_CFG.fadeOutRate ?? 11.0;
    this.fadeInRate = cfg.fadeInRate ?? DEFAULT_CFG.fadeInRate ?? 6.0;
    this.holdSec = cfg.holdSec ?? DEFAULT_CFG.holdSec ?? 0.12;
    this.heroPadding = cfg.heroPadding ?? DEFAULT_CFG.heroPadding ?? 0.55;
    this.heroTrimDist = cfg.heroTrimDist ?? DEFAULT_CFG.heroTrimDist ?? 0.75;
    this.heroFocusY = 1.05;

    this._activeWorld = activeWorld;

    /** @type {Array<object>} */
    this.entries = [];

    // Pre-allocated scratch helpers (zero hot-loop GC)
    this._box = new THREE.Box3();
    this._center = new THREE.Vector3();
    this._size = new THREE.Vector3();
    this._raycaster = new THREE.Raycaster();
    this._rayOrigin = new THREE.Vector3();
    this._rayDir = new THREE.Vector3();
    this._rayHits = [];

    this._telemetry = {
      registeredCount: 0,
      fadedCount: 0,
      checkHz: this.checkHz,
    };
  }

  /**
   * Register a foreground environment prop (tree, pillar, obelisk, or custom multi-volume prop).
   *
   * @param {THREE.Object3D} object3D
   * @param {object} [options]
   * @param {string | null} [options.worldId=null]
   * @param {number} [options.x]
   * @param {number} [options.z]
   * @param {number} [options.minY]
   * @param {number} [options.maxY]
   * @param {number} [options.radius]
   * @param {Array<object>} [options.volumes] Optional explicit cylinder/box occlusion volumes
   * @param {boolean} [options.useRaycast=false] Optional zero-GC mesh raycast fallback
   * @param {boolean} [options.cloneMaterials=true] Isolate shared materials when no uOccludeFade uniform exists
   * @returns {object | null}
   */
  register(object3D, options = {}) {
    if (!object3D) return null;

    object3D.updateWorldMatrix(true, true);
    this._box.setFromObject(object3D);

    const hasBounds = !this._box.isEmpty();
    if (hasBounds) {
      this._box.getCenter(this._center);
      this._box.getSize(this._size);
    } else {
      this._center.copy(object3D.position);
      this._size.set(1.2, 3.0, 1.2);
      this._box.min.set(this._center.x - 0.6, this._center.y, this._center.z - 0.6);
      this._box.max.set(this._center.x + 0.6, this._center.y + 3.0, this._center.z + 0.6);
    }

    const targets = [];
    const rayMeshes = [];
    const cloneMaterials = options.cloneMaterials !== false;

    object3D.traverse((node) => {
      if (!node.isMesh || !node.material) return;
      rayMeshes.push(node);

      const isArray = Array.isArray(node.material);
      const mats = isArray ? node.material : [node.material];
      const nextMats = new Array(mats.length);

      for (let i = 0; i < mats.length; i++) {
        const srcMat = mats[i];
        let uniform = findOccludeUniform(srcMat);
        let activeMat = srcMat;
        let cloned = false;

        if (!uniform && cloneMaterials && typeof srcMat.clone === 'function') {
          activeMat = srcMat.clone();
          if (srcMat.userData) {
            activeMat.userData = { ...srcMat.userData };
          }
          cloned = true;
          uniform = findOccludeUniform(activeMat);
        }

        nextMats[i] = activeMat;
        targets.push({
          mesh: node,
          mat: activeMat,
          cloned,
          uniform,
          origTransparent: activeMat.transparent,
          origDepthWrite: activeMat.depthWrite,
          origOpacity: activeMat.opacity,
          origRenderOrder: node.renderOrder,
        });
      }

      if (cloneMaterials) {
        node.material = isArray ? nextMats : nextMats[0];
      }
    });

    // Build proxy volumes (supports single cylinder OR multi-volume doorway-safe structures)
    let volumes;
    if (Array.isArray(options.volumes) && options.volumes.length > 0) {
      volumes = options.volumes.map((v) => ({ ...v }));
    } else {
      const radius = options.radius ?? Math.max(this._size.x, this._size.z) * 0.41;
      volumes = [
        {
          type: 'cylinder',
          x: options.x ?? this._center.x,
          z: options.z ?? this._center.z,
          minY: options.minY ?? this._box.min.y,
          maxY: options.maxY ?? this._box.max.y,
          radius: Math.max(0.2, radius),
        },
      ];
    }

    const entry = {
      id: options.id ?? object3D.name ?? `occluder_${this.entries.length}`,
      object3D,
      worldId: options.worldId ?? null,
      enabled: true,
      useRaycast: Boolean(options.useRaycast),
      volumes,
      rayMeshes,
      targets,
      isOccluding: false,
      fadeAlpha: 1.0,
      holdTimer: 0,
    };

    this.entries.push(entry);
    this._checkAccum = this._checkInterval; // Ensure immediate evaluation
    return entry;
  }

  /**
   * Register a doorway-safe arch (e.g. Mirror Rift Arch) as left pillar + right pillar +
   * optional upper lintel box, keeping the central walkable opening completely unobstructed.
   *
   * @param {THREE.Object3D} object3D
   * @param {object} [options]
   * @param {Array<{ x: number, z: number, radius: number }>} [options.pillarColliders]
   * @param {number} [options.pillarOffsetX]
   * @param {number} [options.pillarRadius]
   * @param {number} [options.lintelMinY]
   * @param {boolean} [options.includeLintel=true]
   * @returns {object | null}
   */
  registerArch(object3D, options = {}) {
    if (!object3D) return null;

    object3D.updateWorldMatrix(true, true);
    this._box.setFromObject(object3D);

    const hasBounds = !this._box.isEmpty();
    if (hasBounds) {
      this._box.getCenter(this._center);
      this._box.getSize(this._size);
    } else {
      this._center.copy(object3D.position);
      this._size.set(4.8, 4.6, 1.4);
      this._box.min.set(this._center.x - 2.4, 0, this._center.z - 0.7);
      this._box.max.set(this._center.x + 2.4, 4.6, this._center.z + 0.7);
    }

    const minY = options.minY ?? this._box.min.y;
    const maxY = options.maxY ?? this._box.max.y;
    const height = Math.max(1.0, maxY - minY);
    const volumes = [];

    if (Array.isArray(options.pillarColliders) && options.pillarColliders.length >= 2) {
      // Use the first two side pillar colliders (ignoring any rear backstop collider)
      for (let i = 0; i < 2; i++) {
        const p = options.pillarColliders[i];
        volumes.push({
          type: 'cylinder',
          x: p.x,
          z: p.z,
          minY,
          maxY,
          radius: p.radius ?? 0.65,
        });
      }
    } else {
      const halfSpan = options.pillarOffsetX ?? Math.max(1.2, this._size.x * 0.42);
      const pillarRadius = options.pillarRadius ?? Math.max(0.45, Math.min(0.85, this._size.x * 0.14));
      const rotY = object3D.rotation ? object3D.rotation.y : 0;
      const cosR = Math.cos(rotY);
      const sinR = Math.sin(rotY);

      volumes.push(
        {
          type: 'cylinder',
          x: this._center.x - cosR * halfSpan,
          z: this._center.z + sinR * halfSpan,
          minY,
          maxY,
          radius: pillarRadius,
        },
        {
          type: 'cylinder',
          x: this._center.x + cosR * halfSpan,
          z: this._center.z - sinR * halfSpan,
          minY,
          maxY,
          radius: pillarRadius,
        }
      );
    }

    if (options.includeLintel !== false) {
      const lintelMinY = options.lintelMinY ?? minY + height * 0.68;
      volumes.push({
        type: 'box',
        minX: this._box.min.x,
        maxX: this._box.max.x,
        minY: lintelMinY,
        maxY,
        minZ: this._box.min.z,
        maxZ: this._box.max.z,
      });
    }

    return this.register(object3D, { ...options, volumes });
  }

  /**
   * Remove a previously registered prop or entry handle and restore its original material state.
   * @param {THREE.Object3D | object} object3DOrEntry
   * @returns {boolean}
   */
  unregister(object3DOrEntry) {
    for (let i = 0; i < this.entries.length; i++) {
      const entry = this.entries[i];
      if (entry === object3DOrEntry || entry.object3D === object3DOrEntry) {
        this._restoreEntry(entry);
        this._disposeEntryClones(entry);
        this.entries.splice(i, 1);
        return true;
      }
    }
    return false;
  }

  /**
   * Restrict occlusion evaluation to props belonging to the active dimension (or worldId === null).
   * Inactive-world props are restored immediately.
   * @param {string | null} worldId
   */
  setActiveWorld(worldId) {
    if (this._activeWorld === worldId) return;
    this._activeWorld = worldId;
    for (let i = 0; i < this.entries.length; i++) {
      const e = this.entries[i];
      if (e.worldId && worldId && e.worldId !== worldId) {
        e.isOccluding = false;
        e.holdTimer = 0;
        if (e.fadeAlpha < 0.999) {
          e.fadeAlpha = 1.0;
          this._applyFade(e);
        }
      }
    }
    this._checkAccum = this._checkInterval;
  }

  /**
   * Immediately run the occlusion test pass bypassing the 10 Hz timer (e.g. after snapTo / teleport).
   * @param {{ x: number, y: number, z: number }} camPos
   * @param {{ x: number, y: number, z: number }} heroPos
   */
  forceCheck(camPos, heroPos) {
    if (!camPos || !heroPos || this.entries.length === 0) return;
    this._checkAccum = 0;
    this._evaluateOcclusion(camPos, heroPos);
  }

  /**
   * Per-frame update (zero steady-state allocations).
   * Evaluates geometry checks at `checkHz` (10 Hz) while damping alpha smoothly every frame.
   *
   * @param {number} realDt Unscaled real delta time (seconds)
   * @param {{ x: number, y: number, z: number }} camPos
   * @param {{ x: number, y: number, z: number }} heroPos
   */
  update(realDt, camPos, heroPos) {
    const count = this.entries.length;
    if (count === 0 || !camPos || !heroPos) return;

    const dt = realDt > 0 ? Math.min(realDt, 0.1) : 0;

    // 1. 10 Hz occlusion check cadence
    this._checkAccum += dt;
    if (this._checkInterval <= 0 || this._checkAccum >= this._checkInterval) {
      if (this._checkInterval > 0) {
        this._checkAccum %= this._checkInterval;
      }
      this._evaluateOcclusion(camPos, heroPos);
    }

    // 2. Smooth hysteresis + asymmetric exponential fade every frame
    for (let i = 0; i < count; i++) {
      const e = this.entries[i];

      let targetFade = 1.0;
      if (e.isOccluding) {
        e.holdTimer = this.holdSec;
        targetFade = this.minFade;
      } else if (e.holdTimer > 0) {
        e.holdTimer = Math.max(0, e.holdTimer - dt);
        targetFade = this.minFade;
      }

      if (dt <= 0) continue;

      const rate = targetFade < e.fadeAlpha ? this.fadeOutRate : this.fadeInRate;
      const alpha = 1.0 - Math.exp(-rate * dt);
      const nextFade = e.fadeAlpha + (targetFade - e.fadeAlpha) * alpha;
      const snappedFade = nextFade > 0.992 && targetFade >= 0.999 ? 1.0 : nextFade;

      if (Math.abs(snappedFade - e.fadeAlpha) > 1e-4) {
        e.fadeAlpha = snappedFade;
        this._applyFade(e);
      }
    }
  }

  /**
   * Restore all faded props to 100% solid immediately (keeps registrations for replay resets).
   */
  restoreAll() {
    for (let i = 0; i < this.entries.length; i++) {
      this._restoreEntry(this.entries[i]);
    }
    this._checkAccum = this._checkInterval;
  }

  /**
   * Uniform lifecycle reset hook (restores all fades without leaking/re-cloning materials).
   */
  reset() {
    this.restoreAll();
  }

  /**
   * Restore all props, dispose materials cloned by this fader, and clear registry.
   */
  clear() {
    for (let i = 0; i < this.entries.length; i++) {
      const e = this.entries[i];
      this._restoreEntry(e);
      this._disposeEntryClones(e);
    }
    this.entries.length = 0;
    this._checkAccum = this._checkInterval;
  }

  /**
   * Dispose resources cleanly on teardown.
   */
  dispose() {
    this.clear();
  }

  /**
   * Zero-GC telemetry snapshot.
   */
  getTelemetry(out = this._telemetry) {
    let faded = 0;
    for (let i = 0; i < this.entries.length; i++) {
      if (this.entries[i].fadeAlpha < 0.99) faded += 1;
    }
    out.registeredCount = this.entries.length;
    out.fadedCount = faded;
    out.checkHz = this.checkHz;
    return out;
  }

  _evaluateOcclusion(camPos, heroPos) {
    const ax = camPos.x;
    const ay = camPos.y;
    const az = camPos.z;
    const bx = heroPos.x;
    const by = (heroPos.y || 0) + this.heroFocusY;
    const bz = heroPos.z;

    const dx = bx - ax;
    const dy = by - ay;
    const dz = bz - az;
    const xzLenSq = dx * dx + dz * dz;

    if (xzLenSq < 0.01) {
      for (let i = 0; i < this.entries.length; i++) {
        this.entries[i].isOccluding = false;
      }
      return;
    }

    const xzLen = Math.sqrt(xzLenSq);
    const segLen3D = Math.sqrt(xzLenSq + dy * dy);
    const tMax = Math.max(0.05, 1.0 - this.heroTrimDist / xzLen);
    const rayFar = Math.max(0.1, segLen3D - this.heroTrimDist);

    let rayPrepared = false;

    for (let i = 0; i < this.entries.length; i++) {
      const e = this.entries[i];
      if (
        !e.enabled ||
        (e.worldId && this._activeWorld && e.worldId !== this._activeWorld) ||
        !isHierarchyVisible(e.object3D)
      ) {
        e.isOccluding = false;
        continue;
      }

      let occluded = false;

      if (e.useRaycast && e.rayMeshes.length > 0 && segLen3D > 0.1) {
        if (!rayPrepared) {
          this._rayOrigin.set(ax, ay, az);
          this._rayDir.set(dx / segLen3D, dy / segLen3D, dz / segLen3D);
          this._raycaster.set(this._rayOrigin, this._rayDir);
          this._raycaster.near = 0.2;
          this._raycaster.far = rayFar;
          rayPrepared = true;
        }
        this._rayHits.length = 0;
        this._raycaster.intersectObjects(e.rayMeshes, false, this._rayHits);
        occluded = this._rayHits.length > 0;
      } else {
        const vols = e.volumes;
        for (let v = 0; v < vols.length; v++) {
          const vol = vols[v];
          if (vol.type === 'box') {
            if (segmentIntersectsBox(ax, ay, az, dx, dy, dz, 0.03, tMax, vol, this.heroPadding * 0.75, 0.35)) {
              occluded = true;
              break;
            }
          } else {
            // Analytical vertical cylinder vs XZ sightline projection
            const t = ((vol.x - ax) * dx + (vol.z - az) * dz) / xzLenSq;
            if (t > 0.03 && t < tMax) {
              const px = ax + dx * t;
              const py = ay + dy * t;
              const pz = az + dz * t;
              if (py >= vol.minY - 0.45 && py <= vol.maxY + 0.35) {
                const ex = px - vol.x;
                const ez = pz - vol.z;
                const r = vol.radius + this.heroPadding;
                if (ex * ex + ez * ez <= r * r) {
                  occluded = true;
                  break;
                }
              }
            }
          }
        }
      }

      e.isOccluding = occluded;
    }
  }

  _applyFade(entry) {
    const f = entry.fadeAlpha;
    const solid = f >= 0.995;
    const targets = entry.targets;

    for (let j = 0; j < targets.length; j++) {
      const t = targets[j];

      // Check lazily in case MaterialEnhancer attached uOccludeFade during shader compile
      if (!t.uniform) {
        t.uniform = findOccludeUniform(t.mat);
      }

      if (t.uniform) {
        t.uniform.value = solid ? 1.0 : f;
        // Keep opaque state untouched for screen-door Bayer dithering
        if (t.mat.transparent !== t.origTransparent) {
          t.mat.transparent = t.origTransparent;
          t.mat.depthWrite = t.origDepthWrite;
          t.mat.opacity = t.origOpacity;
          t.mesh.renderOrder = t.origRenderOrder;
        }
      } else if (solid) {
        t.mat.opacity = t.origOpacity;
        t.mat.transparent = t.origTransparent;
        t.mat.depthWrite = t.origDepthWrite;
        t.mesh.renderOrder = t.origRenderOrder;
      } else {
        t.mat.transparent = true;
        t.mat.depthWrite = false;
        t.mat.opacity = t.origOpacity * f;
        t.mesh.renderOrder = 2;
      }
    }
  }

  _restoreEntry(entry) {
    entry.isOccluding = false;
    entry.holdTimer = 0;
    entry.fadeAlpha = 1.0;
    this._applyFade(entry);
  }

  _disposeEntryClones(entry) {
    const targets = entry.targets;
    for (let j = 0; j < targets.length; j++) {
      const t = targets[j];
      if (t.cloned && t.mat && typeof t.mat.dispose === 'function') {
        t.mat.dispose();
      }
    }
  }
}

export default OcclusionFader;
