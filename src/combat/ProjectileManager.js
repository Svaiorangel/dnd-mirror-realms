/**
 * Zero-GC ObjectPool of glowing Player Arcane Bolts, Charged Fireballs, and
 * Enemy/Boss Shadow Orbs with swept XZ line-segment Continuous Collision Detection (CCD),
 * glowing trail emitters, impact burst / Fresnel explosion dome events, and destructible crate hits.
 */

import * as THREE from 'three';
import { EVENTS } from '../core/EventBus.js';
import { ObjectPool } from '../core/ObjectPool.js';
import {
  COLLISION_LAYERS,
  COMBAT_CONFIG,
  PALETTES,
  VFX_CONFIG,
  WORLD_LAYOUT,
} from '../data/gameConfig.js';

export const PROJECTILE_TYPES = Object.freeze({
  ARCANE_BOLT: 'arcane_bolt',
  FIREBALL: 'fireball',
  SHADOW_ORB: 'shadow_orb',
  BOSS_SHARD: 'boss_shard',
});

export const PROJECTILE_TEAMS = Object.freeze({
  PLAYER: 'player',
  ENEMY: 'enemy',
});

const DEFAULT_POOL_SIZE = VFX_CONFIG.pools.projectiles; // 24
const MAX_POOL_SIZE = 48;

const VISUAL_STYLES = Object.freeze({
  [PROJECTILE_TYPES.ARCANE_BOLT]: {
    coreColor: '#E8FFFF',
    haloColor: PALETTES.mirror.riftCyan,     // #5CEBFF
    tailColor: '#FFFFFF',
    coreScale: 0.22,
    haloScale: 0.44,
    tailRadius: 0.22,
    tailLength: 1.25,
    trailVfx: 'arcane_trail',
    impactVfx: 'impact_burst',
    trailIntervalSec: 0.032,
    spinSpeed: 10.0,
    bobAmp: 0.03,
  },
  [PROJECTILE_TYPES.FIREBALL]: {
    coreColor: '#FFF5B8',
    haloColor: '#FF7B3B',
    tailColor: '#FF3377',
    coreScale: 0.38,
    haloScale: 0.76,
    tailRadius: 0.36,
    tailLength: 1.75,
    trailVfx: 'fireball_trail',
    impactVfx: 'explosion_dome',
    trailIntervalSec: 0.025,
    spinSpeed: 14.0,
    bobAmp: 0.06,
  },
  [PROJECTILE_TYPES.SHADOW_ORB]: {
    coreColor: '#27173D',
    haloColor: PALETTES.mirror.spawnMagenta, // #FF3B9A
    tailColor: '#A855FF',
    coreScale: 0.24,
    haloScale: 0.48,
    tailRadius: 0.24,
    tailLength: 1.15,
    trailVfx: 'shadow_trail',
    impactVfx: 'impact_burst',
    trailIntervalSec: 0.038,
    spinSpeed: 9.0,
    bobAmp: 0.05,
  },
  [PROJECTILE_TYPES.BOSS_SHARD]: {
    coreColor: '#FF294D',
    haloColor: PALETTES.mirror.bossShieldCoral, // #FF6B8B
    tailColor: '#A855FF',
    coreScale: 0.28,
    haloScale: 0.56,
    tailRadius: 0.26,
    tailLength: 1.45,
    trailVfx: 'shadow_trail',
    impactVfx: 'impact_burst',
    trailIntervalSec: 0.03,
    spinSpeed: 16.0,
    bobAmp: 0.04,
  },
});

const _sweepOut = { hit: false, t: 1, hitX: 0, hitZ: 0 };

/**
 * Exact swept XZ line-segment vs circle first-entry CCD intersection (zero allocations).
 * Guarantees fast projectiles NEVER tunnel through thin enemies, crates, or pillars.
 *
 * @param {number} ax Segment start X
 * @param {number} az Segment start Z
 * @param {number} bx Segment end X
 * @param {number} bz Segment end Z
 * @param {number} cx Circle center X
 * @param {number} cz Circle center Z
 * @param {number} radius Combined collision radius (`projRadius + targetRadius`)
 * @param {{ hit: boolean, t: number, hitX: number, hitZ: number }} [out]
 * @returns {{ hit: boolean, t: number, hitX: number, hitZ: number }}
 */
export function intersectSegmentCircleXZ(ax, az, bx, bz, cx, cz, radius, out = _sweepOut) {
  const dx = bx - ax;
  const dz = bz - az;
  const fx = ax - cx;
  const fz = az - cz;
  const rSq = radius * radius;
  const c = fx * fx + fz * fz - rSq;

  // Starts already overlapping circle
  if (c <= 0) {
    out.hit = true;
    out.t = 0;
    out.hitX = ax;
    out.hitZ = az;
    return out;
  }

  const a = dx * dx + dz * dz;
  if (a < 1e-10) {
    out.hit = false;
    out.t = 1;
    out.hitX = bx;
    out.hitZ = bz;
    return out;
  }

  const b = 2 * (fx * dx + fz * dz);
  const disc = b * b - 4 * a * c;
  if (disc < 0) {
    out.hit = false;
    out.t = 1;
    out.hitX = bx;
    out.hitZ = bz;
    return out;
  }

  const t1 = (-b - Math.sqrt(disc)) / (2 * a);
  if (t1 >= 0 && t1 <= 1) {
    out.hit = true;
    out.t = t1;
    out.hitX = ax + dx * t1;
    out.hitZ = az + dz * t1;
    return out;
  }

  out.hit = false;
  out.t = 1;
  out.hitX = bx;
  out.hitZ = bz;
  return out;
}

/**
 * Exact XZ segment exit test against circular arena boundary centered at (0, 0).
 * @param {number} ax
 * @param {number} az
 * @param {number} bx
 * @param {number} bz
 * @param {number} boundaryRadius
 * @param {{ hit: boolean, t: number, hitX: number, hitZ: number }} [out]
 */
function intersectSegmentArenaBoundaryXZ(ax, az, bx, bz, boundaryRadius, out = _sweepOut) {
  const rSq = boundaryRadius * boundaryRadius;
  const endDistSq = bx * bx + bz * bz;
  if (endDistSq <= rSq) {
    out.hit = false;
    out.t = 1;
    out.hitX = bx;
    out.hitZ = bz;
    return out;
  }

  const startDistSq = ax * ax + az * az;
  if (startDistSq >= rSq) {
    out.hit = true;
    out.t = 0;
    out.hitX = ax;
    out.hitZ = az;
    return out;
  }

  const dx = bx - ax;
  const dz = bz - az;
  const a = dx * dx + dz * dz;
  if (a < 1e-10) {
    out.hit = true;
    out.t = 0;
    out.hitX = ax;
    out.hitZ = az;
    return out;
  }
  const b = 2 * (ax * dx + az * dz);
  const c = startDistSq - rSq;
  const disc = Math.max(0, b * b - 4 * a * c);
  const t = Math.max(0, Math.min(1, (-b + Math.sqrt(disc)) / (2 * a)));
  out.hit = true;
  out.t = t;
  out.hitX = ax + dx * t;
  out.hitZ = az + dz * t;
  return out;
}

export class ProjectileManager {
  /**
   * @param {object} [options]
   * @param {import('../core/EventBus.js').EventBus | null} [options.bus=null]
   * @param {THREE.Scene | THREE.Group | null} [options.scene=null]
   * @param {number} [options.initialPoolSize=24]
   * @param {number} [options.maxPoolSize=48]
   * @param {number} [options.arenaRadius=16.0]
   */
  constructor({
    bus = null,
    scene = null,
    initialPoolSize = DEFAULT_POOL_SIZE,
    maxPoolSize = MAX_POOL_SIZE,
    arenaRadius = WORLD_LAYOUT.mirrorRadius,
  } = {}) {
    this._bus = bus;
    this._scene = scene;
    this._arenaRadius = arenaRadius;
    this._nextId = 1;
    this._totalSpawned = 0;
    this._totalImpacts = 0;

    // Container group holding all pre-warmed projectile visuals (never churned per shot)
    this.root = new THREE.Group();
    this.root.name = 'ProjectileManagerRoot';
    if (this._scene) {
      this._scene.add(this.root);
    }

    // Shared geometries & materials across pool (minimal draw calls & clean dispose)
    this._geometries = {
      coreSphere: new THREE.SphereGeometry(1, 10, 8),
      haloSphere: new THREE.SphereGeometry(1, 10, 8),
      shardCore: new THREE.OctahedronGeometry(1, 0),
      tailCone: new THREE.ConeGeometry(1, 1, 7, 1, false),
    };
    // Orient tail cone so apex trails behind (-Z in local space when +Z is forward)
    this._geometries.tailCone.rotateX(-Math.PI * 0.5);
    this._geometries.tailCone.translate(0, 0, -0.5);

    // Standardize all projectile MeshBasicMaterials to canonical unmapped basic program flags
    // (fog: true, transparent: true, vertexColors: false, toneMapped: true, side: THREE.FrontSide)
    // matching PlayerController (#71) so ProjectileManager adds 0 extra WebGLPrograms (Gate G9).
    this._materials = Object.create(null);
    const typeKeys = Object.keys(VISUAL_STYLES);
    for (let i = 0; i < typeKeys.length; i++) {
      const k = typeKeys[i];
      const st = VISUAL_STYLES[k];
      this._materials[k] = {
        core: new THREE.MeshBasicMaterial({
          color: new THREE.Color(st.coreColor).multiplyScalar(1.35),
          fog: true,
          transparent: true,
          opacity: 1.0,
          vertexColors: false,
          side: THREE.FrontSide,
          depthWrite: true,
          toneMapped: true,
        }),
        halo: new THREE.MeshBasicMaterial({
          color: new THREE.Color(st.haloColor).multiplyScalar(1.25),
          fog: true,
          transparent: true,
          opacity: 0.52,
          vertexColors: false,
          side: THREE.FrontSide,
          blending: THREE.AdditiveBlending,
          depthWrite: false,
          toneMapped: true,
        }),
        tail: new THREE.MeshBasicMaterial({
          color: new THREE.Color(st.tailColor).multiplyScalar(1.2),
          fog: true,
          transparent: true,
          opacity: 0.62,
          vertexColors: false,
          side: THREE.FrontSide,
          blending: THREE.AdditiveBlending,
          depthWrite: false,
          toneMapped: true,
        }),
      };
    }

    // Reusable zero-GC scratch payloads
    this._vfxPayload = {
      type: '',
      x: 0,
      y: 0,
      z: 0,
      yaw: 0,
      colorHex: '#5CEBFF',
      scale: 1,
      count: 6,
    };
    this._hitScratch = { hit: false, t: 1, hitX: 0, hitZ: 0 };
    this._activeList = [];

    this._pool = new ObjectPool(
      () => this._createProjectileSlot(),
      initialPoolSize,
      {
        maxSize: maxPoolSize,
        onAcquire: (proj, opts) => this._initProjectile(proj, opts),
        onRelease: (proj) => this._deactivateProjectile(proj),
        onDispose: (proj) => {
          if (proj.meshGroup && proj.meshGroup.parent) {
            proj.meshGroup.parent.remove(proj.meshGroup);
          }
        },
      }
    );
  }

  get activeCount() {
    return this._pool.activeCount;
  }

  get totalSpawned() {
    return this._totalSpawned;
  }

  get totalImpacts() {
    return this._totalImpacts;
  }

  /**
   * Attach root group to a Three.js Scene/Group if not provided at construction time.
   * @param {THREE.Scene | THREE.Group} scene
   */
  attachToScene(scene) {
    if (!scene || scene === this._scene) return;
    if (this.root.parent) {
      this.root.parent.remove(this.root);
    }
    this._scene = scene;
    this._scene.add(this.root);
  }

  /**
   * Update circular boundary clamp when swapping between Light Sanctuary (14m) & Shadowfell Mirror (16m).
   * @param {number} radius
   */
  setArenaRadius(radius) {
    if (Number.isFinite(radius) && radius > 1) {
      this._arenaRadius = radius;
    }
  }

  /**
   * Spawn a pooled projectile with zero heap allocations.
   *
   * @param {object} opts
   * @param {'arcane_bolt'|'fireball'|'shadow_orb'|'boss_shard'} [opts.type='arcane_bolt']
   * @param {'player'|'enemy'} [opts.team='player']
   * @param {string} [opts.ownerId='player']
   * @param {number} opts.x
   * @param {number} [opts.y=1.05]
   * @param {number} opts.z
   * @param {number} opts.dirX
   * @param {number} opts.dirZ
   * @param {number} [opts.speed]
   * @param {number} [opts.radius]
   * @param {number} [opts.aoeRadius]
   * @param {number} [opts.damage]
   * @param {number} [opts.splashDamage]
   * @param {number} [opts.poiseDamage]
   * @param {number} [opts.shieldMult]
   * @param {number} [opts.meterGain]
   * @param {number} [opts.maxRange]
   * @param {number} [opts.maxLifeSec]
   * @param {'small'|'medium'|'large'} [opts.tier]
   * @param {boolean} [opts.isCrit=false]
   * @param {number} [opts.d20Roll=0]
   * @returns {object | null} Active pooled projectile record (or null if pool exhausted)
   */
  spawn(opts) {
    const proj = this._pool.acquire(opts);
    if (proj) {
      this._totalSpawned += 1;
    }
    return proj;
  }

  /**
   * Fixed-step simulation & swept XZ line-segment CCD across world obstacles,
   * destructible crates, enemies, Boss, and Player.
   *
   * @param {number} fixedDt
   * @param {object} [ctx]
   * @param {any} [ctx.collisionSystem=null]
   * @param {Array<any>} [ctx.enemies=null]
   * @param {any} [ctx.boss=null]
   * @param {Array<any>} [ctx.destructibles=null]
   * @param {any} [ctx.player=null]
   * @param {(proj: any, enemy: any, hitX: number, hitZ: number) => void} [ctx.onHitEnemy]
   * @param {(proj: any, boss: any, hitX: number, hitZ: number) => void} [ctx.onHitBoss]
   * @param {(proj: any, prop: any, hitX: number, hitZ: number) => void} [ctx.onHitProp]
   * @param {(proj: any, hitX: number, hitZ: number) => ({ ignored?: boolean } | void)} [ctx.onHitPlayer]
   * @param {(proj: any, hitX: number, hitZ: number) => void} [ctx.onHitWorld]
   * @param {(proj: any, centerX: number, centerZ: number, directTargetId: string | null) => void} [ctx.onAoeDetonate]
   */
  fixedUpdate(fixedDt, ctx = {}) {
    if (fixedDt <= 0 || this._pool.activeCount === 0) return;

    const collisionSystem = ctx.collisionSystem || null;
    const enemies = ctx.enemies || null;
    const boss = ctx.boss || null;
    const destructibles = ctx.destructibles || null;
    const player = ctx.player || null;

    this._pool.forEachActive((proj) => {
      proj.prevX = proj.x;
      proj.prevY = proj.y;
      proj.prevZ = proj.z;

      const stepX = proj.vx * fixedDt;
      const stepZ = proj.vz * fixedDt;
      const nextX = proj.x + stepX;
      const nextZ = proj.z + stepZ;
      const stepDist = Math.hypot(stepX, stepZ);

      proj.ageSec += fixedDt;
      proj.traveled += stepDist;

      let bestT = 1.0001;
      let bestKind = null;
      let bestTarget = null;
      let bestHitX = nextX;
      let bestHitZ = nextZ;

      // 1. Arena boundary sweep
      const boundRes = intersectSegmentArenaBoundaryXZ(
        proj.prevX,
        proj.prevZ,
        nextX,
        nextZ,
        this._arenaRadius - proj.radius * 0.5,
        this._hitScratch
      );
      if (boundRes.hit && boundRes.t < bestT) {
        bestT = boundRes.t;
        bestKind = 'world';
        bestTarget = null;
        bestHitX = boundRes.hitX;
        bestHitZ = boundRes.hitZ;
      }

      // 2. Static world obstacle sweep (CollisionSystem ray/segment query)
      if (collisionSystem) {
        let obsHit = null;
        if (typeof collisionSystem.sweepSegment === 'function') {
          obsHit = collisionSystem.sweepSegment(
            proj.prevX,
            proj.prevZ,
            nextX,
            nextZ,
            proj.radius,
            COLLISION_LAYERS.WORLD
          );
        } else if (typeof collisionSystem.raycast === 'function') {
          obsHit = collisionSystem.raycast(
            proj.prevX,
            proj.prevZ,
            nextX,
            nextZ,
            COLLISION_LAYERS.WORLD
          );
        }
        if (obsHit && obsHit.hit && Number.isFinite(obsHit.t) && obsHit.t >= 0 && obsHit.t < bestT) {
          bestT = obsHit.t;
          bestKind = 'world';
          bestTarget = obsHit;
          bestHitX = Number.isFinite(obsHit.x) ? obsHit.x : proj.prevX + stepX * obsHit.t;
          bestHitZ = Number.isFinite(obsHit.z) ? obsHit.z : proj.prevZ + stepZ * obsHit.t;
        }
      }

      // 3. Entity & Destructible sweeps (team-filtered)
      if (proj.team === PROJECTILE_TEAMS.PLAYER) {
        // 3a. Destructible crates
        if (destructibles && destructibles.length > 0) {
          for (let i = 0; i < destructibles.length; i++) {
            const prop = destructibles[i];
            if (!prop || prop.broken || prop.destroyed || prop.hp <= 0) continue;
            const px = prop.position ? prop.position.x : prop.x;
            const pz = prop.position ? prop.position.z : prop.z;
            if (!Number.isFinite(px) || !Number.isFinite(pz)) continue;
            const pr = prop.colliderRadius ?? prop.radius ?? 0.58;
            const res = intersectSegmentCircleXZ(
              proj.prevX,
              proj.prevZ,
              nextX,
              nextZ,
              px,
              pz,
              proj.radius + pr,
              this._hitScratch
            );
            if (res.hit && res.t < bestT) {
              bestT = res.t;
              bestKind = 'prop';
              bestTarget = prop;
              bestHitX = res.hitX;
              bestHitZ = res.hitZ;
            }
          }
        }

        // 3b. Enemies
        if (enemies && enemies.length > 0) {
          for (let i = 0; i < enemies.length; i++) {
            const enemy = enemies[i];
            if (!enemy || enemy.isDead || enemy.alive === false || enemy.hp <= 0) continue;
            const ex = enemy.position ? enemy.position.x : enemy.x;
            const ez = enemy.position ? enemy.position.z : enemy.z;
            if (!Number.isFinite(ex) || !Number.isFinite(ez)) continue;
            const er = enemy.colliderRadius ?? enemy.radius ?? 0.55;
            const res = intersectSegmentCircleXZ(
              proj.prevX,
              proj.prevZ,
              nextX,
              nextZ,
              ex,
              ez,
              proj.radius + er,
              this._hitScratch
            );
            if (res.hit && res.t < bestT) {
              bestT = res.t;
              bestKind = 'enemy';
              bestTarget = enemy;
              bestHitX = res.hitX;
              bestHitZ = res.hitZ;
            }
          }
        }

        // 3c. Boss (uses shieldRadius when Voronoi barrier is active!)
        if (boss && !boss.isDefeated && boss.alive !== false && (boss.hp === undefined || boss.hp > 0)) {
          const bx = boss.position ? boss.position.x : boss.x;
          const bz = boss.position ? boss.position.z : boss.z;
          if (Number.isFinite(bx) && Number.isFinite(bz)) {
            const hasShield = Number.isFinite(boss.shieldHp) && boss.shieldHp > 0;
            const br = hasShield
              ? (boss.shieldRadius ?? COMBAT_CONFIG.boss.shieldRadius)
              : (boss.colliderRadius ?? boss.radius ?? COMBAT_CONFIG.boss.colliderRadius);
            const res = intersectSegmentCircleXZ(
              proj.prevX,
              proj.prevZ,
              nextX,
              nextZ,
              bx,
              bz,
              proj.radius + br,
              this._hitScratch
            );
            if (res.hit && res.t < bestT) {
              bestT = res.t;
              bestKind = 'boss';
              bestTarget = boss;
              bestHitX = res.hitX;
              bestHitZ = res.hitZ;
            }
          }
        }
      } else if (proj.team === PROJECTILE_TEAMS.ENEMY && player && !proj.dodgedByPlayer) {
        const px = player.position ? player.position.x : player.x;
        const pz = player.position ? player.position.z : player.z;
        if (Number.isFinite(px) && Number.isFinite(pz)) {
          const pr = player.radius ?? player.colliderRadius ?? 0.48;
          const res = intersectSegmentCircleXZ(
            proj.prevX,
            proj.prevZ,
            nextX,
            nextZ,
            px,
            pz,
            proj.radius + pr,
            this._hitScratch
          );
          if (res.hit && res.t < bestT) {
            bestT = res.t;
            bestKind = 'player';
            bestTarget = player;
            bestHitX = res.hitX;
            bestHitZ = res.hitZ;
          }
        }
      }

      // 4. Resolve hit or advance position
      if (bestKind !== null) {
        proj.x = bestHitX;
        proj.z = bestHitZ;

        if (bestKind === 'player') {
          const playerRes = ctx.onHitPlayer?.(proj, bestHitX, bestHitZ);
          if (playerRes && playerRes.ignored) {
            // Player dodge-rolled cleanly through the Shadow Orb! Let orb pass harmlessly.
            proj.dodgedByPlayer = true;
            proj.x = nextX;
            proj.z = nextZ;
            return;
          }
        }

        this._totalImpacts += 1;
        this._emitImpactVfx(proj, bestHitX, proj.y, bestHitZ);

        let directTargetId = null;
        if (bestKind === 'enemy') {
          directTargetId = bestTarget.id ?? null;
          ctx.onHitEnemy?.(proj, bestTarget, bestHitX, bestHitZ);
        } else if (bestKind === 'boss') {
          directTargetId = bestTarget.id ?? COMBAT_CONFIG.boss.id;
          ctx.onHitBoss?.(proj, bestTarget, bestHitX, bestHitZ);
        } else if (bestKind === 'prop') {
          directTargetId = bestTarget.id ?? null;
          ctx.onHitProp?.(proj, bestTarget, bestHitX, bestHitZ);
        } else if (bestKind === 'world') {
          ctx.onHitWorld?.(proj, bestHitX, bestHitZ);
        }

        if (proj.aoeRadius > 0) {
          ctx.onAoeDetonate?.(proj, bestHitX, bestHitZ, directTargetId);
        }

        this._pool.release(proj);
        return;
      }

      proj.x = nextX;
      proj.z = nextZ;

      // 5. Lifetime / range expiration
      if (proj.ageSec >= proj.maxLifeSec || proj.traveled >= proj.maxRange) {
        if (proj.aoeRadius > 0 && proj.type === PROJECTILE_TYPES.FIREBALL) {
          this._emitImpactVfx(proj, proj.x, proj.y, proj.z);
          ctx.onAoeDetonate?.(proj, proj.x, proj.z, null);
        }
        this._pool.release(proj);
      }
    });
  }

  /**
   * Render-frame presentation update: interpolates mesh transforms with `alpha`,
   * drives core spin/pulse visuals, and emits throttled glowing trail VFX events.
   *
   * @param {number} realDt
   * @param {number} scaledDt
   * @param {number} [alpha=1]
   */
  update(realDt, scaledDt, alpha = 1) {
    if (this._pool.activeCount === 0) return;
    const t = Math.max(0, Math.min(1, alpha));
    const dt = scaledDt >= 0 ? scaledDt : realDt;

    this._pool.forEachActive((proj) => {
      const rx = proj.prevX + (proj.x - proj.prevX) * t;
      const rz = proj.prevZ + (proj.z - proj.prevZ) * t;
      proj.spinPhase += dt * proj.style.spinSpeed;
      const bobY = Math.sin(proj.spinPhase * 0.7) * proj.style.bobAmp;
      const ry = proj.y + bobY;

      const group = proj.meshGroup;
      group.position.set(rx, ry, rz);
      group.rotation.set(0, proj.yaw, 0);

      // Spin core & pulse outer glow corona
      proj.coreMesh.rotation.x = proj.spinPhase;
      proj.coreMesh.rotation.y = proj.spinPhase * 1.3;
      const pulse = 1.0 + Math.sin(proj.spinPhase * 2.1) * 0.12;
      const hs = proj.style.haloScale * proj.visualScale * pulse;
      proj.haloMesh.scale.set(hs, hs, hs);

      // Trail emitter (zero-GC reused payload)
      proj.trailTimer += dt;
      if (proj.trailTimer >= proj.style.trailIntervalSec) {
        proj.trailTimer -= proj.style.trailIntervalSec;
        if (this._bus) {
          this._vfxPayload.type = proj.style.trailVfx;
          this._vfxPayload.x = rx - proj.dirX * 0.25;
          this._vfxPayload.y = ry;
          this._vfxPayload.z = rz - proj.dirZ * 0.25;
          this._vfxPayload.yaw = proj.yaw;
          this._vfxPayload.colorHex = proj.style.haloColor;
          this._vfxPayload.scale = proj.visualScale * (proj.type === PROJECTILE_TYPES.FIREBALL ? 1.15 : 0.75);
          this._vfxPayload.count = proj.type === PROJECTILE_TYPES.FIREBALL ? 3 : 2;
          this._bus.emit(EVENTS.VFX_SPAWN, this._vfxPayload);
        }
      }
    });
  }

  /**
   * Snapshot active projectiles into a reusable array (read-only inspection / telemetry).
   * @returns {Array<any>}
   */
  getActiveProjectiles() {
    this._activeList.length = 0;
    this._pool.forEachActive((proj) => {
      this._activeList.push(proj);
    });
    return this._activeList;
  }

  /**
   * Immediately deactivate all in-flight projectiles (on portal swap, death, or reset).
   */
  clearAll() {
    this._pool.releaseAll();
  }

  reset() {
    this.clearAll();
    this._totalSpawned = 0;
    this._totalImpacts = 0;
  }

  dispose() {
    this._pool.dispose();
    if (this.root.parent) {
      this.root.parent.remove(this.root);
    }

    const geoKeys = Object.keys(this._geometries);
    for (let i = 0; i < geoKeys.length; i++) {
      this._geometries[geoKeys[i]].dispose();
    }

    const matKeys = Object.keys(this._materials);
    for (let i = 0; i < matKeys.length; i++) {
      const m = this._materials[matKeys[i]];
      m.core.dispose();
      m.halo.dispose();
      m.tail.dispose();
    }
  }

  // --------------------------------------------------------------------------
  // Pool Lifecycle & Visuals
  // --------------------------------------------------------------------------

  _createProjectileSlot() {
    const group = new THREE.Group();
    group.visible = false;

    const defaultMats = this._materials[PROJECTILE_TYPES.ARCANE_BOLT];
    const coreMesh = new THREE.Mesh(this._geometries.coreSphere, defaultMats.core);
    const haloMesh = new THREE.Mesh(this._geometries.haloSphere, defaultMats.halo);
    const tailMesh = new THREE.Mesh(this._geometries.tailCone, defaultMats.tail);

    coreMesh.frustumCulled = false;
    haloMesh.frustumCulled = false;
    tailMesh.frustumCulled = false;

    group.add(coreMesh);
    group.add(haloMesh);
    group.add(tailMesh);
    this.root.add(group);

    return {
      id: 0,
      active: false,
      type: PROJECTILE_TYPES.ARCANE_BOLT,
      team: PROJECTILE_TEAMS.PLAYER,
      ownerId: 'player',
      x: 0,
      y: 1.05,
      z: 0,
      prevX: 0,
      prevY: 1.05,
      prevZ: 0,
      dirX: 0,
      dirZ: -1,
      yaw: Math.PI,
      vx: 0,
      vz: 0,
      speed: 16.5,
      radius: 0.35,
      aoeRadius: 0,
      damage: 18,
      splashDamage: 0,
      poiseDamage: 14,
      shieldMult: 1.25,
      meterGain: 10,
      tier: 'small',
      isCrit: false,
      d20Roll: 0,
      maxRange: 15.0,
      traveled: 0,
      ageSec: 0,
      maxLifeSec: 0.95,
      trailTimer: 0,
      spinPhase: 0,
      visualScale: 1.0,
      dodgedByPlayer: false,
      style: VISUAL_STYLES[PROJECTILE_TYPES.ARCANE_BOLT],
      meshGroup: group,
      coreMesh,
      haloMesh,
      tailMesh,
    };
  }

  _initProjectile(proj, opts = {}) {
    const type = VISUAL_STYLES[opts.type] ? opts.type : PROJECTILE_TYPES.ARCANE_BOLT;
    const style = VISUAL_STYLES[type];
    const isPlayerType =
      type === PROJECTILE_TYPES.ARCANE_BOLT || type === PROJECTILE_TYPES.FIREBALL;

    // Default stats from frozen gameConfig.js
    const quickCfg = COMBAT_CONFIG.playerActions.spellQuick;
    const chargedCfg = COMBAT_CONFIG.playerActions.spellCharged;
    const houndCfg = COMBAT_CONFIG.enemies.shadow_drake_hound;
    const bossVolley = COMBAT_CONFIG.boss.moves.arcaneVolley;

    let defSpeed = quickCfg.projectileSpeed;
    let defRadius = quickCfg.projectileRadius;
    let defAoe = 0;
    let defDamage = quickCfg.damage;
    let defSplash = 0;
    let defPoise = quickCfg.poiseDamage;
    let defShieldMult = quickCfg.shieldMult;
    let defMeter = quickCfg.meterGain;
    let defMaxRange = quickCfg.maxRange;
    let defLife = quickCfg.lifetimeSec;
    let defTier = quickCfg.tier;

    if (type === PROJECTILE_TYPES.FIREBALL) {
      defSpeed = chargedCfg.projectileSpeed;
      defRadius = chargedCfg.projectileRadius;
      defAoe = chargedCfg.aoeRadius;
      defDamage = chargedCfg.damage;
      defSplash = chargedCfg.splashDamage;
      defPoise = chargedCfg.poiseDamage;
      defShieldMult = chargedCfg.shieldMult;
      defMeter = chargedCfg.meterGain;
      defMaxRange = chargedCfg.maxRange;
      defLife = chargedCfg.lifetimeSec;
      defTier = chargedCfg.tier;
    } else if (type === PROJECTILE_TYPES.SHADOW_ORB) {
      defSpeed = houndCfg.projectileSpeed;
      defRadius = houndCfg.projectileRadius;
      defDamage = houndCfg.attackDamage;
      defPoise = 10;
      defShieldMult = 1.0;
      defMeter = 0;
      defMaxRange = 16.0;
      defLife = 2.0;
      defTier = 'small';
    } else if (type === PROJECTILE_TYPES.BOSS_SHARD) {
      defSpeed = bossVolley.shardSpeedP1;
      defRadius = 0.36;
      defDamage = bossVolley.damage;
      defPoise = 15;
      defShieldMult = 1.0;
      defMeter = 0;
      defMaxRange = 18.0;
      defLife = 2.0;
      defTier = 'medium';
    }

    const rawDx = Number.isFinite(opts.dirX) ? opts.dirX : 0;
    const rawDz = Number.isFinite(opts.dirZ) ? opts.dirZ : -1;
    const len = Math.hypot(rawDx, rawDz);
    const dirX = len > 1e-6 ? rawDx / len : 0;
    const dirZ = len > 1e-6 ? rawDz / len : -1;

    proj.id = this._nextId++;
    proj.active = true;
    proj.type = type;
    proj.team = opts.team || (isPlayerType ? PROJECTILE_TEAMS.PLAYER : PROJECTILE_TEAMS.ENEMY);
    proj.ownerId = opts.ownerId || (proj.team === PROJECTILE_TEAMS.PLAYER ? 'player' : 'enemy');
    proj.x = Number.isFinite(opts.x) ? opts.x : 0;
    proj.y = Number.isFinite(opts.y) ? opts.y : 1.05;
    proj.z = Number.isFinite(opts.z) ? opts.z : 0;
    // Reset interpolation baseline cleanly so newly acquired slots never streak from old coords
    proj.prevX = proj.x;
    proj.prevY = proj.y;
    proj.prevZ = proj.z;

    proj.dirX = dirX;
    proj.dirZ = dirZ;
    proj.yaw = Math.atan2(dirX, dirZ);
    proj.speed = Number.isFinite(opts.speed) ? opts.speed : defSpeed;
    proj.vx = dirX * proj.speed;
    proj.vz = dirZ * proj.speed;

    proj.radius = Number.isFinite(opts.radius) ? opts.radius : defRadius;
    proj.aoeRadius = Number.isFinite(opts.aoeRadius) ? opts.aoeRadius : defAoe;
    proj.damage = Number.isFinite(opts.damage) ? opts.damage : defDamage;
    proj.splashDamage = Number.isFinite(opts.splashDamage) ? opts.splashDamage : defSplash;
    proj.poiseDamage = Number.isFinite(opts.poiseDamage) ? opts.poiseDamage : defPoise;
    proj.shieldMult = Number.isFinite(opts.shieldMult) ? opts.shieldMult : defShieldMult;
    proj.meterGain = Number.isFinite(opts.meterGain) ? opts.meterGain : defMeter;
    proj.tier = opts.tier || defTier;
    proj.isCrit = Boolean(opts.isCrit);
    proj.d20Roll = Number.isFinite(opts.d20Roll) ? opts.d20Roll : 0;

    proj.maxRange = Number.isFinite(opts.maxRange) ? opts.maxRange : defMaxRange;
    proj.traveled = 0;
    proj.ageSec = 0;
    proj.maxLifeSec = Number.isFinite(opts.maxLifeSec) ? opts.maxLifeSec : defLife;
    proj.trailTimer = 0;
    proj.spinPhase = 0;
    proj.visualScale = Number.isFinite(opts.scale) ? opts.scale : 1.0;
    proj.dodgedByPlayer = false;
    proj.style = style;

    // Apply shared geometry & material references (zero GPU allocations!)
    const mats = this._materials[type];
    const isShard = type === PROJECTILE_TYPES.BOSS_SHARD;
    proj.coreMesh.geometry = isShard ? this._geometries.shardCore : this._geometries.coreSphere;
    proj.coreMesh.material = mats.core;
    proj.haloMesh.material = mats.halo;
    proj.tailMesh.material = mats.tail;

    const cs = style.coreScale * proj.visualScale;
    const hs = style.haloScale * proj.visualScale;
    proj.coreMesh.scale.set(cs, cs, isShard ? cs * 1.85 : cs);
    proj.haloMesh.scale.set(hs, hs, isShard ? hs * 1.4 : hs);
    proj.tailMesh.scale.set(
      style.tailRadius * proj.visualScale,
      style.tailRadius * proj.visualScale,
      style.tailLength * proj.visualScale
    );

    proj.meshGroup.position.set(proj.x, proj.y, proj.z);
    proj.meshGroup.rotation.set(0, proj.yaw, 0);
    proj.meshGroup.visible = true;
  }

  _deactivateProjectile(proj) {
    proj.active = false;
    proj.meshGroup.visible = false;
    proj.meshGroup.position.set(0, -100, 0);
  }

  _emitImpactVfx(proj, x, y, z) {
    if (!this._bus) return;

    if (proj.type === PROJECTILE_TYPES.FIREBALL) {
      // Acornia Charged Fireball: Translucent Fresnel explosion dome + golden painterly shockwave ring + smoke
      this._vfxPayload.type = 'explosion_dome';
      this._vfxPayload.x = x;
      this._vfxPayload.y = Math.max(0.15, y * 0.4);
      this._vfxPayload.z = z;
      this._vfxPayload.yaw = proj.yaw;
      this._vfxPayload.colorHex = PALETTES.ui.critGold;
      this._vfxPayload.scale = proj.aoeRadius || 2.6;
      this._vfxPayload.count = 18;
      this._bus.emit(EVENTS.VFX_SPAWN, this._vfxPayload);

      this._vfxPayload.type = 'shockwave_ring';
      this._vfxPayload.y = 0.06;
      this._vfxPayload.colorHex = PALETTES.ui.critGold;
      this._vfxPayload.scale = proj.aoeRadius || 2.6;
      this._vfxPayload.count = 1;
      this._bus.emit(EVENTS.VFX_SPAWN, this._vfxPayload);
    } else {
      this._vfxPayload.type = proj.style.impactVfx;
      this._vfxPayload.x = x;
      this._vfxPayload.y = y;
      this._vfxPayload.z = z;
      this._vfxPayload.yaw = proj.yaw;
      this._vfxPayload.colorHex = proj.style.haloColor;
      this._vfxPayload.scale = proj.visualScale;
      this._vfxPayload.count = 10;
      this._bus.emit(EVENTS.VFX_SPAWN, this._vfxPayload);
    }
  }
}
