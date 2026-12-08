/**
 * Queued-transition Hierarchical Finite State Machine (HFSM) with:
 * - Hierarchical superstates (clean LCA exit/enter traversal)
 * - Centralized shared exits (e.g. Dead / Staggered / Phase2 / HitReact) evaluated
 *   at the top of every tick so no state can forget critical exits
 * - Per-state min-time-in-state guards (`minTimeSec`)
 * - Zero-allocation enter/exit distance hysteresis (`HysteresisGate`)
 * - Zero-allocation volume-preserving `SquashSpring` for combat/AI recoil
 *
 * Strictly zero hot-loop heap allocations inside `tick()` / `request()`.
 */

/**
 * Reusable enter/exit squared-distance hysteresis gate to eliminate state flicker
 * around range thresholds (e.g., enter aggro at 10.5m, exit aggro at 15.0m).
 */
export class HysteresisGate {
  /**
   * @param {number} enterDist Distance threshold to become active (<= enterDist)
   * @param {number} exitDist Distance threshold to become inactive (>= exitDist)
   * @param {boolean} [initialActive=false]
   */
  constructor(enterDist, exitDist, initialActive = false) {
    this.enterDist = enterDist;
    this.exitDist = Math.max(enterDist, exitDist);
    this.enterDistSq = this.enterDist * this.enterDist;
    this.exitDistSq = this.exitDist * this.exitDist;
    this.active = Boolean(initialActive);
  }

  /**
   * Evaluate squared distance against hysteresis thresholds (zero allocation).
   * @param {number} distSq
   * @returns {boolean} Current active state after hysteresis evaluation
   */
  evaluateSq(distSq) {
    if (this.active) {
      if (distSq >= this.exitDistSq) {
        this.active = false;
      }
    } else if (distSq <= this.enterDistSq) {
      this.active = true;
    }
    return this.active;
  }

  /**
   * Evaluate Euclidean distance against hysteresis thresholds.
   * @param {number} dist
   * @returns {boolean}
   */
  evaluate(dist) {
    return this.evaluateSq(dist * dist);
  }

  /**
   * Update thresholds without allocating a new instance.
   * @param {number} enterDist
   * @param {number} exitDist
   */
  setThresholds(enterDist, exitDist) {
    this.enterDist = enterDist;
    this.exitDist = Math.max(enterDist, exitDist);
    this.enterDistSq = this.enterDist * this.enterDist;
    this.exitDistSq = this.exitDist * this.exitDist;
  }

  /**
   * Reset gate state cleanly.
   * @param {boolean} [active=false]
   */
  reset(active = false) {
    this.active = Boolean(active);
  }
}

/**
 * Pure helper for inline distance hysteresis without allocating a gate object.
 * @param {number} distSq
 * @param {boolean} isActive
 * @param {number} enterDistSq
 * @param {number} exitDistSq
 * @returns {boolean}
 */
export function evaluateHysteresisSq(distSq, isActive, enterDistSq, exitDistSq) {
  if (isActive) {
    return distSq < exitDistSq;
  }
  return distSq <= enterDistSq;
}

/**
 * Volume-preserving 2nd-order spring-damper for AI/combat anticipation & recoil
 * squash-and-stretch. Always applied strictly to `animPivot` (never physics root),
 * snaps cleanly back to `(1, 1, 1)` with zero steady-state drift and zero GC.
 */
export class SquashSpring {
  /**
   * @param {number} [stiffness=380]
   * @param {number} [damping=18]
   */
  constructor(stiffness = 380, damping = 18) {
    this.stiffness = stiffness;
    this.damping = damping;
    this.sx = 1;
    this.sy = 1;
    this.sz = 1;
    this.vx = 0;
    this.vy = 0;
    this.vz = 0;
    this.tx = 1;
    this.ty = 1;
    this.tz = 1;
    this._settled = true;
  }

  /**
   * Apply an instant scale deformation impulse that springs back to `(1, 1, 1)`.
   * @param {number} sx
   * @param {number} sy
   * @param {number} sz
   */
  impulse(sx, sy, sz) {
    this.sx = sx;
    this.sy = sy;
    this.sz = sz;
    this.vx = 0;
    this.vy = 0;
    this.vz = 0;
    this.tx = 1;
    this.ty = 1;
    this.tz = 1;
    this._settled = false;
  }

  /**
   * Volume-preserving vertical squash impulse (`sx = sz = 1 / sqrt(sy)`).
   * @param {number} sy
   */
  impulseY(sy) {
    const clampedY = Math.max(0.45, Math.min(1.65, sy));
    const xz = 1 / Math.sqrt(clampedY);
    this.impulse(xz, clampedY, xz);
  }

  /**
   * Set sustained target deformation (e.g., crouch coil during windup).
   * @param {number} sx
   * @param {number} sy
   * @param {number} sz
   */
  setTarget(sx, sy, sz) {
    this.tx = sx;
    this.ty = sy;
    this.tz = sz;
    this._settled = false;
  }

  /**
   * Advance spring with semi-implicit Euler + sub-stepping for stability.
   * @param {number} dt Seconds
   */
  update(dt) {
    if (this._settled || dt <= 0) return;

    const clampedDt = dt > 0.05 ? 0.05 : dt;
    const steps = clampedDt > 0.025 ? 2 : 1;
    const h = clampedDt / steps;
    const k = this.stiffness;
    const d = this.damping;

    for (let s = 0; s < steps; s++) {
      const fx = -k * (this.sx - this.tx) - d * this.vx;
      const fy = -k * (this.sy - this.ty) - d * this.vy;
      const fz = -k * (this.sz - this.tz) - d * this.vz;

      this.vx += fx * h;
      this.vy += fy * h;
      this.vz += fz * h;

      this.sx += this.vx * h;
      this.sy += this.vy * h;
      this.sz += this.vz * h;
    }

    // Clamp to safe visual bounds so extreme impulses never invert meshes
    if (this.sx < 0.35) this.sx = 0.35;
    else if (this.sx > 1.85) this.sx = 1.85;
    if (this.sy < 0.35) this.sy = 0.35;
    else if (this.sy > 1.85) this.sy = 1.85;
    if (this.sz < 0.35) this.sz = 0.35;
    else if (this.sz > 1.85) this.sz = 1.85;

    const dx = Math.abs(this.sx - this.tx);
    const dy = Math.abs(this.sy - this.ty);
    const dz = Math.abs(this.sz - this.tz);
    const velSq = this.vx * this.vx + this.vy * this.vy + this.vz * this.vz;

    if (dx < 0.0018 && dy < 0.0018 && dz < 0.0018 && velSq < 0.0003) {
      this.sx = this.tx;
      this.sy = this.ty;
      this.sz = this.tz;
      this.vx = 0;
      this.vy = 0;
      this.vz = 0;
      this._settled = true;
    }
  }

  /**
   * Copy current spring scale directly onto a Three.js Object3D scale vector.
   * @param {import('three').Object3D | null | undefined} pivot
   */
  applyTo(pivot) {
    if (pivot && pivot.scale) {
      pivot.scale.set(this.sx, this.sy, this.sz);
    }
  }

  /**
   * Immediately reset to exact neutral `(1, 1, 1)` with zero velocity.
   */
  reset() {
    this.sx = 1;
    this.sy = 1;
    this.sz = 1;
    this.vx = 0;
    this.vy = 0;
    this.vz = 0;
    this.tx = 1;
    this.ty = 1;
    this.tz = 1;
    this._settled = true;
  }
}

/**
 * Queued-transition Hierarchical Finite State Machine (HFSM).
 *
 * Usage:
 * ```js
 * const fsm = new StateMachine({
 *   states: {
 *     COMBAT: { onEnter(ctx) {}, onExit(ctx) {} },
 *     CHASE:  { parent: 'COMBAT', minTimeSec: 0.35, onUpdate(ctx, dt, fsm) {} },
 *     STAGGERED: { onEnter(ctx) {}, onUpdate(ctx, dt, fsm) {} },
 *     DEAD: { onEnter(ctx) {} },
 *   },
 *   sharedExits: [
 *     { target: 'DEAD', priority: 100, guard: (ctx) => ctx.hp <= 0 },
 *     { target: 'STAGGERED', priority: 80, guard: (ctx) => ctx.poise <= 0 && !ctx.staggered },
 *   ],
 * });
 * ```
 */
export class StateMachine {
  /**
   * @param {object} [options]
   * @param {Record<string, object>} [options.states] Map of stateName -> state definition
   * @param {Array<{ target: string, guard: (ctx: any, fsm: StateMachine) => boolean, priority?: number, allowReenter?: boolean, payload?: any }>} [options.sharedExits]
   * @param {(prev: string | null, next: string, ctx: any) => void} [options.onTransition]
   */
  constructor({ states = null, sharedExits = null, onTransition = null } = {}) {
    /** @type {Map<string, object>} */
    this._states = new Map();
    /** @type {Array<{ target: string, guard: Function, priority: number, allowReenter: boolean, payload: any }>} */
    this._sharedExits = [];
    this._onTransition = typeof onTransition === 'function' ? onTransition : null;

    this._current = null;
    this._currentName = null;
    this._prevName = null;
    this._timeInState = 0;
    this._totalTransitions = 0;
    this._chainsBuilt = false;

    // Single pre-allocated queued transition slot (zero GC!)
    this._hasPending = false;
    this._pendingTarget = null;
    this._pendingPayload = null;
    this._pendingPriority = -Infinity;
    this._pendingForce = false;
    this._pendingAllowReenter = false;

    if (states) {
      const names = Object.keys(states);
      for (let i = 0; i < names.length; i++) {
        this.addState(names[i], states[names[i]]);
      }
    }

    if (Array.isArray(sharedExits)) {
      for (let i = 0; i < sharedExits.length; i++) {
        this.addSharedExit(sharedExits[i]);
      }
    }

    this._rebuildHierarchyChains();
  }

  get state() {
    return this._currentName;
  }

  get prevState() {
    return this._prevName;
  }

  get timeInState() {
    return this._timeInState;
  }

  get totalTransitions() {
    return this._totalTransitions;
  }

  get hasPendingTransition() {
    return this._hasPending;
  }

  /**
   * Register a state definition.
   * @param {string} name
   * @param {object} [def]
   * @returns {StateMachine}
   */
  addState(name, def = {}) {
    const entry = {
      name,
      parent: def.parent || null,
      minTimeSec: Number.isFinite(def.minTimeSec) ? Math.max(0, def.minTimeSec) : 0,
      lockSharedExits: Boolean(def.lockSharedExits),
      onEnter: typeof def.onEnter === 'function' ? def.onEnter : null,
      onUpdate: typeof def.onUpdate === 'function' ? def.onUpdate : null,
      onExit: typeof def.onExit === 'function' ? def.onExit : null,
      // Pre-computed root-to-leaf ancestor chain (populated by _rebuildHierarchyChains)
      _chain: [],
    };
    this._states.set(name, entry);
    this._chainsBuilt = false;
    return this;
  }

  /**
   * Register a global/shared exit evaluated at the top of every `tick()`.
   * Shared exits are kept sorted descending by priority.
   * @param {object} exitDef
   * @returns {StateMachine}
   */
  addSharedExit(exitDef) {
    if (!exitDef || !exitDef.target || typeof exitDef.guard !== 'function') {
      throw new TypeError('StateMachine sharedExit requires { target, guard }');
    }
    this._sharedExits.push({
      target: exitDef.target,
      guard: exitDef.guard,
      priority: Number.isFinite(exitDef.priority) ? exitDef.priority : 50,
      allowReenter: Boolean(exitDef.allowReenter),
      payload: exitDef.payload !== undefined ? exitDef.payload : null,
    });
    this._sharedExits.sort((a, b) => b.priority - a.priority);
    return this;
  }

  /**
   * Start the HFSM in `initialState`, running root->leaf `onEnter` hooks.
   * @param {string} initialState
   * @param {any} [context=null]
   * @param {any} [payload=null]
   */
  start(initialState, context = null, payload = null) {
    if (!this._chainsBuilt) {
      this._rebuildHierarchyChains();
    }
    const target = this._states.get(initialState);
    if (!target) {
      throw new Error(`StateMachine.start: unknown state "${initialState}"`);
    }

    this._clearPending();
    this._prevName = null;
    this._current = target;
    this._currentName = target.name;
    this._timeInState = 0;
    this._totalTransitions = 0;

    const chain = target._chain;
    for (let i = 0; i < chain.length; i++) {
      const node = chain[i];
      if (node.onEnter) {
        node.onEnter(context, this, payload);
      }
    }

    if (this._onTransition) {
      this._onTransition(null, target.name, context);
    }
  }

  /**
   * Queue a transition to `nextState`. Applied cleanly once per tick after `onUpdate`
   * finishes (zero mid-callback mutation!). Respects `minTimeSec` unless `force=true`.
   *
   * @param {string} nextState
   * @param {any} [payload=null]
   * @param {number} [priority=0]
   * @param {boolean} [force=false]
   * @param {boolean} [allowReenter=false]
   * @returns {boolean} True if queued
   */
  request(nextState, payload = null, priority = 0, force = false, allowReenter = false) {
    if (!this._states.has(nextState)) {
      return false;
    }
    if (!allowReenter && nextState === this._currentName) {
      return false;
    }
    if (!force && this._current && this._timeInState < this._current.minTimeSec) {
      return false;
    }

    if (this._hasPending) {
      // Forced requests beat non-forced; otherwise higher or equal priority wins
      if (this._pendingForce && !force) return false;
      if (this._pendingForce === force && priority < this._pendingPriority) return false;
    }

    this._hasPending = true;
    this._pendingTarget = nextState;
    this._pendingPayload = payload;
    this._pendingPriority = priority;
    this._pendingForce = force;
    this._pendingAllowReenter = allowReenter;
    return true;
  }

  /**
   * Alias for `request()` for ergonomic callers.
   */
  transition(nextState, payload = null, priority = 0, force = false, allowReenter = false) {
    return this.request(nextState, payload, priority, force, allowReenter);
  }

  /**
   * Force an immediate transition outside `tick()` (e.g., QA staging hooks or damage interrupts).
   * @param {string} nextState
   * @param {any} [context=null]
   * @param {any} [payload=null]
   * @param {boolean} [allowReenter=false]
   * @returns {boolean}
   */
  forceTransition(nextState, context = null, payload = null, allowReenter = false) {
    if (!this._chainsBuilt) {
      this._rebuildHierarchyChains();
    }
    const target = this._states.get(nextState);
    if (!target) return false;
    if (!allowReenter && nextState === this._currentName) return false;
    this._clearPending();
    this._applyTransition(target, context, payload);
    return true;
  }

  /**
   * Check whether the machine is currently in `stateName` OR any child of `stateName`.
   * Zero allocations (walks pre-built ancestor array).
   * @param {string} stateName
   * @returns {boolean}
   */
  isIn(stateName) {
    if (!this._current) return false;
    if (this._currentName === stateName) return true;
    const chain = this._current._chain;
    for (let i = 0; i < chain.length - 1; i++) {
      if (chain[i].name === stateName) return true;
    }
    return false;
  }

  /**
   * Advance the HFSM by `dt` seconds (strictly zero heap allocations):
   * 1. Evaluate centralized shared exits (Dead / Staggered / Phase2 / HitReact) first.
   * 2. If a shared exit fires, transition immediately before running stale state logic.
   * 3. Otherwise advance `timeInState` and invoke root->leaf `onUpdate(ctx, dt, fsm)`.
   * 4. Apply any transition queued during `onUpdate`.
   *
   * @param {number} dt
   * @param {any} [context=null]
   */
  tick(dt, context = null) {
    if (!this._current) return;
    if (!this._chainsBuilt) {
      this._rebuildHierarchyChains();
    }

    // Step 1: Evaluate shared exits centrally (highest priority first)
    if (!this._current.lockSharedExits && this._sharedExits.length > 0) {
      for (let i = 0; i < this._sharedExits.length; i++) {
        const exitDef = this._sharedExits[i];
        if (!exitDef.allowReenter && exitDef.target === this._currentName) {
          continue;
        }
        if (exitDef.guard(context, this)) {
          const target = this._states.get(exitDef.target);
          if (target) {
            this._clearPending();
            this._applyTransition(target, context, exitDef.payload);
            return;
          }
        }
      }
    }

    // Step 2: Advance time and run active hierarchy updates (parent -> child)
    if (dt > 0) {
      this._timeInState += dt;
    }

    const chain = this._current._chain;
    for (let i = 0; i < chain.length; i++) {
      const node = chain[i];
      if (node.onUpdate) {
        node.onUpdate(context, dt, this);
      }
    }

    // Step 3: Commit any queued transition cleanly after all updates finish
    if (this._hasPending) {
      const targetName = this._pendingTarget;
      const payload = this._pendingPayload;
      const force = this._pendingForce;
      const allowReenter = this._pendingAllowReenter;
      this._clearPending();

      if (allowReenter || targetName !== this._currentName) {
        if (force || this._timeInState >= this._current.minTimeSec) {
          const target = this._states.get(targetName);
          if (target) {
            this._applyTransition(target, context, payload);
          }
        }
      }
    }
  }

  /**
   * Cleanly reset the HFSM (for ObjectPool reuse or game replay reset).
   * Runs `onExit` on active chain, then optionally starts `initialState`.
   * @param {string | null} [initialState=null]
   * @param {any} [context=null]
   * @param {any} [payload=null]
   */
  reset(initialState = null, context = null, payload = null) {
    this._clearPending();
    if (this._current) {
      const chain = this._current._chain;
      for (let i = chain.length - 1; i >= 0; i--) {
        if (chain[i].onExit) {
          chain[i].onExit(context, this);
        }
      }
    }
    this._current = null;
    this._currentName = null;
    this._prevName = null;
    this._timeInState = 0;
    this._totalTransitions = 0;

    if (initialState !== null) {
      this.start(initialState, context, payload);
    }
  }

  _clearPending() {
    this._hasPending = false;
    this._pendingTarget = null;
    this._pendingPayload = null;
    this._pendingPriority = -Infinity;
    this._pendingForce = false;
    this._pendingAllowReenter = false;
  }

  _applyTransition(target, context, payload) {
    const prev = this._current;
    const prevName = this._currentName;

    // Find lowest common ancestor index between prev._chain and target._chain
    let lcaLen = 0;
    if (prev && prev !== target) {
      const a = prev._chain;
      const b = target._chain;
      const minLen = a.length < b.length ? a.length : b.length;
      while (lcaLen < minLen && a[lcaLen] === b[lcaLen]) {
        lcaLen += 1;
      }
    }

    // Exit leaf -> LCA (exclusive)
    if (prev) {
      const prevChain = prev._chain;
      const stopIdx = prev === target ? prevChain.length - 1 : lcaLen;
      for (let i = prevChain.length - 1; i >= stopIdx; i--) {
        const node = prevChain[i];
        if (node.onExit) {
          node.onExit(context, this);
        }
      }
    }

    this._prevName = prevName;
    this._current = target;
    this._currentName = target.name;
    this._timeInState = 0;
    this._totalTransitions += 1;

    // Enter LCA -> new leaf
    const nextChain = target._chain;
    const startIdx = prev === target ? nextChain.length - 1 : lcaLen;
    for (let i = startIdx; i < nextChain.length; i++) {
      const node = nextChain[i];
      if (node.onEnter) {
        node.onEnter(context, this, payload);
      }
    }

    if (this._onTransition) {
      this._onTransition(prevName, target.name, context);
    }
  }

  _rebuildHierarchyChains() {
    for (const node of this._states.values()) {
      const chain = [];
      let cursor = node;
      let depth = 0;
      while (cursor && depth < 16) {
        chain.push(cursor);
        cursor = cursor.parent ? this._states.get(cursor.parent) : null;
        depth += 1;
      }
      chain.reverse();
      node._chain = chain;
    }
    this._chainsBuilt = true;
  }
}

export default StateMachine;
