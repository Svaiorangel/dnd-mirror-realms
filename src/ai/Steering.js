/**
 * Priority-truncated 2D (XZ) steering & zero-GC SpatialHash2D for smooth enemy/boss
 * spacing inside the circular Shadowfell Mirror Arena.
 *
 * Force budget is strictly spent in priority order:
 *   1. Arena boundary & static pillar/prop obstacle avoidance
 *   2. Spatial-hash neighbor separation (prevents enemy stacking)
 *   3. Tactical goal behavior (arrive / orbit / flank / flee / pursue)
 *
 * Strictly zero heap allocations inside per-frame update / steering calls.
 */

import { COMBAT_CONFIG, WORLD_LAYOUT } from '../data/gameConfig.js';

const TWO_PI = Math.PI * 2;
const EPS = 1e-6;

/**
 * Wrap angle into [-PI, PI].
 * @param {number} rad
 * @returns {number}
 */
export function wrapAngle(rad) {
  let a = (rad + Math.PI) % TWO_PI;
  if (a < 0) a += TWO_PI;
  return a - Math.PI;
}

/**
 * Shortest signed angular difference from `fromRad` to `toRad` in [-PI, PI].
 * @param {number} fromRad
 * @param {number} toRad
 * @returns {number}
 */
export function angleDiff(fromRad, toRad) {
  return wrapAngle(toRad - fromRad);
}

/**
 * Exponentially or linearly turn `currentRad` toward `targetRad` by at most `maxDeltaRad`.
 * @param {number} currentRad
 * @param {number} targetRad
 * @param {number} maxDeltaRad
 * @returns {number}
 */
export function moveTowardsAngle(currentRad, targetRad, maxDeltaRad) {
  const diff = angleDiff(currentRad, targetRad);
  if (Math.abs(diff) <= maxDeltaRad) return wrapAngle(targetRad);
  return wrapAngle(currentRad + Math.sign(diff) * maxDeltaRad);
}

/**
 * Clamp an XZ position cleanly inside a circular arena of `arenaRadius - entityRadius`.
 * Mutates `out` in-place (zero allocation).
 * @param {number} x
 * @param {number} z
 * @param {number} entityRadius
 * @param {number} [arenaRadius=WORLD_LAYOUT.mirrorArenaCombatRadius]
 * @param {{ x: number, z: number, clamped: boolean }} [out]
 * @returns {{ x: number, z: number, clamped: boolean }}
 */
export function clampToArena(
  x,
  z,
  entityRadius = 0.5,
  arenaRadius = WORLD_LAYOUT.mirrorArenaCombatRadius,
  out = { x: 0, z: 0, clamped: false }
) {
  const maxR = Math.max(0.5, arenaRadius - entityRadius);
  const distSq = x * x + z * z;
  if (distSq > maxR * maxR) {
    const inv = maxR / Math.sqrt(distSq);
    out.x = x * inv;
    out.z = z * inv;
    out.clamped = true;
  } else {
    out.x = x;
    out.z = z;
    out.clamped = false;
  }
  return out;
}

/**
 * Build default static circular obstacle list for the Shadowfell Mirror Arena
 * directly from frozen `WORLD_LAYOUT.mirror` (pillars, braziers, crystals, relic chest, portal arch pillars).
 * @returns {Array<{ x: number, z: number, radius: number, id?: string }>}
 */
export function getDefaultMirrorObstacles() {
  const obstacles = [];
  const mirror = WORLD_LAYOUT.mirror;

  if (mirror.pillars) {
    for (let i = 0; i < mirror.pillars.length; i++) {
      const p = mirror.pillars[i];
      obstacles.push({ id: p.id, x: p.x, z: p.z, radius: p.colliderRadius || 1.0 });
    }
  }
  if (mirror.braziers) {
    for (let i = 0; i < mirror.braziers.length; i++) {
      const b = mirror.braziers[i];
      obstacles.push({ id: b.id, x: b.x, z: b.z, radius: b.colliderRadius || 0.55 });
    }
  }
  if (mirror.crystals) {
    for (let i = 0; i < mirror.crystals.length; i++) {
      const c = mirror.crystals[i];
      obstacles.push({ id: c.id, x: c.x, z: c.z, radius: c.colliderRadius || 0.7 });
    }
  }
  if (mirror.relicChest) {
    const ch = mirror.relicChest;
    obstacles.push({ id: ch.id, x: ch.x, z: ch.z, radius: ch.colliderRadius || 0.95 });
  }
  if (WORLD_LAYOUT.mirrorArch && WORLD_LAYOUT.mirrorArch.pillarColliders) {
    const cols = WORLD_LAYOUT.mirrorArch.pillarColliders;
    for (let i = 0; i < cols.length; i++) {
      const c = cols[i];
      obstacles.push({ id: `arch_col_${i}`, x: c.x, z: c.z, radius: c.radius });
    }
  }
  return obstacles;
}

/**
 * Zero-GC fixed-grid SpatialHash2D on the XZ plane for fast O(1) neighbor queries.
 * Uses a pre-allocated flat table of reusable bucket arrays — ZERO per-frame allocations.
 */
export class SpatialHash2D {
  /**
   * @param {object} [options]
   * @param {number} [options.cellSize=2.0]
   * @param {number} [options.gridExtent=20.0] Half-extent in meters covered by direct grid
   */
  constructor({ cellSize = 2.0, gridExtent = 20.0 } = {}) {
    this.cellSize = Math.max(0.5, cellSize);
    this.invCellSize = 1.0 / this.cellSize;
    this.gridExtent = gridExtent;

    this._cols = Math.ceil((gridExtent * 2) / this.cellSize) + 2;
    this._rows = this._cols;
    this._halfCols = Math.floor(this._cols * 0.5);
    this._halfRows = Math.floor(this._rows * 0.5);
    this._totalCells = this._cols * this._rows;

    /** @type {Array<any[]>} */
    this._cells = new Array(this._totalCells);
    for (let i = 0; i < this._totalCells; i++) {
      this._cells[i] = [];
    }
    /** @type {number[]} */
    this._dirtyIndices = [];
    this._itemCount = 0;
  }

  get count() {
    return this._itemCount;
  }

  /**
   * Clear all populated buckets in O(dirtyCells) with zero allocations.
   */
  clear() {
    const dirty = this._dirtyIndices;
    for (let i = 0; i < dirty.length; i++) {
      this._cells[dirty[i]].length = 0;
    }
    dirty.length = 0;
    this._itemCount = 0;
  }

  /**
   * Insert an agent (`{ x, z, ... }`) into its XZ cell.
   * @param {{ x: number, z: number }} item
   */
  insert(item) {
    const idx = this._cellIndex(item.x, item.z);
    const bucket = this._cells[idx];
    if (bucket.length === 0) {
      this._dirtyIndices.push(idx);
    }
    bucket.push(item);
    this._itemCount += 1;
  }

  /**
   * Query all neighbors within `radius` of `(x, z)` into caller-owned `outArray` (zero GC).
   * @param {number} x
   * @param {number} z
   * @param {number} radius
   * @param {any[]} outArray Reused output array (cleared at start)
   * @param {any} [excludeItem=null]
   * @returns {number} Number of neighbors written into `outArray`
   */
  queryRadius(x, z, radius, outArray, excludeItem = null) {
    outArray.length = 0;
    if (this._itemCount === 0) return 0;

    const rSq = radius * radius;
    const minCx = this._clampCol(Math.floor((x - radius) * this.invCellSize) + this._halfCols);
    const maxCx = this._clampCol(Math.floor((x + radius) * this.invCellSize) + this._halfCols);
    const minCz = this._clampRow(Math.floor((z - radius) * this.invCellSize) + this._halfRows);
    const maxCz = this._clampRow(Math.floor((z + radius) * this.invCellSize) + this._halfRows);

    const cols = this._cols;
    for (let cz = minCz; cz <= maxCz; cz++) {
      const rowOffset = cz * cols;
      for (let cx = minCx; cx <= maxCx; cx++) {
        const bucket = this._cells[rowOffset + cx];
        const len = bucket.length;
        for (let i = 0; i < len; i++) {
          const other = bucket[i];
          if (other === excludeItem) continue;
          const dx = other.x - x;
          const dz = other.z - z;
          if (dx * dx + dz * dz <= rSq) {
            outArray.push(other);
          }
        }
      }
    }
    return outArray.length;
  }

  _clampCol(c) {
    if (c < 0) return 0;
    if (c >= this._cols) return this._cols - 1;
    return c;
  }

  _clampRow(r) {
    if (r < 0) return 0;
    if (r >= this._rows) return this._rows - 1;
    return r;
  }

  _cellIndex(x, z) {
    const cx = this._clampCol(Math.floor(x * this.invCellSize) + this._halfCols);
    const cz = this._clampRow(Math.floor(z * this.invCellSize) + this._halfRows);
    return cz * this._cols + cx;
  }
}

/**
 * Append a prioritized force into `accum` without exceeding remaining `budget`.
 * Returns the remaining force budget after truncation.
 * @param {{ x: number, z: number }} accum
 * @param {number} fx
 * @param {number} fz
 * @param {number} remainingBudget
 * @returns {number} Remaining budget (>= 0)
 */
export function accumulatePrioritized(accum, fx, fz, remainingBudget) {
  if (remainingBudget <= EPS) return 0;
  const magSq = fx * fx + fz * fz;
  if (magSq <= EPS) return remainingBudget;

  const mag = Math.sqrt(magSq);
  if (mag <= remainingBudget) {
    accum.x += fx;
    accum.z += fz;
    return remainingBudget - mag;
  }

  const scale = remainingBudget / mag;
  accum.x += fx * scale;
  accum.z += fz * scale;
  return 0;
}

/**
 * Compute smooth circular arena containment + static circular obstacle avoidance force.
 * Uses lookahead feeler + radial repulsion + tangential slide so agents glide cleanly
 * around obsidian pillars & braziers instead of snagging.
 */
export function computeObstacleAvoidance(
  agent,
  obstacles,
  arenaRadius,
  maxForce,
  out,
  { feelerDist = 2.0, wallMargin = 1.65 } = {}
) {
  let fx = 0;
  let fz = 0;

  const ax = agent.x;
  const az = agent.z;
  const aRadius = agent.radius || 0.55;
  const vx = agent.vx || 0;
  const vz = agent.vz || 0;
  const speed = Math.hypot(vx, vz);

  // Forward heading feeler direction
  let fwdX = 0;
  let fwdZ = 1;
  if (speed > 0.08) {
    fwdX = vx / speed;
    fwdZ = vz / speed;
  } else if (Number.isFinite(agent.yaw)) {
    fwdX = Math.sin(agent.yaw);
    fwdZ = Math.cos(agent.yaw);
  }

  // 1. Circular Mirror Arena soft boundary containment
  const distFromCenter = Math.hypot(ax, az);
  const safeRim = Math.max(2.0, arenaRadius - aRadius - wallMargin);
  if (distFromCenter > safeRim && distFromCenter > EPS) {
    const penetration = (distFromCenter - safeRim) / Math.max(0.25, wallMargin);
    const strength = maxForce * Math.min(1.5, penetration * penetration + penetration * 0.65);
    const inv = 1.0 / distFromCenter;
    fx += -ax * inv * strength;
    fz += -az * inv * strength;
  }

  // Also test feeler tip against arena rim for early gentle curving
  const feelX = ax + fwdX * feelerDist;
  const feelZ = az + fwdZ * feelerDist;
  const feelDist = Math.hypot(feelX, feelZ);
  const hardRim = Math.max(2.0, arenaRadius - aRadius - 0.35);
  if (feelDist > hardRim && feelDist > EPS) {
    const over = (feelDist - hardRim) / Math.max(0.5, feelerDist);
    const inv = 1.0 / feelDist;
    fx += -feelX * inv * maxForce * 0.75 * Math.min(1.0, over);
    fz += -feelZ * inv * maxForce * 0.75 * Math.min(1.0, over);
  }

  // 2. Circular obstacle avoidance (pillars, braziers, crystals, relic chest)
  if (obstacles && obstacles.length > 0) {
    const len = obstacles.length;
    for (let i = 0; i < len; i++) {
      const obs = obstacles[i];
      const pad = aRadius + (obs.radius || 0.6) + 0.45;
      const dx = ax - obs.x;
      const dz = az - obs.z;
      const distSq = dx * dx + dz * dz;

      // Immediate proximity push + tangent slide
      const avoidR = pad + 0.85;
      if (distSq < avoidR * avoidR) {
        const dist = Math.sqrt(distSq);
        const nx = dist > EPS ? dx / dist : fwdZ;
        const nz = dist > EPS ? dz / dist : -fwdX;
        const t = 1.0 - Math.min(1.0, dist / avoidR);
        const push = maxForce * (0.65 + 1.15 * t * t);
        fx += nx * push;
        fz += nz * push;

        // Subtle tangential bias so agents slide smoothly around center-line pillars
        const cross = fwdX * (-dz) - fwdZ * (-dx);
        const sign = cross >= 0 ? -1 : 1;
        const tx = -nz * sign;
        const tz = nx * sign;
        fx += tx * push * 0.45;
        fz += tz * push * 0.45;
        continue;
      }

      // Forward lookahead projection test
      const toObsX = obs.x - ax;
      const toObsZ = obs.z - az;
      const proj = toObsX * fwdX + toObsZ * fwdZ;
      if (proj > 0 && proj < feelerDist + pad) {
        const perpX = toObsX - fwdX * proj;
        const perpZ = toObsZ - fwdZ * proj;
        const perpSq = perpX * perpX + perpZ * perpZ;
        if (perpSq < pad * pad) {
          const perpDist = Math.sqrt(perpSq);
          const urgency = 1.0 - proj / (feelerDist + pad);
          const awayX = perpDist > EPS ? -perpX / perpDist : -fwdZ;
          const awayZ = perpDist > EPS ? -perpZ / perpDist : fwdX;
          const steerMag = maxForce * (0.45 + 0.75 * urgency);
          fx += awayX * steerMag;
          fz += awayZ * steerMag;
        }
      }
    }
  }

  out.x = fx;
  out.z = fz;
  return out;
}

/**
 * Compute smooth spatial-hash separation repulsion from nearby agents.
 */
export function computeSeparation(agent, neighbors, separationRadius, maxForce, out) {
  let fx = 0;
  let fz = 0;
  const len = neighbors.length;
  if (len === 0) {
    out.x = 0;
    out.z = 0;
    return out;
  }

  const ax = agent.x;
  const az = agent.z;
  const aRadius = agent.radius || 0.55;

  for (let i = 0; i < len; i++) {
    const other = neighbors[i];
    if (!other || other === agent || other.isAlive === false) continue;

    const dx = ax - other.x;
    const dz = az - other.z;
    const distSq = dx * dx + dz * dz;
    const minSep = Math.max(separationRadius, aRadius + (other.radius || 0.55) + 0.45);
    if (distSq >= minSep * minSep) continue;

    if (distSq > EPS) {
      const dist = Math.sqrt(distSq);
      const weight = (minSep - dist) / minSep;
      // Stronger separation from boss body so minions don't clip into Malakor
      const massBoost = other.isBoss ? 1.8 : 1.0;
      const inv = 1.0 / dist;
      fx += dx * inv * weight * maxForce * 1.35 * massBoost;
      fz += dz * inv * weight * maxForce * 1.35 * massBoost;
    } else {
      // Deterministic tiny tie-break push if two agents share exact coordinates
      const angle = ((agent._slotSeed || i) * 2.399963) % TWO_PI;
      fx += Math.cos(angle) * maxForce;
      fz += Math.sin(angle) * maxForce;
    }
  }

  out.x = fx;
  out.z = fz;
  return out;
}

/**
 * Arrive smoothly at `(targetX, targetZ)` with deceleration ramp inside `slowRadius`.
 */
export function computeArrive(agent, targetX, targetZ, maxSpeed, slowRadius, stopRadius, maxForce, out) {
  const dx = targetX - agent.x;
  const dz = targetZ - agent.z;
  const distSq = dx * dx + dz * dz;
  if (distSq <= stopRadius * stopRadius) {
    out.x = -(agent.vx || 0) * 6.0;
    out.z = -(agent.vz || 0) * 6.0;
    return out;
  }

  const dist = Math.sqrt(distSq);
  let desiredSpeed = maxSpeed;
  if (dist < slowRadius && slowRadius > stopRadius) {
    desiredSpeed = maxSpeed * ((dist - stopRadius) / (slowRadius - stopRadius));
  }

  const inv = 1.0 / dist;
  const desiredVx = dx * inv * desiredSpeed;
  const desiredVz = dz * inv * desiredSpeed;

  let fx = (desiredVx - (agent.vx || 0)) * 6.5;
  let fz = (desiredVz - (agent.vz || 0)) * 6.5;
  const magSq = fx * fx + fz * fz;
  if (magSq > maxForce * maxForce) {
    const s = maxForce / Math.sqrt(magSq);
    fx *= s;
    fz *= s;
  }
  out.x = fx;
  out.z = fz;
  return out;
}

/**
 * Orbit / kite around `(targetX, targetZ)` at preferred ring distance `desiredDist`.
 * If player gets closer than `kiteBackDist`, blends strong radial retreat!
 */
export function computeOrbit(
  agent,
  targetX,
  targetZ,
  desiredDist,
  orbitDir,
  maxSpeed,
  maxForce,
  out,
  { kiteBackDist = 0, radialWeight = 1.15, tangentWeight = 0.85 } = {}
) {
  const toTargetX = targetX - agent.x;
  const toTargetZ = targetZ - agent.z;
  const dist = Math.hypot(toTargetX, toTargetZ);

  let rx = 0;
  let rz = 1;
  if (dist > EPS) {
    rx = toTargetX / dist;
    rz = toTargetZ / dist;
  }

  // Tangent perpendicular to radial vector
  const dir = orbitDir >= 0 ? 1 : -1;
  const tx = -rz * dir;
  const tz = rx * dir;

  // Radial error: positive = too far (move inward), negative = too close (kite away)
  let radialDrive = (dist - desiredDist) / Math.max(1.0, desiredDist * 0.55);
  if (radialDrive > 1.0) radialDrive = 1.0;
  else if (radialDrive < -1.0) radialDrive = -1.0;

  let tanDrive = tangentWeight;
  if (kiteBackDist > 0 && dist < kiteBackDist) {
    // Urgent kite-back away from crowding hero
    radialDrive = -1.35;
    tanDrive = 0.35;
  }

  let dirX = rx * radialDrive * radialWeight + tx * tanDrive;
  let dirZ = rz * radialDrive * radialWeight + tz * tanDrive;
  const dirLen = Math.hypot(dirX, dirZ);
  if (dirLen > EPS) {
    dirX /= dirLen;
    dirZ /= dirLen;
  }

  const desiredVx = dirX * maxSpeed;
  const desiredVz = dirZ * maxSpeed;
  let fx = (desiredVx - (agent.vx || 0)) * 6.0;
  let fz = (desiredVz - (agent.vz || 0)) * 6.0;

  const magSq = fx * fx + fz * fz;
  if (magSq > maxForce * maxForce) {
    const s = maxForce / Math.sqrt(magSq);
    fx *= s;
    fz *= s;
  }
  out.x = fx;
  out.z = fz;
  return out;
}

/**
 * Compute flanking slot position around `(targetX, targetZ)` so melee attackers spread out
 * into an enveloping semicircle instead of queuing straight behind each other.
 */
export function computeFlank(
  agent,
  targetX,
  targetZ,
  slotIndex,
  totalSlots,
  flankDist,
  maxSpeed,
  maxForce,
  out,
  { arenaRadius = WORLD_LAYOUT.mirrorArenaCombatRadius } = {}
) {
  const count = Math.max(1, totalSlots);
  // Base angle from target toward agent's home sector, distributed evenly by slotIndex
  const angleStep = TWO_PI / Math.max(count, 3);
  const baseAngle = ((slotIndex % count) * angleStep) + (agent._slotPhase || 0);

  let slotX = targetX + Math.sin(baseAngle) * flankDist;
  let slotZ = targetZ + Math.cos(baseAngle) * flankDist;

  // Keep flank slot safely inside arena
  const maxR = Math.max(1.5, arenaRadius - 1.2);
  const slotDistSq = slotX * slotX + slotZ * slotZ;
  if (slotDistSq > maxR * maxR) {
    const inv = maxR / Math.sqrt(slotDistSq);
    slotX *= inv;
    slotZ *= inv;
  }

  return computeArrive(agent, slotX, slotZ, maxSpeed, 1.35, 0.25, maxForce, out);
}

/**
 * Predictive pursuit steering toward a moving target.
 */
export function computePursue(agent, targetX, targetZ, targetVx, targetVz, maxSpeed, maxForce, out) {
  const dx = targetX - agent.x;
  const dz = targetZ - agent.z;
  const dist = Math.hypot(dx, dz);
  const lookAhead = Math.min(0.55, dist / Math.max(2.0, maxSpeed * 1.4));
  const predX = targetX + (targetVx || 0) * lookAhead;
  const predZ = targetZ + (targetVz || 0) * lookAhead;
  return computeArrive(agent, predX, predZ, maxSpeed, 1.2, 0.2, maxForce, out);
}

/**
 * High-level zero-GC SteeringEngine owning a `SpatialHash2D` and static arena obstacles.
 * Call `beginStep(agents)` once per fixed tick, then `compute(agent, goalCfg, outForce)` per agent.
 */
export class SteeringEngine {
  /**
   * @param {object} [options]
   * @param {number} [options.arenaRadius=WORLD_LAYOUT.mirrorArenaCombatRadius]
   * @param {number} [options.separationRadius=COMBAT_CONFIG.ai.separationRadius]
   * @param {number} [options.cellSize=2.0]
   * @param {Array<{ x: number, z: number, radius: number }>} [options.obstacles]
   */
  constructor({
    arenaRadius = WORLD_LAYOUT.mirrorArenaCombatRadius,
    separationRadius = COMBAT_CONFIG.ai.separationRadius,
    cellSize = 2.0,
    obstacles = null,
  } = {}) {
    this.arenaRadius = arenaRadius;
    this.separationRadius = separationRadius;
    this.spatialHash = new SpatialHash2D({ cellSize, gridExtent: arenaRadius + 6.0 });
    this._obstacles = Array.isArray(obstacles) ? obstacles.slice() : getDefaultMirrorObstacles();

    // Pre-allocated scratch buffers (strictly 0 heap allocations in hot loop!)
    this._neighborScratch = [];
    this._avoidForce = { x: 0, z: 0 };
    this._sepForce = { x: 0, z: 0 };
    this._goalForce = { x: 0, z: 0 };
  }

  /**
   * Replace obstacle descriptors (e.g., if CollisionSystem supplies dynamic circles).
   * @param {Array<{ x: number, z: number, radius: number }>} obstacles
   */
  setObstacles(obstacles) {
    this._obstacles = Array.isArray(obstacles) ? obstacles : getDefaultMirrorObstacles();
  }

  /**
   * Rebuild the spatial hash once at the beginning of a fixed simulation step.
   * @param {Array<{ x: number, z: number, isAlive?: boolean }>} agents
   * @param {{ x: number, z: number, radius?: number, isBoss?: boolean, isAlive?: boolean } | null} [bossAgent=null]
   */
  beginStep(agents, bossAgent = null) {
    this.spatialHash.clear();
    if (agents) {
      for (let i = 0; i < agents.length; i++) {
        const a = agents[i];
        if (a && a.isAlive !== false) {
          this.spatialHash.insert(a);
        }
      }
    }
    if (bossAgent && bossAgent.isAlive !== false) {
      this.spatialHash.insert(bossAgent);
    }
  }

  /**
   * Compute priority-truncated steering force for `agent` into `outForce`:
   *   1. Arena & Obstacle Avoidance
   *   2. Spatial-Hash Neighbor Separation
   *   3. Goal Behavior (`arrive` | `orbit` | `flank` | `pursue` | `flee`)
   *
   * @param {object} agent `{ x, z, vx, vz, yaw, radius }`
   * @param {object} goal `{ mode, targetX, targetZ, targetVx?, targetVz?, maxSpeed, maxForce?, desiredDist?, kiteBackDist?, orbitDir?, slotIndex?, totalSlots?, slowRadius?, stopRadius? }`
   * @param {{ x: number, z: number }} outForce
   * @returns {{ x: number, z: number }}
   */
  compute(agent, goal, outForce) {
    outForce.x = 0;
    outForce.z = 0;

    const maxSpeed = goal.maxSpeed || 3.6;
    const maxForce = goal.maxForce || maxSpeed * 6.5;
    let budget = maxForce;

    // Priority 1: Arena boundary & static pillar/brazier avoidance
    computeObstacleAvoidance(
      agent,
      this._obstacles,
      this.arenaRadius,
      maxForce,
      this._avoidForce
    );
    budget = accumulatePrioritized(outForce, this._avoidForce.x, this._avoidForce.z, budget);

    // Priority 2: Spatial-hash neighbor separation
    if (budget > EPS) {
      const queryR = Math.max(this.separationRadius, (agent.radius || 0.55) * 3.0 + 0.5);
      this.spatialHash.queryRadius(agent.x, agent.z, queryR, this._neighborScratch, agent);
      computeSeparation(agent, this._neighborScratch, this.separationRadius, maxForce * 0.9, this._sepForce);
      budget = accumulatePrioritized(outForce, this._sepForce.x, this._sepForce.z, budget);
    }

    // Priority 3: Tactical goal steering
    if (budget > EPS && goal) {
      const mode = goal.mode || 'arrive';
      if (mode === 'orbit') {
        computeOrbit(
          agent,
          goal.targetX,
          goal.targetZ,
          goal.desiredDist || 6.5,
          goal.orbitDir !== undefined ? goal.orbitDir : 1,
          maxSpeed,
          maxForce,
          this._goalForce,
          { kiteBackDist: goal.kiteBackDist || 0 }
        );
      } else if (mode === 'flank') {
        computeFlank(
          agent,
          goal.targetX,
          goal.targetZ,
          goal.slotIndex || 0,
          goal.totalSlots || 1,
          goal.desiredDist || 2.4,
          maxSpeed,
          maxForce,
          this._goalForce,
          { arenaRadius: this.arenaRadius }
        );
      } else if (mode === 'pursue') {
        computePursue(
          agent,
          goal.targetX,
          goal.targetZ,
          goal.targetVx || 0,
          goal.targetVz || 0,
          maxSpeed,
          maxForce,
          this._goalForce
        );
      } else if (mode === 'flee') {
        const dx = agent.x - goal.targetX;
        const dz = agent.z - goal.targetZ;
        const dist = Math.hypot(dx, dz);
        const dirX = dist > EPS ? dx / dist : 0;
        const dirZ = dist > EPS ? dz / dist : 1;
        this._goalForce.x = (dirX * maxSpeed - (agent.vx || 0)) * 6.0;
        this._goalForce.z = (dirZ * maxSpeed - (agent.vz || 0)) * 6.0;
      } else {
        computeArrive(
          agent,
          goal.targetX,
          goal.targetZ,
          maxSpeed,
          goal.slowRadius !== undefined ? goal.slowRadius : 1.4,
          goal.stopRadius !== undefined ? goal.stopRadius : 0.3,
          maxForce,
          this._goalForce
        );
      }

      accumulatePrioritized(outForce, this._goalForce.x, this._goalForce.z, budget);
    }

    return outForce;
  }
}

export default SteeringEngine;
