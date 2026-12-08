/**
 * True 3D Software-Projected HiDPI <canvas> 20-Face Icosahedron (D20Canvas3D)
 * + Celebratory Radial Cream-and-Berry Sunburst D20Modal (Acornia f11, Trait #12).
 *
 * - Zero extra WebGL contexts (never risks webglcontextlost on mobile!)
 * - Exact regular icosahedron geometry (12 vertices, 20 CCW faces, balanced 1..20 opposite sum = 21)
 * - 3-bounce gravity physics, squash-on-impact, dynamic floor shadow, floor contact gold sparks
 * - Quaternion slerp locking the exact rolled face (1..20) upright & dead-center
 * - Deterministic `forceNextRoll(v)` for QA Gate G8
 * - Fail-forward Turkish tiers (1-7, 8-14, 15-19, EFSANEVİ 20!) & 2-col compact landscape fit
 */

import { EVENTS } from '../core/EventBus.js';
import { D20_CONFIG } from '../data/gameConfig.js';
import { bindTap } from './tapHelper.js';

// ============================================================================
// Pure Math: Unit Quaternions & Regular Icosahedron Geometry
// ============================================================================

const PHI = (1 + Math.sqrt(5)) * 0.5;
const INV_NORM = 1 / Math.hypot(1, PHI);

const RAW_VERTS = [
  [-1, PHI, 0],
  [1, PHI, 0],
  [-1, -PHI, 0],
  [1, -PHI, 0],
  [0, -1, PHI],
  [0, 1, PHI],
  [0, -1, -PHI],
  [0, 1, -PHI],
  [PHI, 0, -1],
  [PHI, 0, 1],
  [-PHI, 0, -1],
  [-PHI, 0, 1],
].map(([x, y, z]) => [x * INV_NORM, y * INV_NORM, z * INV_NORM]);

const RAW_FACES = [
  [0, 11, 5],
  [0, 5, 1],
  [0, 1, 7],
  [0, 7, 10],
  [0, 10, 11],
  [1, 5, 9],
  [5, 11, 4],
  [11, 10, 2],
  [10, 7, 6],
  [7, 1, 8],
  [3, 9, 4],
  [3, 4, 2],
  [3, 2, 6],
  [3, 6, 8],
  [3, 8, 9],
  [4, 9, 5],
  [2, 4, 11],
  [6, 2, 10],
  [8, 6, 7],
  [9, 8, 1],
];

function vSub(a, b) {
  return [a[0] - b[0], a[1] - b[1], a[2] - b[2]];
}

function vCross(a, b) {
  return [
    a[1] * b[2] - a[2] * b[1],
    a[2] * b[0] - a[0] * b[2],
    a[0] * b[1] - a[1] * b[0],
  ];
}

function vDot(a, b) {
  return a[0] * b[0] + a[1] * b[1] + a[2] * b[2];
}

function vNorm(a) {
  const len = Math.hypot(a[0], a[1], a[2]) || 1;
  return [a[0] / len, a[1] / len, a[2] / len];
}

function qNormalize(q) {
  const len = Math.hypot(q[0], q[1], q[2], q[3]) || 1;
  return [q[0] / len, q[1] / len, q[2] / len, q[3] / len];
}

function qMultiply(a, b) {
  const [ax, ay, az, aw] = a;
  const [bx, by, bz, bw] = b;
  return [
    aw * bx + ax * bw + ay * bz - az * by,
    aw * by - ax * bz + ay * bw + az * bx,
    aw * bz + ax * by - ay * bx + az * bw,
    aw * bw - ax * bx - ay * by - az * bz,
  ];
}

function qFromAxisAngle(ax, ay, az, rad) {
  const len = Math.hypot(ax, ay, az) || 1;
  const half = rad * 0.5;
  const s = Math.sin(half) / len;
  return [ax * s, ay * s, az * s, Math.cos(half)];
}

function qSlerp(a, b, t) {
  let bx = b[0];
  let by = b[1];
  let bz = b[2];
  let bw = b[3];
  let dot = a[0] * bx + a[1] * by + a[2] * bz + a[3] * bw;
  if (dot < 0) {
    dot = -dot;
    bx = -bx;
    by = -by;
    bz = -bz;
    bw = -bw;
  }
  if (dot > 0.9995) {
    return qNormalize([
      a[0] + (bx - a[0]) * t,
      a[1] + (by - a[1]) * t,
      a[2] + (bz - a[2]) * t,
      a[3] + (bw - a[3]) * t,
    ]);
  }
  const theta0 = Math.acos(Math.max(-1, Math.min(1, dot)));
  const theta = theta0 * t;
  const sinTheta = Math.sin(theta);
  const sinTheta0 = Math.sin(theta0);
  const s0 = Math.cos(theta) - (dot * sinTheta) / sinTheta0;
  const s1 = sinTheta / sinTheta0;
  return [
    s0 * a[0] + s1 * bx,
    s0 * a[1] + s1 * by,
    s0 * a[2] + s1 * bz,
    s0 * a[3] + s1 * bw,
  ];
}

function rotateVecByQuat(v, q, out) {
  const vx = v[0];
  const vy = v[1];
  const vz = v[2];
  const qx = q[0];
  const qy = q[1];
  const qz = q[2];
  const qw = q[3];

  const ix = qw * vx + qy * vz - qz * vy;
  const iy = qw * vy + qz * vx - qx * vz;
  const iz = qw * vz + qx * vy - qy * vx;
  const iw = -qx * vx - qy * vy - qz * vz;

  out[0] = ix * qw + iw * -qx + iy * -qz - iz * -qy;
  out[1] = iy * qw + iw * -qy + iz * -qx - ix * -qz;
  out[2] = iz * qw + iw * -qz + ix * -qy - iy * -qx;
  return out;
}

/**
 * Convert 3x3 proper orthonormal matrix (rows T, B, N) to unit quaternion [x, y, z, w].
 * Maps model-space vectors T -> (1,0,0), B -> (0,1,0), N -> (0,0,1).
 */
function quatFromBasisRows(T, B, N) {
  const m00 = T[0], m01 = T[1], m02 = T[2];
  const m10 = B[0], m11 = B[1], m12 = B[2];
  const m20 = N[0], m21 = N[1], m22 = N[2];
  const trace = m00 + m11 + m22;
  let x, y, z, w;
  if (trace > 0) {
    const s = 0.5 / Math.sqrt(trace + 1.0);
    w = 0.25 / s;
    x = (m21 - m12) * s;
    y = (m02 - m20) * s;
    z = (m10 - m01) * s;
  } else if (m00 > m11 && m00 > m22) {
    const s = 2.0 * Math.sqrt(1.0 + m00 - m11 - m22);
    w = (m21 - m12) / s;
    x = 0.25 * s;
    y = (m01 + m10) / s;
    z = (m02 + m20) / s;
  } else if (m11 > m22) {
    const s = 2.0 * Math.sqrt(1.0 + m11 - m00 - m22);
    w = (m02 - m20) / s;
    x = (m01 + m10) / s;
    y = 0.25 * s;
    z = (m12 + m21) / s;
  } else {
    const s = 2.0 * Math.sqrt(1.0 + m22 - m00 - m11);
    w = (m10 - m01) / s;
    x = (m02 + m20) / s;
    y = (m12 + m21) / s;
    z = 0.25 * s;
  }
  return qNormalize([x, y, z, w]);
}

// Build canonical 20 faces with verified outward CCW winding, balanced 1..20 numbering (opposite sum = 21),
// and precomputed upright landing quaternion per numeral!
const ICO_FACES = (() => {
  const faces = RAW_FACES.map(([a, b, c]) => {
    const va = RAW_VERTS[a];
    const vb = RAW_VERTS[b];
    const vc = RAW_VERTS[c];
    const centroid = [(va[0] + vb[0] + vc[0]) / 3, (va[1] + vb[1] + vc[1]) / 3, (va[2] + vb[2] + vc[2]) / 3];
    let n = vNorm(vCross(vSub(vb, va), vSub(vc, va)));
    let idxB = b;
    let idxC = c;
    if (vDot(n, centroid) < 0) {
      idxB = c;
      idxC = b;
      n = [-n[0], -n[1], -n[2]];
    }
    const v0 = RAW_VERTS[a];
    const v1 = RAW_VERTS[idxB];
    const t = vNorm(vSub(v1, v0));
    const bitangent = vNorm(vCross(n, t));
    const targetQuat = quatFromBasisRows(t, bitangent, n);
    return {
      indices: [a, idxB, idxC],
      centroid,
      normal: n,
      tangent: t,
      bitangent,
      targetQuat,
      numeral: 0,
    };
  });

  // Pair antipodal faces so every opposite pair sums strictly to 21
  const assigned = new Array(20).fill(false);
  let highNum = 20;
  for (let i = 0; i < 20; i++) {
    if (assigned[i]) continue;
    let opp = -1;
    let minDot = 1;
    for (let j = i + 1; j < 20; j++) {
      if (assigned[j]) continue;
      const d = vDot(faces[i].normal, faces[j].normal);
      if (d < minDot) {
        minDot = d;
        opp = j;
      }
    }
    faces[i].numeral = highNum;
    assigned[i] = true;
    if (opp !== -1) {
      faces[opp].numeral = 21 - highNum;
      assigned[opp] = true;
    }
    highNum -= 1;
  }
  return faces;
})();

const TARGET_QUAT_BY_VALUE = new Map();
for (let i = 0; i < ICO_FACES.length; i++) {
  TARGET_QUAT_BY_VALUE.set(ICO_FACES[i].numeral, ICO_FACES[i].targetQuat);
}

const KEY_LIGHT = vNorm([0.45, 0.72, 0.54]);
const HALF_VEC = vNorm([KEY_LIGHT[0], KEY_LIGHT[1], KEY_LIGHT[2] + 1]);

function hexToRgb(hex) {
  const clean = String(hex || '#7c5cff').replace('#', '');
  const full = clean.length === 3 ? clean.replace(/(.)/g, '$1$1') : clean;
  const num = parseInt(full, 16);
  return [(num >> 16) & 255, (num >> 8) & 255, num & 255];
}

function isLightRgb(r, g, b) {
  const lum = (0.299 * r + 0.587 * g + 0.114 * b) / 255;
  return lum > 0.62;
}

// ============================================================================
// D20Canvas3D — Software-Projected HiDPI 20-Face Icosahedron Renderer & Physics
// ============================================================================

export class D20Canvas3D {
  /**
   * @param {HTMLCanvasElement} canvas
   * @param {object} [options]
   * @param {(bounceIdx: number) => void} [options.onBounce]
   * @param {(step: number) => void} [options.onTick]
   * @param {(value: number) => void} [options.onLand]
   */
  constructor(canvas, { onBounce = null, onTick = null, onLand = null } = {}) {
    this._canvas = canvas;
    this._ctx = canvas.getContext('2d');
    this._onBounce = onBounce;
    this._onTick = onTick;
    this._onLand = onLand;

    this._state = 'idle'; // 'idle' | 'rolling' | 'landed'
    this._time = 0;
    this._rollElapsed = 0;
    this._rollDuration = D20_CONFIG.standardDurationSec;
    this._targetValue = 20;
    this._targetQuat = TARGET_QUAT_BY_VALUE.get(20);
    this._quat = qNormalize([0.18, 0.25, 0.08, 0.94]);
    this._slerpStartQuat = null;
    this._spinAxis = vNorm([0.62, 0.74, 0.26]);

    this._bounceFired = [false, false, false];
    this._tickCount = 0;
    this._sparks = [];

    this._accentRgb = hexToRgb('#7c5cff');
    this._landedAccentRgb = hexToRgb('#ffd84d');
    this._isNat20 = false;
    this._landPopElapsed = 0;

    // Scratch arrays (zero per-frame allocations)
    this._rotVerts = RAW_VERTS.map(() => [0, 0, 0]);
    this._projVerts = RAW_VERTS.map(() => [0, 0, 0]);
    this._scratchNormal = [0, 0, 0];
    this._scratchCenter = [0, 0, 0];
    this._scratchTan = [0, 0, 0];
    this._scratchBitan = [0, 0, 0];
    this._visibleFaces = [];

    this._rafId = null;
    this._settleTimer = null;
    this._rollStartMs = 0;
    this._lastNow = 0;
    this._running = false;
    this._cssSize = 184;
    this._dpr = 1;

    this.resize();
    this.renderFrame(0, 1, 1);
  }

  get state() {
    return this._state;
  }

  get value() {
    return this._targetValue;
  }

  resize() {
    const layoutW = this._canvas.clientWidth;
    const rectW = layoutW > 0 ? layoutW : this._canvas.getBoundingClientRect().width;
    const cssSize = Math.max(120, Math.round(rectW || 184));
    const dpr = Math.min(typeof window !== 'undefined' ? window.devicePixelRatio || 1 : 1, 2);
    this._cssSize = cssSize;
    this._dpr = dpr;

    const px = Math.round(cssSize * dpr);
    if (this._canvas.width !== px || this._canvas.height !== px) {
      this._canvas.width = px;
      this._canvas.height = px;
    }
  }

  start() {
    if (this._running) return;
    this._running = true;
    this._lastNow = performance.now();
    this.resize();

    const tick = (now) => {
      if (!this._running) return;
      const dt = Math.min(0.05, Math.max(0.001, (now - this._lastNow) * 0.001));
      this._lastNow = now;
      this._step(dt);
      this._rafId = requestAnimationFrame(tick);
    };
    this._rafId = requestAnimationFrame(tick);
  }

  stop() {
    this._running = false;
    if (this._rafId !== null) {
      cancelAnimationFrame(this._rafId);
      this._rafId = null;
    }
    if (this._settleTimer !== null) {
      clearTimeout(this._settleTimer);
      this._settleTimer = null;
    }
  }

  resetIdle(accentHex = '#7c5cff') {
    if (this._settleTimer !== null) {
      clearTimeout(this._settleTimer);
      this._settleTimer = null;
    }
    this._state = 'idle';
    this._rollElapsed = 0;
    this._rollStartMs = 0;
    this._slerpStartQuat = null;
    this._sparks.length = 0;
    this._isNat20 = false;
    this._accentRgb = hexToRgb(accentHex);
    this._quat = qNormalize([0.16, 0.24, 0.07, 0.95]);
    this.renderFrame(0, 1, 1);
  }

  /**
   * Launch a 3-bounce gravity roll resolving deterministically onto `targetValue` (1..20)
   * using real wall-clock elapsed time so low-FPS devices never stall mid-tumble.
   */
  rollTo(targetValue, { durationSec = D20_CONFIG.standardDurationSec, accentHex = '#ffd84d' } = {}) {
    if (this._settleTimer !== null) {
      clearTimeout(this._settleTimer);
      this._settleTimer = null;
    }
    const v = Math.max(1, Math.min(20, Math.round(targetValue)));
    this._targetValue = v;
    this._targetQuat = TARGET_QUAT_BY_VALUE.get(v) || TARGET_QUAT_BY_VALUE.get(20);
    this._rollDuration = Math.max(0.55, durationSec);
    this._rollElapsed = 0;
    this._rollStartMs = performance.now();
    this._slerpStartQuat = null;
    this._bounceFired = [false, false, false];
    this._tickCount = 0;
    this._sparks.length = 0;
    this._landedAccentRgb = hexToRgb(accentHex);
    this._isNat20 = v === 20;
    this._landPopElapsed = 0;
    this._spinAxis = vNorm([0.55 + (v % 3) * 0.12, 0.82, 0.34 - (v % 2) * 0.14]);
    this._state = 'rolling';
    this.start();

    this._settleTimer = setTimeout(() => {
      this._settleTimer = null;
      if (this._state === 'rolling') {
        this._finishRoll();
      }
    }, Math.round(this._rollDuration * 1000) + 40);
  }

  _finishRoll() {
    if (this._state !== 'rolling') return;
    if (this._settleTimer !== null) {
      clearTimeout(this._settleTimer);
      this._settleTimer = null;
    }
    this._quat = [...this._targetQuat];
    this._accentRgb = [...this._landedAccentRgb];
    this._state = 'landed';
    this._landPopElapsed = 0;
    this._spawnFloorSparks(this._isNat20 ? 14 : 8);
    this.renderFrame(0.02, 1.06, 1.06);
    this._onLand?.(this._targetValue);
  }

  _step(dt) {
    this._time += dt;
    this._updateSparks(dt);

    if (this._state === 'idle') {
      // Gentle slow 3D gyro hover + subtle vertical float
      const dq = qFromAxisAngle(0.32, 0.92, 0.14, dt * 0.72);
      this._quat = qNormalize(qMultiply(dq, this._quat));
      const hoverH = 0.06 + Math.sin(this._time * 2.6) * 0.045;
      this.renderFrame(hoverH, 1, 1);
      return;
    }

    if (this._state === 'rolling') {
      this._rollElapsed = Math.max(0, (performance.now() - this._rollStartMs) * 0.001);
      const dur = this._rollDuration;
      const u = Math.min(1, this._rollElapsed / dur);

      // Normalized 3-bounce schedule: coil (0..0.07), Arc 1 (0.07..0.30), Arc 2 (0.30..0.56), Arc 3 (0.56..0.75), Settle Slerp (0.68..1.0)
      const b1 = 0.3;
      const b2 = 0.56;
      const b3 = 0.75;

      let height = 0;
      let sx = 1;
      let sy = 1;

      if (u < 0.07) {
        // Launch coil anticipation
        const k = Math.sin((u / 0.07) * Math.PI);
        sx = 1 + 0.22 * k;
        sy = 1 - 0.22 * k;
      } else if (u < b1) {
        const a = (u - 0.07) / (b1 - 0.07);
        height = 0.84 * 4 * a * (1 - a);
      } else if (u < b2) {
        if (!this._bounceFired[0]) {
          this._bounceFired[0] = true;
          this._spawnFloorSparks(7);
          this._onBounce?.(0);
        }
        const a = (u - b1) / (b2 - b1);
        height = 0.44 * 4 * a * (1 - a);
        if (a < 0.22) {
          const sq = Math.sin((a / 0.22) * Math.PI);
          sx = 1 + 0.24 * sq;
          sy = 1 - 0.24 * sq;
        }
      } else if (u < b3) {
        if (!this._bounceFired[1]) {
          this._bounceFired[1] = true;
          this._spawnFloorSparks(5);
          this._onBounce?.(1);
        }
        const a = (u - b2) / (b3 - b2);
        height = 0.18 * 4 * a * (1 - a);
        if (a < 0.28) {
          const sq = Math.sin((a / 0.28) * Math.PI);
          sx = 1 + 0.14 * sq;
          sy = 1 - 0.14 * sq;
        }
      } else {
        if (!this._bounceFired[2]) {
          this._bounceFired[2] = true;
          this._spawnFloorSparks(4);
          this._onBounce?.(2);
        }
        const a = (u - b3) / (1 - b3);
        if (a < 0.35) {
          const sq = Math.sin((a / 0.35) * Math.PI);
          sx = 1 + 0.07 * sq;
          sy = 1 - 0.07 * sq;
        }
      }

      if (u >= 1) {
        this._finishRoll();
        return;
      }

      // Spin fast early, then quaternion-slerp smoothly onto exact rolled face
      if (u < 0.66) {
        const speed = (1 - u * 0.55) * 18.5;
        const dq = qFromAxisAngle(this._spinAxis[0], this._spinAxis[1], this._spinAxis[2], dt * speed);
        this._quat = qNormalize(qMultiply(dq, this._quat));

        const expectedTicks = Math.floor(u * 10);
        if (expectedTicks > this._tickCount) {
          this._tickCount = expectedTicks;
          this._onTick?.(this._tickCount);
        }
      } else {
        if (!this._slerpStartQuat) {
          this._slerpStartQuat = [...this._quat];
        }
        const sU = Math.min(1, (u - 0.66) / 0.34);
        const eased = 1 - Math.pow(1 - sU, 3);
        this._quat = qSlerp(this._slerpStartQuat, this._targetQuat, eased);
        this._accentRgb = [
          Math.round(this._accentRgb[0] + (this._landedAccentRgb[0] - this._accentRgb[0]) * Math.min(1, sU)),
          Math.round(this._accentRgb[1] + (this._landedAccentRgb[1] - this._accentRgb[1]) * Math.min(1, sU)),
          Math.round(this._accentRgb[2] + (this._landedAccentRgb[2] - this._accentRgb[2]) * Math.min(1, sU)),
        ];
      }

      this.renderFrame(height, sx, sy);
      return;
    }

    if (this._state === 'landed') {
      this._landPopElapsed += dt;
      let pop = 1.0;
      if (this._landPopElapsed < 0.28) {
        const p = this._landPopElapsed / 0.28;
        pop = 1 + Math.sin(p * Math.PI) * 0.14;
      }
      const gentleBob = Math.sin(this._time * 2.4) * 0.02;
      this.renderFrame(0.03 + gentleBob, pop, pop);
    }
  }

  _spawnFloorSparks(count) {
    for (let i = 0; i < count; i++) {
      const ang = (Math.PI * 2 * i) / count + Math.random() * 0.4;
      const spd = 42 + Math.random() * 68;
      this._sparks.push({
        x: Math.cos(ang) * 14,
        y: 0,
        vx: Math.cos(ang) * spd,
        vy: -Math.abs(Math.sin(ang)) * spd * 0.7 - 24,
        age: 0,
        life: 0.34 + Math.random() * 0.18,
        size: 3.5 + Math.random() * 3,
      });
    }
  }

  _updateSparks(dt) {
    for (let i = this._sparks.length - 1; i >= 0; i--) {
      const sp = this._sparks[i];
      sp.age += dt;
      if (sp.age >= sp.life) {
        this._sparks.splice(i, 1);
        continue;
      }
      sp.x += sp.vx * dt;
      sp.y += sp.vy * dt;
      sp.vy += 210 * dt;
    }
  }

  /**
   * Render one HiDPI 3D software-projected frame of the 20-face icosahedron.
   */
  renderFrame(bounceHeight = 0, sx = 1, sy = 1) {
    const ctx = this._ctx;
    if (!ctx) return;

    const size = this._cssSize;
    const dpr = this._dpr;
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    ctx.clearRect(0, 0, size, size);

    const cx = size * 0.5;
    const floorY = size * 0.84;
    const baseCy = size * 0.54;
    const camDist = 3.55;
    const focal = size * 1.18;

    // 1. Dynamic Ground Shadow Ellipse (shrinks & softens as die rises!)
    const shadowScale = Math.max(0.42, 1 - bounceHeight * 0.55);
    const shadowAlpha = Math.max(0.14, 0.42 - bounceHeight * 0.28);
    ctx.save();
    ctx.fillStyle = `rgba(38, 16, 46, ${shadowAlpha.toFixed(3)})`;
    ctx.beginPath();
    ctx.ellipse(cx, floorY, size * 0.27 * shadowScale, size * 0.08 * shadowScale, 0, 0, Math.PI * 2);
    ctx.fill();
    ctx.restore();

    // 2. Soft Outer Magic Glow Halo
    const [ar, ag, ab] = this._accentRgb;
    const dieCy = baseCy - bounceHeight * (size * 0.31);
    const glow = ctx.createRadialGradient(cx, dieCy, size * 0.08, cx, dieCy, size * 0.46);
    glow.addColorStop(0, `rgba(${ar}, ${ag}, ${ab}, ${this._isNat20 && this._state === 'landed' ? 0.48 : 0.28})`);
    glow.addColorStop(1, `rgba(${ar}, ${ag}, ${ab}, 0)`);
    ctx.fillStyle = glow;
    ctx.beginPath();
    ctx.arc(cx, dieCy, size * 0.46, 0, Math.PI * 2);
    ctx.fill();

    // 3. Rotate & Project all 12 unit vertices
    const q = this._quat;
    for (let i = 0; i < 12; i++) {
      const rv = rotateVecByQuat(RAW_VERTS[i], q, this._rotVerts[i]);
      const denom = Math.max(0.6, camDist - rv[2]);
      const px = cx + (rv[0] * sx * focal) / denom;
      const py = baseCy - ((rv[1] * sy + bounceHeight * 0.92) * focal) / denom;
      this._projVerts[i][0] = px;
      this._projVerts[i][1] = py;
      this._projVerts[i][2] = rv[2];
    }

    // 4. Backface Cull & Back-to-Front Depth Sort across 20 Faces
    this._visibleFaces.length = 0;
    for (let i = 0; i < 20; i++) {
      const face = ICO_FACES[i];
      const n = rotateVecByQuat(face.normal, q, this._scratchNormal);
      if (n[2] <= -0.06) continue;

      const c = rotateVecByQuat(face.centroid, q, this._scratchCenter);
      this._visibleFaces.push({
        face,
        nx: n[0],
        ny: n[1],
        nz: n[2],
        cz: c[2],
      });
    }
    this._visibleFaces.sort((a, b) => a.cz - b.cz);

    // 5. Shade & Rasterize Visible Triangular Crystal Facets + 3D Affine Numerals
    const numInkDark = isLightRgb(ar, ag, ab);
    for (let i = 0; i < this._visibleFaces.length; i++) {
      const item = this._visibleFaces[i];
      const face = item.face;
      const p0 = this._projVerts[face.indices[0]];
      const p1 = this._projVerts[face.indices[1]];
      const p2 = this._projVerts[face.indices[2]];

      const ndl = Math.max(0, item.nx * KEY_LIGHT[0] + item.ny * KEY_LIGHT[1] + item.nz * KEY_LIGHT[2]);
      const ndh = Math.max(0, item.nx * HALF_VEC[0] + item.ny * HALF_VEC[1] + item.nz * HALF_VEC[2]);
      const spec = Math.pow(ndh, 24) * 0.55;
      const fresnel = Math.pow(1 - Math.max(0, Math.min(1, item.nz)), 2.4) * 0.32;
      const shade = 0.42 + ndl * 0.68;

      const r = Math.min(255, Math.round(ar * shade + (spec + fresnel) * 255));
      const g = Math.min(255, Math.round(ag * shade + (spec + fresnel * 0.9) * 255));
      const b = Math.min(255, Math.round(ab * shade + (spec + fresnel * 0.7) * 255));

      ctx.beginPath();
      ctx.moveTo(p0[0], p0[1]);
      ctx.lineTo(p1[0], p1[1]);
      ctx.lineTo(p2[0], p2[1]);
      ctx.closePath();

      ctx.fillStyle = `rgb(${r}, ${g}, ${b})`;
      ctx.fill();

      ctx.lineJoin = 'round';
      ctx.lineWidth = this._isNat20 && this._state === 'landed' && face.numeral === 20 ? 2.8 : 2.0;
      ctx.strokeStyle = '#ffe58f';
      ctx.stroke();

      // 3D Affine-Transformed Numeral on Face Plane
      if (item.nz > 0.14) {
        const c = rotateVecByQuat(face.centroid, q, this._scratchCenter);
        const t = rotateVecByQuat(face.tangent, q, this._scratchTan);
        const bit = rotateVecByQuat(face.bitangent, q, this._scratchBitan);

        const step = 0.026;
        const projPt = (vx, vy, vz) => {
          const den = Math.max(0.6, camDist - vz);
          return [
            cx + (vx * sx * focal) / den,
            baseCy - ((vy * sy + bounceHeight * 0.92) * focal) / den,
          ];
        };

        const [fcx, fcy] = projPt(c[0], c[1], c[2]);
        const [ftx, fty] = projPt(c[0] + t[0] * step, c[1] + t[1] * step, c[2] + t[2] * step);
        const [fbx, fby] = projPt(c[0] + bit[0] * step, c[1] + bit[1] * step, c[2] + bit[2] * step);

        const ux = ftx - fcx;
        const uy = fty - fcy;
        const vx = fcx - fbx;
        const vy = fcy - fby;

        ctx.save();
        ctx.transform(ux, uy, vx, vy, fcx, fcy);
        ctx.font = '900 10.5px "Nunito", "Trebuchet MS", system-ui, sans-serif';
        ctx.textAlign = 'center';
        ctx.textBaseline = 'middle';
        const isFrontWinner = this._state === 'landed' && face.numeral === this._targetValue;
        const alpha = Math.min(1, Math.max(0.32, item.nz * 1.15));
        ctx.globalAlpha = alpha;
        ctx.lineWidth = 1.6;
        ctx.strokeStyle = numInkDark ? 'rgba(255, 250, 236, 0.85)' : 'rgba(28, 12, 40, 0.88)';
        ctx.fillStyle = isFrontWinner
          ? numInkDark
            ? '#3a1126'
            : '#fffdf5'
          : numInkDark
            ? '#2c1828'
            : '#fffaf0';
        const label = String(face.numeral);
        ctx.strokeText(label, 0, 0.5);
        ctx.fillText(label, 0, 0.5);

        // Classic tabletop underline for 6 and 9 readability
        if (face.numeral === 6 || face.numeral === 9) {
          ctx.fillRect(-3, 5.2, 6, 1.1);
        }
        ctx.restore();
      }
    }

    // 6. Floor Contact Gold Dust Sparks
    for (let i = 0; i < this._sparks.length; i++) {
      const sp = this._sparks[i];
      const a = Math.max(0, 1 - sp.age / sp.life);
      ctx.save();
      ctx.globalAlpha = a;
      ctx.fillStyle = '#ffe57f';
      ctx.translate(cx + sp.x, floorY + sp.y);
      ctx.beginPath();
      const r = sp.size;
      ctx.moveTo(0, -r);
      ctx.lineTo(r * 0.35, -r * 0.35);
      ctx.lineTo(r, 0);
      ctx.lineTo(r * 0.35, r * 0.35);
      ctx.lineTo(0, r);
      ctx.lineTo(-r * 0.35, r * 0.35);
      ctx.lineTo(-r, 0);
      ctx.lineTo(-r * 0.35, -r * 0.35);
      ctx.closePath();
      ctx.fill();
      ctx.restore();
    }
  }

  dispose() {
    this.stop();
  }
}

// ============================================================================
// D20Modal — Radial Cream-and-Berry Sunburst Reveal & Fail-Forward Turkish Tiers
// ============================================================================

function createStarSvg(styleAttr) {
  return `
<svg class="sunburst-star" style="${styleAttr}" viewBox="0 0 24 24" aria-hidden="true">
  <polygon points="12,1 14.8,9.2 23,12 14.8,14.8 12,23 9.2,14.8 1,12 9.2,9.2" fill="currentColor" />
</svg>`;
}

function getTierForRoll(roll) {
  const tiers = D20_CONFIG.tiers;
  for (let i = 0; i < tiers.length; i++) {
    if (roll >= tiers[i].min && roll <= tiers[i].max) {
      return tiers[i];
    }
  }
  return tiers[tiers.length - 1];
}

export class D20Modal {
  /**
   * @param {object} [options]
   * @param {import('../core/EventBus.js').EventBus | null} [options.bus=null]
   * @param {import('./UIManager.js').UIManager | null} [options.uiManager=null]
   * @param {HTMLElement | null} [options.container=null]
   */
  constructor({ bus = null, uiManager = null, container = null } = {}) {
    this._bus = bus;
    this._uiManager = uiManager;
    this._mount = container || uiManager?.layers?.modal || document.body;

    this._isOpen = false;
    this._phase = 'idle'; // 'idle' | 'rolling' | 'landed'
    this._forcedRoll = null;
    this._currentRequest = null;
    this._lastResult = null;

    this._unsubs = [];
    this._unbinds = [];
    this._onKeyDown = this._handleKeyDown.bind(this);

    this._buildDOM();
    this._die = new D20Canvas3D(this._canvas, {
      onBounce: (idx) => this._handleBounce(idx),
      onLand: (value) => this._handleLand(value),
    });
    this._bindEvents();
  }

  get isOpen() {
    return this._isOpen;
  }

  get lastResult() {
    return this._lastResult;
  }

  /**
   * Deterministically override the next D20 roll outcome (1..20) for QA / Playwright.
   * Pass null to restore uniform random 1..20 fairness.
   * @param {number | null} value
   */
  forceNextRoll(value) {
    if (value === null || value === undefined) {
      this._forcedRoll = null;
      return;
    }
    const n = Math.round(Number(value));
    if (Number.isFinite(n) && n >= 1 && n <= 20) {
      this._forcedRoll = n;
    }
  }

  /**
   * Open the D20 modal for chest_unlock, skill_check, or boss_crit.
   */
  open(request = {}) {
    const rawReason = request.reason || 'chest';
    const ctxKey =
      rawReason === 'boss_crit'
        ? 'boss_crit'
        : rawReason === 'skill_check' || rawReason === 'shrine'
          ? 'skill_check'
          : 'chest_unlock';

    const preset = D20_CONFIG.contexts[ctxKey] || D20_CONFIG.contexts.chest_unlock;

    this._currentRequest = {
      reason: rawReason,
      ctxKey,
      titleTr: request.titleTr || preset.titleTr,
      subtitleTr: request.subtitleTr || preset.subtitleTr,
      ctaTr: request.ctaTr || preset.ctaTr,
      dc: typeof request.dc === 'number' ? request.dc : preset.dc,
      bonus: typeof request.bonus === 'number' ? request.bonus : preset.modifier,
      modLabelTr: request.modLabelTr ?? preset.modLabelTr,
      onResolve: typeof request.onResolve === 'function' ? request.onResolve : null,
    };

    this._phase = 'idle';
    this._lastResult = null;
    this._isOpen = true;

    this._titleEl.textContent = this._currentRequest.titleTr;
    this._subtitleEl.textContent = this._currentRequest.subtitleTr;
    this._tapHintEl.textContent = '🎲 Zarı atmak için dokun veya [Boşluk]';
    this._tapHintEl.style.display = '';
    this._resultBox.classList.remove('is-visible');
    this._card.classList.remove('is-nat20');
    this._sunburstStage.classList.remove('is-active', 'is-nat20');

    this._rollBtn.classList.remove('is-hidden');
    this._confirmBtn.classList.add('is-hidden');
    this._confirmBtn.classList.remove('is-gold');
    this._confirmBtn.textContent = this._currentRequest.ctaTr;

    this._backdrop.classList.add('is-open');
    this._die.resize();
    this._die.resetIdle(ctxKey === 'boss_crit' ? '#ff3377' : '#7c5cff');
    this._die.start();

    this._uiManager?.pushModal({
      id: 'd20',
      element: this._backdrop,
      pauseWorld: ctxKey !== 'boss_crit',
      lockInput: true,
      escapable: false,
      duckAudio: true,
      onClose: () => this.close(),
    });

    this._bus?.emit(EVENTS.CAMERA_BACKGROUND_BLUR, { active: true, radiusPx: 7 });
    if (typeof window !== 'undefined') {
      window.addEventListener('keydown', this._onKeyDown);
    }
  }

  /**
   * Roll the 3D icosahedron!
   */
  triggerRoll() {
    if (!this._isOpen || this._phase !== 'idle') return;
    this._phase = 'rolling';

    const rollValue =
      this._forcedRoll !== null ? this._forcedRoll : Math.floor(Math.random() * 20) + 1;
    this._forcedRoll = null;

    const tier = getTierForRoll(rollValue);
    const isBossCrit = this._currentRequest?.ctxKey === 'boss_crit';
    const durationSec = isBossCrit ? D20_CONFIG.bossCritDurationSec : D20_CONFIG.standardDurationSec;

    this._pendingRoll = rollValue;
    this._pendingTier = tier;

    this._rollBtn.classList.add('is-hidden');
    this._tapHintEl.textContent = '✨ Kaderin zarı dönüyor...';

    this._die.rollTo(rollValue, {
      durationSec,
      accentHex: tier.colorHex,
    });
  }

  /**
   * Confirm result after landing, emit EVENTS.D20_RESULT, and close cleanly.
   */
  confirmAndClose() {
    if (!this._isOpen || this._phase !== 'landed' || !this._lastResult) return;
    const result = this._lastResult;
    const cb = this._currentRequest?.onResolve;

    this.close();

    if (this._bus) {
      this._bus.emit(EVENTS.D20_RESULT, result);
    }
    if (cb) {
      cb(result);
    }
  }

  close() {
    if (!this._isOpen) return;
    this._isOpen = false;
    this._phase = 'idle';
    this._die.stop();
    this._backdrop.classList.remove('is-open');
    this._sunburstStage.classList.remove('is-active', 'is-nat20');

    this._uiManager?.popModal('d20');
    this._bus?.emit(EVENTS.CAMERA_BACKGROUND_BLUR, { active: false });
    this._bus?.emit(EVENTS.VFX_SUNBURST, { active: false });

    if (typeof window !== 'undefined') {
      window.removeEventListener('keydown', this._onKeyDown);
    }
  }

  reset() {
    this._forcedRoll = null;
    this._lastResult = null;
    this.close();
  }

  dispose() {
    this.close();
    this._die.dispose();
    for (let i = 0; i < this._unsubs.length; i++) {
      this._unsubs[i]();
    }
    this._unsubs.length = 0;
    for (let i = 0; i < this._unbinds.length; i++) {
      this._unbinds[i]();
    }
    this._unbinds.length = 0;
    this._backdrop?.remove();
  }

  // =========================================================================
  // Internal Build & Callbacks
  // =========================================================================

  _buildDOM() {
    const backdrop = document.createElement('div');
    backdrop.id = 'd20-modal';
    backdrop.className = 'modal-backdrop';
    backdrop.setAttribute('role', 'dialog');
    backdrop.setAttribute('aria-modal', 'true');
    backdrop.setAttribute('aria-labelledby', 'd20-modal-title');

    const starsHtml = [
      createStarSvg('top: 12%; left: 16%; animation-delay: 0s; width: 22px; height: 22px;'),
      createStarSvg('top: 18%; right: 18%; animation-delay: 0.35s; width: 28px; height: 28px;'),
      createStarSvg('top: 46%; left: 9%; animation-delay: 0.7s; width: 18px; height: 18px;'),
      createStarSvg('top: 52%; right: 10%; animation-delay: 1.0s; width: 24px; height: 24px;'),
      createStarSvg('bottom: 18%; left: 19%; animation-delay: 0.2s; width: 26px; height: 26px;'),
      createStarSvg('bottom: 14%; right: 20%; animation-delay: 0.55s; width: 20px; height: 20px;'),
      createStarSvg('top: 8%; left: 50%; animation-delay: 0.85s; width: 18px; height: 18px;'),
      createStarSvg('bottom: 9%; left: 48%; animation-delay: 1.2s; width: 22px; height: 22px;'),
    ].join('');

    backdrop.innerHTML = `
      <div class="sunburst-stage" aria-hidden="true">
        <div class="sunburst-rays"></div>
        ${starsHtml}
      </div>
      <div class="d20-card" data-testid="d20-card">
        <div class="d20-visual-col">
          <button type="button" class="d20-canvas-btn" data-testid="d20-die-btn" aria-label="D20 Zarını At">
            <canvas class="d20-canvas" width="368" height="368"></canvas>
          </button>
          <span class="d20-tap-hint">🎲 Zarı atmak için dokun</span>
        </div>
        <div class="d20-info-col">
          <span id="d20-modal-title" class="d20-title-pill">Büyülü Sandık Kilidi!</span>
          <p class="d20-subtitle"></p>
          <div class="d20-result-box" data-testid="d20-result-box" aria-live="polite">
            <span class="d20-tier-badge" data-testid="d20-tier-badge"></span>
            <div class="d20-roll-readout tabular-nums" data-testid="d20-roll-value"></div>
            <p class="d20-result-desc"></p>
          </div>
          <button type="button" class="storybook-cta-btn d20-roll-btn" data-testid="d20-roll-btn">🎲 Zarı At!</button>
          <button type="button" class="storybook-cta-btn d20-confirm-btn is-hidden" data-testid="d20-confirm-btn">Sandığı Aç!</button>
        </div>
      </div>
    `;

    this._mount.appendChild(backdrop);

    this._backdrop = backdrop;
    this._sunburstStage = backdrop.querySelector('.sunburst-stage');
    this._card = backdrop.querySelector('.d20-card');
    this._canvasBtn = backdrop.querySelector('.d20-canvas-btn');
    this._canvas = backdrop.querySelector('.d20-canvas');
    this._tapHintEl = backdrop.querySelector('.d20-tap-hint');
    this._titleEl = backdrop.querySelector('#d20-modal-title');
    this._subtitleEl = backdrop.querySelector('.d20-subtitle');
    this._resultBox = backdrop.querySelector('.d20-result-box');
    this._tierBadgeEl = backdrop.querySelector('.d20-tier-badge');
    this._rollReadoutEl = backdrop.querySelector('.d20-roll-readout');
    this._descEl = backdrop.querySelector('.d20-result-desc');
    this._rollBtn = backdrop.querySelector('.d20-roll-btn');
    this._confirmBtn = backdrop.querySelector('.d20-confirm-btn');

    this._unbinds.push(
      bindTap(this._canvasBtn, () => {
        if (this._phase === 'idle') this.triggerRoll();
        else if (this._phase === 'landed') this.confirmAndClose();
      }),
      bindTap(this._rollBtn, () => this.triggerRoll()),
      bindTap(this._confirmBtn, () => this.confirmAndClose())
    );
  }

  _bindEvents() {
    const onResize = () => {
      if (this._isOpen) this._die.resize();
    };
    if (typeof window !== 'undefined') {
      window.addEventListener('resize', onResize, { passive: true });
      this._unbinds.push(() => window.removeEventListener('resize', onResize));
    }

    if (!this._bus) return;

    this._unsubs.push(
      this._bus.on(EVENTS.D20_REQUEST, (req) => {
        this.open(req);
      }),
      this._bus.on(EVENTS.GAME_RESET, () => {
        this.reset();
      })
    );
  }

  _handleBounce(idx) {
    // Emit tiny camera micro-shake on first floor hit so roll feels physical
    if (idx === 0) {
      this._bus?.emit(EVENTS.CAMERA_SHAKE, { trauma: 0.12, tier: 'small' });
    }
  }

  _handleLand(rollValue) {
    this._phase = 'landed';
    const req = this._currentRequest || { reason: 'chest', ctxKey: 'chest_unlock', dc: 0, bonus: 0 };
    const tier = this._pendingTier || getTierForRoll(rollValue);
    const total = rollValue + (req.bonus || 0);
    const isNat20 = rollValue === 20;
    const isCrit = rollValue >= 15;
    const success = req.dc > 0 ? total >= req.dc : true;

    this._lastResult = {
      reason: req.reason,
      roll: rollValue,
      total,
      tierIndex: tier.index,
      isNat20,
      isCrit,
      success,
      critMultiplier: tier.critMultiplier,
      bonusGold: tier.bonusGold,
    };

    // Activate Acornia Radial Cream-and-Berry Comic Sunburst + Twinkling Stars!
    this._sunburstStage.classList.add('is-active');
    this._sunburstStage.classList.toggle('is-nat20', isNat20);
    this._card.classList.toggle('is-nat20', isNat20);

    this._tapHintEl.style.display = 'none';
    this._tierBadgeEl.textContent = isNat20 ? '⭐ EFSANEVİ 20! ⭐' : tier.titleTr;
    this._tierBadgeEl.style.background = tier.badgeBg || '#5e1d40';

    if (req.bonus > 0 && req.dc > 0) {
      const modStr = req.modLabelTr || `+${req.bonus}`;
      this._rollReadoutEl.textContent = `Zar ${rollValue} ${modStr} = ${total} (DC ${req.dc})`;
      this._descEl.textContent = success
        ? 'Mühür parlayarak çözüldü! Ekstra mana kristali kazandın!'
        : 'Mühür çatladı! Küçük bir gölge kıvılcımı sıçradı ama geçit yine de açıldı!';
    } else if (req.ctxKey === 'boss_crit') {
      this._rollReadoutEl.textContent = `D20: ${rollValue}  •  ${tier.critMultiplier}× Hasar`;
      this._descEl.textContent = tier.combatDescTr;
    } else {
      this._rollReadoutEl.textContent = `D20 Sonucu: ${rollValue}`;
      this._descEl.textContent = tier.chestDescTr;
    }

    this._resultBox.classList.add('is-visible');
    this._confirmBtn.classList.remove('is-hidden');
    this._confirmBtn.classList.toggle('is-gold', isNat20);

    try {
      this._confirmBtn.focus({ preventScroll: true });
    } catch {
      // ignore
    }

    this._bus?.emit(EVENTS.VFX_SUNBURST, { active: true, accentColor: tier.colorHex });
    if (isNat20) {
      this._bus?.emit(EVENTS.UI_BANNER, {
        titleTr: 'EFSANEVİ 20!',
        subtitleTr: 'DOĞAL 20 — KRİTİK!',
        tone: 'gold',
        durationMs: 2000,
      });
    }
  }

  _handleKeyDown(e) {
    if (!this._isOpen) return;
    if (e.code === 'Space' || e.code === 'Enter' || e.code === 'KeyE') {
      e.preventDefault();
      e.stopPropagation();
      if (this._phase === 'idle') {
        this.triggerRoll();
      } else if (this._phase === 'landed') {
        this.confirmAndClose();
      }
    }
  }
}
