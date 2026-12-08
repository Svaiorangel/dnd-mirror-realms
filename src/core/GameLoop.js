/**
 * Fixed 60 Hz simulation accumulator + clamped realDt/scaledDt render loop
 * with visibilitychange reset, monotonic HitstopManager integration, and
 * pre-allocated 180-sample circular performance telemetry ring buffer.
 */

export const FIXED_DT = 1 / 60;
export const MAX_STEPS = 4;
export const MAX_REAL_DT = 0.05;
export const PERF_RING_SIZE = 180;

export class GameLoop {
  /**
   * @param {object} [options]
   * @param {import('./HitstopManager.js').HitstopManager | null} [options.hitstop=null]
   * @param {(fixedDt: number, simTime: number) => void} [options.onFixedUpdate]
   * @param {(realDt: number, scaledDt: number, alpha: number, simTime: number, realTime: number) => void} [options.onRender]
   * @param {any} [options.renderer=null] Optional THREE.WebGLRenderer to drive via setAnimationLoop
   * @param {boolean} [options.autoVisibilityReset=true]
   */
  constructor({
    hitstop = null,
    onFixedUpdate = null,
    onRender = null,
    renderer = null,
    autoVisibilityReset = true,
  } = {}) {
    this._hitstop = hitstop;
    this._onFixedUpdate = onFixedUpdate;
    this._onRender = onRender;
    this._renderer = renderer;

    this._running = false;
    this._paused = false;
    this._rafId = 0;

    this._lastNowMs = 0;
    this._accumulator = 0;
    this._simTime = 0;
    this._realTime = 0;
    this._frameCount = 0;
    this._fixedStepCount = 0;

    // Pre-allocated 180-sample circular perf ring buffers (zero hot-loop GC)
    this._frameRing = new Float64Array(PERF_RING_SIZE);
    this._simRing = new Float64Array(PERF_RING_SIZE);
    this._sortScratch = new Float64Array(PERF_RING_SIZE);
    this._ringCursor = 0;
    this._ringCount = 0;

    this._perfOut = {
      avgFrameMs: 0,
      p95FrameMs: 0,
      p99FrameMs: 0,
      avgSimMs: 0,
      p95SimMs: 0,
      sampleCount: 0,
      fps: 0,
    };

    this._boundTick = this._onRafFrame.bind(this);
    this._boundVisibility = this._onVisibilityChange.bind(this);
    this._autoVisibilityReset = autoVisibilityReset;

    if (this._autoVisibilityReset && typeof document !== 'undefined') {
      document.addEventListener('visibilitychange', this._boundVisibility);
    }
  }

  get isRunning() {
    return this._running;
  }

  get isPaused() {
    return this._paused;
  }

  get simTime() {
    return this._simTime;
  }

  get realTime() {
    return this._realTime;
  }

  get frameCount() {
    return this._frameCount;
  }

  get fixedStepCount() {
    return this._fixedStepCount;
  }

  /**
   * Start the loop. Uses `renderer.setAnimationLoop` when provided, otherwise `requestAnimationFrame`.
   */
  start() {
    if (this._running) return;
    this._running = true;
    this._lastNowMs = 0;
    this._accumulator = 0;

    if (this._renderer && typeof this._renderer.setAnimationLoop === 'function') {
      this._renderer.setAnimationLoop(this._boundTick);
    } else if (typeof requestAnimationFrame === 'function') {
      this._rafId = requestAnimationFrame(this._boundTick);
    }
  }

  /**
   * Stop the loop completely.
   */
  stop() {
    if (!this._running) return;
    this._running = false;

    if (this._renderer && typeof this._renderer.setAnimationLoop === 'function') {
      this._renderer.setAnimationLoop(null);
    }
    if (this._rafId && typeof cancelAnimationFrame === 'function') {
      cancelAnimationFrame(this._rafId);
      this._rafId = 0;
    }
  }

  pause() {
    this._paused = true;
    this._accumulator = 0;
  }

  resume() {
    this._paused = false;
    this._lastNowMs = 0;
    this._accumulator = 0;
  }

  /**
   * Clear residual accumulator and timing baseline (call on teleport, portal cut, or restart).
   */
  resetAccumulator() {
    this._accumulator = 0;
    this._lastNowMs = 0;
  }

  /**
   * Clear circular perf ring buffer (useful right before starting a perf measurement window).
   */
  resetPerfStats() {
    this._ringCursor = 0;
    this._ringCount = 0;
    this._frameRing.fill(0);
    this._simRing.fill(0);
  }

  /**
   * Execute a single loop tick using a monotonic millisecond timestamp (performance.now()).
   * Can be invoked directly in headless deterministic tests.
   *
   * @param {number} [nowMs]
   */
  tick(nowMs = performance.now()) {
    const prevNow = this._lastNowMs;
    this._lastNowMs = nowMs;

    // First frame or post-visibility-resume frame: treat as nominal 1/60s step without jump
    const rawElapsedMs = prevNow > 0 ? Math.max(0, nowMs - prevNow) : FIXED_DT * 1000;
    const realDt = Math.min(rawElapsedMs * 0.001, MAX_REAL_DT);

    this._realTime += realDt;
    this._frameCount += 1;

    // 1. Hitstop always ticks in real time (unscaled)
    if (this._hitstop) {
      this._hitstop.update(realDt);
    }

    const timeScale = this._paused ? 0 : (this._hitstop ? this._hitstop.timeScale : 1.0);
    const scaledDt = realDt * timeScale;

    // 2. Fixed 60 Hz simulation accumulator (bounded to MAX_STEPS)
    const simStartMs = performance.now();
    if (!this._paused) {
      const maxAccum = FIXED_DT * MAX_STEPS;
      this._accumulator = Math.min(this._accumulator + scaledDt, maxAccum);

      let steps = 0;
      while (this._accumulator >= FIXED_DT && steps < MAX_STEPS) {
        if (this._onFixedUpdate) {
          this._onFixedUpdate(FIXED_DT, this._simTime);
        }
        this._simTime += FIXED_DT;
        this._accumulator -= FIXED_DT;
        this._fixedStepCount += 1;
        steps += 1;
      }
    }
    const simMs = performance.now() - simStartMs;

    // 3. Render / presentation pass with interpolation alpha
    const alpha = this._paused ? 1.0 : Math.max(0.0, Math.min(1.0, this._accumulator / FIXED_DT));
    if (this._onRender) {
      this._onRender(realDt, scaledDt, alpha, this._simTime, this._realTime);
    }

    // 4. Record ring buffer metrics (zero allocations)
    const recordedFrameMs = Math.min(rawElapsedMs, 250.0);
    this._frameRing[this._ringCursor] = recordedFrameMs;
    this._simRing[this._ringCursor] = simMs;
    this._ringCursor = (this._ringCursor + 1) % PERF_RING_SIZE;
    if (this._ringCount < PERF_RING_SIZE) {
      this._ringCount += 1;
    }
  }

  /**
   * Compute avg/p95/p99 frame and simulation metrics with zero heap allocations.
   * @param {object} [out]
   */
  getPerfStats(out = this._perfOut) {
    const n = this._ringCount;
    if (n === 0) {
      out.avgFrameMs = 0;
      out.p95FrameMs = 0;
      out.p99FrameMs = 0;
      out.avgSimMs = 0;
      out.p95SimMs = 0;
      out.sampleCount = 0;
      out.fps = 0;
      return out;
    }

    // Frame stats
    let frameSum = 0;
    for (let i = 0; i < n; i++) {
      const v = this._frameRing[i];
      frameSum += v;
      this._sortScratch[i] = v;
    }
    const frameView = this._sortScratch.subarray(0, n);
    frameView.sort();
    const avgFrameMs = frameSum / n;
    const p95FrameIdx = Math.min(n - 1, Math.floor((n - 1) * 0.95));
    const p99FrameIdx = Math.min(n - 1, Math.floor((n - 1) * 0.99));

    out.avgFrameMs = Number(avgFrameMs.toFixed(3));
    out.p95FrameMs = Number(frameView[p95FrameIdx].toFixed(3));
    out.p99FrameMs = Number(frameView[p99FrameIdx].toFixed(3));
    out.fps = avgFrameMs > 0 ? Number((1000 / avgFrameMs).toFixed(1)) : 0;

    // Sim stats
    let simSum = 0;
    for (let i = 0; i < n; i++) {
      const v = this._simRing[i];
      simSum += v;
      this._sortScratch[i] = v;
    }
    const simView = this._sortScratch.subarray(0, n);
    simView.sort();
    const p95SimIdx = Math.min(n - 1, Math.floor((n - 1) * 0.95));

    out.avgSimMs = Number((simSum / n).toFixed(3));
    out.p95SimMs = Number(simView[p95SimIdx].toFixed(3));
    out.sampleCount = n;
    return out;
  }

  dispose() {
    this.stop();
    if (this._autoVisibilityReset && typeof document !== 'undefined') {
      document.removeEventListener('visibilitychange', this._boundVisibility);
    }
  }

  _onRafFrame() {
    if (!this._running) return;
    // Always use performance.now() for consistent monotonic timebase across RAF & WebGLRenderer
    this.tick(performance.now());
    if (!this._renderer && this._running && typeof requestAnimationFrame === 'function') {
      this._rafId = requestAnimationFrame(this._boundTick);
    }
  }

  _onVisibilityChange() {
    // Prevent huge dt or spiral-of-death when switching tabs or minimizing mobile browser
    this._lastNowMs = 0;
    this._accumulator = 0;
  }
}
