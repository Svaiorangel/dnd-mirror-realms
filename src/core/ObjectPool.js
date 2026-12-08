/**
 * Generic pre-warmed zero-GC ObjectPool with O(1) swap-and-pop release
 * and safe backward active iteration (releasing inside `forEachActive` never skips items).
 */

export class ObjectPool {
  /**
   * @template T
   * @param {() => T} factory Creates a brand-new pooled instance
   * @param {number} [initialSize=0] Number of instances to pre-warm immediately
   * @param {object} [options]
   * @param {(item: T, ...args: any[]) => void} [options.onAcquire]
   * @param {(item: T) => void} [options.onRelease]
   * @param {(item: T) => void} [options.onDispose]
   * @param {number} [options.maxSize=Infinity]
   */
  constructor(factory, initialSize = 0, { onAcquire = null, onRelease = null, onDispose = null, maxSize = Infinity } = {}) {
    if (typeof factory !== 'function') {
      throw new TypeError('ObjectPool requires a factory function');
    }
    this._factory = factory;
    this._onAcquire = onAcquire;
    this._onRelease = onRelease;
    this._onDispose = onDispose;
    this._maxSize = maxSize;

    /** @type {any[]} */
    this._free = [];
    /** @type {any[]} */
    this._active = [];
    /** @type {Map<any, number>} */
    this._activeIndex = new Map();
    this._totalCreated = 0;

    if (initialSize > 0) {
      this.prewarm(initialSize);
    }
  }

  get activeCount() {
    return this._active.length;
  }

  get freeCount() {
    return this._free.length;
  }

  get totalCount() {
    return this._totalCreated;
  }

  get capacity() {
    return this._maxSize;
  }

  /**
   * Pre-allocate instances up to `targetCount` (capped by `maxSize`).
   * @param {number} targetCount
   */
  prewarm(targetCount) {
    const limit = Math.min(targetCount, this._maxSize);
    while (this._totalCreated < limit) {
      const item = this._factory();
      this._totalCreated += 1;
      if (this._onRelease) {
        this._onRelease(item);
      }
      this._free.push(item);
    }
  }

  /**
   * Acquire an object from the pool (or instantiate if under `maxSize`).
   * Returns `null` if pool is exhausted at `maxSize`.
   * @param  {...any} args Forwarded to `onAcquire`
   */
  acquire(...args) {
    let item;
    if (this._free.length > 0) {
      item = this._free.pop();
    } else if (this._totalCreated < this._maxSize) {
      item = this._factory();
      this._totalCreated += 1;
    } else {
      return null;
    }

    const idx = this._active.length;
    this._active.push(item);
    this._activeIndex.set(item, idx);

    if (this._onAcquire) {
      this._onAcquire(item, ...args);
    }
    return item;
  }

  /**
   * Return an active object back to the free list in O(1) time (swap-and-pop).
   * Safe to call multiple times or on non-active items (no-op).
   * @param {any} item
   * @returns {boolean} True if item was active and released
   */
  release(item) {
    const idx = this._activeIndex.get(item);
    if (idx === undefined) return false;

    const lastIdx = this._active.length - 1;
    if (idx !== lastIdx) {
      const lastItem = this._active[lastIdx];
      this._active[idx] = lastItem;
      this._activeIndex.set(lastItem, idx);
    }
    this._active.pop();
    this._activeIndex.delete(item);

    if (this._onRelease) {
      this._onRelease(item);
    }
    this._free.push(item);
    return true;
  }

  /**
   * Iterate all currently active items backward so calling `release(item)` inside
   * the callback is 100% safe and zero-GC.
   * @param {(item: any, index: number) => void} fn
   */
  forEachActive(fn) {
    for (let i = this._active.length - 1; i >= 0; i--) {
      fn(this._active[i], i);
    }
  }

  /**
   * Release every currently active instance back into the free stack.
   */
  releaseAll() {
    for (let i = this._active.length - 1; i >= 0; i--) {
      const item = this._active[i];
      if (this._onRelease) {
        this._onRelease(item);
      }
      this._free.push(item);
    }
    this._active.length = 0;
    this._activeIndex.clear();
  }

  /**
   * Release and optionally dispose every object owned by the pool.
   */
  dispose() {
    this.releaseAll();
    if (this._onDispose) {
      for (let i = 0; i < this._free.length; i++) {
        this._onDispose(this._free[i]);
      }
    }
    this._free.length = 0;
    this._totalCreated = 0;
  }
}
