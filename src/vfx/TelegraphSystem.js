/**
 * TelegraphSystem — Zero-GC ObjectPool of GPU floor telegraph shader decals.
 * Single unified WebGL2 ShaderMaterial (1 GPU program) supporting all 4 shapes:
 *   0: 'circle'     (Boss slam / AoE fill + double warning ring + inner hatch)
 *   1: 'cone'       (Boss breath / shard barrage fan with exact Euclidean radius & angle)
 *   2: 'line'       (Enemy lunge / aim lane with scrolling forward chevrons)
 *   3: 'spawn_ring' (Acornia magenta pulsing enemy spawn ring + white-pink burst flash)
 */

import * as THREE from 'three';
import { EVENTS } from '../core/EventBus.js';
import { ObjectPool } from '../core/ObjectPool.js';
import { PALETTES, VFX_CONFIG } from '../data/gameConfig.js';
import { GLOBAL_SHADER_UNIFORMS } from './MaterialEnhancer.js';

const SHAPE_MAP = Object.freeze({
  circle: 0,
  RING_FILL: 0,
  ring: 0,
  cone: 1,
  CONE_FILL: 1,
  line: 2,
  LINE_FILL: 2,
  spawn_ring: 3,
  SPAWN_RING: 3,
});

const TELEGRAPH_VERT = /* glsl */ `
varying vec2 vUv;
void main() {
  vUv = uv;
  gl_Position = projectionMatrix * modelViewMatrix * vec4( position, 1.0 );
}
`;

const TELEGRAPH_FRAG = /* glsl */ `
uniform float uTime;
uniform int uShape;
uniform float uProgress;
uniform float uConeHalfRad;
uniform float uAspect;
uniform float uDetonateFlash;
uniform float uOpacity;
uniform float uHeavyPattern;
uniform vec3 uColor;
varying vec2 vUv;

void main() {
  vec2 p = vUv * 2.0 - 1.0;
  float shapeMask = 0.0;
  float border = 0.0;
  float fillZone = 0.0;
  float detail = 0.0;

  if ( uShape == 0 ) {
    // CIRCLE AoE (Boss slam / leap / meteor)
    float r = length( p );
    shapeMask = 1.0 - smoothstep( 0.95, 1.0, r );
    float outerRing = smoothstep( 0.87, 0.93, r ) * shapeMask;
    float secondRing = smoothstep( 0.78, 0.81, r ) * ( 1.0 - smoothstep( 0.82, 0.85, r ) ) * uHeavyPattern;
    fillZone = ( 1.0 - smoothstep( uProgress - 0.035, uProgress + 0.012, r ) ) * shapeMask;
    float leadRing = smoothstep( uProgress - 0.075, uProgress - 0.015, r ) * fillZone;

    // Subtle diagonal warning hatch for heavy/boss slams (shape + pattern, never color-only)
    float hatch = step( 0.58, fract( ( p.x + p.y ) * 6.0 - uTime * 1.4 ) ) * uHeavyPattern * 0.22;
    float radialTick = smoothstep( 0.82, 0.96, sin( atan( p.y, p.x ) * 12.0 + uTime * 1.6 ) * 0.5 + 0.5 ) * outerRing * 0.35;
    border = clamp( max( max( outerRing, secondRing * 0.8 ), leadRing * 0.9 ), 0.0, 1.0 );
    detail = ( hatch * fillZone ) + radialTick;
  } else if ( uShape == 1 ) {
    // CONE / BREATH FAN (apex at vUv = (0.5, 0.0), aiming +vUv.y = exact +Z forward)
    vec2 cp = vec2( vUv.x * 2.0 - 1.0, vUv.y );
    float r = length( cp );
    float ang = abs( atan( cp.x, max( cp.y, 0.0001 ) ) );
    float inR = 1.0 - smoothstep( 0.95, 1.0, r );
    float inA = 1.0 - smoothstep( uConeHalfRad - 0.032, uConeHalfRad, ang );
    shapeMask = inR * inA;

    float outerArc = smoothstep( 0.88, 0.94, r ) * inA;
    float sideEdge = smoothstep( uConeHalfRad - 0.065, uConeHalfRad - 0.015, ang ) * inR;
    fillZone = ( 1.0 - smoothstep( uProgress - 0.035, uProgress + 0.012, r ) ) * shapeMask;
    float leadArc = smoothstep( uProgress - 0.07, uProgress - 0.015, r ) * fillZone;
    float pulseWave = smoothstep( 0.72, 0.96, sin( r * 22.0 - uTime * 9.0 ) * 0.5 + 0.5 ) * fillZone * 0.26;

    border = clamp( max( max( outerArc, sideEdge ), leadArc * 0.85 ), 0.0, 1.0 ) * shapeMask;
    detail = pulseWave;
  } else if ( uShape == 2 ) {
    // LINE CHARGE / AIM LANE (origin vUv.y=0 -> tip vUv.y=1)
    float ax = abs( p.x );
    float edgeX = smoothstep( 0.80, 0.93, ax );
    float edgeY = smoothstep( 0.92, 0.99, abs( p.y ) );
    shapeMask = ( 1.0 - smoothstep( 0.95, 1.0, ax ) ) * ( 1.0 - smoothstep( 0.97, 1.0, abs( p.y ) ) );
    fillZone = ( 1.0 - smoothstep( uProgress - 0.035, uProgress + 0.012, vUv.y ) ) * shapeMask;
    float leadBar = smoothstep( uProgress - 0.06, uProgress - 0.01, vUv.y ) * fillZone;

    // Scrolling forward directional chevrons
    float chevCoord = fract( vUv.y * max( 2.0, uAspect * 1.15 ) - ax * 0.42 - uTime * 2.8 );
    float chevron = smoothstep( 0.65, 0.78, chevCoord ) * ( 1.0 - smoothstep( 0.82, 0.94, chevCoord ) ) * shapeMask;
    border = clamp( max( max( edgeX, edgeY ), leadBar * 0.9 ), 0.0, 1.0 ) * shapeMask;
    detail = chevron * ( 0.35 + fillZone * 0.35 );
  } else {
    // SPAWN RING (Acornia devlog_arena_1 magenta-pink pulsing enemy spawn burst)
    float r = length( p );
    float ang = atan( p.y, p.x );
    shapeMask = 1.0 - smoothstep( 0.94, 1.0, r );

    // Outer glowing ring + contracting inner summoning ring + 6-point rotating star rune
    float outerRing = smoothstep( 0.80, 0.90, r ) * shapeMask;
    float contractR = mix( 0.92, 0.14, clamp( uProgress, 0.0, 1.0 ) );
    float contractRing = ( 1.0 - smoothstep( 0.0, 0.09, abs( r - contractR ) ) ) * shapeMask;
    float star = pow( abs( cos( ang * 3.0 + uTime * 3.4 ) ), 3.0 );
    float starMask = ( 1.0 - smoothstep( 0.25, 0.85, r + star * 0.22 ) ) * shapeMask;
    float corePop = ( 1.0 - smoothstep( 0.0, 0.42, r ) ) * smoothstep( 0.68, 1.0, uProgress );

    border = clamp( max( outerRing, contractRing ), 0.0, 1.0 );
    fillZone = clamp( starMask * 0.65 + corePop * 1.1, 0.0, 1.0 );
    detail = corePop * 0.85;
  }

  // Urgent imminent detonation pulse (uProgress >= 0.84) + snap detonation flash!
  float urgent = smoothstep( 0.82, 0.98, uProgress );
  float strobe = 1.0 + urgent * ( 0.38 + 0.38 * sin( uTime * 38.0 ) );
  float snap = max( urgent * 0.65, uDetonateFlash );

  vec3 hotColor = mix( uColor, vec3( 1.0, 0.96, 0.78 ), clamp( snap, 0.0, 0.92 ) );
  vec3 col = hotColor * ( 1.15 + border * 0.95 + detail * 0.85 + uDetonateFlash * 1.4 ) * strobe;

  float alpha = ( shapeMask * 0.15 + fillZone * 0.30 + border * 0.84 + detail * 0.45 + uDetonateFlash * 0.55 ) * uOpacity;
  if ( alpha < 0.01 ) discard;

  gl_FragColor = vec4( col, clamp( alpha, 0.0, 0.96 ) );
  #include <tonemapping_fragment>
  #include <colorspace_fragment>
}
`;

export class TelegraphSystem {
  /**
   * @param {object} options
   * @param {THREE.Scene} options.scene
   * @param {import('../core/EventBus.js').EventBus} [options.bus]
   * @param {object} [options.config]
   * @param {number} [options.poolSize]
   */
  constructor({ scene, bus = null, config = null, poolSize = null } = {}) {
    if (!scene) {
      throw new Error('TelegraphSystem requires a THREE.Scene');
    }
    this.scene = scene;
    this.bus = bus;
    this.config = config;

    const capacity =
      poolSize || (VFX_CONFIG.pools.telegraphs || 10) + (VFX_CONFIG.pools.spawnRings || 6);

    this.root = new THREE.Group();
    this.root.name = 'TelegraphSystemRoot';
    this.scene.add(this.root);

    // Single shared unit plane geometry: normal +Y, uv.y=0 at z=-1, uv.y=1 at z=+1 (+Z forward!)
    this._sharedGeo = new THREE.PlaneGeometry(2.0, 2.0, 1, 1);
    this._sharedGeo.rotateX(-Math.PI * 0.5);
    this._sharedGeo.rotateY(Math.PI);

    /** @type {Map<string, object>} */
    this._byId = new Map();
    this._autoIdCounter = 0;

    this._pool = new ObjectPool(
      () => this._createDecal(),
      capacity,
      {
        maxSize: capacity,
        onAcquire: (item) => {
          item.mesh.visible = true;
          item.active = true;
          item.detonating = false;
          item.detonateElapsed = 0;
          item.elapsed = 0;
          item.externalProgress = false;
          item.uniforms.uDetonateFlash.value = 0.0;
          item.uniforms.uOpacity.value = 1.0;
        },
        onRelease: (item) => {
          if (item.id && this._byId.get(item.id) === item) {
            this._byId.delete(item.id);
          }
          item.id = '';
          item.active = false;
          item.detonating = false;
          item.mesh.visible = false;
        },
        onDispose: (item) => {
          item.mesh.material.dispose();
          this.root.remove(item.mesh);
        },
      }
    );

    this._unsubs = [];
    this._bindEvents();
  }

  _createDecal() {
    const uniforms = {
      uTime: GLOBAL_SHADER_UNIFORMS.uTime,
      uShape: { value: 0 },
      uProgress: { value: 0.0 },
      uConeHalfRad: { value: 0.6 },
      uAspect: { value: 2.0 },
      uDetonateFlash: { value: 0.0 },
      uOpacity: { value: 1.0 },
      uHeavyPattern: { value: 0.0 },
      uColor: { value: new THREE.Color('#FF3366') },
    };

    const mat = new THREE.ShaderMaterial({
      uniforms,
      vertexShader: TELEGRAPH_VERT,
      fragmentShader: TELEGRAPH_FRAG,
      transparent: true,
      depthWrite: false,
      polygonOffset: true,
      polygonOffsetFactor: -2,
      polygonOffsetUnits: -2,
    });

    const mesh = new THREE.Mesh(this._sharedGeo, mat);
    mesh.visible = false;
    mesh.renderOrder = 2;
    mesh.frustumCulled = true;
    this.root.add(mesh);

    return {
      id: '',
      shapeIndex: 0,
      mesh,
      uniforms,
      active: false,
      elapsed: 0,
      durationSec: 0.75,
      externalProgress: false,
      detonating: false,
      detonateElapsed: 0,
      detonateHoldSec: 0.11,
    };
  }

  _bindEvents() {
    if (!this.bus) return;

    this._unsubs.push(
      this.bus.on(EVENTS.ENEMY_TELEGRAPH, (payload) => {
        if (!payload) return;
        this.spawnOrUpdate(payload);
      })
    );

    this._unsubs.push(
      this.bus.on(EVENTS.ENEMY_TELEGRAPH_CANCEL, (payload) => {
        if (!payload || !payload.id) return;
        this.cancel(payload.id);
      })
    );

    this._unsubs.push(
      this.bus.on(EVENTS.WORLD_SWAPPED, () => {
        this.cancelAll();
      })
    );

    this._unsubs.push(
      this.bus.on(EVENTS.GAME_RESET, () => {
        this.reset();
      })
    );
  }

  /**
   * Spawn a new floor telegraph decal or update an existing one matching `opts.id`.
   * @param {object} opts
   */
  spawnOrUpdate(opts = {}) {
    const id = opts.id || `tel_${++this._autoIdCounter}`;
    let item = this._byId.get(id);

    if (!item) {
      item = this._pool.acquire();
      if (!item) {
        // Recycle oldest active telegraph cleanly if pool reaches capacity
        const oldest = this._pool._active[0];
        if (!oldest) return null;
        this._pool.release(oldest);
        item = this._pool.acquire();
        if (!item) return null;
      }
      item.id = id;
      this._byId.set(id, item);
    }

    const shapeKey = opts.shape || 'circle';
    const shapeIdx = SHAPE_MAP[shapeKey] !== undefined ? SHAPE_MAP[shapeKey] : 0;
    item.shapeIndex = shapeIdx;
    item.uniforms.uShape.value = shapeIdx;

    const x = Number.isFinite(opts.x) ? opts.x : 0;
    const z = Number.isFinite(opts.z) ? opts.z : 0;
    const yaw = Number.isFinite(opts.yaw) ? opts.yaw : 0;
    const radius = Math.max(0.25, opts.radius ?? 2.2);
    const length = Math.max(0.5, opts.length ?? radius * 2.0);
    const width = Math.max(0.3, opts.width ?? (shapeIdx === 2 ? radius * 2.0 : radius));
    const angleRad = Math.max(0.15, opts.angleRad ?? opts.coneRad ?? 1.15);

    const sinY = Math.sin(yaw);
    const cosY = Math.cos(yaw);
    const yPos = 0.036 + (shapeIdx === 3 ? 0.004 : 0.0);

    if (shapeIdx === 0 || shapeIdx === 3) {
      // Circle or Spawn Ring: centered on (x, z)
      item.mesh.position.set(x, yPos, z);
      item.mesh.rotation.set(0, yaw, 0);
      item.mesh.scale.set(radius, 1.0, radius);
      item.uniforms.uAspect.value = 1.0;
    } else if (shapeIdx === 1) {
      // Cone: apex at (x, z), extending forward `length` along (sinY, cosY)
      const halfL = length * 0.5;
      item.mesh.position.set(x + sinY * halfL, yPos, z + cosY * halfL);
      item.mesh.rotation.set(0, yaw, 0);
      item.mesh.scale.set(length, 1.0, halfL);
      item.uniforms.uConeHalfRad.value = angleRad * 0.5;
      item.uniforms.uAspect.value = 1.0;
    } else {
      // Line: base at (x, z), width `width`, extending forward `length` along (sinY, cosY)
      const halfL = length * 0.5;
      item.mesh.position.set(x + sinY * halfL, yPos, z + cosY * halfL);
      item.mesh.rotation.set(0, yaw, 0);
      item.mesh.scale.set(width * 0.5, 1.0, halfL);
      item.uniforms.uAspect.value = length / Math.max(0.25, width);
    }

    // Color & accessibility pattern differentiation
    const defaultHex =
      shapeIdx === 3
        ? PALETTES.mirror.spawnMagenta
        : radius >= 3.8
          ? '#FF4D1A'
          : '#FF3366';
    item.uniforms.uColor.value.set(opts.colorHex || defaultHex);
    item.uniforms.uHeavyPattern.value = shapeIdx === 0 && radius >= 3.5 ? 1.0 : 0.0;

    if (Number.isFinite(opts.durationSec) && opts.durationSec > 0) {
      item.durationSec = opts.durationSec;
    }
    if (typeof opts.progress === 'number' && Number.isFinite(opts.progress)) {
      item.externalProgress = true;
      item.uniforms.uProgress.value = THREE.MathUtils.clamp(opts.progress, 0.0, 1.0);
      if (opts.progress >= 1.0 && !item.detonating) {
        item.detonating = true;
        item.detonateElapsed = 0;
        item.uniforms.uDetonateFlash.value = 1.0;
      }
    } else if (!item.externalProgress) {
      item.uniforms.uProgress.value = THREE.MathUtils.clamp(
        item.elapsed / Math.max(0.05, item.durationSec),
        0.0,
        1.0
      );
    }

    return item;
  }

  /**
   * Convenience alias matching direct spawn calls.
   */
  spawn(opts) {
    return this.spawnOrUpdate(opts);
  }

  /**
   * Trigger snap detonation flash and release a telegraph early or on impact.
   */
  detonate(id) {
    const item = this._byId.get(id);
    if (!item) return;
    item.detonating = true;
    item.detonateElapsed = 0;
    item.uniforms.uProgress.value = 1.0;
    item.uniforms.uDetonateFlash.value = 1.0;
  }

  /**
   * Immediately cancel and return a telegraph decal to the pool.
   */
  cancel(id) {
    const item = this._byId.get(id);
    if (!item) return;
    this._pool.release(item);
  }

  cancelAll() {
    this._byId.clear();
    this._pool.releaseAll();
  }

  getActiveCount() {
    return this._pool.activeCount;
  }

  get activeCount() {
    return this._pool.activeCount;
  }

  getPrewarmMeshes() {
    return this.root.children;
  }

  /**
   * Advance all active floor telegraphs & snap detonation flashes (zero allocations).
   */
  update(realDt, scaledDt = realDt) {
    const dt = Number.isFinite(scaledDt) && scaledDt >= 0 ? scaledDt : 0;
    const rdt = Number.isFinite(realDt) && realDt >= 0 ? realDt : 0;

    this._pool.forEachActive((item) => {
      if (item.detonating) {
        item.detonateElapsed += rdt;
        const u = Math.min(1.0, item.detonateElapsed / item.detonateHoldSec);
        item.uniforms.uDetonateFlash.value = 1.0 - u;
        item.uniforms.uOpacity.value = 1.0 - u * u;
        if (u >= 1.0) {
          this._pool.release(item);
        }
        return;
      }

      if (!item.externalProgress) {
        item.elapsed += dt;
        const progress = Math.min(1.0, item.elapsed / Math.max(0.05, item.durationSec));
        item.uniforms.uProgress.value = progress;
        if (progress >= 1.0) {
          item.detonating = true;
          item.detonateElapsed = 0;
          item.uniforms.uDetonateFlash.value = 1.0;
        }
      }
    });
  }

  reset() {
    this.cancelAll();
  }

  dispose() {
    for (let i = 0; i < this._unsubs.length; i++) {
      this._unsubs[i]();
    }
    this._unsubs.length = 0;
    this._byId.clear();
    this._pool.dispose();
    this._sharedGeo.dispose();
    this.scene.remove(this.root);
  }
}

export default TelegraphSystem;
