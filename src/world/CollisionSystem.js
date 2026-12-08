/**
 * Bitmask-layered XZ circle + circular/octagonal arena boundary collision solver,
 * swept ray/segment obstacle check (CCD & LOS), and zero-allocation dimension swap.
 *
 * Strictly zero per-frame heap allocations on hot paths.
 */

import { COLLISION_LAYERS, WORLD_IDS, WORLD_LAYOUT } from '../data/gameConfig.js';

const DEFAULT_SOLVE_MASK = COLLISION_LAYERS.WORLD | COLLISION_LAYERS.PROP;
const MAX_RELAXATION_PASSES = 3;
const EPS = 1e-8;

// Precomputed unit outward normals for a regular flat-sided octagon
// Oriented with flat sides perpendicular to N/S/E/W + 4 diagonals (22.5° rotated vertices)
// so cardinal corridors (North Gate & South Camera Lane) stay cleanly symmetric.
const OCTAGON_NORMALS = Object.freeze([
  { x: 1, z: 0 },
  { x: Math.SQRT1_2, z: Math.SQRT1_2 },
  { x: 0, z: 1 },
  { x: -Math.SQRT1_2, z: Math.SQRT1_2 },
  { x: -1, z: 0 },
  { x: -Math.SQRT1_2, z: -Math.SQRT1_2 },
  { x: 0, z: -1 },
  { x: Math.SQRT1_2, z: -Math.SQRT1_2 },
]);

/**
 * Normalize legacy or canonical world IDs to the frozen WORLD_IDS tokens.
 * @param {string} worldId
 * @returns {string}
 */
function normalizeWorldId(worldId) {
  if (worldId === 'mirror' || worldId === 'shadow' || worldId === WORLD_IDS.SHADOW_MIRROR) {
    return WORLD_IDS.SHADOW_MIRROR;
  }
  return WORLD_IDS.LIGHT_SANCTUARY;
}

export class CollisionSystem {
  /**
   * @param {object|number} [options]
   * @param {object} [options.config]
   * @param {string} [options.activeWorld]
   * @param {number} [options.lightRadius]
   * @param {number} [options.mirrorRadius]
   */
  constructor(options = {}) {
    const isNumeric = typeof options === 'number';
    const opts = isNumeric ? { lightRadius: options } : (options || {});
    const layout = opts.config?.WORLD_LAYOUT || WORLD_LAYOUT;

    const lightRadius = opts.lightRadius ?? layout.lightRadius ?? 14.0;
    const mirrorRadius = opts.mirrorRadius ?? layout.mirrorArenaCombatRadius ?? 12.6;

    /** @type {Map<string, Array<{id: string, x: number, z: number, radius: number, layer: number, mask: number, active: boolean, tag: string, userData: any}>>} */
    this._worldColliders = new Map([
      [WORLD_IDS.LIGHT_SANCTUARY, []],
      [WORLD_IDS.SHADOW_MIRROR, []],
    ]);

    /** @type {Map<string, Map<string, object>>} */
    this._worldColliderIndex = new Map([
      [WORLD_IDS.LIGHT_SANCTUARY, new Map()],
      [WORLD_IDS.SHADOW_MIRROR, new Map()],
    ]);

    /** @type {Map<string, {radius: number, shape: 'circle'|'octagon', combatLockRadius: number|null, combatLocked: boolean}>} */
    this._worldArenas = new Map([
      [
        WORLD_IDS.LIGHT_SANCTUARY,
        {
          radius: lightRadius,
          shape: 'circle',
          combatLockRadius: null,
          combatLocked: false,
        },
      ],
      [
        WORLD_IDS.SHADOW_MIRROR,
        {
          radius: mirrorRadius,
          shape: 'octagon',
          combatLockRadius: layout.mirrorArenaCombatRadius ?? 12.6,
          combatLocked: false,
        },
      ],
    ]);

    this._activeWorld = normalizeWorldId(opts.activeWorld || WORLD_IDS.LIGHT_SANCTUARY);
    this._activeColliders = this._worldColliders.get(this._activeWorld);
    this._activeArena = this._worldArenas.get(this._activeWorld);

    // Pre-allocated scratch results (zero GC in fixedUpdate/render loops)
    this._resolveResult = {
      x: 0,
      z: 0,
      collided: false,
      hitBoundary: false,
      normalX: 0,
      normalZ: 0,
      colliderId: null,
    };

    this._sweepResult = {
      hit: false,
      t: 1,
      x: 0,
      z: 0,
      normalX: 0,
      normalZ: 0,
      colliderId: null,
      layer: 0,
      hitBoundary: false,
      userData: null,
    };
  }

  get activeWorld() {
    return this._activeWorld;
  }

  get clearingRadius() {
    return this._getEffectiveArenaRadius(this._activeArena);
  }

  get colliders() {
    return this._activeColliders;
  }

  /**
   * Zero-allocation dimension collider swap.
   * @param {string} worldId
   */
  setActiveWorld(worldId) {
    const normalized = normalizeWorldId(worldId);
    if (!this._worldColliders.has(normalized)) {
      this._worldColliders.set(normalized, []);
      this._worldColliderIndex.set(normalized, new Map());
      this._worldArenas.set(normalized, {
        radius: WORLD_LAYOUT.lightRadius,
        shape: 'circle',
        combatLockRadius: null,
        combatLocked: false,
      });
    }
    this._activeWorld = normalized;
    this._activeColliders = this._worldColliders.get(normalized);
    this._activeArena = this._worldArenas.get(normalized);
  }

  /**
   * Configure circular or octagonal boundary for a world.
   * @param {string} worldId
   * @param {{radius?: number, shape?: 'circle'|'octagon', combatLockRadius?: number|null}} bounds
   */
  setArenaBounds(worldId, bounds = {}) {
    const normalized = normalizeWorldId(worldId);
    const arena = this._worldArenas.get(normalized);
    if (!arena) return;
    if (typeof bounds.radius === 'number' && bounds.radius > 0) {
      arena.radius = bounds.radius;
    }
    if (bounds.shape === 'circle' || bounds.shape === 'octagon') {
      arena.shape = bounds.shape;
    }
    if (bounds.combatLockRadius !== undefined) {
      arena.combatLockRadius = bounds.combatLockRadius;
    }
  }

  /**
   * Legacy alias for updating the active world's radius.
   * @param {number} radius
   */
  setClearingRadius(radius) {
    if (typeof radius === 'number' && radius > 0) {
      this._activeArena.radius = radius;
    }
  }

  /**
   * Lock/unlock tighter combat arena ring (e.g., during Shadowfell Boss phase).
   * @param {boolean} locked
   * @param {number} [customRadius]
   * @param {string} [worldId=WORLD_IDS.SHADOW_MIRROR]
   */
  setCombatArenaLock(locked, customRadius, worldId = WORLD_IDS.SHADOW_MIRROR) {
    const arena = this._worldArenas.get(normalizeWorldId(worldId));
    if (!arena) return;
    arena.combatLocked = Boolean(locked);
    if (typeof customRadius === 'number' && customRadius > 0) {
      arena.combatLockRadius = customRadius;
    }
  }

  /**
   * Register or update a circular obstacle in the specified (or active) dimension.
   * @param {string} id
   * @param {number} x
   * @param {number} z
   * @param {number} radius
   * @param {object} [opts]
   * @param {string} [opts.worldId]
   * @param {number} [opts.layer]
   * @param {number} [opts.mask]
   * @param {boolean} [opts.active]
   * @param {string} [opts.tag]
   * @param {any} [opts.userData]
   */
  addCircle(id, x, z, radius, opts = {}) {
    if (!radius || radius <= 0) return null;
    const worldKey = normalizeWorldId(opts.worldId || this._activeWorld);
    let list = this._worldColliders.get(worldKey);
    let index = this._worldColliderIndex.get(worldKey);
    if (!list) {
      list = [];
      index = new Map();
      this._worldColliders.set(worldKey, list);
      this._worldColliderIndex.set(worldKey, index);
    }

    const existing = index.get(id);
    if (existing) {
      existing.x = x;
      existing.z = z;
      existing.radius = radius;
      if (opts.layer !== undefined) existing.layer = opts.layer;
      if (opts.mask !== undefined) existing.mask = opts.mask;
      if (opts.active !== undefined) existing.active = Boolean(opts.active);
      if (opts.tag !== undefined) existing.tag = opts.tag;
      if (opts.userData !== undefined) existing.userData = opts.userData;
      return existing;
    }

    const collider = {
      id,
      x,
      z,
      radius,
      layer: opts.layer ?? COLLISION_LAYERS.WORLD,
      mask: opts.mask ?? 0xffff,
      active: opts.active ?? true,
      tag: opts.tag ?? '',
      userData: opts.userData ?? null,
    };
    list.push(collider);
    index.set(id, collider);
    return collider;
  }

  /**
   * Toggle a collider on or off without splicing arrays (zero GC).
   * @param {string} id
   * @param {boolean} active
   * @param {string} [worldId]
   * @returns {boolean}
   */
  setColliderActive(id, active, worldId) {
    if (worldId) {
      const entry = this._worldColliderIndex.get(normalizeWorldId(worldId))?.get(id);
      if (!entry) return false;
      entry.active = Boolean(active);
      return true;
    }

    let found = false;
    for (const index of this._worldColliderIndex.values()) {
      const entry = index.get(id);
      if (entry) {
        entry.active = Boolean(active);
        found = true;
      }
    }
    return found;
  }

  /**
   * Soft-remove a circle collider by disabling its active flag.
   * @param {string} id
   * @param {string} [worldId]
   */
  removeCircle(id, worldId) {
    return this.setColliderActive(id, false, worldId);
  }

  /**
   * Update an existing circle collider's coordinates/radius in-place.
   * @param {string} id
   * @param {number} x
   * @param {number} z
   * @param {number} [radius]
   * @param {string} [worldId]
   */
  updateCircle(id, x, z, radius, worldId) {
    const entry = this._worldColliderIndex
      .get(normalizeWorldId(worldId || this._activeWorld))
      ?.get(id);
    if (!entry) return false;
    entry.x = x;
    entry.z = z;
    if (typeof radius === 'number' && radius > 0) {
      entry.radius = radius;
    }
    return true;
  }

  /**
   * Resolve circle-vs-circle & circle-vs-arena-boundary collisions in XZ.
   *
   * Supports two zero-allocation call signatures:
   *  1) `resolveCircle(posObj, actorRadius = 0.48, layerMask = WORLD|PROP, out?)`
   *     Mutates `posObj.x` & `posObj.z` in place and returns result summary.
   *  2) `resolveCircle(x, z, actorRadius = 0.48, layerMask = WORLD|PROP, out?)`
   *     Writes resolved `{ x, z, collided, hitBoundary, normalX, normalZ, colliderId }` into `out` or scratch.
   */
  resolveCircle(arg0, arg1, arg2, arg3, arg4) {
    let x;
    let z;
    let actorRadius;
    let layerMask;
    let out;
    let mutateTarget = null;

    if (typeof arg0 === 'object' && arg0 !== null) {
      mutateTarget = arg0;
      x = arg0.x;
      z = arg0.z;
      actorRadius = typeof arg1 === 'number' ? arg1 : 0.48;
      layerMask = typeof arg2 === 'number' ? arg2 : DEFAULT_SOLVE_MASK;
      out = arg3 || this._resolveResult;
    } else {
      x = Number(arg0) || 0;
      z = Number(arg1) || 0;
      actorRadius = typeof arg2 === 'number' ? arg2 : 0.48;
      layerMask = typeof arg3 === 'number' ? arg3 : DEFAULT_SOLVE_MASK;
      out = arg4 || this._resolveResult;
    }

    const colliders = this._activeColliders;
    const count = colliders.length;
    const arena = this._activeArena;
    const maxWalkRadius = Math.max(2.0, this._getEffectiveArenaRadius(arena) - actorRadius - 0.15);
    const maxWalkRadiusSq = maxWalkRadius * maxWalkRadius;
    const isOctagon = arena.shape === 'octagon';

    let collided = false;
    let hitBoundary = false;
    let lastNormX = 0;
    let lastNormZ = 0;
    let lastColliderId = null;

    for (let iter = 0; iter < MAX_RELAXATION_PASSES; iter++) {
      // 1. Resolve against active layered circle obstacles
      for (let i = 0; i < count; i++) {
        const c = colliders[i];
        if (!c.active || (c.layer & layerMask) === 0) continue;

        const dx = x - c.x;
        const dz = z - c.z;
        const minDist = actorRadius + c.radius;
        const distSq = dx * dx + dz * dz;

        if (distSq < minDist * minDist) {
          collided = true;
          lastColliderId = c.id;
          if (distSq > EPS) {
            const dist = Math.sqrt(distSq);
            const invDist = 1.0 / dist;
            const nx = dx * invDist;
            const nz = dz * invDist;
            const pen = minDist - dist;
            x += nx * pen;
            z += nz * pen;
            lastNormX = nx;
            lastNormZ = nz;
          } else {
            z += minDist;
            lastNormX = 0;
            lastNormZ = 1;
          }
        }
      }

      // 2. Clamp inside active arena boundary (circle or flat-sided octagon)
      if (isOctagon) {
        for (let s = 0; s < 8; s++) {
          const n = OCTAGON_NORMALS[s];
          const proj = x * n.x + z * n.z;
          if (proj > maxWalkRadius) {
            const pen = proj - maxWalkRadius;
            x -= n.x * pen;
            z -= n.z * pen;
            collided = true;
            hitBoundary = true;
            lastNormX = -n.x;
            lastNormZ = -n.z;
            lastColliderId = '__arena_boundary__';
          }
        }
      } else {
        const rSq = x * x + z * z;
        if (rSq > maxWalkRadiusSq) {
          const r = Math.sqrt(rSq);
          const invR = 1.0 / r;
          x *= maxWalkRadius * invR;
          z *= maxWalkRadius * invR;
          collided = true;
          hitBoundary = true;
          lastNormX = -x * invR;
          lastNormZ = -z * invR;
          lastColliderId = '__arena_boundary__';
        }
      }
    }

    if (mutateTarget) {
      mutateTarget.x = x;
      mutateTarget.z = z;
    }

    out.x = x;
    out.z = z;
    out.collided = collided;
    out.hitBoundary = hitBoundary;
    out.normalX = lastNormX;
    out.normalZ = lastNormZ;
    out.colliderId = lastColliderId;
    return out;
  }

  /**
   * Backward-compatible mutating XZ resolver returning the position object.
   * @param {{x: number, z: number}} position
   * @param {number} [actorRadius=0.48]
   * @param {number} [layerMask]
   */
  resolveXZ(position, actorRadius = 0.48, layerMask = DEFAULT_SOLVE_MASK) {
    this.resolveCircle(position, actorRadius, layerMask, this._resolveResult);
    return position;
  }

  /**
   * Swept circle-vs-segment (CCD) and raycast obstacle query in the active dimension.
   * Checks both layered circle obstacles and the active arena boundary.
   *
   * @param {number} x0 Start X
   * @param {number} z0 Start Z
   * @param {number} x1 End X
   * @param {number} z1 End Z
   * @param {number} [sweepRadius=0] Swept projectile/ray radius (Minkowski inflation)
   * @param {number} [layerMask=DEFAULT_SOLVE_MASK]
   * @param {object} [out] Optional caller-owned result object (zero GC)
   * @returns {{hit: boolean, t: number, x: number, z: number, normalX: number, normalZ: number, colliderId: string|null, layer: number, hitBoundary: boolean, userData: any}}
   */
  sweepSegment(x0, z0, x1, z1, sweepRadius = 0, layerMask = DEFAULT_SOLVE_MASK, out = null) {
    const res = out || this._sweepResult;
    const dx = x1 - x0;
    const dz = z1 - z0;
    const segLenSq = dx * dx + dz * dz;

    let bestT = 2.0;
    let hit = false;
    let hitBoundary = false;
    let bestNormX = 0;
    let bestNormZ = 0;
    let bestId = null;
    let bestLayer = 0;
    let bestUserData = null;

    const colliders = this._activeColliders;
    const count = colliders.length;

    // 1. Swept segment vs every active layered circle
    for (let i = 0; i < count; i++) {
      const c = colliders[i];
      if (!c.active || (c.layer & layerMask) === 0) continue;

      const sumR = c.radius + sweepRadius;
      const sumRSq = sumR * sumR;
      const fx = x0 - c.x;
      const fz = z0 - c.z;

      // Already overlapping at segment start
      const startDistSq = fx * fx + fz * fz;
      if (startDistSq <= sumRSq) {
        bestT = 0;
        hit = true;
        hitBoundary = false;
        bestId = c.id;
        bestLayer = c.layer;
        bestUserData = c.userData;
        if (startDistSq > EPS) {
          const invD = 1.0 / Math.sqrt(startDistSq);
          bestNormX = fx * invD;
          bestNormZ = fz * invD;
        } else {
          const invLen = segLenSq > EPS ? 1.0 / Math.sqrt(segLenSq) : 1.0;
          bestNormX = segLenSq > EPS ? -dx * invLen : 0;
          bestNormZ = segLenSq > EPS ? -dz * invLen : 1;
        }
        break;
      }

      if (segLenSq <= EPS) continue;

      // Quadratic: a*t^2 + 2*b*t + cTerm = 0
      const b = fx * dx + fz * dz;
      if (b >= 0) continue; // Moving away from circle center

      const cTerm = startDistSq - sumRSq;
      const disc = b * b - segLenSq * cTerm;
      if (disc < 0) continue;

      const t = (-b - Math.sqrt(disc)) / segLenSq;
      if (t >= 0 && t <= 1 && t < bestT) {
        bestT = t;
        hit = true;
        hitBoundary = false;
        bestId = c.id;
        bestLayer = c.layer;
        bestUserData = c.userData;
        const hx = x0 + dx * t;
        const hz = z0 + dz * t;
        const nx = hx - c.x;
        const nz = hz - c.z;
        const nLenSq = nx * nx + nz * nz;
        if (nLenSq > EPS) {
          const invN = 1.0 / Math.sqrt(nLenSq);
          bestNormX = nx * invN;
          bestNormZ = nz * invN;
        } else {
          bestNormX = 0;
          bestNormZ = 1;
        }
      }
    }

    // 2. Check segment exit against active arena boundary (if WORLD layer included)
    if ((layerMask & COLLISION_LAYERS.WORLD) !== 0 && segLenSq > EPS) {
      const arena = this._activeArena;
      const boundR = Math.max(2.0, this._getEffectiveArenaRadius(arena) - sweepRadius);

      if (arena.shape === 'octagon') {
        for (let s = 0; s < 8; s++) {
          const n = OCTAGON_NORMALS[s];
          const d0 = x0 * n.x + z0 * n.z;
          const denom = dx * n.x + dz * n.z;
          if (denom > EPS) {
            const t = (boundR - d0) / denom;
            if (t >= 0 && t <= 1 && t < bestT) {
              bestT = t;
              hit = true;
              hitBoundary = true;
              bestId = '__arena_boundary__';
              bestLayer = COLLISION_LAYERS.WORLD;
              bestUserData = null;
              bestNormX = -n.x;
              bestNormZ = -n.z;
            }
          }
        }
      } else {
        const endRSq = x1 * x1 + z1 * z1;
        const boundRSq = boundR * boundR;
        if (endRSq > boundRSq) {
          const startRSq = x0 * x0 + z0 * z0;
          if (startRSq >= boundRSq) {
            if (0 < bestT) {
              bestT = 0;
              hit = true;
              hitBoundary = true;
              bestId = '__arena_boundary__';
              bestLayer = COLLISION_LAYERS.WORLD;
              bestUserData = null;
              const invR = startRSq > EPS ? 1.0 / Math.sqrt(startRSq) : 1.0;
              bestNormX = -x0 * invR;
              bestNormZ = -z0 * invR;
            }
          } else {
            const b = x0 * dx + z0 * dz;
            const cTerm = startRSq - boundRSq;
            const disc = b * b - segLenSq * cTerm;
            if (disc >= 0) {
              const t = (-b + Math.sqrt(disc)) / segLenSq;
              if (t >= 0 && t <= 1 && t < bestT) {
                bestT = t;
                hit = true;
                hitBoundary = true;
                bestId = '__arena_boundary__';
                bestLayer = COLLISION_LAYERS.WORLD;
                bestUserData = null;
                const hx = x0 + dx * t;
                const hz = z0 + dz * t;
                const invR = 1.0 / Math.max(EPS, Math.sqrt(hx * hx + hz * hz));
                bestNormX = -hx * invR;
                bestNormZ = -hz * invR;
              }
            }
          }
        }
      }
    }

    res.hit = hit;
    res.t = hit ? bestT : 1.0;
    res.x = hit ? x0 + dx * bestT : x1;
    res.z = hit ? z0 + dz * bestT : z1;
    res.normalX = hit ? bestNormX : 0;
    res.normalZ = hit ? bestNormZ : 0;
    res.colliderId = hit ? bestId : null;
    res.layer = hit ? bestLayer : 0;
    res.hitBoundary = hit && hitBoundary;
    res.userData = hit ? bestUserData : null;
    return res;
  }

  /**
   * Alias for `sweepSegment` matching projectile CCD & raycast naming conventions.
   */
  raycastXZ(x0, z0, x1, z1, sweepRadius = 0, layerMask = DEFAULT_SOLVE_MASK, out = null) {
    return this.sweepSegment(x0, z0, x1, z1, sweepRadius, layerMask, out);
  }

  /**
   * Fast line-of-sight boolean check between two XZ points (zero GC).
   * @param {number} x0
   * @param {number} z0
   * @param {number} x1
   * @param {number} z1
   * @param {number} [layerMask=COLLISION_LAYERS.WORLD]
   * @returns {boolean}
   */
  hasLineOfSight(x0, z0, x1, z1, layerMask = COLLISION_LAYERS.WORLD) {
    return !this.sweepSegment(x0, z0, x1, z1, 0, layerMask, this._sweepResult).hit;
  }

  /**
   * Collect all active colliders intersecting a circle in XZ into `out`.
   * @param {number} x
   * @param {number} z
   * @param {number} radius
   * @param {number} [layerMask=0xFFFF]
   * @param {Array<object>} [out=[]]
   * @returns {Array<object>}
   */
  queryRadius(x, z, radius, layerMask = 0xffff, out = []) {
    out.length = 0;
    const colliders = this._activeColliders;
    for (let i = 0; i < colliders.length; i++) {
      const c = colliders[i];
      if (!c.active || (c.layer & layerMask) === 0) continue;
      const dx = x - c.x;
      const dz = z - c.z;
      const sumR = radius + c.radius;
      if (dx * dx + dz * dz <= sumR * sumR) {
        out.push(c);
      }
    }
    return out;
  }

  /**
   * Clamp a point inside the active arena (useful for loot bounce bounds & enemy spawning).
   * @param {{x: number, z: number}} pos
   * @param {number} [margin=1.2]
   */
  clampInsideArena(pos, margin = 1.2) {
    const arena = this._activeArena;
    const maxR = Math.max(1.5, this._getEffectiveArenaRadius(arena) - margin);
    if (arena.shape === 'octagon') {
      for (let s = 0; s < 8; s++) {
        const n = OCTAGON_NORMALS[s];
        const proj = pos.x * n.x + pos.z * n.z;
        if (proj > maxR) {
          const pen = proj - maxR;
          pos.x -= n.x * pen;
          pos.z -= n.z * pen;
        }
      }
    } else {
      const rSq = pos.x * pos.x + pos.z * pos.z;
      if (rSq > maxR * maxR) {
        const s = maxR / Math.sqrt(rSq);
        pos.x *= s;
        pos.z *= s;
      }
    }
    return pos;
  }

  /**
   * Clear colliders for a single dimension.
   * @param {string} worldId
   */
  clearWorld(worldId) {
    const key = normalizeWorldId(worldId);
    const list = this._worldColliders.get(key);
    const index = this._worldColliderIndex.get(key);
    if (list) list.length = 0;
    if (index) index.clear();
  }

  /**
   * Clear all colliders across all dimensions.
   */
  clear() {
    for (const list of this._worldColliders.values()) {
      list.length = 0;
    }
    for (const index of this._worldColliderIndex.values()) {
      index.clear();
    }
  }

  /**
   * Re-enable all colliders (e.g. restored destructibles) and unlock combat arena bounds.
   */
  reset() {
    for (const list of this._worldColliders.values()) {
      for (let i = 0; i < list.length; i++) {
        list[i].active = true;
      }
    }
    for (const arena of this._worldArenas.values()) {
      arena.combatLocked = false;
    }
    this.setActiveWorld(WORLD_IDS.LIGHT_SANCTUARY);
  }

  dispose() {
    this.clear();
  }

  _getEffectiveArenaRadius(arena) {
    if (arena.combatLocked && arena.combatLockRadius != null) {
      return arena.combatLockRadius;
    }
    return arena.radius;
  }
}

export default CollisionSystem;
