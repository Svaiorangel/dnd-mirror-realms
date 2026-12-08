/**
 * VFXManager — Single procedural 512x512 8-tile VFX canvas atlas + pre-warmed zero-GC pools
 * consolidated into ONLY 5 WebGL2 shader programs (well under Gate G9 `programs <= 25`):
 *   Prog 1 (vfx-toon-instanced-v2): Dust Puffs, Crystal Shards, Splinter/Coin Debris & Blob Shadows
 *   Prog 2 (vfx-atlas-particles-v2): Starbursts, 4-pt Sparks, Speed-Shards, Wind-Lines & 3-Star Dizzy Halos
 *   Prog 3 (vfx-fresnel-dome-v2): Coral-Pink Voronoi Boss Shield Dome & Scalloped Fresnel Explosion Domes
 *   Prog 4 (vfx-additive-uv-v2): 3D Curved Slash Ribbons, Golden Shockwave Rings, God-Rays, Sun-Shafts & Rings
 *   Prog 5 (vfx-ambient-motes-v2): GPU-Animated Dual-World Fireflies <-> Rising Crimson Embers/Wisps
 * Exposes getDebugSnapshot() & window.__VFX_DEBUG__.
 */

import * as THREE from 'three';
import { EVENTS } from '../core/EventBus.js';
import { ObjectPool } from '../core/ObjectPool.js';
import {
  COMBAT_CONFIG,
  PALETTES,
  VFX_CONFIG,
  WORLD_IDS,
  WORLD_LAYOUT,
} from '../data/gameConfig.js';
import { GLOBAL_SHADER_UNIFORMS } from './MaterialEnhancer.js';

// ============================================================================
// 1. PROCEDURAL 512x512 8-TILE (4x4 SQUARE GRID, ROWS 0-1) VFX CANVAS ATLAS
// ============================================================================

export function createVFXAtlas() {
  const size = 512;
  const cell = 128;

  if (typeof document === 'undefined') {
    const data = new Uint8Array(4 * 4 * 4);
    data.fill(255);
    const fallback = new THREE.DataTexture(data, 4, 4);
    fallback.colorSpace = THREE.SRGBColorSpace;
    fallback.needsUpdate = true;
    return fallback;
  }

  const canvas = document.createElement('canvas');
  canvas.width = size;
  canvas.height = size;
  const ctx = canvas.getContext('2d');
  ctx.clearRect(0, 0, size, size);

  const cellCenter = (col, row) => ({
    cx: col * cell + cell * 0.5,
    cy: row * cell + cell * 0.5,
    r: cell * 0.44,
  });

  // Tile 0 (col 0, row 0): Soft Radial Orb Glow
  {
    const { cx, cy, r } = cellCenter(0, 0);
    const grad = ctx.createRadialGradient(cx, cy, 0, cx, cy, r);
    grad.addColorStop(0.0, 'rgba(255,255,255,1.0)');
    grad.addColorStop(0.28, 'rgba(255,255,255,0.85)');
    grad.addColorStop(0.62, 'rgba(255,255,255,0.28)');
    grad.addColorStop(1.0, 'rgba(255,255,255,0.0)');
    ctx.fillStyle = grad;
    ctx.fillRect(0, 0, cell, cell);
  }

  // Tile 1 (col 1, row 0): Crisp 4-Point Diamond Star Glint
  {
    const { cx, cy, r } = cellCenter(1, 0);
    ctx.save();
    ctx.translate(cx, cy);
    const halo = ctx.createRadialGradient(0, 0, 0, 0, 0, r * 0.68);
    halo.addColorStop(0, 'rgba(255,255,255,0.95)');
    halo.addColorStop(0.5, 'rgba(255,255,255,0.3)');
    halo.addColorStop(1, 'rgba(255,255,255,0.0)');
    ctx.fillStyle = halo;
    ctx.beginPath();
    ctx.arc(0, 0, r * 0.68, 0, Math.PI * 2);
    ctx.fill();

    ctx.fillStyle = '#FFFFFF';
    ctx.beginPath();
    const inner = r * 0.19;
    for (let i = 0; i < 8; i++) {
      const ang = (i * Math.PI) / 4;
      const rad = i % 2 === 0 ? r : inner;
      const px = Math.cos(ang) * rad;
      const py = Math.sin(ang) * rad;
      if (i === 0) ctx.moveTo(px, py);
      else ctx.lineTo(px, py);
    }
    ctx.closePath();
    ctx.fill();
    ctx.restore();
  }

  // Tile 2 (col 2, row 0): Jagged 8-Point Comic Impact Starburst
  {
    const { cx, cy, r } = cellCenter(2, 0);
    ctx.save();
    ctx.translate(cx, cy);
    ctx.fillStyle = '#FFFFFF';
    ctx.beginPath();
    const spikes = 8;
    for (let i = 0; i < spikes * 2; i++) {
      const ang = (i * Math.PI) / spikes;
      const isOuter = i % 2 === 0;
      const asym = isOuter ? (i % 4 === 0 ? 1.0 : 0.78) : 0.30;
      const rad = r * asym;
      const px = Math.cos(ang) * rad;
      const py = Math.sin(ang) * rad;
      if (i === 0) ctx.moveTo(px, py);
      else ctx.lineTo(px, py);
    }
    ctx.closePath();
    ctx.fill();
    ctx.restore();
  }

  // Tile 3 (col 3, row 0): Stylized Billowy Cloud Puff
  {
    const { cx, cy, r } = cellCenter(3, 0);
    ctx.save();
    ctx.translate(cx, cy);
    const lobes = [
      [0, 0, 0.56],
      [-0.36, 0.08, 0.38],
      [0.36, 0.08, 0.38],
      [-0.20, -0.28, 0.36],
      [0.22, -0.26, 0.34],
      [0.0, 0.28, 0.36],
    ];
    for (let i = 0; i < lobes.length; i++) {
      const [lx, ly, lr] = lobes[i];
      const g = ctx.createRadialGradient(lx * r, ly * r, 0, lx * r, ly * r, lr * r);
      g.addColorStop(0.0, 'rgba(255,255,255,0.98)');
      g.addColorStop(0.75, 'rgba(245,240,235,0.88)');
      g.addColorStop(1.0, 'rgba(245,240,235,0.0)');
      ctx.fillStyle = g;
      ctx.beginPath();
      ctx.arc(lx * r, ly * r, lr * r, 0, Math.PI * 2);
      ctx.fill();
    }
    ctx.restore();
  }

  // Tile 4 (col 0, row 1): Elongated Sharp Triangular Speed-Shard
  {
    const { cx, cy, r } = cellCenter(0, 1);
    ctx.save();
    ctx.translate(cx, cy);
    const g = ctx.createLinearGradient(0, -r, 0, r);
    g.addColorStop(0.0, 'rgba(255,255,255,1.0)');
    g.addColorStop(0.65, 'rgba(255,255,255,0.92)');
    g.addColorStop(1.0, 'rgba(255,255,255,0.0)');
    ctx.fillStyle = g;
    ctx.beginPath();
    ctx.moveTo(0, -r);
    ctx.lineTo(r * 0.26, r * 0.32);
    ctx.lineTo(0, r);
    ctx.lineTo(-r * 0.26, r * 0.32);
    ctx.closePath();
    ctx.fill();
    ctx.restore();
  }

  // Tile 5 (col 1, row 1): Soft Grounded Blob Shadow Disc
  {
    const { cx, cy, r } = cellCenter(1, 1);
    const grad = ctx.createRadialGradient(cx, cy, r * 0.1, cx, cy, r);
    grad.addColorStop(0.0, 'rgba(255,255,255,1.0)');
    grad.addColorStop(0.55, 'rgba(255,255,255,0.78)');
    grad.addColorStop(0.84, 'rgba(255,255,255,0.22)');
    grad.addColorStop(1.0, 'rgba(255,255,255,0.0)');
    ctx.fillStyle = grad;
    ctx.fillRect(cell, cell, cell, cell);
  }

  // Tile 6 (col 2, row 1): Vertical Feathered God-Ray Beam Ribbon
  {
    const x0 = 2 * cell;
    const y0 = 1 * cell;
    ctx.save();
    const hGrad = ctx.createLinearGradient(x0, y0, x0 + cell, y0);
    hGrad.addColorStop(0.0, 'rgba(255,255,255,0.0)');
    hGrad.addColorStop(0.22, 'rgba(255,255,255,0.45)');
    hGrad.addColorStop(0.42, 'rgba(255,255,255,0.95)');
    hGrad.addColorStop(0.5, 'rgba(255,255,255,1.0)');
    hGrad.addColorStop(0.58, 'rgba(255,255,255,0.95)');
    hGrad.addColorStop(0.78, 'rgba(255,255,255,0.45)');
    hGrad.addColorStop(1.0, 'rgba(255,255,255,0.0)');
    ctx.fillStyle = hGrad;
    ctx.fillRect(x0, y0, cell, cell);
    ctx.fillStyle = 'rgba(255,255,255,0.35)';
    ctx.fillRect(x0 + cell * 0.34, y0, 6, cell);
    ctx.fillRect(x0 + cell * 0.62, y0, 5, cell);
    ctx.restore();
  }

  // Tile 7 (col 3, row 1): Chunky 5-Point Stylized Dizzy Star
  {
    const { cx, cy, r } = cellCenter(3, 1);
    ctx.save();
    ctx.translate(cx, cy);
    ctx.fillStyle = '#FFFFFF';
    ctx.strokeStyle = 'rgba(255,255,255,0.65)';
    ctx.lineWidth = 4;
    ctx.lineJoin = 'round';
    ctx.beginPath();
    const inner = r * 0.46;
    for (let i = 0; i < 10; i++) {
      const ang = -Math.PI * 0.5 + (i * Math.PI) / 5;
      const rad = i % 2 === 0 ? r * 0.92 : inner;
      const px = Math.cos(ang) * rad;
      const py = Math.sin(ang) * rad;
      if (i === 0) ctx.moveTo(px, py);
      else ctx.lineTo(px, py);
    }
    ctx.closePath();
    ctx.fill();
    ctx.stroke();
    ctx.restore();
  }

  const tex = new THREE.CanvasTexture(canvas);
  tex.colorSpace = THREE.SRGBColorSpace;
  tex.generateMipmaps = true;
  tex.minFilter = THREE.LinearMipmapLinearFilter;
  tex.magFilter = THREE.LinearFilter;
  tex.wrapS = THREE.ClampToEdgeWrapping;
  tex.wrapT = THREE.ClampToEdgeWrapping;
  tex.needsUpdate = true;
  return tex;
}

// ============================================================================
// 2. FIVE CONSOLIDATED WEBGL2 / GLSL ES 3.00 SHADERS (ZERO UNIFORM INITIALIZERS!)
// ============================================================================

// --- PROG 1: Unified Instanced Toon Mesh (Dust/CrystalShards/Debris) + Contact Blob Shadow ---
const TOON_INST_VERT = /* glsl */ `
varying vec2 vUv;
varying vec3 vNormalView;
varying vec3 vViewDir;
varying vec3 vColor;
void main() {
  vUv = uv;
  #ifdef USE_INSTANCING_COLOR
    vColor = instanceColor;
  #else
    vColor = vec3( 1.0, 0.96, 0.90 );
  #endif
  vec4 mvPos = vec4( position, 1.0 );
  vec3 nObj = normal;
  #ifdef USE_INSTANCING
    mvPos = instanceMatrix * mvPos;
    nObj = mat3( instanceMatrix ) * nObj;
  #endif
  mvPos = modelViewMatrix * mvPos;
  vNormalView = normalize( normalMatrix * nObj );
  vViewDir = normalize( -mvPos.xyz );
  gl_Position = projectionMatrix * mvPos;
}
`;

const TOON_INST_FRAG = /* glsl */ `
uniform int uInstMode; // 0 = 2-band toon puff/crystal/debris, 1 = Atlas Tile 5 contact blob shadow
uniform sampler2D uAtlas;
uniform vec3 uSunDirView;
uniform vec3 uShadowTint;
uniform float uOpacity;
varying vec2 vUv;
varying vec3 vNormalView;
varying vec3 vViewDir;
varying vec3 vColor;
void main() {
  if ( uInstMode == 1 ) {
    vec2 tileUv = vec2( 0.25 + vUv.x * 0.25, 0.5 + vUv.y * 0.25 );
    float a = texture2D( uAtlas, tileUv ).a * uOpacity;
    if ( a < 0.01 ) discard;
    gl_FragColor = vec4( uShadowTint, a );
  } else {
    vec3 N = normalize( vNormalView );
    vec3 V = normalize( vViewDir );
    float halfLambert = dot( N, normalize( uSunDirView ) ) * 0.5 + 0.5;
    float toon = smoothstep( 0.25, 0.72, halfLambert );
    float fresnel = pow( 1.0 - clamp( abs( dot( N, V ) ), 0.0, 1.0 ), 2.2 );
    vec3 shaded = mix( vColor * uShadowTint, vColor * 1.12, toon );
    shaded += vColor * fresnel * 0.30;
    gl_FragColor = vec4( shaded, uOpacity );
  }
  #include <tonemapping_fragment>
  #include <colorspace_fragment>
}
`;

// --- PROG 2: Unified Instanced Camera-Facing Atlas Particles (Starbursts, Sparks, Shards, Wind-Lines, Dizzy Stars) ---
const ATLAS_PARTICLE_VERT = /* glsl */ `
attribute vec4 aParams; // x: tileIdx (0..7), y: alpha, z: spinRad, w: stretchY
varying vec2 vUv;
varying float vAlpha;
varying vec3 vColor;
void main() {
  #ifdef USE_INSTANCING_COLOR
    vColor = instanceColor;
  #else
    vColor = vec3( 1.0 );
  #endif
  vAlpha = aParams.y;

  float idx = floor( aParams.x + 0.5 );
  float col = mod( idx, 4.0 );
  float vRow = 3.0 - floor( idx * 0.25 );
  vUv = vec2( ( col + uv.x ) * 0.25, ( vRow + uv.y ) * 0.25 );

  vec3 worldCenter = vec3( instanceMatrix[3][0], instanceMatrix[3][1], instanceMatrix[3][2] );
  float sx = length( instanceMatrix[0].xyz );
  float sy = length( instanceMatrix[1].xyz ) * max( 0.2, aParams.w );

  float c = cos( aParams.z );
  float s = sin( aParams.z );
  vec2 local = vec2( position.x * sx, position.y * sy );
  vec2 rotLocal = vec2( local.x * c - local.y * s, local.x * s + local.y * c );

  vec4 mvCenter = modelViewMatrix * vec4( worldCenter, 1.0 );
  mvCenter.xy += rotLocal;
  gl_Position = projectionMatrix * mvCenter;
}
`;

const ATLAS_PARTICLE_FRAG = /* glsl */ `
uniform sampler2D uAtlas;
varying vec2 vUv;
varying float vAlpha;
varying vec3 vColor;
void main() {
  if ( vAlpha < 0.005 ) discard;
  vec4 tex = texture2D( uAtlas, vUv );
  float a = tex.a * vAlpha;
  if ( a < 0.01 ) discard;
  gl_FragColor = vec4( tex.rgb * vColor * a, a );
}
`;

// --- PROG 3: Unified Fresnel Dome (Mode 0 = Voronoi Coral-Pink Boss Shield, Mode 1 = Scalloped Explosion Dome) ---
const FRESNEL_DOME_VERT = /* glsl */ `
uniform int uDomeMode;
uniform float uTime;
uniform float uCrackAmount;
varying vec3 vViewNormal;
varying vec3 vViewDir;
varying vec3 vLocalPos;
void main() {
  vec3 pos = position;
  if ( uDomeMode == 0 ) {
    float wobble = sin( uTime * 22.0 + pos.y * 9.0 + pos.x * 7.0 ) * 0.022 * uCrackAmount;
    pos += normal * wobble;
  }
  vLocalPos = normalize( position );
  vec4 mvPos = modelViewMatrix * vec4( pos, 1.0 );
  vViewNormal = normalize( normalMatrix * normal );
  vViewDir = normalize( -mvPos.xyz );
  gl_Position = projectionMatrix * mvPos;
}
`;

const FRESNEL_DOME_FRAG = /* glsl */ `
uniform int uDomeMode; // 0 = Voronoi Boss Shield, 1 = Scalloped Explosion Dome
uniform float uTime;
uniform float uCrackAmount;
uniform float uHitPulse;
uniform float uProgress;
uniform vec3 uPrimaryColor;
uniform vec3 uSecondaryColor;
varying vec3 vViewNormal;
varying vec3 vViewDir;
varying vec3 vLocalPos;

vec2 fdHash22( vec2 p ) {
  p = vec2( dot( p, vec2( 127.1, 311.7 ) ), dot( p, vec2( 269.5, 183.3 ) ) );
  return fract( sin( p ) * 43758.5453 );
}

float fdVoronoiEdge( vec2 x ) {
  vec2 n = floor( x );
  vec2 f = fract( x );
  float f1 = 8.0;
  float f2 = 8.0;
  for ( int j = -1; j <= 1; j++ ) {
    for ( int i = -1; i <= 1; i++ ) {
      vec2 g = vec2( float( i ), float( j ) );
      vec2 o = fdHash22( n + g );
      vec2 r = g + ( 0.15 + 0.70 * o ) - f;
      float d = dot( r, r );
      if ( d < f1 ) {
        f2 = f1;
        f1 = d;
      } else if ( d < f2 ) {
        f2 = d;
      }
    }
  }
  return sqrt( f2 ) - sqrt( f1 );
}

float fdHash3( vec3 p ) {
  p = fract( p * 0.1031 );
  p += dot( p, p.yzx + 33.33 );
  return fract( ( p.x + p.y ) * p.z );
}

float fdNoise3( vec3 p ) {
  vec3 i = floor( p );
  vec3 f = fract( p );
  f = f * f * ( 3.0 - 2.0 * f );
  return mix(
    mix( mix( fdHash3( i ), fdHash3( i + vec3(1,0,0) ), f.x ),
         mix( fdHash3( i + vec3(0,1,0) ), fdHash3( i + vec3(1,1,0) ), f.x ), f.y ),
    mix( mix( fdHash3( i + vec3(0,0,1) ), fdHash3( i + vec3(1,0,1) ), f.x ),
         mix( fdHash3( i + vec3(0,1,1) ), fdHash3( i + vec3(1,1,1) ), f.x ), f.y ),
    f.z
  );
}

void main() {
  vec3 N = normalize( vViewNormal );
  vec3 V = normalize( vViewDir );
  float ndotv = abs( dot( N, V ) );

  if ( uDomeMode == 0 ) {
    // MODE 0: CORAL-PINK #FF6B8B VORONOI-CRACKING BOSS SHIELD DOME (f16-f19)
    float fresnel = pow( 1.0 - clamp( ndotv, 0.0, 1.0 ), 2.05 );
    vec3 absP = abs( vLocalPos );
    vec3 blendW = pow( absP, vec3( 4.0 ) );
    blendW /= max( 0.0001, blendW.x + blendW.y + blendW.z );
    float eXY = fdVoronoiEdge( vLocalPos.xy * 4.4 );
    float eYZ = fdVoronoiEdge( vLocalPos.yz * 4.4 + vec2( 2.7, 1.3 ) );
    float eXZ = fdVoronoiEdge( vLocalPos.xz * 4.4 + vec2( 5.1, 3.9 ) );
    float edgeDist = eXY * blendW.z + eYZ * blendW.x + eXZ * blendW.y;
    float fineDist = fdVoronoiEdge( ( vLocalPos.xy + vLocalPos.zy * 0.65 ) * 8.2 );

    float crackWidth = mix( 0.0, 0.10, uCrackAmount );
    float primaryCrack = ( 1.0 - smoothstep( 0.0, max( 0.004, crackWidth ), edgeDist ) ) * step( 0.05, uCrackAmount );
    float fineCrack = ( 1.0 - smoothstep( 0.0, 0.055, fineDist ) ) * smoothstep( 0.35, 0.85, uCrackAmount );
    float totalCrack = clamp( primaryCrack * 0.88 + fineCrack * 0.42, 0.0, 1.0 );

    float gloss = pow( clamp( dot( N, normalize( vec3( 0.35, 0.72, 0.60 ) ) ), 0.0, 1.0 ), 20.0 );
    float pulse = 0.90 + 0.10 * sin( uTime * ( 3.2 + uCrackAmount * 14.0 ) );

    vec3 col = uPrimaryColor * ( 0.38 + fresnel * 1.75 ) * pulse;
    col += vec3( 1.0, 0.90, 0.95 ) * gloss * 0.65;
    col += uSecondaryColor * totalCrack * ( 1.85 + uCrackAmount * 1.15 );
    col = mix( col, vec3( 1.0, 0.98, 0.98 ) * 2.1, uHitPulse * 0.72 );

    float alpha = clamp( 0.08 + fresnel * 0.66 + totalCrack * 0.58 + uHitPulse * 0.30, 0.0, 0.86 );
    gl_FragColor = vec4( col, alpha );
  } else {
    // MODE 1: TRANSLUCENT WHITE/GOLD SCALLOPED FRESNEL EXPLOSION DOME (f23 / steam_ss_07)
    float fresnel = pow( 1.0 - clamp( ndotv, 0.0, 1.0 ), 1.75 );
    float n = fdNoise3( vLocalPos * 3.8 + vec3( 0.0, uProgress * 1.4, 0.0 ) );
    float peelCut = smoothstep( 0.28, 1.0, uProgress ) * 1.08 - 0.04;
    if ( n < peelCut ) discard;
    float rimPeel = 1.0 - smoothstep( peelCut, peelCut + 0.12, n );

    float coreHeat = 1.0 - smoothstep( 0.0, 0.52, uProgress );
    vec3 col = mix( uPrimaryColor * 1.55, uSecondaryColor * 2.15, coreHeat * ( 0.45 + 0.55 * ndotv ) );
    col += uSecondaryColor * rimPeel * 1.5;

    float fade = 1.0 - smoothstep( 0.65, 1.0, uProgress );
    float alpha = clamp( ( 0.24 + fresnel * 0.72 + coreHeat * 0.35 ) * fade, 0.0, 0.94 );
    if ( alpha < 0.01 ) discard;
    gl_FragColor = vec4( col, alpha );
  }
  #include <tonemapping_fragment>
  #include <colorspace_fragment>
}
`;

// --- PROG 4: Unified Additive UV VFX (0=SlashArc, 1=ShockwaveRing, 2=GodRay/SunShaft, 3=SolidRing) ---
const ADDITIVE_UV_VERT = /* glsl */ `
varying vec2 vUv;
varying vec3 vViewNormal;
varying vec3 vViewDir;
void main() {
  vUv = uv;
  vec4 mvPos = modelViewMatrix * vec4( position, 1.0 );
  vViewNormal = normalize( normalMatrix * normal );
  vViewDir = normalize( -mvPos.xyz );
  gl_Position = projectionMatrix * mvPos;
}
`;

const ADDITIVE_UV_FRAG = /* glsl */ `
uniform int uAddMode; // 0=SlashArc, 1=ShockwaveRing, 2=GodRay/SunShaft, 3=AuraRing
uniform float uTime;
uniform float uProgress;
uniform float uFlip;
uniform float uOpacity;
uniform vec3 uColorA;
uniform vec3 uColorB;
uniform sampler2D uAtlas;
varying vec2 vUv;
varying vec3 vViewNormal;
varying vec3 vViewDir;
void main() {
  if ( uAddMode == 0 ) {
    // 3D CURVED MELEE SLASH ARC RIBBON (bold sweeping blade crescent — Acornia Trait #6)
    float u = mix( vUv.x, 1.0 - vUv.x, step( uFlip, 0.0 ) );
    float v = vUv.y;
    float head = 1.0 - smoothstep( uProgress * 1.42 - 0.20, uProgress * 1.42 + 0.04, u );
    float tailStart = max( 0.0, ( uProgress - 0.32 ) * 1.42 );
    float tail = smoothstep( tailStart - 0.12, tailStart + 0.22, u );
    float streak = 0.75 + 0.25 * sin( v * 20.0 + u * 8.0 );
    float tipPhase = clamp( ( u - tailStart ) / max( 0.001, 1.0 - tailStart ), 0.0, 1.0 );
    float tipTaper = sin( tipPhase * 3.14159265 );
    float radial = smoothstep( 0.0, 0.16, v ) * ( 1.0 - smoothstep( 0.84, 1.0, v ) );
    float alpha = head * tail * radial * smoothstep( 0.02, 0.28, tipTaper ) * ( 1.0 - smoothstep( 0.72, 1.0, uProgress ) );
    if ( alpha < 0.01 ) discard;
    float coreBand = smoothstep( 0.44, 0.80, v ) * ( 1.0 - smoothstep( 0.86, 0.99, v ) );
    vec3 col = mix( uColorB * 1.85, uColorA * 2.55, coreBand * streak );
    gl_FragColor = vec4( col * alpha, alpha );
  } else if ( uAddMode == 1 ) {
    // GOLDEN PAINTERLY GROUND SHOCKWAVE RING (f23)
    vec2 p = vUv * 2.0 - 1.0;
    float r = length( p );
    if ( r > 1.0 ) discard;
    float ang = atan( p.y, p.x );
    float wobble = sin( ang * 11.0 + uProgress * 6.0 ) * 0.032 + cos( ang * 19.0 - uProgress * 8.0 ) * 0.016;
    float targetR = mix( 0.14, 0.92, uProgress ) + wobble;
    float bandW = mix( 0.18, 0.075, uProgress );
    float d = abs( r - targetR );
    float ring = 1.0 - smoothstep( 0.0, bandW, d );
    float core = 1.0 - smoothstep( 0.0, bandW * 0.38, d );
    float fade = 1.0 - smoothstep( 0.55, 1.0, uProgress );
    float alpha = ring * fade;
    if ( alpha < 0.01 ) discard;
    vec3 col = mix( uColorA * 1.75, uColorB * 2.35, core );
    gl_FragColor = vec4( col * alpha, alpha );
  } else if ( uAddMode == 2 ) {
    // VERTICAL GOLDEN GOD-RAY LOOT PILLAR / VOLUMETRIC SUN-SHAFT (Trait #11)
    float sideSoft = pow( clamp( abs( dot( normalize( vViewNormal ), normalize( vViewDir ) ) ), 0.0, 1.0 ), 1.35 );
    float vertFade = smoothstep( 0.0, 0.14, vUv.y ) * ( 1.0 - smoothstep( 0.45, 1.0, vUv.y ) );
    float scrollV = fract( vUv.y * 1.4 - uTime * 0.42 );
    vec2 tileUv = vec2( 0.5 + vUv.x * 0.25, 0.5 + scrollV * 0.25 );
    float beamTex = texture2D( uAtlas, tileUv ).a;
    float shimmer = 0.78 + 0.22 * sin( vUv.x * 18.8495 + uTime * 2.6 );
    float alpha = sideSoft * vertFade * ( 0.42 + beamTex * 0.58 ) * shimmer * uOpacity;
    if ( alpha < 0.008 ) discard;
    vec3 col = uColorA * ( 1.45 + ( 1.0 - vUv.y ) * 0.85 );
    gl_FragColor = vec4( col * alpha, alpha );
  } else {
    // STATIONARY AURA RING (Boss Shield Floor Intersection & Dizzy Halo Ring)
    float pulse = 0.82 + 0.18 * sin( uTime * 5.0 );
    float alpha = uOpacity * pulse;
    if ( alpha < 0.01 ) discard;
    gl_FragColor = vec4( uColorA * 1.35 * alpha, alpha );
  }
}
`;

// --- PROG 5: Dual-World GPU-Animated Ambient Motes (0 CPU Buffer Uploads/Frame!) ---
const AMBIENT_MOTES_VERT = /* glsl */ `
attribute float aPhase;
attribute float aSize;
attribute float aColorIdx;
uniform float uTime;
uniform float uWorldBlend;
uniform float uPixelRatio;
varying float vPhase;
varying float vColorIdx;
varying float vWorldBlend;
void main() {
  vPhase = aPhase;
  vColorIdx = aColorIdx;
  vWorldBlend = uWorldBlend;

  vec3 lightPos = position;
  lightPos.x += sin( uTime * 0.52 + aPhase ) * 0.75;
  lightPos.y += sin( uTime * 0.90 + aPhase * 1.7 ) * 0.42;
  lightPos.z += cos( uTime * 0.48 + aPhase * 1.3 ) * 0.75;

  vec3 mirrorPos = position;
  float riseY = mod( position.y + uTime * ( 0.65 + 0.35 * fract( aPhase ) ) + aPhase * 0.4, 6.2 );
  float swirlAng = uTime * 0.45 + aPhase;
  mirrorPos.x += cos( swirlAng ) * 0.55;
  mirrorPos.y = riseY + 0.2;
  mirrorPos.z += sin( swirlAng ) * 0.55;

  vec3 finalPos = mix( lightPos, mirrorPos, uWorldBlend );
  vec4 mvPos = modelViewMatrix * vec4( finalPos, 1.0 );
  gl_Position = projectionMatrix * mvPos;
  gl_PointSize = clamp( ( aSize * uPixelRatio * 180.0 ) / max( 1.5, -mvPos.z ), 2.0, 26.0 );
}
`;

const AMBIENT_MOTES_FRAG = /* glsl */ `
uniform float uTime;
uniform sampler2D uAtlas;
uniform vec3 uLightColA;
uniform vec3 uLightColB;
uniform vec3 uMirrorColA;
uniform vec3 uMirrorColB;
uniform vec3 uMirrorColC;
varying float vPhase;
varying float vColorIdx;
varying float vWorldBlend;
void main() {
  float isStar = step( 0.55, fract( vPhase * 1.73 ) );
  float colOff = isStar * 0.25;
  vec2 atlasUv = vec2( colOff + gl_PointCoord.x * 0.25, 0.75 + ( 1.0 - gl_PointCoord.y ) * 0.25 );
  float mask = texture2D( uAtlas, atlasUv ).a;
  if ( mask < 0.02 ) discard;

  float twinkle = 0.45 + 0.55 * sin( uTime * 2.9 + vPhase * 3.1 );
  vec3 lightCol = mix( uLightColA, uLightColB, clamp( vColorIdx, 0.0, 1.0 ) );
  vec3 mirrorCol = vColorIdx < 0.45
    ? uMirrorColA
    : ( vColorIdx < 0.78 ? uMirrorColB : uMirrorColC );
  vec3 col = mix( lightCol, mirrorCol, vWorldBlend ) * ( 1.35 + isStar * 0.55 );

  float alpha = mask * twinkle * 0.82;
  gl_FragColor = vec4( col * alpha, alpha );
}
`;

// ============================================================================
// 3. PARAMETRIC GEOMETRY HELPER FOR 3D CURVED SLASH RIBBON
// ============================================================================

function createParametricSlashGeometry(arcAngle = 2.65, innerR = 0.65, outerR = 1.65, segments = 24) {
  const vertCount = (segments + 1) * 2;
  const positions = new Float32Array(vertCount * 3);
  const uvs = new Float32Array(vertCount * 2);
  const indices = new Uint16Array(segments * 6);

  const halfArc = arcAngle * 0.5;
  for (let i = 0; i <= segments; i++) {
    const u = i / segments;
    const angle = -halfArc + u * arcAngle;
    const sinA = Math.sin(angle);
    const cosA = Math.cos(angle);
    const bankY = Math.sin((u - 0.5) * Math.PI) * 0.16;

    const vi = i * 2;
    positions[vi * 3 + 0] = sinA * innerR;
    positions[vi * 3 + 1] = bankY * 0.4;
    positions[vi * 3 + 2] = cosA * innerR;
    uvs[vi * 2 + 0] = u;
    uvs[vi * 2 + 1] = 0.0;

    positions[(vi + 1) * 3 + 0] = sinA * outerR;
    positions[(vi + 1) * 3 + 1] = bankY;
    positions[(vi + 1) * 3 + 2] = cosA * outerR;
    uvs[(vi + 1) * 2 + 0] = u;
    uvs[(vi + 1) * 2 + 1] = 1.0;

    if (i < segments) {
      const idx = i * 6;
      indices[idx + 0] = vi;
      indices[idx + 1] = vi + 1;
      indices[idx + 2] = vi + 2;
      indices[idx + 3] = vi + 1;
      indices[idx + 4] = vi + 3;
      indices[idx + 5] = vi + 2;
    }
  }

  const geo = new THREE.BufferGeometry();
  geo.setAttribute('position', new THREE.BufferAttribute(positions, 3));
  geo.setAttribute('uv', new THREE.BufferAttribute(uvs, 2));
  geo.setIndex(new THREE.BufferAttribute(indices, 1));
  geo.computeBoundingSphere();
  return geo;
}

// ============================================================================
// 4. VFXMANAGER CLASS (5-PROGRAM ZERO-GC POOLED FACADE + EVENTBUS + DEBUG)
// ============================================================================

export class VFXManager {
  constructor({ scene, bus = null, config = null, renderer = null } = {}) {
    if (!scene) {
      throw new Error('VFXManager requires a THREE.Scene');
    }
    this.scene = scene;
    this.bus = bus;
    this.config = config;
    this.renderer = renderer;

    this.root = new THREE.Group();
    this.root.name = 'VFXManagerRoot';
    this.scene.add(this.root);

    this.activeWorld = WORLD_IDS.LIGHT_SANCTUARY;
    this.totalSpawns = 0;

    // Pre-allocated scratch math (ZERO allocations in update or event handlers!)
    this._dummy = new THREE.Object3D();
    this._tmpColor = new THREE.Color();
    this._tmpVecA = new THREE.Vector3();
    this._tmpVecB = new THREE.Vector3();
    this._zeroMatrix = new THREE.Matrix4().makeScale(0, 0, 0);

    this._entityRigs = new Map();
    this._weaponMarkers = new Map();

    // 1. Single procedural 512x512 8-tile square canvas atlas
    this.atlasTexture = createVFXAtlas();

    // 2. Build all pre-warmed pools (strictly 5 WebGL programs total!)
    this._initDustPuffPool();
    this._initAtlasParticlePool();
    this._initSlashArcPool();
    this._initExplosionDomePool();
    this._initShockwaveRingPool();
    this._initDizzyHaloPool();
    this._initBossShieldAndShards();
    this._initGodRayPool();
    this._initDebrisPool();
    this._initAmbientMotesAndSunShafts();
    this._initBlobShadowPool();

    // 3. Bind EventBus listeners
    this._unsubs = [];
    this._bindEvents();

    // 4. Expose deterministic debug snapshot probe
    if (typeof window !== 'undefined') {
      window.__VFX_DEBUG__ = {
        getSnapshot: () => this.getDebugSnapshot(),
        spawnDustBurst: (x, y, z, count) => this.spawnDustBurst(x, y, z, count),
        spawnSlash: (x, y, z, yaw, comboIndex) => this.spawnSlashArc({ x, y, z, yaw, comboIndex }),
        spawnHitSparks: (x, y, z, isCrit) =>
          this.spawnHitImpact({ x, y, z, isCrit, tier: isCrit ? 'large' : 'medium' }),
        spawnExplosion: (x, y, z, radius) => this.spawnExplosionDome(x, y, z, radius),
        spawnGodRay: (x, z, colorHex) => this.spawnGodRay(x, z, colorHex, 6.0),
        setBossShield: (x, y, z, crack01) =>
          this.updateBossShield({ visible: true, x, y, z, crackAmount: crack01 }),
        shatterBossShield: (x, y, z) => this.shatterBossShield(x, y, z),
        attachDizzyHalo: (id, x, headY, z, dur) => this.attachDizzyHalo(id, x, headY, z, dur),
      };
    }
  }

  // --- Shared Material Factories (Deterministic cacheKeys -> 5 total programs!) ---

  _createToonInstancedMaterial(mode, shadowHex, opacity) {
    const mat = new THREE.ShaderMaterial({
      uniforms: {
        uInstMode: { value: mode },
        uAtlas: { value: this.atlasTexture },
        uSunDirView: { value: new THREE.Vector3(0.45, 0.78, 0.42).normalize() },
        uShadowTint: { value: new THREE.Color(shadowHex) },
        uOpacity: { value: opacity },
      },
      vertexShader: TOON_INST_VERT,
      fragmentShader: TOON_INST_FRAG,
      transparent: true,
      depthWrite: false,
      polygonOffset: mode === 1,
      polygonOffsetFactor: mode === 1 ? -1 : 0,
    });
    mat.customProgramCacheKey = () => 'vfx-toon-instanced-v2';
    return mat;
  }

  _createFresnelDomeMaterial(mode, primaryHex, secondaryHex) {
    const mat = new THREE.ShaderMaterial({
      uniforms: {
        uDomeMode: { value: mode },
        uTime: GLOBAL_SHADER_UNIFORMS.uTime,
        uCrackAmount: { value: 0.0 },
        uHitPulse: { value: 0.0 },
        uProgress: { value: 0.0 },
        uPrimaryColor: { value: new THREE.Color(primaryHex) },
        uSecondaryColor: { value: new THREE.Color(secondaryHex) },
      },
      vertexShader: FRESNEL_DOME_VERT,
      fragmentShader: FRESNEL_DOME_FRAG,
      transparent: true,
      depthWrite: false,
      side: THREE.DoubleSide,
    });
    mat.customProgramCacheKey = () => 'vfx-fresnel-dome-v2';
    return mat;
  }

  _createAdditiveUvMaterial(mode, colorAHex, colorBHex, opacity = 1.0) {
    const mat = new THREE.ShaderMaterial({
      uniforms: {
        uAddMode: { value: mode },
        uTime: GLOBAL_SHADER_UNIFORMS.uTime,
        uProgress: { value: 0.0 },
        uFlip: { value: 1.0 },
        uOpacity: { value: opacity },
        uColorA: { value: new THREE.Color(colorAHex) },
        uColorB: { value: new THREE.Color(colorBHex) },
        uAtlas: { value: this.atlasTexture },
      },
      vertexShader: ADDITIVE_UV_VERT,
      fragmentShader: ADDITIVE_UV_FRAG,
      transparent: true,
      blending: THREE.AdditiveBlending,
      depthWrite: false,
      side: THREE.DoubleSide,
      toneMapped: false,
    });
    mat.customProgramCacheKey = () => 'vfx-additive-uv-v2';
    return mat;
  }

  // --------------------------------------------------------------------------
  // POOL INITIALIZERS (ALL RUN ONCE AT BOOT)
  // --------------------------------------------------------------------------

  _initDustPuffPool() {
    const cap = VFX_CONFIG.pools.dustPuffs || 64;
    this._dustGeo = new THREE.IcosahedronGeometry(0.28, 1);
    this._dustMat = this._createToonInstancedMaterial(0, '#D4B59A', 0.92);

    this.dustMesh = new THREE.InstancedMesh(this._dustGeo, this._dustMat, cap);
    this.dustMesh.name = 'VFX_DustPuffs';
    this.dustMesh.instanceMatrix.setUsage(THREE.DynamicDrawUsage);
    this.dustMesh.frustumCulled = false;
    this.dustMesh.renderOrder = 3;

    this._dustCap = cap;
    this._dustItems = [];
    for (let i = 0; i < cap; i++) {
      this.dustMesh.setMatrixAt(i, this._zeroMatrix);
      this.dustMesh.setColorAt(i, this._tmpColor.set(PALETTES.light.dustCream));
      this._dustItems.push({
        active: false,
        x: 0,
        y: 0,
        z: 0,
        vx: 0,
        vy: 0,
        vz: 0,
        rx: 0,
        ry: 0,
        vr: 0,
        baseScale: 0.25,
        age: 0,
        life: 0.4,
      });
    }
    this.dustMesh.instanceMatrix.needsUpdate = true;
    if (this.dustMesh.instanceColor) this.dustMesh.instanceColor.needsUpdate = true;
    this._dustCursor = 0;
    this._dustActiveCount = 0;
    this.root.add(this.dustMesh);
  }

  _initAtlasParticlePool() {
    const dynamicCap = (VFX_CONFIG.pools.sparkShards || 180) + (VFX_CONFIG.pools.starbursts || 16) + 24;
    const dizzyHalosCap = VFX_CONFIG.pools.dizzyHalos || 6;
    const totalCap = dynamicCap + dizzyHalosCap * 3;

    this._atlasQuadGeo = new THREE.PlaneGeometry(1.0, 1.0, 1, 1);
    this._atlasParamsArray = new Float32Array(totalCap * 4);
    this._atlasParamsAttr = new THREE.InstancedBufferAttribute(this._atlasParamsArray, 4);
    this._atlasParamsAttr.setUsage(THREE.DynamicDrawUsage);
    this._atlasQuadGeo.setAttribute('aParams', this._atlasParamsAttr);

    this._atlasParticleMat = new THREE.ShaderMaterial({
      uniforms: {
        uAtlas: { value: this.atlasTexture },
      },
      vertexShader: ATLAS_PARTICLE_VERT,
      fragmentShader: ATLAS_PARTICLE_FRAG,
      transparent: true,
      blending: THREE.AdditiveBlending,
      depthWrite: false,
      toneMapped: false,
    });
    this._atlasParticleMat.customProgramCacheKey = () => 'vfx-atlas-particles-v2';

    this.atlasParticleMesh = new THREE.InstancedMesh(this._atlasQuadGeo, this._atlasParticleMat, totalCap);
    this.atlasParticleMesh.name = 'VFX_AtlasParticles';
    this.atlasParticleMesh.instanceMatrix.setUsage(THREE.DynamicDrawUsage);
    this.atlasParticleMesh.frustumCulled = false;
    this.atlasParticleMesh.renderOrder = 6;

    this._apCap = dynamicCap;
    this._apTotalCap = totalCap;
    this._dizzyStarSlotBase = dynamicCap;
    this._apItems = [];
    for (let i = 0; i < totalCap; i++) {
      this.atlasParticleMesh.setMatrixAt(i, this._zeroMatrix);
      this.atlasParticleMesh.setColorAt(
        i,
        this._tmpColor.set(i >= dynamicCap ? '#FFE548' : '#FFFFFF')
      );
      if (i < dynamicCap) {
        this._apItems.push({
          active: false,
          tile: 1,
          x: 0,
          y: 0,
          z: 0,
          vx: 0,
          vy: 0,
          vz: 0,
          gravity: 0,
          drag: 0,
          spin: 0,
          vSpin: 0,
          scaleStart: 0.4,
          scaleEnd: 0.05,
          stretchY: 1.0,
          age: 0,
          life: 0.35,
          inwardTargetX: 0,
          inwardTargetY: 0,
          inwardTargetZ: 0,
          isInward: false,
        });
      }
    }
    this.atlasParticleMesh.instanceMatrix.needsUpdate = true;
    if (this.atlasParticleMesh.instanceColor) this.atlasParticleMesh.instanceColor.needsUpdate = true;
    this._apCursor = 0;
    this._apActiveCount = 0;
    this.root.add(this.atlasParticleMesh);
  }

  _initSlashArcPool() {
    const cap = VFX_CONFIG.pools.slashArcs || 6;
    // Single shared BufferGeometry across all slash pool slots (bold 175-deg wide crescent swath!)
    this._slashGeo = createParametricSlashGeometry(3.05, 0.50, 2.04, 26);

    // Single shared dynamic ribbon BufferGeometry for live weaponBase/weaponTip tracing
    const trailSamples = 14;
    const rPos = new Float32Array(trailSamples * 2 * 3);
    const rUv = new Float32Array(trailSamples * 2 * 2);
    const rIdx = new Uint16Array((trailSamples - 1) * 6);
    for (let i = 0; i < trailSamples; i++) {
      const u = i / (trailSamples - 1);
      rUv[i * 4 + 0] = u;
      rUv[i * 4 + 1] = 0.0;
      rUv[i * 4 + 2] = u;
      rUv[i * 4 + 3] = 1.0;
      if (i < trailSamples - 1) {
        const bi = i * 2;
        const ii = i * 6;
        rIdx[ii + 0] = bi;
        rIdx[ii + 1] = bi + 1;
        rIdx[ii + 2] = bi + 2;
        rIdx[ii + 3] = bi + 1;
        rIdx[ii + 4] = bi + 3;
        rIdx[ii + 5] = bi + 2;
      }
    }
    this._weaponTrailGeo = new THREE.BufferGeometry();
    this._weaponTrailPosAttr = new THREE.BufferAttribute(rPos, 3);
    this._weaponTrailPosAttr.setUsage(THREE.DynamicDrawUsage);
    this._weaponTrailGeo.setAttribute('position', this._weaponTrailPosAttr);
    this._weaponTrailGeo.setAttribute('uv', new THREE.BufferAttribute(rUv, 2));
    this._weaponTrailGeo.setIndex(new THREE.BufferAttribute(rIdx, 1));
    this._weaponTrailPositions = rPos;
    this._weaponTrailSamples = trailSamples;
    this._weaponTrailMat = this._createAdditiveUvMaterial(0, '#FFFFFF', PALETTES.mirror.rimCyan, 1.0);
    this._weaponTrailMesh = new THREE.Mesh(this._weaponTrailGeo, this._weaponTrailMat);
    this._weaponTrailMesh.name = 'VFX_WeaponSlashTrail';
    this._weaponTrailMesh.visible = false;
    this._weaponTrailMesh.frustumCulled = false;
    this._weaponTrailMesh.renderOrder = 5;
    this.root.add(this._weaponTrailMesh);
    this._activeTrailOwner = null;

    this._slashPool = new ObjectPool(
      () => {
        const mat = this._createAdditiveUvMaterial(0, '#FFFFFF', PALETTES.mirror.rimCyan, 1.0);
        const mesh = new THREE.Mesh(this._slashGeo, mat);
        mesh.visible = false;
        mesh.renderOrder = 5;
        this.root.add(mesh);

        return {
          mesh,
          trailCount: 0,
          tracingWeapon: false,
          weaponMarkerRef: null,
          uniforms: mat.uniforms,
          age: 0,
          duration: 0.22,
        };
      },
      cap,
      {
        maxSize: cap,
        onRelease: (item) => {
          item.mesh.visible = false;
          if (this._activeTrailOwner === item) {
            this._activeTrailOwner = null;
            this._weaponTrailMesh.visible = false;
          }
          item.tracingWeapon = false;
          item.weaponMarkerRef = null;
          item.trailCount = 0;
        },
        onDispose: (item) => {
          item.mesh.material.dispose();
          this.root.remove(item.mesh);
        },
      }
    );
  }

  _initExplosionDomePool() {
    const cap = VFX_CONFIG.pools.explosionDomes || 8;
    this._domeGeo = new THREE.SphereGeometry(1.0, 20, 16);

    this._domePool = new ObjectPool(
      () => {
        const mat = this._createFresnelDomeMaterial(1, '#FFF8EC', '#FF9F2E');
        const mesh = new THREE.Mesh(this._domeGeo, mat);
        mesh.visible = false;
        mesh.renderOrder = 5;
        this.root.add(mesh);
        return {
          mesh,
          uniforms: mat.uniforms,
          age: 0,
          duration: 0.36,
          startScale: 0.35,
          endScale: 2.3,
        };
      },
      cap,
      {
        maxSize: cap,
        onRelease: (item) => {
          item.mesh.visible = false;
        },
        onDispose: (item) => {
          item.mesh.material.dispose();
          this.root.remove(item.mesh);
        },
      }
    );
  }

  _initShockwaveRingPool() {
    const cap = VFX_CONFIG.pools.shockwaveRings || 10;
    this._ringGeo = new THREE.PlaneGeometry(2.0, 2.0, 1, 1);
    this._ringGeo.rotateX(-Math.PI * 0.5);

    this._ringPool = new ObjectPool(
      () => {
        const mat = this._createAdditiveUvMaterial(1, PALETTES.light.sparkleGold, '#FFFCE8', 1.0);
        const mesh = new THREE.Mesh(this._ringGeo, mat);
        mesh.visible = false;
        mesh.renderOrder = 4;
        this.root.add(mesh);
        return {
          mesh,
          uniforms: mat.uniforms,
          age: 0,
          duration: 0.34,
          maxRadius: 2.8,
        };
      },
      cap,
      {
        maxSize: cap,
        onRelease: (item) => {
          item.mesh.visible = false;
        },
        onDispose: (item) => {
          item.mesh.material.dispose();
          this.root.remove(item.mesh);
        },
      }
    );
  }

  _initDizzyHaloPool() {
    const cap = VFX_CONFIG.pools.dizzyHalos || 6;
    const haloRadius = VFX_CONFIG.dizzyHaloRadius || 0.42;

    this._dizzyRingGeo = new THREE.RingGeometry(haloRadius - 0.025, haloRadius + 0.025, 24);
    this._dizzyRingGeo.rotateX(-Math.PI * 0.5);
    // Shares unified Prog 4 (vfx-additive-uv-v2, mode 3) — ZERO extra MeshBasicMaterial program!
    this._dizzyRingMat = this._createAdditiveUvMaterial(3, '#FFD84D', '#FFFCE8', 0.72);

    this._dizzyByEntity = new Map();
    let haloSeq = 0;

    this._dizzyPool = new ObjectPool(
      () => {
        const slotIndex = haloSeq++;
        const starSlotStart = this._dizzyStarSlotBase + slotIndex * 3;
        const group = new THREE.Group();
        group.visible = false;
        group.renderOrder = 7;

        const ring = new THREE.Mesh(this._dizzyRingGeo, this._dizzyRingMat);
        group.add(ring);

        this.root.add(group);
        return {
          entityId: '',
          group,
          starSlotStart,
          radius: haloRadius,
          angle: 0,
          remaining: 0,
          x: 0,
          y: 1.8,
          z: 0,
        };
      },
      cap,
      {
        maxSize: cap,
        onRelease: (item) => {
          if (item.entityId && this._dizzyByEntity.get(item.entityId) === item) {
            this._dizzyByEntity.delete(item.entityId);
          }
          item.entityId = '';
          item.group.visible = false;
          for (let s = 0; s < 3; s++) {
            const slot = item.starSlotStart + s;
            this.atlasParticleMesh.setMatrixAt(slot, this._zeroMatrix);
            this._atlasParamsArray[slot * 4 + 1] = 0.0;
          }
          this.atlasParticleMesh.instanceMatrix.needsUpdate = true;
          this._atlasParamsAttr.needsUpdate = true;
        },
        onDispose: (item) => {
          this.root.remove(item.group);
        },
      }
    );
  }

  _initBossShieldAndShards() {
    const radius = COMBAT_CONFIG.boss.shieldRadius || 1.85;
    this._bossShieldGeo = new THREE.SphereGeometry(1.0, 28, 20);
    // Shares unified Prog 3 (vfx-fresnel-dome-v2, mode 0 = Voronoi coral-pink shield!)
    this._bossShieldMat = this._createFresnelDomeMaterial(
      0,
      PALETTES.mirror.bossShieldCoral,
      '#FFF0F6'
    );
    this._bossShieldUniforms = this._bossShieldMat.uniforms;

    this.bossShieldGroup = new THREE.Group();
    this.bossShieldGroup.name = 'BossVoronoiShield';
    this.bossShieldGroup.visible = false;

    this.bossShieldDome = new THREE.Mesh(this._bossShieldGeo, this._bossShieldMat);
    this.bossShieldDome.scale.setScalar(radius);
    this.bossShieldDome.renderOrder = 5;
    this.bossShieldGroup.add(this.bossShieldDome);

    this._bossShieldFloorGeo = new THREE.RingGeometry(radius * 0.86, radius * 1.04, 32);
    this._bossShieldFloorGeo.rotateX(-Math.PI * 0.5);
    // Shares unified Prog 4 (vfx-additive-uv-v2, mode 3)
    this._bossShieldFloorMat = this._createAdditiveUvMaterial(
      3,
      PALETTES.mirror.bossShieldCoral,
      '#FFF0F6',
      0.72
    );
    this.bossShieldFloorRing = new THREE.Mesh(this._bossShieldFloorGeo, this._bossShieldFloorMat);
    this.bossShieldFloorRing.position.y = -1.25;
    this.bossShieldFloorRing.renderOrder = 4;
    this.bossShieldGroup.add(this.bossShieldFloorRing);

    this.root.add(this.bossShieldGroup);
    this._bossId = COMBAT_CONFIG.boss.id || 'mirror_boss_knight';
    this._bossShieldRadius = radius;
    this._bossShieldHitPulse = 0.0;

    // Spinning Pink/White Crystal Glass Shatter Shards (shares Prog 1 toon/Fresnel instanced shader!)
    const shardCap = VFX_CONFIG.pools.glassShards || 32;
    this._glassShardGeo = new THREE.TetrahedronGeometry(0.24, 0);
    this._glassShardGeo.scale(1.5, 0.35, 0.9);

    this.glassShardMesh = new THREE.InstancedMesh(this._glassShardGeo, this._dustMat, shardCap);
    this.glassShardMesh.name = 'VFX_BossCrystalShards';
    this.glassShardMesh.instanceMatrix.setUsage(THREE.DynamicDrawUsage);
    this.glassShardMesh.frustumCulled = false;
    this.glassShardMesh.renderOrder = 6;

    this._glassCap = shardCap;
    this._glassItems = [];
    for (let i = 0; i < shardCap; i++) {
      this.glassShardMesh.setMatrixAt(i, this._zeroMatrix);
      this.glassShardMesh.setColorAt(
        i,
        this._tmpColor.set(i % 2 === 0 ? PALETTES.mirror.bossShieldCoral : '#FFFFFF')
      );
      this._glassItems.push({
        active: false,
        x: 0,
        y: 0,
        z: 0,
        vx: 0,
        vy: 0,
        vz: 0,
        rx: 0,
        ry: 0,
        rz: 0,
        vrx: 0,
        vry: 0,
        vrz: 0,
        scale: 1.0,
        age: 0,
        life: 0.85,
      });
    }
    this.glassShardMesh.instanceMatrix.needsUpdate = true;
    if (this.glassShardMesh.instanceColor) this.glassShardMesh.instanceColor.needsUpdate = true;
    this._glassActiveCount = 0;
    this.root.add(this.glassShardMesh);
  }

  _initGodRayPool() {
    const cap = VFX_CONFIG.pools.rarityBeams || 6;
    const height = VFX_CONFIG.godRayHeight || 4.8;
    this._godRayGeo = new THREE.CylinderGeometry(0.46, 0.16, height, 16, 1, true);
    this._godRayGeo.translate(0, height * 0.5, 0);

    this._godRayPool = new ObjectPool(
      () => {
        const mat = this._createAdditiveUvMaterial(2, PALETTES.mirror.godRayGold, '#FFFFFF', 0.9);
        const mesh = new THREE.Mesh(this._godRayGeo, mat);
        mesh.visible = false;
        mesh.renderOrder = 4;
        this.root.add(mesh);
        return {
          mesh,
          uniforms: mat.uniforms,
          age: 0,
          duration: 5.5,
          persistent: false,
        };
      },
      cap,
      {
        maxSize: cap,
        onRelease: (item) => {
          item.mesh.visible = false;
          item.persistent = false;
        },
        onDispose: (item) => {
          item.mesh.material.dispose();
          this.root.remove(item.mesh);
        },
      }
    );
  }

  _initDebrisPool() {
    const cap = VFX_CONFIG.pools.debrisShards || 64;
    this._debrisGeo = new THREE.BoxGeometry(0.20, 0.08, 0.09);

    this.debrisMesh = new THREE.InstancedMesh(this._debrisGeo, this._dustMat, cap);
    this.debrisMesh.name = 'VFX_SplintersAndCoins';
    this.debrisMesh.instanceMatrix.setUsage(THREE.DynamicDrawUsage);
    this.debrisMesh.frustumCulled = false;
    this.debrisMesh.renderOrder = 3;

    this._debrisCap = cap;
    this._debrisItems = [];
    for (let i = 0; i < cap; i++) {
      this.debrisMesh.setMatrixAt(i, this._zeroMatrix);
      this.debrisMesh.setColorAt(i, this._tmpColor.set('#C98B4B'));
      this._debrisItems.push({
        active: false,
        x: 0,
        y: 0,
        z: 0,
        vx: 0,
        vy: 0,
        vz: 0,
        rx: 0,
        ry: 0,
        rz: 0,
        vrx: 0,
        vry: 0,
        vrz: 0,
        scale: 1.0,
        age: 0,
        life: 0.75,
      });
    }
    this.debrisMesh.instanceMatrix.needsUpdate = true;
    if (this.debrisMesh.instanceColor) this.debrisMesh.instanceColor.needsUpdate = true;
    this._debrisCursor = 0;
    this._debrisActiveCount = 0;
    this.root.add(this.debrisMesh);
  }

  _initAmbientMotesAndSunShafts() {
    const count = VFX_CONFIG.qualityTiers.high.maxAmbientMotes || 180;
    this._moteCount = count;

    const positions = new Float32Array(count * 3);
    const phases = new Float32Array(count);
    const sizes = new Float32Array(count);
    const colorIdxs = new Float32Array(count);

    let seed = 1337;
    const rand = () => {
      seed = (seed * 16807) % 2147483647;
      return (seed - 1) / 2147483646;
    };

    for (let i = 0; i < count; i++) {
      const ang = rand() * Math.PI * 2;
      const rad = Math.sqrt(rand()) * 14.5;
      positions[i * 3 + 0] = Math.cos(ang) * rad;
      positions[i * 3 + 1] = 0.45 + rand() * 5.2;
      positions[i * 3 + 2] = Math.sin(ang) * rad;
      phases[i] = rand() * Math.PI * 2;
      sizes[i] = 0.18 + rand() * 0.26;
      colorIdxs[i] = rand();
    }

    this._motesGeo = new THREE.BufferGeometry();
    this._motesGeo.setAttribute('position', new THREE.BufferAttribute(positions, 3));
    this._motesGeo.setAttribute('aPhase', new THREE.BufferAttribute(phases, 1));
    this._motesGeo.setAttribute('aSize', new THREE.BufferAttribute(sizes, 1));
    this._motesGeo.setAttribute('aColorIdx', new THREE.BufferAttribute(colorIdxs, 1));

    const pr = this.renderer
      ? this.renderer.getPixelRatio()
      : typeof window !== 'undefined'
        ? Math.min(window.devicePixelRatio || 1, 1.5)
        : 1.0;

    this._motesMat = new THREE.ShaderMaterial({
      uniforms: {
        uTime: GLOBAL_SHADER_UNIFORMS.uTime,
        uWorldBlend: GLOBAL_SHADER_UNIFORMS.uWorldBlend,
        uPixelRatio: { value: pr },
        uAtlas: { value: this.atlasTexture },
        uLightColA: { value: new THREE.Color(PALETTES.light.sparkleGold) },
        uLightColB: { value: new THREE.Color('#FFF8D6') },
        uMirrorColA: { value: new THREE.Color(PALETTES.mirror.rimMagenta) },
        uMirrorColB: { value: new THREE.Color(PALETTES.mirror.soulFlameViolet) },
        uMirrorColC: { value: new THREE.Color(PALETTES.mirror.sconceAmber) },
      },
      vertexShader: AMBIENT_MOTES_VERT,
      fragmentShader: AMBIENT_MOTES_FRAG,
      transparent: true,
      blending: THREE.AdditiveBlending,
      depthWrite: false,
      toneMapped: false,
    });
    this._motesMat.customProgramCacheKey = () => 'vfx-ambient-motes-v2';

    this.ambientMotes = new THREE.Points(this._motesGeo, this._motesMat);
    this.ambientMotes.name = 'VFX_AmbientMotes';
    this.ambientMotes.frustumCulled = false;
    this.ambientMotes.renderOrder = 4;
    this.root.add(this.ambientMotes);

    // 3 soft angled Light-World volumetric sun-shaft cones (shares Prog 4 vfx-additive-uv-v2!)
    this._sunShaftGeo = new THREE.CylinderGeometry(0.95, 2.35, 13.5, 14, 1, true);
    this._sunShaftMat = this._createAdditiveUvMaterial(2, '#FFF1C4', '#FFFFFF', 0.085);

    this.sunShaftGroup = new THREE.Group();
    this.sunShaftGroup.name = 'VFX_LightSunShafts';
    const shaftCoords = [
      [-4.2, 5.2, -3.5],
      [2.8, 5.5, -5.2],
      [4.8, 5.0, 2.2],
    ];
    for (let i = 0; i < shaftCoords.length; i++) {
      const m = new THREE.Mesh(this._sunShaftGeo, this._sunShaftMat);
      m.position.set(shaftCoords[i][0], shaftCoords[i][1], shaftCoords[i][2]);
      m.rotation.set(0.22, 0.15, -0.34);
      m.renderOrder = 3;
      this.sunShaftGroup.add(m);
    }
    this.root.add(this.sunShaftGroup);
  }

  _initBlobShadowPool() {
    const cap = VFX_CONFIG.pools.blobShadows || 32;
    this._blobGeo = new THREE.PlaneGeometry(1.0, 1.0, 1, 1);
    this._blobGeo.rotateX(-Math.PI * 0.5);
    // Shares Prog 1 (vfx-toon-instanced-v2, mode 1 = contact blob shadow!)
    this._blobMat = this._createToonInstancedMaterial(1, '#4D2E2A', 0.36);

    this.blobShadowMesh = new THREE.InstancedMesh(this._blobGeo, this._blobMat, cap);
    this.blobShadowMesh.name = 'VFX_BlobShadows';
    this.blobShadowMesh.instanceMatrix.setUsage(THREE.DynamicDrawUsage);
    this.blobShadowMesh.frustumCulled = false;
    this.blobShadowMesh.renderOrder = 1;

    this._blobCap = cap;
    this._blobSlots = new Map();
    this._blobUsed = new Uint8Array(cap);
    for (let i = 0; i < cap; i++) {
      this.blobShadowMesh.setMatrixAt(i, this._zeroMatrix);
      this.blobShadowMesh.setColorAt(i, this._tmpColor.set('#FFFFFF'));
    }
    this.blobShadowMesh.instanceMatrix.needsUpdate = true;
    if (this.blobShadowMesh.instanceColor) this.blobShadowMesh.instanceColor.needsUpdate = true;
    this.root.add(this.blobShadowMesh);
  }

  // --------------------------------------------------------------------------
  // RIG & WEAPON MARKER REGISTRATION
  // --------------------------------------------------------------------------

  registerEntityRig(entityId, { root = null, headBone = null, shieldBone = null, height = 1.6 } = {}) {
    if (!entityId) return;
    this._entityRigs.set(entityId, { root, headBone, shieldBone, height });
  }

  unregisterEntityRig(entityId) {
    if (!entityId) return;
    this._entityRigs.delete(entityId);
    this._weaponMarkers.delete(entityId);
    this.detachDizzyHalo(entityId);
    this.removeBlobShadow(entityId);
  }

  registerWeaponMarkers(entityId, weaponBase, weaponTip) {
    if (!entityId || !weaponBase || !weaponTip) return;
    this._weaponMarkers.set(entityId, { base: weaponBase, tip: weaponTip });
  }

  // --------------------------------------------------------------------------
  // PUBLIC SPAWNERS (ZERO ALLOCATIONS)
  // --------------------------------------------------------------------------

  spawnDustPuff(x, y, z, vx = 0, vy = 0.65, vz = 0, scale = 0.28, life = 0.40, colorHex = null) {
    const idx = this._dustCursor;
    this._dustCursor = (this._dustCursor + 1) % this._dustCap;
    const d = this._dustItems[idx];
    if (!d.active) this._dustActiveCount += 1;
    d.active = true;
    d.x = x;
    d.y = y + 0.08;
    d.z = z;
    d.vx = vx;
    d.vy = vy;
    d.vz = vz;
    d.rx = Math.random() * Math.PI * 2;
    d.ry = Math.random() * Math.PI * 2;
    d.vr = (Math.random() - 0.5) * 4.5;
    d.baseScale = scale;
    d.age = 0;
    d.life = life;

    const isMirror = GLOBAL_SHADER_UNIFORMS.uWorldBlend.value > 0.5;
    const defaultHex = isMirror
      ? idx % 2 === 0
        ? PALETTES.mirror.dustRose
        : PALETTES.mirror.dustPlum
      : idx % 2 === 0
        ? PALETTES.light.dustCream
        : '#E8D5BA';
    this._tmpColor.set(colorHex || defaultHex);
    this.dustMesh.setColorAt(idx, this._tmpColor);
    if (this.dustMesh.instanceColor) this.dustMesh.instanceColor.needsUpdate = true;
    this.totalSpawns += 1;
  }

  spawnDustBurst(x, y, z, count = 6, radius = 0.35, speed = 2.2, scale = 0.32, colorHex = null) {
    for (let i = 0; i < count; i++) {
      const ang = (i / Math.max(1, count)) * Math.PI * 2 + Math.random() * 0.45;
      const r = radius * (0.5 + Math.random() * 0.6);
      const spd = speed * (0.65 + Math.random() * 0.6);
      this.spawnDustPuff(
        x + Math.cos(ang) * r,
        y + 0.06,
        z + Math.sin(ang) * r,
        Math.cos(ang) * spd,
        0.55 + Math.random() * 0.85,
        Math.sin(ang) * spd,
        scale * (0.8 + Math.random() * 0.45),
        0.36 + Math.random() * 0.18,
        colorHex
      );
    }
  }

  spawnAtlasParticle({
    tile = 1,
    x = 0,
    y = 0,
    z = 0,
    vx = 0,
    vy = 0,
    vz = 0,
    gravity = 0,
    drag = 2.0,
    spin = 0,
    vSpin = 0,
    scaleStart = 0.45,
    scaleEnd = 0.05,
    stretchY = 1.0,
    life = 0.35,
    colorHex = '#FFD84D',
    isInward = false,
    targetX = 0,
    targetY = 0,
    targetZ = 0,
  } = {}) {
    const idx = this._apCursor;
    this._apCursor = (this._apCursor + 1) % this._apCap;
    const p = this._apItems[idx];
    if (!p.active) this._apActiveCount += 1;

    p.active = true;
    p.tile = tile;
    p.x = x;
    p.y = y;
    p.z = z;
    p.vx = vx;
    p.vy = vy;
    p.vz = vz;
    p.gravity = gravity;
    p.drag = drag;
    p.spin = spin;
    p.vSpin = vSpin;
    p.scaleStart = scaleStart;
    p.scaleEnd = scaleEnd;
    p.stretchY = stretchY;
    p.age = 0;
    p.life = Math.max(0.05, life);
    p.isInward = isInward;
    p.inwardTargetX = targetX;
    p.inwardTargetY = targetY;
    p.inwardTargetZ = targetZ;

    this._tmpColor.set(colorHex);
    this.atlasParticleMesh.setColorAt(idx, this._tmpColor);
    if (this.atlasParticleMesh.instanceColor) this.atlasParticleMesh.instanceColor.needsUpdate = true;
    this.totalSpawns += 1;
  }

  spawnSlashArc({
    attackerId = 'player',
    x = 0,
    y = 1.0,
    z = 0,
    yaw = 0,
    comboIndex = 1,
    colorHex = null,
    scale = 1.0,
  } = {}) {
    let item = this._slashPool.acquire();
    if (!item) {
      const oldest = this._slashPool._active[0];
      if (!oldest) return null;
      this._slashPool.release(oldest);
      item = this._slashPool.acquire();
      if (!item) return null;
    }

    const step = comboIndex === 3 ? 3 : comboIndex === 2 ? 2 : 1;
    const defaultCol =
      step === 3
        ? PALETTES.mirror.rimMagenta
        : step === 2
          ? PALETTES.light.sparkleGold
          : PALETTES.mirror.rimCyan;

    item.age = 0;
    item.duration = step === 3 ? 0.32 : 0.25;
    item.uniforms.uProgress.value = 0.0;
    item.uniforms.uFlip.value = step === 2 ? -1.0 : 1.0;
    item.uniforms.uColorA.value.set('#FFFFFF');
    item.uniforms.uColorB.value.set(colorHex || defaultCol);

    item.mesh.position.set(x, y + 0.05, z);
    item.mesh.rotation.set(
      step === 3 ? 0.04 : 0.08,
      yaw,
      step === 2 ? -0.26 : step === 3 ? 0.0 : 0.24
    );
    const s = scale * (step === 3 ? 1.38 : 1.0);
    item.mesh.scale.setScalar(s);
    item.mesh.visible = true;

    const markers = this._weaponMarkers.get(attackerId);
    if (markers && markers.base && markers.tip) {
      item.tracingWeapon = true;
      item.weaponMarkerRef = markers;
      item.trailCount = 0;
      this._activeTrailOwner = item;
      this._weaponTrailMat.uniforms.uProgress.value = 0.0;
      this._weaponTrailMat.uniforms.uFlip.value = item.uniforms.uFlip.value;
      this._weaponTrailMat.uniforms.uColorA.value.set('#FFFFFF');
      this._weaponTrailMat.uniforms.uColorB.value.set(colorHex || defaultCol);
      this._recordWeaponSample(item);
      this._weaponTrailMesh.visible = true;
    } else {
      item.tracingWeapon = false;
    }

    this.totalSpawns += 1;
    return item;
  }

  _recordWeaponSample(item) {
    const markers = item.weaponMarkerRef;
    if (!markers || this._activeTrailOwner !== item) return;
    markers.base.getWorldPosition(this._tmpVecA);
    markers.tip.getWorldPosition(this._tmpVecB);

    const pos = this._weaponTrailPositions;
    const maxS = this._weaponTrailSamples;

    if (item.trailCount === 0) {
      for (let i = 0; i < maxS; i++) {
        const o = i * 6;
        pos[o + 0] = this._tmpVecA.x;
        pos[o + 1] = this._tmpVecA.y;
        pos[o + 2] = this._tmpVecA.z;
        pos[o + 3] = this._tmpVecB.x;
        pos[o + 4] = this._tmpVecB.y;
        pos[o + 5] = this._tmpVecB.z;
      }
      item.trailCount = 1;
    } else {
      for (let i = maxS - 1; i > 0; i--) {
        const dst = i * 6;
        const src = (i - 1) * 6;
        pos[dst + 0] = pos[src + 0];
        pos[dst + 1] = pos[src + 1];
        pos[dst + 2] = pos[src + 2];
        pos[dst + 3] = pos[src + 3];
        pos[dst + 4] = pos[src + 4];
        pos[dst + 5] = pos[src + 5];
      }
      pos[0] = this._tmpVecA.x;
      pos[1] = this._tmpVecA.y;
      pos[2] = this._tmpVecA.z;
      pos[3] = this._tmpVecB.x;
      pos[4] = this._tmpVecB.y;
      pos[5] = this._tmpVecB.z;
      item.trailCount = Math.min(maxS, item.trailCount + 1);
    }
    this._weaponTrailPosAttr.needsUpdate = true;
  }

  spawnExplosionDome(x, y, z, maxRadius = 2.4, coreHex = '#FF9F2E', outerHex = '#FFF8EC', duration = 0.36) {
    let item = this._domePool.acquire();
    if (!item) {
      const oldest = this._domePool._active[0];
      if (!oldest) return null;
      this._domePool.release(oldest);
      item = this._domePool.acquire();
      if (!item) return null;
    }

    item.age = 0;
    item.duration = duration;
    item.startScale = Math.max(0.25, maxRadius * 0.16);
    item.endScale = maxRadius;
    item.uniforms.uProgress.value = 0.0;
    item.uniforms.uPrimaryColor.value.set(outerHex);
    item.uniforms.uSecondaryColor.value.set(coreHex);
    item.mesh.position.set(x, y, z);
    item.mesh.rotation.set(Math.random() * 2, Math.random() * 6, 0);
    item.mesh.scale.setScalar(item.startScale);
    item.mesh.visible = true;
    this.totalSpawns += 1;
    return item;
  }

  spawnShockwaveRing(x, z, maxRadius = 2.8, colorHex = PALETTES.light.sparkleGold, duration = 0.34) {
    let item = this._ringPool.acquire();
    if (!item) {
      const oldest = this._ringPool._active[0];
      if (!oldest) return null;
      this._ringPool.release(oldest);
      item = this._ringPool.acquire();
      if (!item) return null;
    }

    item.age = 0;
    item.duration = duration;
    item.maxRadius = maxRadius;
    item.uniforms.uProgress.value = 0.0;
    item.uniforms.uColorA.value.set(colorHex);
    item.uniforms.uColorB.value.set('#FFFCE8');
    item.mesh.position.set(x, 0.045, z);
    item.mesh.scale.set(maxRadius, 1.0, maxRadius);
    item.mesh.visible = true;
    this.totalSpawns += 1;
    return item;
  }

  spawnHitImpact({ x = 0, y = 1.0, z = 0, isCrit = false, tier = 'small', colorHex = null } = {}) {
    const accent = colorHex || (isCrit ? PALETTES.light.sparkleGold : '#FFE066');
    const isHeavy = isCrit || tier === 'large' || tier === 'medium';

    this.spawnAtlasParticle({
      tile: 2,
      x,
      y,
      z,
      spin: Math.random() * Math.PI * 2,
      vSpin: 3.0,
      scaleStart: isCrit ? 1.55 : isHeavy ? 1.15 : 0.85,
      scaleEnd: isCrit ? 0.35 : 0.15,
      life: isCrit ? 0.19 : 0.14,
      colorHex: '#FFFFFF',
    });

    const starCount = isCrit ? 12 : isHeavy ? 7 : 4;
    for (let i = 0; i < starCount; i++) {
      const ang = Math.random() * Math.PI * 2;
      const elev = (Math.random() - 0.15) * 4.2;
      const spd = (isCrit ? 6.5 : 4.2) * (0.5 + Math.random() * 0.7);
      this.spawnAtlasParticle({
        tile: 1,
        x,
        y,
        z,
        vx: Math.cos(ang) * spd,
        vy: elev + 1.8,
        vz: Math.sin(ang) * spd,
        gravity: -10.5,
        drag: 2.8,
        spin: Math.random() * Math.PI,
        vSpin: (Math.random() - 0.5) * 8.0,
        scaleStart: isCrit ? 0.56 : 0.38,
        scaleEnd: 0.04,
        life: 0.28 + Math.random() * 0.16,
        colorHex: i % 3 === 0 ? '#FFFFFF' : accent,
      });
    }

    const shardCount = isCrit ? 14 : isHeavy ? 9 : 5;
    for (let i = 0; i < shardCount; i++) {
      const ang = (i / shardCount) * Math.PI * 2 + Math.random() * 0.35;
      const spd = (isCrit ? 8.2 : 5.8) * (0.65 + Math.random() * 0.55);
      this.spawnAtlasParticle({
        tile: 4,
        x,
        y,
        z,
        vx: Math.cos(ang) * spd,
        vy: 1.5 + Math.random() * 3.2,
        vz: Math.sin(ang) * spd,
        gravity: -12.0,
        drag: 1.8,
        spin: Math.atan2(Math.sin(ang), Math.cos(ang)),
        scaleStart: 0.22,
        scaleEnd: 0.05,
        stretchY: 2.6,
        life: 0.24 + Math.random() * 0.14,
        colorHex: i % 2 === 0 ? accent : '#4CE8FF',
      });
    }

    if (isHeavy) {
      this.spawnShockwaveRing(x, z, isCrit ? 3.4 : 2.3, accent, isCrit ? 0.38 : 0.30);
      this.spawnDustBurst(x, Math.max(0, y - 0.6), z, isCrit ? 6 : 3, 0.3, 2.4, 0.3);
    }
    if (isCrit || tier === 'large') {
      this.spawnExplosionDome(x, Math.max(0.6, y), z, isCrit ? 2.5 : 1.9, '#FF9F2E', '#FFF8EC', 0.35);
    }
  }

  spawnChargeWindLines(x, y, z, colorHex = '#FFF6E5') {
    for (let i = 0; i < 4; i++) {
      const ang = (i / 4) * Math.PI * 2 + Math.random() * 0.6;
      const dist = 1.45 + Math.random() * 0.45;
      this.spawnAtlasParticle({
        tile: 4,
        x: x + Math.cos(ang) * dist,
        y: y + 0.15 + (Math.random() - 0.5) * 0.5,
        z: z + Math.sin(ang) * dist,
        scaleStart: 0.22,
        scaleEnd: 0.06,
        stretchY: 2.8,
        spin: ang + Math.PI * 0.5,
        life: 0.26,
        colorHex,
        isInward: true,
        targetX: x,
        targetY: y,
        targetZ: z,
      });
    }
  }

  attachDizzyHalo(entityId, x, headY, z, durationSec = 2.0) {
    const id = entityId || `stun_${Math.round(x * 10)}_${Math.round(z * 10)}`;
    let item = this._dizzyByEntity.get(id);
    if (!item) {
      item = this._dizzyPool.acquire();
      if (!item) {
        const oldest = this._dizzyPool._active[0];
        if (!oldest) return null;
        this._dizzyPool.release(oldest);
        item = this._dizzyPool.acquire();
        if (!item) return null;
      }
      item.entityId = id;
      this._dizzyByEntity.set(id, item);
    }

    item.x = x;
    item.y = headY;
    item.z = z;
    item.remaining = Math.max(0.2, durationSec);
    item.group.position.set(x, headY, z);
    item.group.visible = true;
    this.totalSpawns += 1;
    return item;
  }

  detachDizzyHalo(entityId) {
    const item = this._dizzyByEntity.get(entityId);
    if (item) {
      this._dizzyPool.release(item);
    }
  }

  updateBossShield({ visible, x, y, z, radius, crackAmount, hitPulse = 0.0 } = {}) {
    if (visible !== undefined) {
      this.bossShieldGroup.visible = Boolean(visible);
    }
    if (Number.isFinite(x) && Number.isFinite(z)) {
      const sy = Number.isFinite(y) ? y : 1.3;
      this.bossShieldGroup.position.set(x, sy, z);
      this.bossShieldFloorRing.position.y = -sy + 0.05;
    }
    if (Number.isFinite(radius) && radius > 0.2) {
      this._bossShieldRadius = radius;
      this.bossShieldDome.scale.setScalar(radius);
    }
    if (Number.isFinite(crackAmount)) {
      this._bossShieldUniforms.uCrackAmount.value = THREE.MathUtils.clamp(crackAmount, 0.0, 1.0);
    }
    if (hitPulse > 0) {
      this._bossShieldHitPulse = Math.max(this._bossShieldHitPulse, hitPulse);
      this._bossShieldUniforms.uHitPulse.value = this._bossShieldHitPulse;
    }
  }

  shatterBossShield(x, y = 1.35, z = -2.5) {
    this.bossShieldGroup.visible = false;
    this._bossShieldUniforms.uCrackAmount.value = 0.0;
    this._bossShieldHitPulse = 0.0;

    const r = this._bossShieldRadius || 1.85;
    for (let i = 0; i < this._glassCap; i++) {
      const g = this._glassItems[i];
      if (!g.active) this._glassActiveCount += 1;
      g.active = true;
      const theta = (i / this._glassCap) * Math.PI * 2 + Math.random() * 0.25;
      const phi = (Math.random() - 0.5) * Math.PI * 0.72;
      const dirX = Math.cos(theta) * Math.cos(phi);
      const dirY = Math.sin(phi);
      const dirZ = Math.sin(theta) * Math.cos(phi);
      const spd = 4.2 + Math.random() * 4.8;

      g.x = x + dirX * r * 0.72;
      g.y = Math.max(0.35, y + dirY * r * 0.45);
      g.z = z + dirZ * r * 0.72;
      g.vx = dirX * spd;
      g.vy = 1.4 + Math.random() * 2.8;
      g.vz = dirZ * spd;
      g.rx = Math.random() * Math.PI * 2;
      g.ry = Math.random() * Math.PI * 2;
      g.rz = Math.random() * Math.PI * 2;
      g.vrx = (Math.random() - 0.5) * 14.0;
      g.vry = (Math.random() - 0.5) * 14.0;
      g.vrz = (Math.random() - 0.5) * 14.0;
      g.scale = 0.75 + Math.random() * 0.75;
      g.age = 0;
      g.life = 0.78 + Math.random() * 0.35;
    }

    this.spawnExplosionDome(x, y, z, r * 1.65, PALETTES.mirror.bossShieldCoral, '#FFFFFF', 0.42);
    this.spawnShockwaveRing(x, z, r * 2.4, PALETTES.mirror.bossShieldCoral, 0.42);
    this.spawnShockwaveRing(x, z, r * 1.9, PALETTES.light.sparkleGold, 0.32);
    this.spawnHitImpact({ x, y, z, isCrit: true, tier: 'large', colorHex: PALETTES.mirror.bossShieldCoral });
    this.spawnDustBurst(x, 0.08, z, 10, r * 0.6, 3.6, 0.38, PALETTES.mirror.dustRose);
    this.totalSpawns += 1;
  }

  spawnGodRay(x, z, colorHex = PALETTES.mirror.godRayGold, durationSec = 5.5, persistent = false) {
    let item = this._godRayPool.acquire();
    if (!item) {
      const oldest = this._godRayPool._active[0];
      if (!oldest) return null;
      this._godRayPool.release(oldest);
      item = this._godRayPool.acquire();
      if (!item) return null;
    }

    item.age = 0;
    item.duration = durationSec;
    item.persistent = persistent;
    item.uniforms.uColorA.value.set(colorHex);
    item.uniforms.uOpacity.value = 0.92;
    item.mesh.position.set(x, 0.02, z);
    item.mesh.visible = true;
    this.totalSpawns += 1;
    return item;
  }

  spawnDebrisBurst(x, y, z, count = 10, colorHex = '#C98B4B', isCoins = false) {
    for (let i = 0; i < count; i++) {
      const idx = this._debrisCursor;
      this._debrisCursor = (this._debrisCursor + 1) % this._debrisCap;
      const d = this._debrisItems[idx];
      if (!d.active) this._debrisActiveCount += 1;
      d.active = true;
      const ang = Math.random() * Math.PI * 2;
      const spd = (isCoins ? 2.6 : 3.8) + Math.random() * 3.0;
      d.x = x + (Math.random() - 0.5) * 0.35;
      d.y = y + 0.25 + Math.random() * 0.3;
      d.z = z + (Math.random() - 0.5) * 0.35;
      d.vx = Math.cos(ang) * spd;
      d.vy = (isCoins ? 4.8 : 3.6) + Math.random() * 3.2;
      d.vz = Math.sin(ang) * spd;
      d.rx = Math.random() * Math.PI;
      d.ry = Math.random() * Math.PI;
      d.rz = Math.random() * Math.PI;
      d.vrx = (Math.random() - 0.5) * 14.0;
      d.vry = (Math.random() - 0.5) * 14.0;
      d.vrz = (Math.random() - 0.5) * 14.0;
      d.scale = isCoins ? 0.75 : 0.8 + Math.random() * 0.6;
      d.age = 0;
      d.life = isCoins ? 0.85 : 0.7 + Math.random() * 0.35;

      this._tmpColor.set(isCoins ? PALETTES.light.sparkleGold : colorHex);
      this.debrisMesh.setColorAt(idx, this._tmpColor);
    }
    if (this.debrisMesh.instanceColor) this.debrisMesh.instanceColor.needsUpdate = true;
    this.totalSpawns += count;
  }

  spawnChestVineBurst(x, y, z, isShatter = true) {
    const count = isShatter ? 22 : 10;
    for (let i = 0; i < count; i++) {
      const ang = (i / count) * Math.PI * 2 + Math.random() * 0.3;
      const spd = (isShatter ? 5.2 : 2.8) * (0.6 + Math.random() * 0.65);
      this.spawnAtlasParticle({
        tile: i % 2 === 0 ? 4 : 1,
        x: x + Math.cos(ang) * 0.45,
        y: y + 0.35 + Math.random() * 0.65,
        z: z + Math.sin(ang) * 0.45,
        vx: Math.cos(ang) * spd,
        vy: 1.8 + Math.random() * 3.4,
        vz: Math.sin(ang) * spd,
        gravity: -9.5,
        spin: ang,
        stretchY: i % 2 === 0 ? 2.4 : 1.0,
        scaleStart: isShatter ? 0.46 : 0.32,
        scaleEnd: 0.04,
        life: 0.38 + Math.random() * 0.2,
        colorHex: i % 4 === 0 ? PALETTES.light.sparkleGold : '#FFFFFF',
      });
    }

    if (isShatter) {
      this.spawnDustBurst(x, y + 0.2, z, 12, 0.5, 3.0, 0.36, PALETTES.mirror.spawnMagenta);
      this.spawnDebrisBurst(x, y + 0.4, z, 12, '#3D1528', false);
      this.spawnShockwaveRing(x, z, 3.0, '#FFFFFF', 0.36);
      this.spawnGodRay(x, z, PALETTES.mirror.godRayGold, 8.0, false);
    }
  }

  setBlobShadow(id, x, y, z, baseRadius = 0.9) {
    if (!id) return;
    let slot = this._blobSlots.get(id);
    if (slot === undefined) {
      for (let i = 0; i < this._blobCap; i++) {
        if (this._blobUsed[i] === 0) {
          slot = i;
          this._blobUsed[i] = 1;
          this._blobSlots.set(id, slot);
          break;
        }
      }
      if (slot === undefined) return;
    }

    const heightAtten = 1.0 - THREE.MathUtils.clamp(Math.max(0, y) * 0.16, 0.0, 0.48);
    const scale = baseRadius * 2.0 * heightAtten;
    this._dummy.position.set(x, 0.018, z);
    this._dummy.rotation.set(0, 0, 0);
    this._dummy.scale.set(scale, 1.0, scale);
    this._dummy.updateMatrix();
    this.blobShadowMesh.setMatrixAt(slot, this._dummy.matrix);
    this.blobShadowMesh.instanceMatrix.needsUpdate = true;
  }

  removeBlobShadow(id) {
    const slot = this._blobSlots.get(id);
    if (slot === undefined) return;
    this._blobSlots.delete(id);
    this._blobUsed[slot] = 0;
    this.blobShadowMesh.setMatrixAt(slot, this._zeroMatrix);
    this.blobShadowMesh.instanceMatrix.needsUpdate = true;
  }

  // --------------------------------------------------------------------------
  // EVENTBUS INTEGRATION
  // --------------------------------------------------------------------------

  _bindEvents() {
    if (!this.bus) return;

    this._unsubs.push(
      this.bus.on(EVENTS.PLAYER_FOOTSTEP, (p) => {
        if (!p) return;
        const count = p.sprinting ? 3 : 2;
        for (let i = 0; i < count; i++) {
          this.spawnDustPuff(
            p.x + (Math.random() - 0.5) * 0.25,
            p.y || 0,
            p.z + (Math.random() - 0.5) * 0.25,
            (Math.random() - 0.5) * 0.9,
            0.45 + Math.random() * 0.45,
            (Math.random() - 0.5) * 0.9,
            p.sprinting ? 0.24 : 0.19,
            0.34
          );
        }
      })
    );

    this._unsubs.push(
      this.bus.on(EVENTS.PLAYER_SKID, (p) => {
        if (!p) return;
        this.spawnDustBurst(p.x, p.y || 0, p.z, 4, 0.2, 1.6, 0.24);
      })
    );

    this._unsubs.push(
      this.bus.on(EVENTS.PLAYER_DASH, (p) => {
        if (!p) return;
        this.spawnDustBurst(p.x, p.y || 0, p.z, 7, 0.3, 2.4, 0.32);
        const dx = p.dirX ?? 0;
        const dz = p.dirZ ?? 1;
        for (let i = 0; i < 6; i++) {
          this.spawnAtlasParticle({
            tile: 4,
            x: p.x + (Math.random() - 0.5) * 0.5,
            y: (p.y || 0) + 0.4 + Math.random() * 0.6,
            z: p.z + (Math.random() - 0.5) * 0.5,
            vx: -dx * (3.5 + Math.random() * 2.5),
            vy: 0.4,
            vz: -dz * (3.5 + Math.random() * 2.5),
            spin: Math.atan2(-dz, -dx),
            scaleStart: 0.22,
            scaleEnd: 0.04,
            stretchY: 2.5,
            life: 0.24,
            colorHex: PALETTES.mirror.rimCyan,
          });
        }
      })
    );

    this._unsubs.push(
      this.bus.on(EVENTS.PLAYER_JUMP, (p) => {
        if (!p) return;
        this.spawnDustBurst(p.x, p.y || 0, p.z, 4, 0.22, 1.6, 0.24);
      })
    );

    this._unsubs.push(
      this.bus.on(EVENTS.PLAYER_LAND, (p) => {
        if (!p) return;
        this.spawnDustBurst(p.x, p.y || 0, p.z, 7, 0.32, 2.2, 0.30);
      })
    );

    this._unsubs.push(
      this.bus.on(EVENTS.COMBAT_CHARGE_START, (p) => {
        if (!p) return;
        this.spawnChargeWindLines(p.x ?? 0, (p.y ?? 0) + 1.0, p.z ?? 0);
      })
    );

    this._unsubs.push(
      this.bus.on(EVENTS.COMBAT_SWING_ACTIVE, (p) => {
        if (!p) return;
        this.spawnSlashArc({
          attackerId: p.attackerId || 'player',
          x: p.x ?? 0,
          y: (p.y ?? 0) + 0.95,
          z: p.z ?? 0,
          yaw: p.yaw ?? 0,
          comboIndex: p.comboIndex ?? 1,
        });
        if (p.comboIndex === 3) {
          this.spawnShockwaveRing(p.x ?? 0, p.z ?? 0, p.radius || 2.8, PALETTES.mirror.rimMagenta, 0.32);
        }
      })
    );

    this._unsubs.push(
      this.bus.on(EVENTS.COMBAT_SPELL_CAST, (p) => {
        if (!p) return;
        const x = p.x ?? 0;
        const y = (p.y ?? 0) + 1.05;
        const z = p.z ?? 0;
        const col = p.isCharged || p.isCrit ? '#FF9F2E' : PALETTES.mirror.rimCyan;
        this.spawnAtlasParticle({
          tile: 2,
          x,
          y,
          z,
          scaleStart: p.isCharged ? 1.15 : 0.78,
          scaleEnd: 0.1,
          life: 0.16,
          colorHex: col,
        });
        this.spawnDustBurst(x, p.y ?? 0, z, 3, 0.25, 1.5, 0.22);
      })
    );

    this._unsubs.push(
      this.bus.on(EVENTS.COMBAT_HIT, (p) => {
        if (!p) return;
        this.spawnHitImpact({
          x: p.x ?? 0,
          y: (p.y ?? 0.9) + 0.1,
          z: p.z ?? 0,
          isCrit: Boolean(p.isCrit),
          tier: p.tier || 'small',
        });
      })
    );

    this._unsubs.push(
      this.bus.on(EVENTS.COMBAT_D20_CRIT_IMPACT, (p) => {
        if (!p) return;
        const x = p.x ?? 0;
        const y = p.y ?? 0.8;
        const z = p.z ?? 0;
        const r = p.radius || 4.8;
        this.spawnGodRay(x, z, PALETTES.light.sparkleGold, 1.4, false);
        this.spawnExplosionDome(x, y, z, r * 0.72, '#FFD84D', '#FFFFFF', 0.45);
        this.spawnShockwaveRing(x, z, r, PALETTES.light.sparkleGold, 0.44);
        this.spawnHitImpact({ x, y: y + 0.4, z, isCrit: true, tier: 'large', colorHex: '#FFD84D' });
      })
    );

    this._unsubs.push(
      this.bus.on(EVENTS.ENEMY_STAGGERED, (p) => {
        if (!p) return;
        if (p.active === false) {
          this.detachDizzyHalo(p.id);
          return;
        }
        this.attachDizzyHalo(
          p.id,
          p.x ?? 0,
          p.headY ?? (p.y ?? 0) + 1.65,
          p.z ?? 0,
          p.durationSec ?? 2.0
        );
      })
    );

    this._unsubs.push(
      this.bus.on(EVENTS.ENEMY_SPAWNED, (p) => {
        if (!p) return;
        const x = p.x ?? 0;
        const z = p.z ?? 0;
        this.spawnShockwaveRing(x, z, 1.6, PALETTES.mirror.spawnMagenta, 0.3);
        this.spawnAtlasParticle({
          tile: 2,
          x,
          y: 0.7,
          z,
          scaleStart: 1.45,
          scaleEnd: 0.1,
          life: 0.22,
          colorHex: PALETTES.mirror.spawnMagenta,
        });
      })
    );

    this._unsubs.push(
      this.bus.on(EVENTS.ENEMY_DIED, (p) => {
        if (!p) return;
        this.detachDizzyHalo(p.id);
        this.removeBlobShadow(p.id);
        const x = p.x ?? 0;
        const y = p.y ?? 0.6;
        const z = p.z ?? 0;
        this.spawnDustBurst(x, 0.1, z, 8, 0.45, 2.8, 0.36);
        this.spawnShockwaveRing(x, z, 2.2, PALETTES.mirror.spawnMagenta, 0.34);
        this.spawnDebrisBurst(x, y, z, 6, PALETTES.light.sparkleGold, true);
      })
    );

    const resolveShieldY = (py) => {
      if (Number.isFinite(py)) return py > 0.5 ? py : py + 1.35;
      return this.bossShieldGroup.position.y > 0.5 ? this.bossShieldGroup.position.y : 1.35;
    };

    this._unsubs.push(
      this.bus.on(EVENTS.BOSS_SPAWNED, (p) => {
        if (!p) return;
        this._bossId = p.id || this._bossId;
        const hasShield = (p.shieldHp ?? 0) > 0;
        this.updateBossShield({
          visible: hasShield,
          x: p.x ?? WORLD_LAYOUT.mirror.bossSpawn.x,
          y: resolveShieldY(p.y ?? 0),
          z: p.z ?? WORLD_LAYOUT.mirror.bossSpawn.z,
          crackAmount: 0.0,
        });
      })
    );

    this._unsubs.push(
      this.bus.on(EVENTS.BOSS_SHIELD_CHANGED, (p) => {
        if (!p) return;
        const active = (p.shieldHp ?? 0) > 0;
        const crack =
          typeof p.cracked01 === 'number'
            ? p.cracked01
            : 1.0 - THREE.MathUtils.clamp((p.shieldHp ?? 0) / Math.max(1, p.maxShieldHp ?? 100), 0, 1);
        this.updateBossShield({
          visible: active,
          x: p.x,
          y: Number.isFinite(p.y) ? resolveShieldY(p.y) : undefined,
          z: p.z,
          crackAmount: crack,
          hitPulse: 0.85,
        });
      })
    );

    this._unsubs.push(
      this.bus.on(EVENTS.BOSS_SHIELD_CRACK, (p) => {
        if (!p) return;
        const crack = p.cracked01 ?? (p.stage === 2 ? 0.72 : 0.38);
        const sy = resolveShieldY(p.y);
        this.updateBossShield({
          visible: true,
          x: p.x,
          y: sy,
          z: p.z,
          crackAmount: crack,
          hitPulse: 1.0,
        });
        this.spawnHitImpact({
          x: p.x ?? this.bossShieldGroup.position.x,
          y: sy,
          z: p.z ?? this.bossShieldGroup.position.z,
          isCrit: true,
          tier: 'medium',
          colorHex: PALETTES.mirror.bossShieldCoral,
        });
      })
    );

    this._unsubs.push(
      this.bus.on(EVENTS.BOSS_SHIELD_SHATTERED, (p) => {
        const x = p?.x ?? this.bossShieldGroup.position.x;
        const sy = resolveShieldY(p?.y);
        const z = p?.z ?? this.bossShieldGroup.position.z;
        const groundY = Number.isFinite(p?.y) && p.y <= 0.5 ? p.y : 0;
        this.shatterBossShield(x, sy, z);
        this.attachDizzyHalo(
          p?.id || this._bossId,
          x,
          groundY + (COMBAT_CONFIG.boss.targetHeight || 2.55) + 0.35,
          z,
          p?.staggerDurationSec ?? (COMBAT_CONFIG.boss.staggerDurationMs || 3500) * 0.001
        );
      })
    );

    this._unsubs.push(
      this.bus.on(EVENTS.BOSS_SLAM, (p) => {
        if (!p) return;
        const x = p.x ?? 0;
        const z = p.z ?? -2.5;
        const r = p.radius || 4.8;
        this.spawnShockwaveRing(x, z, r, PALETTES.light.sparkleGold, 0.42);
        this.spawnExplosionDome(x, 0.6, z, r * 0.55, '#FF7B3B', '#FFF6E5', 0.38);
        this.spawnDustBurst(x, 0.08, z, 10, r * 0.35, 3.8, 0.38);
      })
    );

    this._unsubs.push(
      this.bus.on(EVENTS.BOSS_ROAR, (p) => {
        if (!p) return;
        this.spawnShockwaveRing(p.x ?? 0, p.z ?? -2.5, 5.4, PALETTES.mirror.rimMagenta, 0.46);
      })
    );

    this._unsubs.push(
      this.bus.on(EVENTS.BOSS_DEFEATED, (p) => {
        this.bossShieldGroup.visible = false;
        this.detachDizzyHalo(p?.id || this._bossId);
        const x = p?.x ?? 0;
        const z = p?.z ?? -2.5;
        this.spawnExplosionDome(x, 1.3, z, 3.6, PALETTES.light.sparkleGold, '#FFFFFF', 0.52);
        this.spawnShockwaveRing(x, z, 6.0, PALETTES.light.sparkleGold, 0.52);
        this.spawnDustBurst(x, 0.15, z, 14, 0.8, 4.0, 0.42);
      })
    );

    this._unsubs.push(
      this.bus.on(EVENTS.CHEST_VINES_CRACK, (p) => {
        const c = WORLD_LAYOUT.mirror.relicChest;
        this.spawnChestVineBurst(p?.x ?? c.x, p?.y ?? 0.5, p?.z ?? c.z, false);
      })
    );
    this._unsubs.push(
      this.bus.on(EVENTS.CAMERA_CHEST_VINE_CRACK, (p) => {
        const c = WORLD_LAYOUT.mirror.relicChest;
        this.spawnChestVineBurst(p?.x ?? c.x, p?.y ?? 0.5, p?.z ?? c.z, false);
      })
    );
    this._unsubs.push(
      this.bus.on(EVENTS.CHEST_VINES_SHATTER, (p) => {
        const c = WORLD_LAYOUT.mirror.relicChest;
        this.spawnChestVineBurst(p?.x ?? c.x, p?.y ?? 0.5, p?.z ?? c.z, true);
      })
    );
    this._unsubs.push(
      this.bus.on(EVENTS.CAMERA_CHEST_VINE_SHATTER, (p) => {
        const c = WORLD_LAYOUT.mirror.relicChest;
        this.spawnChestVineBurst(p?.x ?? c.x, p?.y ?? 0.5, p?.z ?? c.z, true);
      })
    );

    this._unsubs.push(
      this.bus.on(EVENTS.CHEST_OPEN_START, (p) => {
        const c = WORLD_LAYOUT.mirror.relicChest;
        const x = p?.x ?? c.x;
        const z = p?.z ?? c.z;
        this.spawnGodRay(x, z, PALETTES.mirror.godRayGold, 10.0, true);
        this.spawnShockwaveRing(x, z, 3.6, PALETTES.light.sparkleGold, 0.44);
        this.spawnDebrisBurst(x, 0.9, z, 16, PALETTES.light.sparkleGold, true);
        for (let i = 0; i < 16; i++) {
          const ang = Math.random() * Math.PI * 2;
          const spd = 2.0 + Math.random() * 3.5;
          this.spawnAtlasParticle({
            tile: 1,
            x,
            y: 1.0,
            z,
            vx: Math.cos(ang) * spd,
            vy: 4.0 + Math.random() * 3.2,
            vz: Math.sin(ang) * spd,
            gravity: -9.0,
            scaleStart: 0.55,
            scaleEnd: 0.08,
            life: 0.85,
            colorHex: i % 2 === 0 ? PALETTES.light.sparkleGold : '#FFFFFF',
          });
        }
      })
    );

    this._unsubs.push(
      this.bus.on(EVENTS.PROP_BROKEN, (p) => {
        if (!p) return;
        const x = p.x ?? 0;
        const y = p.y ?? 0.4;
        const z = p.z ?? 0;
        this.spawnDebrisBurst(x, y, z, 10, '#A86A38', false);
        this.spawnDebrisBurst(x, y + 0.15, z, 5, PALETTES.light.sparkleGold, true);
        this.spawnDustBurst(x, 0.08, z, 6, 0.35, 2.5, 0.32);
      })
    );

    this._unsubs.push(
      this.bus.on(EVENTS.LOOT_SPAWNED, (p) => {
        if (!p) return;
        const x = p.x ?? 0;
        const z = p.z ?? 0;
        if (p.rarity === 'epic' || p.rarity === 'relic' || p.rarity === 'rare' || p.type === 'shard') {
          this.spawnGodRay(
            x,
            z,
            p.type === 'mana' ? PALETTES.mirror.rimCyan : PALETTES.mirror.godRayGold,
            4.5,
            false
          );
        }
        for (let i = 0; i < 6; i++) {
          const ang = Math.random() * Math.PI * 2;
          this.spawnAtlasParticle({
            tile: 1,
            x,
            y: (p.y ?? 0.3) + 0.2,
            z,
            vx: Math.cos(ang) * 2.2,
            vy: 3.6 + Math.random() * 2.0,
            vz: Math.sin(ang) * 2.2,
            gravity: -12.0,
            scaleStart: 0.36,
            scaleEnd: 0.05,
            life: 0.52,
            colorHex: PALETTES.light.sparkleGold,
          });
        }
      })
    );

    this._unsubs.push(
      this.bus.on(EVENTS.LOOT_PICKED_UP, (p) => {
        if (!p) return;
        const col =
          p.type === 'heal'
            ? '#FF6B8B'
            : p.type === 'mana'
              ? PALETTES.mirror.rimCyan
              : PALETTES.light.sparkleGold;
        for (let i = 0; i < 5; i++) {
          this.spawnAtlasParticle({
            tile: 1,
            x: (p.x ?? 0) + (Math.random() - 0.5) * 0.4,
            y: (p.y ?? 0.5) + 0.2,
            z: (p.z ?? 0) + (Math.random() - 0.5) * 0.4,
            vx: (Math.random() - 0.5) * 1.4,
            vy: 2.2 + Math.random() * 1.6,
            vz: (Math.random() - 0.5) * 1.4,
            scaleStart: 0.36,
            scaleEnd: 0.04,
            life: 0.38,
            colorHex: col,
          });
        }
      })
    );

    this._unsubs.push(
      this.bus.on(EVENTS.WORLD_SWAPPED, (p) => {
        if (p && p.worldId) {
          this.activeWorld = p.worldId;
        }
        if (this.activeWorld === WORLD_IDS.LIGHT_SANCTUARY) {
          this.bossShieldGroup.visible = false;
        }
      })
    );

    this._unsubs.push(
      this.bus.on(EVENTS.VFX_SPAWN, (p) => {
        if (!p) return;
        const x = p.x ?? 0;
        const y = p.y ?? 0.8;
        const z = p.z ?? 0;
        switch (p.type) {
          case 'dust':
            this.spawnDustBurst(x, y, z, p.count ?? 6, 0.35, 2.2, 0.3 * (p.scale ?? 1), p.colorHex);
            break;
          case 'slash':
            this.spawnSlashArc({ x, y, z, yaw: p.yaw ?? 0, colorHex: p.colorHex, scale: p.scale ?? 1 });
            break;
          case 'explosion':
            this.spawnExplosionDome(x, y, z, 2.4 * (p.scale ?? 1), p.colorHex || '#FF9F2E');
            this.spawnShockwaveRing(x, z, 2.8 * (p.scale ?? 1), p.colorHex || PALETTES.light.sparkleGold);
            break;
          case 'shockwave':
            this.spawnShockwaveRing(x, z, 2.6 * (p.scale ?? 1), p.colorHex || PALETTES.light.sparkleGold);
            break;
          case 'godray':
            this.spawnGodRay(x, z, p.colorHex || PALETTES.mirror.godRayGold, 5.5, false);
            break;
          case 'sparks':
          case 'hit':
          default:
            this.spawnHitImpact({ x, y, z, isCrit: (p.scale ?? 1) > 1.2, tier: 'medium', colorHex: p.colorHex });
            break;
        }
      })
    );

    this._unsubs.push(
      this.bus.on(EVENTS.GAME_RESET, () => {
        this.reset();
      })
    );
  }

  // --------------------------------------------------------------------------
  // FRAME UPDATE (STRICT ZERO-GC HOT LOOP)
  // --------------------------------------------------------------------------

  update(realDt, scaledDt = realDt) {
    const dt = Number.isFinite(scaledDt) && scaledDt >= 0 ? scaledDt : 0;
    const rdt = Number.isFinite(realDt) && realDt >= 0 ? realDt : 0;
    const wb = GLOBAL_SHADER_UNIFORMS.uWorldBlend.value;

    const shaftOpacity = 0.085 * (1.0 - wb);
    this._sunShaftMat.uniforms.uOpacity.value = shaftOpacity;
    this.sunShaftGroup.visible = shaftOpacity > 0.005;

    this._blobMat.uniforms.uShadowTint.value.setRGB(
      THREE.MathUtils.lerp(0.30, 0.09, wb),
      THREE.MathUtils.lerp(0.18, 0.04, wb),
      THREE.MathUtils.lerp(0.16, 0.12, wb)
    );
    this._blobMat.uniforms.uOpacity.value = THREE.MathUtils.lerp(0.34, 0.52, wb);

    // 1. Dust Puff InstancedMesh
    if (this._dustActiveCount > 0) {
      let dirty = false;
      for (let i = 0; i < this._dustCap; i++) {
        const d = this._dustItems[i];
        if (!d.active) continue;
        dirty = true;
        d.age += dt;
        const t = d.age / d.life;
        if (t >= 1.0) {
          d.active = false;
          this._dustActiveCount -= 1;
          this.dustMesh.setMatrixAt(i, this._zeroMatrix);
          continue;
        }
        const damp = Math.exp(-3.5 * dt);
        d.vx *= damp;
        d.vz *= damp;
        d.x += d.vx * dt;
        d.y += d.vy * dt;
        d.z += d.vz * dt;
        d.ry += d.vr * dt;

        const pop = Math.sin(Math.min(1.0, t / 0.22) * Math.PI * 0.5);
        const shrink = 1.0 - THREE.MathUtils.smoothstep(t, 0.45, 1.0);
        const s = d.baseScale * pop * shrink;
        this._dummy.position.set(d.x, d.y, d.z);
        this._dummy.rotation.set(d.rx, d.ry, 0);
        this._dummy.scale.setScalar(s);
        this._dummy.updateMatrix();
        this.dustMesh.setMatrixAt(i, this._dummy.matrix);
      }
      if (dirty) this.dustMesh.instanceMatrix.needsUpdate = true;
    }

    // 2. Unified Atlas Particle Pool (Starbursts, 4-pt Glints, Speed-Shards, Wind-Lines)
    if (this._apActiveCount > 0) {
      let dirty = false;
      const arr = this._atlasParamsArray;
      for (let i = 0; i < this._apCap; i++) {
        const p = this._apItems[i];
        if (!p.active) continue;
        dirty = true;
        p.age += dt;
        const t = p.age / p.life;
        if (t >= 1.0) {
          p.active = false;
          this._apActiveCount -= 1;
          this.atlasParticleMesh.setMatrixAt(i, this._zeroMatrix);
          arr[i * 4 + 1] = 0.0;
          continue;
        }

        if (p.isInward) {
          const pull = 1.0 - Math.exp(-9.0 * dt);
          p.x = THREE.MathUtils.lerp(p.x, p.inwardTargetX, pull);
          p.y = THREE.MathUtils.lerp(p.y, p.inwardTargetY, pull);
          p.z = THREE.MathUtils.lerp(p.z, p.inwardTargetZ, pull);
        } else {
          const damp = Math.exp(-p.drag * dt);
          p.vx *= damp;
          p.vz *= damp;
          p.vy += p.gravity * dt;
          p.x += p.vx * dt;
          p.y += p.vy * dt;
          p.z += p.vz * dt;
          if (p.y < 0.05 && p.vy < 0) {
            p.y = 0.05;
            p.vy *= -0.35;
          }
        }
        p.spin += p.vSpin * dt;

        const scale = THREE.MathUtils.lerp(p.scaleStart, p.scaleEnd, t);
        const alpha = 1.0 - THREE.MathUtils.smoothstep(t, 0.55, 1.0);

        this._dummy.position.set(p.x, p.y, p.z);
        this._dummy.rotation.set(0, 0, 0);
        this._dummy.scale.setScalar(scale);
        this._dummy.updateMatrix();
        this.atlasParticleMesh.setMatrixAt(i, this._dummy.matrix);

        arr[i * 4 + 0] = p.tile;
        arr[i * 4 + 1] = alpha;
        arr[i * 4 + 2] = p.spin;
        arr[i * 4 + 3] = p.stretchY;
      }
      if (dirty) {
        this.atlasParticleMesh.instanceMatrix.needsUpdate = true;
        this._atlasParamsAttr.needsUpdate = true;
      }
    }

    // 3. 3D Curved Melee Slash Arcs
    this._slashPool.forEachActive((item) => {
      item.age += dt;
      const t = item.age / item.duration;
      if (t >= 1.0) {
        this._slashPool.release(item);
        return;
      }
      item.uniforms.uProgress.value = t;
      if (item.tracingWeapon && this._activeTrailOwner === item) {
        this._weaponTrailMat.uniforms.uProgress.value = t;
        this._recordWeaponSample(item);
      }
    });

    // 4. Scalloped Fresnel Explosion Domes
    this._domePool.forEachActive((item) => {
      item.age += dt;
      const t = item.age / item.duration;
      if (t >= 1.0) {
        this._domePool.release(item);
        return;
      }
      const easeOut = 1.0 - Math.pow(1.0 - t, 3.0);
      item.uniforms.uProgress.value = t;
      item.mesh.scale.setScalar(THREE.MathUtils.lerp(item.startScale, item.endScale, easeOut));
    });

    // 5. Golden Painterly Ground Shockwave Rings
    this._ringPool.forEachActive((item) => {
      item.age += dt;
      const t = item.age / item.duration;
      if (t >= 1.0) {
        this._ringPool.release(item);
        return;
      }
      item.uniforms.uProgress.value = t;
    });

    // 6. Orbiting 3-Star Yellow Dizzy-Star Stun Halos (AtlasParticles Tile 7)
    const orbitSpeed = VFX_CONFIG.dizzyHaloSpeedRad || 5.0;
    let dizzyStarDirty = false;
    this._dizzyPool.forEachActive((item) => {
      item.remaining -= dt;
      if (item.remaining <= 0) {
        this._dizzyPool.release(item);
        return;
      }
      const rig = this._entityRigs.get(item.entityId);
      if (rig) {
        if (rig.headBone) {
          rig.headBone.getWorldPosition(this._tmpVecA);
          item.group.position.set(this._tmpVecA.x, this._tmpVecA.y + 0.36, this._tmpVecA.z);
        } else if (rig.root) {
          rig.root.getWorldPosition(this._tmpVecA);
          item.group.position.set(this._tmpVecA.x, this._tmpVecA.y + (rig.height || 1.6) + 0.3, this._tmpVecA.z);
        }
      }
      item.angle += orbitSpeed * rdt;
      const gx = item.group.position.x;
      const gy = item.group.position.y;
      const gz = item.group.position.z;
      const arr = this._atlasParamsArray;
      for (let s = 0; s < 3; s++) {
        const slot = item.starSlotStart + s;
        const a = item.angle + (s * Math.PI * 2) / 3;
        const bob = Math.sin(item.angle * 2.0 + s * 2.1) * 0.06;
        this._dummy.position.set(gx + Math.cos(a) * item.radius, gy + bob, gz + Math.sin(a) * item.radius);
        this._dummy.rotation.set(0, 0, 0);
        this._dummy.scale.setScalar(0.34);
        this._dummy.updateMatrix();
        this.atlasParticleMesh.setMatrixAt(slot, this._dummy.matrix);
        arr[slot * 4 + 0] = 7.0;
        arr[slot * 4 + 1] = 1.0;
        arr[slot * 4 + 2] = item.angle * 1.4 + s;
        arr[slot * 4 + 3] = 1.0;
      }
      dizzyStarDirty = true;
    });
    if (dizzyStarDirty) {
      this.atlasParticleMesh.instanceMatrix.needsUpdate = true;
      this._atlasParamsAttr.needsUpdate = true;
    }

    // 7. Boss Shield live tracking & hit pulse decay
    if (this.bossShieldGroup.visible) {
      const bossRig = this._entityRigs.get(this._bossId);
      if (bossRig) {
        const anchor = bossRig.shieldBone || bossRig.root;
        if (anchor) {
          anchor.getWorldPosition(this._tmpVecA);
          const yOff = bossRig.shieldBone ? 0 : 1.35;
          this.bossShieldGroup.position.set(this._tmpVecA.x, this._tmpVecA.y + yOff, this._tmpVecA.z);
          this.bossShieldFloorRing.position.y = -(this._tmpVecA.y + yOff) + 0.05;
        }
      }
      if (this._bossShieldHitPulse > 0) {
        this._bossShieldHitPulse = Math.max(0, this._bossShieldHitPulse - rdt * 5.5);
        this._bossShieldUniforms.uHitPulse.value = this._bossShieldHitPulse;
      }
    }

    // 8. Spinning Pink/White Crystal Glass Shatter Shards
    if (this._glassActiveCount > 0) {
      let dirty = false;
      for (let i = 0; i < this._glassCap; i++) {
        const g = this._glassItems[i];
        if (!g.active) continue;
        dirty = true;
        g.age += dt;
        const t = g.age / g.life;
        if (t >= 1.0) {
          g.active = false;
          this._glassActiveCount -= 1;
          this.glassShardMesh.setMatrixAt(i, this._zeroMatrix);
          continue;
        }
        g.vy -= 14.5 * dt;
        g.x += g.vx * dt;
        g.y += g.vy * dt;
        g.z += g.vz * dt;
        if (g.y < 0.08 && g.vy < 0) {
          g.y = 0.08;
          g.vy *= -0.42;
          g.vx *= 0.72;
          g.vz *= 0.72;
        }
        g.rx += g.vrx * dt;
        g.ry += g.vry * dt;
        g.rz += g.vrz * dt;
        const s = g.scale * (1.0 - THREE.MathUtils.smoothstep(t, 0.55, 1.0));
        this._dummy.position.set(g.x, g.y, g.z);
        this._dummy.rotation.set(g.rx, g.ry, g.rz);
        this._dummy.scale.setScalar(s);
        this._dummy.updateMatrix();
        this.glassShardMesh.setMatrixAt(i, this._dummy.matrix);
      }
      if (dirty) this.glassShardMesh.instanceMatrix.needsUpdate = true;
    }

    // 9. Tumbling Splinters & Bouncing Coin Fountains
    if (this._debrisActiveCount > 0) {
      let dirty = false;
      for (let i = 0; i < this._debrisCap; i++) {
        const d = this._debrisItems[i];
        if (!d.active) continue;
        dirty = true;
        d.age += dt;
        const t = d.age / d.life;
        if (t >= 1.0) {
          d.active = false;
          this._debrisActiveCount -= 1;
          this.debrisMesh.setMatrixAt(i, this._zeroMatrix);
          continue;
        }
        d.vy -= 15.5 * dt;
        d.x += d.vx * dt;
        d.y += d.vy * dt;
        d.z += d.vz * dt;
        if (d.y < 0.06 && d.vy < 0) {
          d.y = 0.06;
          d.vy *= -0.46;
          d.vx *= 0.75;
          d.vz *= 0.75;
        }
        d.rx += d.vrx * dt;
        d.ry += d.vry * dt;
        d.rz += d.vrz * dt;
        const s = d.scale * (1.0 - THREE.MathUtils.smoothstep(t, 0.68, 1.0));
        this._dummy.position.set(d.x, d.y, d.z);
        this._dummy.rotation.set(d.rx, d.ry, d.rz);
        this._dummy.scale.setScalar(s);
        this._dummy.updateMatrix();
        this.debrisMesh.setMatrixAt(i, this._dummy.matrix);
      }
      if (dirty) this.debrisMesh.instanceMatrix.needsUpdate = true;
    }

    // 10. Vertical Golden God-Ray Loot Pillars
    this._godRayPool.forEachActive((item) => {
      item.age += dt;
      if (!item.persistent && item.age >= item.duration) {
        this._godRayPool.release(item);
        return;
      }
      const fadeIn = THREE.MathUtils.smoothstep(item.age, 0.0, 0.28);
      const fadeOut = item.persistent
        ? 1.0
        : 1.0 - THREE.MathUtils.smoothstep(item.age, item.duration - 0.65, item.duration);
      item.uniforms.uOpacity.value = 0.92 * fadeIn * fadeOut;
    });
  }

  // --------------------------------------------------------------------------
  // PREWARM, TELEMETRY, RESET & DISPOSAL
  // --------------------------------------------------------------------------

  getPrewarmMeshes() {
    return [
      this.dustMesh,
      this.atlasParticleMesh,
      this.bossShieldGroup,
      this.glassShardMesh,
      this.debrisMesh,
      this.ambientMotes,
      this.sunShaftGroup,
      this.blobShadowMesh,
      ...this.root.children,
    ];
  }

  getDebugSnapshot() {
    return {
      activeWorld: this.activeWorld,
      worldBlend: GLOBAL_SHADER_UNIFORMS.uWorldBlend.value,
      atlasReady: Boolean(this.atlasTexture),
      totalSpawns: this.totalSpawns,
      ambientMotes: this._moteCount,
      bossShield: {
        visible: this.bossShieldGroup.visible,
        crackAmount: this._bossShieldUniforms.uCrackAmount.value,
        pos: {
          x: this.bossShieldGroup.position.x,
          y: this.bossShieldGroup.position.y,
          z: this.bossShieldGroup.position.z,
        },
      },
      pools: {
        dustPuffs: { active: this._dustActiveCount, capacity: this._dustCap },
        atlasParticles: { active: this._apActiveCount, capacity: this._apCap },
        slashArcs: { active: this._slashPool.activeCount, capacity: this._slashPool.capacity },
        explosionDomes: { active: this._domePool.activeCount, capacity: this._domePool.capacity },
        shockwaveRings: { active: this._ringPool.activeCount, capacity: this._ringPool.capacity },
        dizzyHalos: { active: this._dizzyPool.activeCount, capacity: this._dizzyPool.capacity },
        godRays: { active: this._godRayPool.activeCount, capacity: this._godRayPool.capacity },
        glassShards: { active: this._glassActiveCount, capacity: this._glassCap },
        debrisShards: { active: this._debrisActiveCount, capacity: this._debrisCap },
        blobShadows: { active: this._blobSlots.size, capacity: this._blobCap },
      },
    };
  }

  reset() {
    this.activeWorld = WORLD_IDS.LIGHT_SANCTUARY;
    this.bossShieldGroup.visible = false;
    this._bossShieldUniforms.uCrackAmount.value = 0.0;
    this._bossShieldHitPulse = 0.0;

    for (let i = 0; i < this._dustCap; i++) {
      this._dustItems[i].active = false;
      this.dustMesh.setMatrixAt(i, this._zeroMatrix);
    }
    this._dustActiveCount = 0;
    this.dustMesh.instanceMatrix.needsUpdate = true;

    for (let i = 0; i < this._apTotalCap; i++) {
      if (i < this._apCap) this._apItems[i].active = false;
      this._atlasParamsArray[i * 4 + 1] = 0.0;
      this.atlasParticleMesh.setMatrixAt(i, this._zeroMatrix);
    }
    this._apActiveCount = 0;
    this.atlasParticleMesh.instanceMatrix.needsUpdate = true;
    this._atlasParamsAttr.needsUpdate = true;

    for (let i = 0; i < this._glassCap; i++) {
      this._glassItems[i].active = false;
      this.glassShardMesh.setMatrixAt(i, this._zeroMatrix);
    }
    this._glassActiveCount = 0;
    this.glassShardMesh.instanceMatrix.needsUpdate = true;

    for (let i = 0; i < this._debrisCap; i++) {
      this._debrisItems[i].active = false;
      this.debrisMesh.setMatrixAt(i, this._zeroMatrix);
    }
    this._debrisActiveCount = 0;
    this.debrisMesh.instanceMatrix.needsUpdate = true;

    this._activeTrailOwner = null;
    this._weaponTrailMesh.visible = false;
    this._slashPool.releaseAll();
    this._domePool.releaseAll();
    this._ringPool.releaseAll();
    this._dizzyByEntity.clear();
    this._dizzyPool.releaseAll();
    this._godRayPool.releaseAll();
  }

  dispose() {
    for (let i = 0; i < this._unsubs.length; i++) {
      this._unsubs[i]();
    }
    this._unsubs.length = 0;

    this.reset();
    this._entityRigs.clear();
    this._weaponMarkers.clear();

    this._dustGeo.dispose();
    this._dustMat.dispose();
    this._atlasQuadGeo.dispose();
    this._atlasParticleMat.dispose();
    this._slashPool.dispose();
    this._slashGeo.dispose();
    this._weaponTrailGeo.dispose();
    this._weaponTrailMat.dispose();
    this.root.remove(this._weaponTrailMesh);
    this._domePool.dispose();
    this._domeGeo.dispose();
    this._ringPool.dispose();
    this._ringGeo.dispose();
    this._dizzyPool.dispose();
    this._dizzyRingGeo.dispose();
    this._dizzyRingMat.dispose();
    this._bossShieldGeo.dispose();
    this._bossShieldMat.dispose();
    this._bossShieldFloorGeo.dispose();
    this._bossShieldFloorMat.dispose();
    this._glassShardGeo.dispose();
    this._godRayPool.dispose();
    this._godRayGeo.dispose();
    this._debrisGeo.dispose();
    this._motesGeo.dispose();
    this._motesMat.dispose();
    this._sunShaftGeo.dispose();
    this._sunShaftMat.dispose();
    this._blobGeo.dispose();
    this._blobMat.dispose();
    this.atlasTexture.dispose();

    this.scene.remove(this.root);
  }
}

export default VFXManager;
