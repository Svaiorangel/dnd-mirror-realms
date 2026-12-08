/**
 * Sunlit D&D Sanctuary ("Işık Meydanı", 14m clearing, 30m outer scenic rim).
 * Delivers Acornia: Mirror Worlds Traits #2 & #13 under strict 60FPS WebGL2 budgets:
 *  - Warm honey-oak (#E6AE6E) / wheat (#F0C67F) cobble-timber plaza + meadow clearing
 *  - Reuses W7 MaterialEnhancer `stylized-ground-v2` (swaying dappled canopy gobo + Mirror Wave)
 *    and `stylized-pbr-v2` (GPU height-weighted tree wind sway + golden selection rim uHighlight)
 *  - 6 symmetrical framing Meshy `sunlit_storybook_tree`s (South camera corridor clear, lean tris)
 *  - Meshy `sanctuary_fountain` at (0, -2.5) with animated turquoise ripple texture & 16 instanced droplets
 *  - Meshy `tavern_stall_prop`, `arcane_brazier`s (instanced flickering flames), hollow `mirror_rift_arch`
 *  - Rigged `sanctuary_sage` NPC with THREE.AnimationMixer (`Idle`/`Wave`/`Talk`/`Encourage`/`VictoryCheer`)
 *  - Instanced 240-blade hero-parting stylized grass (1 draw call)
 *  - Instanced mushrooms, lantern posts, fluttering pennants, creeping vines & wildflower blooms
 *    sharing 1 baked-vertex-color standard material (zero shadow/program bloat!)
 */

import * as THREE from 'three';
import { EVENTS } from '../core/EventBus.js';
import {
  ASSETS,
  COLLISION_LAYERS,
  MATERIAL_ROLE_PRESETS,
  PALETTES,
  UI_TEXT_TR,
  WORLD_IDS,
  WORLD_LAYOUT,
} from '../data/gameConfig.js';
import { MIRROR_WAVE_UNIFORMS } from './PortalController.js';

const COLOR_SELECTION_GOLD = new THREE.Color(PALETTES.light.selectionGold);
const COLOR_WHITE = new THREE.Color('#FFFFFF');
const COLOR_REDUCED_FLASH = new THREE.Color('#FFC78C');

/**
 * Shared live wind & hero-position uniforms mutated once per frame (zero GC).
 */
export const ENVIRONMENT_SHADER_UNIFORMS = {
  uTime: MIRROR_WAVE_UNIFORMS.uTime,
  uWindStrength: { value: 0.14 },
  uWindSpeed: { value: 1.45 },
  uWindDir: { value: new THREE.Vector2(0.8, 0.6).normalize() },
  uPlayerPos: { value: new THREE.Vector3(0, 0, 6.8) },
};

// Scratch math objects (zero hot-loop GC)
const _scratchMatrix = new THREE.Matrix4();
const _scratchPos = new THREE.Vector3();
const _scratchQuat = new THREE.Quaternion();
const _scratchEuler = new THREE.Euler();
const _scratchScale = new THREE.Vector3();
const _scratchUp = new THREE.Vector3(0, 1, 0);

function seededRandom(seed) {
  let s = seed >>> 0;
  return () => {
    s = (s * 1664525 + 1013904223) >>> 0;
    return s / 4294967296;
  };
}

function clamp01(v) {
  return v < 0 ? 0 : v > 1 ? 1 : v;
}

/**
 * Merge an array of `{ geo, color, pos?, rot?, scale?, matrix? }` into ONE non-indexed
 * vertex-colored BufferGeometry so complex multi-part props render in 1 draw call
 * sharing 1 single material & WebGLProgram! Disposes input geometries by default.
 * @param {Array<{geo: THREE.BufferGeometry, color: string|number|THREE.Color, pos?: number[], rot?: number[], scale?: number[], matrix?: THREE.Matrix4}>} parts
 * @param {boolean} [disposeInputs=true]
 * @returns {THREE.BufferGeometry}
 */
export function mergeColoredGeometries(parts, disposeInputs = true) {
  let totalVerts = 0;
  const prepared = [];
  const tmpColor = new THREE.Color();
  const tmpMat = new THREE.Matrix4();
  const tmpPos = new THREE.Vector3();
  const tmpQuat = new THREE.Quaternion();
  const tmpEuler = new THREE.Euler();
  const tmpScale = new THREE.Vector3();

  for (let i = 0; i < parts.length; i++) {
    const p = parts[i];
    if (!p || !p.geo) continue;
    const g = p.geo.index ? p.geo.toNonIndexed() : p.geo.clone();
    if (!g.attributes.normal) g.computeVertexNormals();

    if (p.matrix) {
      g.applyMatrix4(p.matrix);
    } else if (p.pos || p.rot || p.scale) {
      tmpPos.set(p.pos ? p.pos[0] : 0, p.pos ? p.pos[1] : 0, p.pos ? p.pos[2] : 0);
      tmpEuler.set(p.rot ? p.rot[0] : 0, p.rot ? p.rot[1] : 0, p.rot ? p.rot[2] : 0);
      tmpQuat.setFromEuler(tmpEuler);
      tmpScale.set(p.scale ? p.scale[0] : 1, p.scale ? p.scale[1] : 1, p.scale ? p.scale[2] : 1);
      tmpMat.compose(tmpPos, tmpQuat, tmpScale);
      g.applyMatrix4(tmpMat);
    }

    tmpColor.set(p.color ?? '#FFFFFF');
    const count = g.attributes.position.count;
    totalVerts += count;
    prepared.push({ geo: g, count, r: tmpColor.r, g: tmpColor.g, b: tmpColor.b });

    if (disposeInputs) {
      p.geo.dispose();
    }
  }

  const posArr = new Float32Array(totalVerts * 3);
  const normArr = new Float32Array(totalVerts * 3);
  const colArr = new Float32Array(totalVerts * 3);
  let offset = 0;

  for (let i = 0; i < prepared.length; i++) {
    const item = prepared[i];
    const pAttr = item.geo.attributes.position;
    const nAttr = item.geo.attributes.normal;
    for (let v = 0; v < item.count; v++) {
      const o3 = (offset + v) * 3;
      posArr[o3] = pAttr.getX(v);
      posArr[o3 + 1] = pAttr.getY(v);
      posArr[o3 + 2] = pAttr.getZ(v);
      normArr[o3] = nAttr.getX(v);
      normArr[o3 + 1] = nAttr.getY(v);
      normArr[o3 + 2] = nAttr.getZ(v);
      colArr[o3] = item.r;
      colArr[o3 + 1] = item.g;
      colArr[o3 + 2] = item.b;
    }
    offset += item.count;
    item.geo.dispose();
  }

  const merged = new THREE.BufferGeometry();
  merged.setAttribute('position', new THREE.BufferAttribute(posArr, 3));
  merged.setAttribute('normal', new THREE.BufferAttribute(normArr, 3));
  merged.setAttribute('color', new THREE.BufferAttribute(colArr, 3));
  return merged;
}

/**
 * Create a shared vertex-colored stylized decor MeshStandardMaterial (1 program across all decor!).
 */
export function createSharedDecorMaterial(roughness = 0.66, metalness = 0.08) {
  return new THREE.MeshStandardMaterial({
    color: '#FFFFFF',
    vertexColors: true,
    roughness,
    metalness,
  });
}

/**
 * Safe Meshy asset clone helper supporting duck-typed AssetLoader APIs.
 */
export function cloneMeshyAsset(assetLoader, key) {
  if (!assetLoader) return null;
  let cloned = null;
  if (typeof assetLoader.cloneAsset === 'function') {
    cloned = assetLoader.cloneAsset(key);
  } else if (typeof assetLoader.clone === 'function') {
    cloned = assetLoader.clone(key);
  } else if (typeof assetLoader.getClone === 'function') {
    cloned = assetLoader.getClone(key);
  }
  if (!cloned) return null;
  if (cloned.scene && cloned.scene.isObject3D) {
    if (Array.isArray(cloned.clips) || Array.isArray(cloned.animations)) {
      cloned.scene.userData.__clips = cloned.clips || cloned.animations;
    }
    return cloned.scene;
  }
  return cloned.isObject3D ? cloned : null;
}

/**
 * Retrieve animation clips for a rigged asset key from AssetLoader or node userData.
 */
export function getMeshyClips(assetLoader, key, root = null) {
  if (assetLoader) {
    if (typeof assetLoader.getClips === 'function') {
      const clips = assetLoader.getClips(key);
      if (Array.isArray(clips) && clips.length > 0) return clips;
    }
    if (typeof assetLoader.getAnimations === 'function') {
      const clips = assetLoader.getAnimations(key);
      if (Array.isArray(clips) && clips.length > 0) return clips;
    }
  }
  if (root?.userData?.__clips && Array.isArray(root.userData.__clips)) {
    return root.userData.__clips;
  }
  if (root?.userData?.clips && Array.isArray(root.userData.clips)) {
    return root.userData.clips;
  }
  if (Array.isArray(root?.animations) && root.animations.length > 0) {
    return root.animations;
  }
  return [];
}

/**
 * Normalize a cloned prop's scale & seat pivot cleanly at y = 0.
 */
export function ensurePropNormalized(obj, targetHeight, scaleMultiplier = 1.0) {
  if (!obj) return;
  if (!obj.userData.__heightNormalized && targetHeight > 0) {
    const box = new THREE.Box3().setFromObject(obj);
    const sizeY = box.max.y - box.min.y;
    if (sizeY > 1e-4) {
      const ratio = targetHeight / sizeY;
      if (Math.abs(ratio - 1.0) > 0.08) {
        obj.scale.multiplyScalar(ratio);
        obj.updateMatrixWorld(true);
      }
    }
    const seatedBox = new THREE.Box3().setFromObject(obj);
    if (Math.abs(seatedBox.min.y) > 0.02) {
      obj.position.y -= seatedBox.min.y;
    }
    obj.userData.__heightNormalized = true;
  }
  if (scaleMultiplier !== 1.0) {
    obj.scale.multiplyScalar(scaleMultiplier);
  }
}

/**
 * Collect unique materials on an Object3D subtree (cached once at build time for 0-GC runtime).
 */
export function collectUniqueMaterials(root, cloneMaterials = false) {
  const seen = new Set();
  const list = [];
  if (!root) return list;

  const maybeClone = (mat) => {
    if (!mat) return mat;
    // AssetLoader.cloneAsset() ALREADY clones per-instance materials and attaches MaterialEnhancer's
    // onBeforeCompile hook. Re-cloning here would strip onBeforeCompile while copying userData.__stylizedEnhanced!
    if (!cloneMaterials || mat.userData?.__stylizedEnhanced || mat.userData?.__worldHooked) {
      return mat;
    }
    const cloned = mat.clone();
    if (cloned.userData) {
      delete cloned.userData.__stylizedEnhanced;
      delete cloned.userData.__worldHooked;
    }
    return cloned;
  };

  root.traverse((child) => {
    if (!child.isMesh || !child.material) return;
    if (Array.isArray(child.material)) {
      for (let i = 0; i < child.material.length; i++) {
        const mat = maybeClone(child.material[i]);
        if (!mat) continue;
        child.material[i] = mat;
        if (!seen.has(mat)) {
          seen.add(mat);
          list.push(mat);
        }
      }
    } else {
      const mat = maybeClone(child.material);
      if (!mat) return;
      child.material = mat;
      if (!seen.has(mat)) {
        seen.add(mat);
        list.push(mat);
      }
    }
  });
  return list;
}

/**
 * Enhance Meshy/world materials cleanly.
 * Delegates ALL props (including windSway trees!) to W7 MaterialEnhancer when injected so
 * zero extra shader program variants are compiled, with a clean fallback when standalone!
 */
export function enhanceWorldObjectMaterials(root, options = {}) {
  const {
    role = 'prop',
    worldId = WORLD_IDS.LIGHT_SANCTUARY,
    windSway = false,
    propHeight = 4.0,
    windAmplitude = 1.0,
    cloneMaterials = false,
    materialEnhancer = null,
    castShadow = true,
    receiveShadow = true,
  } = options;

  root.traverse((child) => {
    if (child.isMesh) {
      child.castShadow = castShadow;
      child.receiveShadow = receiveShadow;
      if (child.isSkinnedMesh) {
        child.frustumCulled = false;
      }
    }
  });

  const mats = collectUniqueMaterials(root, cloneMaterials);

  // Always delegate to W7 MaterialEnhancer when present — it supports windSway, uHighlight,
  // uHitFlash, Fresnel rim, and Mirror Wave inside ONE consolidated program (`stylized-pbr-v2`)!
  if (materialEnhancer) {
    const enhancerOpts = {
      role,
      worldId,
      windSway,
      windStrength: windSway ? 0.16 * windAmplitude : 0.0,
      windHeight: Math.max(0.4, propHeight),
    };
    if (typeof materialEnhancer.enhanceObject === 'function') {
      materialEnhancer.enhanceObject(root, enhancerOpts);
    } else if (typeof materialEnhancer.enhance === 'function') {
      for (let i = 0; i < mats.length; i++) {
        materialEnhancer.enhance(mats[i], enhancerOpts);
      }
    } else if (typeof materialEnhancer.enhanceMaterial === 'function') {
      for (let i = 0; i < mats.length; i++) {
        materialEnhancer.enhanceMaterial(mats[i], enhancerOpts);
      }
    }
  }

  const preset = MATERIAL_ROLE_PRESETS[role] || MATERIAL_ROLE_PRESETS.prop;
  const isMirror = worldId === WORLD_IDS.SHADOW_MIRROR;

  for (let i = 0; i < mats.length; i++) {
    const mat = mats[i];
    if (!mat || (!mat.isMeshStandardMaterial && !mat.isMeshPhysicalMaterial)) continue;

    // If W7 MaterialEnhancer already hooked this material, bind uniform reference and stop
    if (mat.userData.__stylizedEnhanced || mat.userData.__worldHooked) {
      if (mat.userData.stylizedUniforms && !mat.userData.worldUniforms) {
        mat.userData.worldUniforms = mat.userData.stylizedUniforms;
      }
      continue;
    }

    // Standalone fallback hook (only compiled if W7 MaterialEnhancer was NOT injected)
    const localUniforms = {
      uRimColor: { value: new THREE.Color(isMirror ? preset.rimColorMirror : preset.rimColorLight) },
      uRimPower: { value: isMirror ? preset.rimPowerMirror : preset.rimPowerLight },
      uRimStrength: { value: isMirror ? preset.rimStrengthMirror : preset.rimStrengthLight },
      uHighlight: { value: 0.0 },
      uHighlightColor: { value: COLOR_SELECTION_GOLD.clone() },
      uHitFlash: { value: 0.0 },
      uPropHeight: { value: Math.max(0.4, propHeight) },
      uWindAmp: { value: windSway ? windAmplitude : 0.0 },
    };

    mat.customProgramCacheKey = () => 'world-pbr-fallback-v1';
    mat.userData.__worldHooked = true;
    mat.userData.worldUniforms = localUniforms;

    mat.onBeforeCompile = (shader) => {
      Object.assign(shader.uniforms, MIRROR_WAVE_UNIFORMS, ENVIRONMENT_SHADER_UNIFORMS, localUniforms);

      shader.vertexShader = shader.vertexShader
        .replace(
          '#include <common>',
          /* glsl */ `
          #include <common>
          uniform float uWindStrength;
          uniform float uWindSpeed;
          uniform vec2 uWindDir;
          uniform float uPropHeight;
          uniform float uWindAmp;
          uniform float uTime;
          varying vec3 vWorldPropPos;
          `
        )
        .replace(
          '#include <begin_vertex>',
          /* glsl */ `
          #include <begin_vertex>
          if (uWindAmp > 0.001) {
            vec4 wBase = modelMatrix * vec4(0.0, 0.0, 0.0, 1.0);
            #ifdef USE_INSTANCING
              wBase = modelMatrix * instanceMatrix * vec4(0.0, 0.0, 0.0, 1.0);
            #endif
            float hNorm = clamp(transformed.y / max(0.35, uPropHeight), 0.0, 1.0);
            float bendW = hNorm * hNorm;
            float wPhase = dot(wBase.xz, uWindDir) * 0.45;
            float gust = sin(uTime * uWindSpeed + wPhase) + 0.42 * sin(uTime * uWindSpeed * 2.17 + wPhase * 1.65);
            float amp = uWindStrength * uWindAmp * bendW;
            transformed.x += uWindDir.x * gust * amp;
            transformed.z += uWindDir.y * gust * amp;
          }
          `
        )
        .replace(
          '#include <project_vertex>',
          /* glsl */ `
          #include <project_vertex>
          {
            vec4 wp = vec4(transformed, 1.0);
            #ifdef USE_INSTANCING
              wp = instanceMatrix * wp;
            #endif
            wp = modelMatrix * wp;
            vWorldPropPos = wp.xyz;
          }
          `
        );

      shader.fragmentShader = shader.fragmentShader
        .replace(
          '#include <common>',
          /* glsl */ `
          #include <common>
          uniform float uTime;
          uniform vec3 uRimColor;
          uniform float uRimPower;
          uniform float uRimStrength;
          uniform float uHighlight;
          uniform vec3 uHighlightColor;
          uniform float uHitFlash;
          uniform float uReduceFlash;
          varying vec3 vWorldPropPos;
          `
        )
        .replace(
          '#include <emissivemap_fragment>',
          /* glsl */ `
          #include <emissivemap_fragment>
          {
            vec3 vN = normalize(normal);
            vec3 vV = normalize(vViewPosition);
            float ndv = clamp(dot(vN, vV), 0.0, 1.0);
            totalEmissiveRadiance += uRimColor * pow(1.0 - ndv, max(0.5, uRimPower)) * uRimStrength;
            if (uHighlight > 0.005) {
              float hiPulse = 0.85 + 0.15 * sin(uTime * 5.2);
              totalEmissiveRadiance += uHighlightColor * (pow(1.0 - ndv, 2.05) * 1.45 + smoothstep(0.32, 0.78, 1.0 - ndv) * 0.65) * uHighlight * hiPulse;
            }
          }
          `
        )
        .replace(
          '#include <opaque_fragment>',
          /* glsl */ `
          if (uHitFlash > 0.005) {
            vec3 flashCol = mix(vec3(1.0, 1.0, 1.0), vec3(1.0, 0.78, 0.55), uReduceFlash);
            outgoingLight = mix(outgoingLight, flashCol * 1.35, clamp(uHitFlash * mix(1.0, 0.65, uReduceFlash), 0.0, 1.0));
          }
          #include <opaque_fragment>
          `
        );
    };
    mat.needsUpdate = true;
  }

  return mats;
}

/**
 * Drive crisp golden selection rim (`uHighlight`) on a cached material list (zero GC).
 */
export function setMaterialsHighlight(materials, value01) {
  const v = clamp01(value01);
  for (let i = 0; i < materials.length; i++) {
    const mat = materials[i];
    if (!mat) continue;
    const u = mat.userData.worldUniforms || mat.userData.stylizedUniforms;
    let handled = false;
    if (u) {
      if (u.uHighlight) {
        u.uHighlight.value = v;
        handled = true;
      }
      if (u.uSelectPulse) {
        u.uSelectPulse.value = v;
        handled = true;
      }
      if (u.uHighlightActive) {
        u.uHighlightActive.value = v;
        handled = true;
      }
    }
    if (!handled && mat.emissive) {
      if (!mat.userData.__baseEmissive) {
        mat.userData.__baseEmissive = mat.emissive.clone();
        mat.userData.__baseEmissiveIntensity = mat.emissiveIntensity ?? 1.0;
      }
      mat.emissive.copy(mat.userData.__baseEmissive).lerp(COLOR_SELECTION_GOLD, v * 0.55);
      mat.emissiveIntensity = mat.userData.__baseEmissiveIntensity + v * 0.55;
    }
  }
}

/**
 * Drive solid-white combat hit-flash (`uHitFlash`) on a cached material list (zero GC).
 */
export function setMaterialsHitFlash(materials, value01, reduceFlash = false) {
  const v = clamp01(value01);
  for (let i = 0; i < materials.length; i++) {
    const mat = materials[i];
    if (!mat) continue;
    const u = mat.userData.worldUniforms || mat.userData.stylizedUniforms;
    if (u && u.uHitFlash) {
      u.uHitFlash.value = v;
    } else if (mat.emissive) {
      if (!mat.userData.__baseEmissive) {
        mat.userData.__baseEmissive = mat.emissive.clone();
        mat.userData.__baseEmissiveIntensity = mat.emissiveIntensity ?? 1.0;
      }
      const targetColor = reduceFlash ? COLOR_REDUCED_FLASH : COLOR_WHITE;
      mat.emissive.copy(mat.userData.__baseEmissive).lerp(targetColor, v);
      mat.emissiveIntensity = mat.userData.__baseEmissiveIntensity + v * (reduceFlash ? 0.9 : 2.2);
    }
  }
}

/**
 * Analytical logarithmic-spiral liquid-mirror PortalVortexShader (standalone fallback when W7 PortalShader absent).
 */
export function createPortalVortexMaterial(worldBlend = 0.0) {
  return new THREE.ShaderMaterial({
    uniforms: {
      uTime: MIRROR_WAVE_UNIFORMS.uTime,
      uWorldBlend: { value: worldBlend },
      uSwirlSpeed: { value: 1.45 },
      uHeroProximity: { value: 0.0 },
      uLocked: { value: 0.0 },
    },
    vertexShader: /* glsl */ `
      varying vec2 vUv;
      void main() {
        vUv = uv;
        gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0);
      }
    `,
    fragmentShader: /* glsl */ `
      precision highp float;
      uniform float uTime;
      uniform float uWorldBlend;
      uniform float uSwirlSpeed;
      uniform float uHeroProximity;
      uniform float uLocked;
      varying vec2 vUv;

      void main() {
        vec2 p = (vUv - vec2(0.5, 0.47)) * vec2(2.0, 2.12);
        float archDist = length(vec2(p.x, max(p.y, 0.0)));
        float bottomMask = smoothstep(-0.98, -0.76, p.y);
        float edgeMask = (1.0 - smoothstep(0.72, 0.96, archDist)) * bottomMask;
        if (edgeMask < 0.005) discard;

        float r = length(p) + 0.001;
        float theta = atan(p.y, p.x);

        float spiral1 = sin(theta * 3.0 + log(r) * 5.2 - uTime * uSwirlSpeed);
        float spiral2 = cos(theta * 5.0 - log(r) * 3.4 - uTime * (uSwirlSpeed * 0.72));
        float ripple  = sin(r * 16.0 - uTime * 3.8) * 0.35;
        float pattern = 0.5 + 0.32 * spiral1 + 0.18 * spiral2 + ripple * 0.18;

        vec3 cCore = mix(vec3(0.80, 0.98, 1.00), vec3(1.00, 0.82, 0.96), uWorldBlend);
        vec3 cMid  = mix(vec3(0.18, 0.78, 0.95), vec3(0.78, 0.14, 0.62), uWorldBlend);
        vec3 cEdge = mix(vec3(0.56, 0.44, 0.98), vec3(0.14, 0.90, 1.00), uWorldBlend);
        cMid = mix(cMid, vec3(0.95, 0.14, 0.28), uLocked * 0.7);

        vec3 col = mix(cMid, cCore, smoothstep(0.54, 0.94, pattern) * (1.0 - r * 0.52));
        float rimBand = smoothstep(0.58, 0.88, archDist);
        col = mix(col, cEdge * 1.4, rimBand);
        col += cCore * exp(-r * 3.1) * (0.45 + 0.25 * sin(uTime * 3.2)) * (1.0 + uHeroProximity * 0.9);

        gl_FragColor = vec4(col, clamp(edgeMask * (0.76 + 0.22 * rimBand + 0.12 * uHeroProximity), 0.0, 0.96));
        #include <tonemapping_fragment>
        #include <colorspace_fragment>
      }
    `,
    transparent: true,
    depthWrite: false,
    side: THREE.DoubleSide,
  });
}

/**
 * Create a glowing soft circular halo CanvasTexture (SRGBColorSpace).
 */
export function createSoftGlowTexture(innerHex = '#FFF6C8', outerHex = '#FF9B38') {
  const size = 128;
  const canvas = document.createElement('canvas');
  canvas.width = size;
  canvas.height = size;
  const ctx = canvas.getContext('2d');
  const grad = ctx.createRadialGradient(size / 2, size / 2, 2, size / 2, size / 2, size / 2);
  grad.addColorStop(0.0, innerHex);
  grad.addColorStop(0.38, outerHex);
  grad.addColorStop(1.0, 'rgba(0,0,0,0)');
  ctx.fillStyle = grad;
  ctx.fillRect(0, 0, size, size);
  const tex = new THREE.CanvasTexture(canvas);
  tex.colorSpace = THREE.SRGBColorSpace;
  tex.needsUpdate = true;
  return tex;
}

/**
 * Create a single-draw-call InstancedMesh managing ALL brazier flames in a world
 * (2 instances per brazier: outer flame + inner bright core, sharing 1 basic material!).
 * Also creates optional shadow-free PointLights only on flagged braziers.
 */
export function createInstancedBrazierFlames(specs, parent) {
  const flameGeo = new THREE.ConeGeometry(0.24, 0.62, 7);
  flameGeo.translate(0, 0.28, 0);
  const flameMat = new THREE.MeshBasicMaterial({
    color: '#FFFFFF',
    fog: true,
    transparent: true,
    vertexColors: false,
    depthWrite: false,
    side: THREE.DoubleSide,
    opacity: 0.92,
  });
  const totalInstances = Math.max(1, specs.length * 2);
  const inst = new THREE.InstancedMesh(flameGeo, flameMat, totalInstances);
  inst.name = 'instanced_brazier_flames';
  inst.castShadow = false;
  inst.receiveShadow = false;
  inst.frustumCulled = false;

  const rigs = [];
  const cOuter = new THREE.Color();
  const cCore = new THREE.Color();

  for (let i = 0; i < specs.length; i++) {
    const sp = specs[i];
    cOuter.set(sp.outerHex || PALETTES.light.brazierFlame);
    cCore.set(sp.coreHex || PALETTES.light.brazierCore);
    inst.setColorAt(i * 2, cOuter);
    inst.setColorAt(i * 2 + 1, cCore);

    let light = null;
    if (sp.hasLight) {
      light = new THREE.PointLight(cOuter.clone(), sp.lightIntensity ?? 2.4, sp.lightDistance ?? 9.0, 1.65);
      light.castShadow = false;
      light.position.set(sp.x, (sp.y ?? 1.25) + 0.55, sp.z);
      if (parent) parent.add(light);
    }

    rigs.push({
      x: sp.x,
      y: sp.y ?? 1.25,
      z: sp.z,
      phase: sp.phase ?? i * 1.85,
      baseIntensity: sp.lightIntensity ?? 2.4,
      outerIdx: i * 2,
      coreIdx: i * 2 + 1,
      light,
    });
  }
  if (inst.instanceColor) inst.instanceColor.needsUpdate = true;
  if (parent) parent.add(inst);

  return { mesh: inst, rigs };
}

/**
 * Zero-GC deterministic multi-harmonic flicker update for instanced brazier flames.
 */
export function updateInstancedBrazierFlames(bundle, timeSec, boost = 1.0, active = true) {
  if (!bundle || !bundle.rigs.length) return;
  const { mesh, rigs } = bundle;

  for (let i = 0; i < rigs.length; i++) {
    const r = rigs[i];
    const f1 = Math.sin(timeSec * 6.3 + r.phase);
    const f2 = Math.sin(timeSec * 13.7 + r.phase * 2.3) * 0.52;
    const f3 = Math.sin(timeSec * 23.1 + r.phase * 0.7) * 0.24;
    const wave = (f1 + f2 + f3) / 1.76;

    if (active) {
      const swayZ = Math.sin(timeSec * 7.8 + r.phase) * 0.14;
      _scratchEuler.set(0, 0, swayZ);
      _scratchQuat.setFromEuler(_scratchEuler);

      // Outer teardrop flame
      _scratchPos.set(r.x, r.y, r.z);
      _scratchScale.set(1.0 - wave * 0.1, (1.0 + wave * 0.24) * boost, 1.0 - wave * 0.1);
      _scratchMatrix.compose(_scratchPos, _scratchQuat, _scratchScale);
      mesh.setMatrixAt(r.outerIdx, _scratchMatrix);

      // Inner bright core
      _scratchPos.set(r.x, r.y + 0.04, r.z);
      _scratchScale.set(0.55 * (1.0 - wave * 0.08), 0.62 * (1.0 + wave * 0.2) * boost, 0.55 * (1.0 - wave * 0.08));
      _scratchMatrix.compose(_scratchPos, _scratchQuat, _scratchScale);
      mesh.setMatrixAt(r.coreIdx, _scratchMatrix);
    }

    if (r.light) {
      r.light.intensity = active ? r.baseIntensity * boost * (1.0 + wave * 0.16) : 0.0;
      r.light.position.x = r.x + Math.sin(timeSec * 9.1 + r.phase) * 0.05;
      r.light.position.y = r.y + 0.55 + wave * 0.055;
    }
  }
  if (active) {
    mesh.instanceMatrix.needsUpdate = true;
  }
}

/**
 * Legacy single-rig API kept exported for compatibility (uses zero-Sprite basic meshes).
 */
export function createBrazierFlameRig({
  x,
  y = 1.28,
  z,
  outerHex = PALETTES.light.brazierFlame,
  coreHex = PALETTES.light.brazierCore,
  lightIntensity = 2.6,
  lightDistance = 9.0,
  hasLight = true,
  phase = 0,
}) {
  const group = new THREE.Group();
  group.position.set(x, y, z);
  const outerGeo = new THREE.ConeGeometry(0.24, 0.62, 7);
  outerGeo.translate(0, 0.28, 0);
  const outerFlame = new THREE.Mesh(
    outerGeo,
    new THREE.MeshBasicMaterial({ color: outerHex, transparent: true, opacity: 0.9 })
  );
  group.add(outerFlame);

  const coreGeo = new THREE.ConeGeometry(0.13, 0.38, 6);
  coreGeo.translate(0, 0.2, 0);
  const coreFlame = new THREE.Mesh(
    coreGeo,
    new THREE.MeshBasicMaterial({ color: coreHex, transparent: true, opacity: 0.96 })
  );
  group.add(coreFlame);

  let light = null;
  if (hasLight) {
    light = new THREE.PointLight(new THREE.Color(outerHex), lightIntensity, lightDistance, 1.65);
    light.castShadow = false;
    light.position.set(0, 0.55, 0);
    group.add(light);
  }
  return { group, outerFlame, coreFlame, halo: null, light, baseIntensity: lightIntensity, phase, basePos: new THREE.Vector3(0, 0.55, 0) };
}

export function updateBrazierFlameRig(rig, timeSec, boost = 1.0, active = true) {
  const f1 = Math.sin(timeSec * 6.3 + rig.phase);
  const f2 = Math.sin(timeSec * 13.7 + rig.phase * 2.3) * 0.52;
  const f3 = Math.sin(timeSec * 23.1 + rig.phase * 0.7) * 0.24;
  const wave = (f1 + f2 + f3) / 1.76;
  rig.outerFlame.scale.set(1.0 - wave * 0.1, (1.0 + wave * 0.24) * boost, 1.0 - wave * 0.1);
  rig.outerFlame.rotation.z = Math.sin(timeSec * 7.8 + rig.phase) * 0.14;
  rig.coreFlame.scale.set(1.0 - wave * 0.08, (1.0 + wave * 0.2) * boost, 1.0 - wave * 0.08);
  if (rig.light) {
    rig.light.intensity = active ? rig.baseIntensity * boost * (1.0 + wave * 0.16) : 0.0;
    rig.light.position.x = rig.basePos.x + Math.sin(timeSec * 9.1 + rig.phase) * 0.05;
    rig.light.position.y = rig.basePos.y + wave * 0.055;
  }
}

/**
 * Cleanly dispose an Object3D subtree (geometries, materials, textures, skeletons).
 */
export function disposeObjectTree(root) {
  if (!root) return;
  const disposedGeos = new Set();
  const disposedMats = new Set();
  const disposedTexs = new Set();

  root.traverse((node) => {
    if (node.geometry && !disposedGeos.has(node.geometry)) {
      disposedGeos.add(node.geometry);
      node.geometry.dispose();
    }
    if (node.skeleton && typeof node.skeleton.dispose === 'function') {
      node.skeleton.dispose();
    }
    if (node.material) {
      const mats = Array.isArray(node.material) ? node.material : [node.material];
      for (let i = 0; i < mats.length; i++) {
        const mat = mats[i];
        if (!mat || disposedMats.has(mat)) continue;
        disposedMats.add(mat);
        for (const key in mat) {
          const val = mat[key];
          if (val && val.isTexture && !disposedTexs.has(val)) {
            disposedTexs.add(val);
            val.dispose();
          }
        }
        mat.dispose();
      }
    }
  });
}

// ============================================================================
// Sanctuary Procedural Textures & Lean Geometry Builders
// ============================================================================

function createSanctuaryGroundTexture() {
  const size = 1024;
  const canvas = document.createElement('canvas');
  canvas.width = size;
  canvas.height = size;
  const ctx = canvas.getContext('2d');
  const cx = size * 0.5;
  const cy = size * 0.5;
  const worldToPx = size / 60.0;
  const rand = seededRandom(4207);

  // 1. Sunlit storybook meadow base (#52B788)
  const meadowGrad = ctx.createRadialGradient(cx, cy, 40, cx, cy, size * 0.52);
  meadowGrad.addColorStop(0.0, '#72C98A');
  meadowGrad.addColorStop(0.42, PALETTES.light.groundMeadow);
  meadowGrad.addColorStop(0.85, '#3E9A74');
  meadowGrad.addColorStop(1.0, '#2F7D63');
  ctx.fillStyle = meadowGrad;
  ctx.fillRect(0, 0, size, size);

  for (let i = 0; i < 360; i++) {
    const px = rand() * size;
    const py = rand() * size;
    const rad = 10 + rand() * 28;
    ctx.fillStyle = rand() > 0.45 ? 'rgba(130, 218, 138, 0.14)' : 'rgba(46, 138, 102, 0.14)';
    ctx.beginPath();
    ctx.arc(px, py, rad, 0, Math.PI * 2);
    ctx.fill();
  }

  // 2. Stylized honey-oak stone walkways
  const drawPath = (x0, z0, x1, z1, widthMeters) => {
    const px0 = cx + x0 * worldToPx;
    const py0 = cy + z0 * worldToPx;
    const px1 = cx + x1 * worldToPx;
    const py1 = cy + z1 * worldToPx;
    ctx.lineCap = 'round';
    ctx.strokeStyle = '#B87A52';
    ctx.lineWidth = (widthMeters + 0.55) * worldToPx;
    ctx.beginPath();
    ctx.moveTo(px0, py0);
    ctx.lineTo(px1, py1);
    ctx.stroke();

    ctx.strokeStyle = PALETTES.light.groundWheat;
    ctx.lineWidth = widthMeters * worldToPx;
    ctx.beginPath();
    ctx.moveTo(px0, py0);
    ctx.lineTo(px1, py1);
    ctx.stroke();
  };

  drawPath(0, 9.5, 0, -10.5, 2.5);
  drawPath(0, 1.5, -5.2, 1.5, 2.0);
  drawPath(0, 1.6, 5.5, 1.8, 2.0);

  // 3. Central warm honey-oak & wheat circular plaza
  const plazaX = cx;
  const plazaY = cy - 1.2 * worldToPx;
  const plazaR = 7.4 * worldToPx;
  const plazaGrad = ctx.createRadialGradient(plazaX, plazaY, 8, plazaX, plazaY, plazaR);
  plazaGrad.addColorStop(0.0, '#F5D494');
  plazaGrad.addColorStop(0.55, PALETTES.light.groundWheat);
  plazaGrad.addColorStop(0.9, PALETTES.light.groundWood);
  plazaGrad.addColorStop(1.0, '#C88954');

  ctx.fillStyle = plazaGrad;
  ctx.beginPath();
  ctx.arc(plazaX, plazaY, plazaR, 0, Math.PI * 2);
  ctx.fill();

  ctx.strokeStyle = 'rgba(158, 94, 71, 0.35)';
  ctx.lineWidth = 3;
  const ringRadii = [2.4, 4.4, 6.2, 7.25];
  for (let r = 0; r < ringRadii.length; r++) {
    ctx.beginPath();
    ctx.arc(plazaX, plazaY, ringRadii[r] * worldToPx, 0, Math.PI * 2);
    ctx.stroke();
  }

  ctx.strokeStyle = 'rgba(158, 94, 71, 0.24)';
  ctx.lineWidth = 2;
  for (let a = 0; a < 24; a++) {
    const ang = (a / 24) * Math.PI * 2;
    ctx.beginPath();
    ctx.moveTo(plazaX + Math.cos(ang) * 2.4 * worldToPx, plazaY + Math.sin(ang) * 2.4 * worldToPx);
    ctx.lineTo(plazaX + Math.cos(ang) * 7.25 * worldToPx, plazaY + Math.sin(ang) * 7.25 * worldToPx);
    ctx.stroke();
  }

  const drawSteppingStones = (startZ, endZ, count) => {
    for (let i = 0; i < count; i++) {
      const t = i / Math.max(1, count - 1);
      const z = startZ + (endZ - startZ) * t;
      const x = Math.sin(i * 1.9) * 0.35;
      ctx.fillStyle = i % 2 === 0 ? '#F4D89B' : '#E7B977';
      ctx.strokeStyle = 'rgba(158, 94, 71, 0.42)';
      ctx.lineWidth = 2;
      ctx.beginPath();
      ctx.ellipse(cx + x * worldToPx, cy + z * worldToPx, 14 + rand() * 5, 10 + rand() * 4, (rand() - 0.5) * 0.4, 0, Math.PI * 2);
      ctx.fill();
      ctx.stroke();
    }
  };
  drawSteppingStones(-6.8, -10.2, 5);
  drawSteppingStones(4.6, 8.6, 6);

  const flowerColors = ['#FFF6D6', '#FFD84D', '#FFB7D5', '#9BD4F0', '#FFFFFF'];
  for (let i = 0; i < 160; i++) {
    const angle = rand() * Math.PI * 2;
    const distM = 7.8 + rand() * 11.5;
    const wx = Math.cos(angle) * distM;
    const wz = Math.sin(angle) * distM;
    if (Math.abs(wx) < 1.9 && wz < 8.5 && wz > -10.5) continue;
    ctx.fillStyle = flowerColors[Math.floor(rand() * flowerColors.length)];
    ctx.beginPath();
    ctx.arc(cx + wx * worldToPx, cy + wz * worldToPx, 2.2 + rand() * 2.2, 0, Math.PI * 2);
    ctx.fill();
  }

  const tex = new THREE.CanvasTexture(canvas);
  tex.colorSpace = THREE.SRGBColorSpace;
  tex.anisotropy = 4;
  tex.needsUpdate = true;
  return tex;
}

/**
 * Procedural turquoise fountain ripple CanvasTexture (SRGBColorSpace — 0 extra WebGLPrograms!).
 */
function createFountainWaterTexture() {
  const size = 256;
  const canvas = document.createElement('canvas');
  canvas.width = size;
  canvas.height = size;
  const ctx = canvas.getContext('2d');
  const c = size * 0.5;

  const grad = ctx.createRadialGradient(c, c, 6, c, c, c);
  grad.addColorStop(0.0, '#E8FFFF');
  grad.addColorStop(0.18, '#7EF6EB');
  grad.addColorStop(0.62, PALETTES.light.fountainCyan);
  grad.addColorStop(0.9, '#19B2C4');
  grad.addColorStop(1.0, 'rgba(204,255,252,0.95)');
  ctx.fillStyle = grad;
  ctx.beginPath();
  ctx.arc(c, c, c - 2, 0, Math.PI * 2);
  ctx.fill();

  // Concentric foam & ripple arcs
  ctx.strokeStyle = 'rgba(232, 255, 254, 0.58)';
  ctx.lineWidth = 4;
  for (const r of [34, 62, 90, 114]) {
    ctx.beginPath();
    ctx.arc(c, c, r, 0.3, Math.PI * 1.45);
    ctx.stroke();
    ctx.beginPath();
    ctx.arc(c, c, r, Math.PI * 1.65, Math.PI * 2.1);
    ctx.stroke();
  }

  // Sunlit sparkle glints
  ctx.fillStyle = '#FFFBE0';
  const glints = [[78, 86], [174, 92], [108, 176], [166, 158], [134, 62]];
  for (let i = 0; i < glints.length; i++) {
    ctx.beginPath();
    ctx.arc(glints[i][0], glints[i][1], 5, 0, Math.PI * 2);
    ctx.fill();
  }

  const tex = new THREE.CanvasTexture(canvas);
  tex.colorSpace = THREE.SRGBColorSpace;
  tex.needsUpdate = true;
  return tex;
}

function createSanctuaryGroundMesh(materialEnhancer = null) {
  const outerR = WORLD_LAYOUT.outerScenicRadius || 30.0;
  const playableR = WORLD_LAYOUT.playableDiscRadius || 14.0;
  // Lean 12x36 radial disc (864 tris vs 3,072!) keeping hills smooth and playable disc flat
  const radialSegs = 12;
  const angularSegs = 36;
  const positions = [];
  const uvs = [];
  const indices = [];

  for (let rIdx = 0; rIdx <= radialSegs; rIdx++) {
    const r = (rIdx / radialSegs) * outerR;
    for (let aIdx = 0; aIdx <= angularSegs; aIdx++) {
      const ang = (aIdx / angularSegs) * Math.PI * 2;
      const x = Math.cos(ang) * r;
      const z = Math.sin(ang) * r;
      let y = 0.0;
      if (r > playableR + 0.5) {
        const rimT = clamp01((r - (playableR + 0.5)) / (outerR - (playableR + 0.5)));
        const southCorridor = z > 4.5 && Math.abs(x) < 8.0 ? 0.25 : 1.0;
        const hillWave = 0.55 + 0.45 * Math.sin(ang * 5.0 + 0.6) * Math.cos(ang * 3.0);
        y = rimT * rimT * (1.8 + hillWave * 1.4) * southCorridor;
      }
      positions.push(x, y, z);
      // CanvasTexture has flipY=true: v=1 samples canvas y=0 (North -Z), v=0 samples canvas y=size (South +Z)
      uvs.push(x / (outerR * 2) + 0.5, 0.5 - z / (outerR * 2));
    }
  }

  const ringStride = angularSegs + 1;
  for (let rIdx = 0; rIdx < radialSegs; rIdx++) {
    for (let aIdx = 0; aIdx < angularSegs; aIdx++) {
      const i0 = rIdx * ringStride + aIdx;
      const i1 = i0 + 1;
      const i2 = i0 + ringStride;
      const i3 = i2 + 1;
      if (rIdx === 0) {
        // Non-degenerate CCW center fan (+Y upward normal!)
        indices.push(i0, i3, i2);
      } else {
        // Strictly CCW upward-facing quad (+Y normal on FrontSide!)
        indices.push(i0, i1, i2);
        indices.push(i1, i3, i2);
      }
    }
  }

  const discGeo = new THREE.BufferGeometry();
  discGeo.setAttribute('position', new THREE.Float32BufferAttribute(positions, 3));
  discGeo.setAttribute('uv', new THREE.Float32BufferAttribute(uvs, 2));
  discGeo.setIndex(indices);
  discGeo.computeVertexNormals();
  // Guarantee crisp +Y normal on all center-ring apex vertices (including seam vertex)
  const normAttr = discGeo.attributes.normal;
  for (let aIdx = 0; aIdx <= angularSegs; aIdx++) {
    normAttr.setXYZ(aIdx, 0, 1, 0);
  }
  normAttr.needsUpdate = true;

  const groundTex = createSanctuaryGroundTexture();
  const mat = new THREE.MeshStandardMaterial({
    map: groundTex,
    roughness: 0.88,
    metalness: 0.02,
  });

  // Reuse W7 MaterialEnhancer `stylized-ground-v2` (swaying dappled canopy gobo + live Mirror Wave!)
  if (materialEnhancer && typeof materialEnhancer.enhanceGroundMaterial === 'function') {
    materialEnhancer.enhanceGroundMaterial(mat, {
      enableGobo: true,
      mirrorFloorTint: PALETTES.mirror.groundCrimsonWood,
    });
  }

  const mesh = new THREE.Mesh(discGeo, mat);
  mesh.name = 'sanctuary_ground';
  mesh.receiveShadow = true;
  mesh.castShadow = false;
  return mesh;
}

/**
 * 240-blade hero-parting stylized meadow grass sharing `_decorMat` (0 extra WebGLPrograms,
 * 1 InstancedMesh draw call, 0 shadow pass, live hero-proximity bend-away!).
 */
function createHeroPartingGrass(count = 240, layout = WORLD_LAYOUT, sharedMat = null) {
  const rand = seededRandom(99173);
  const positions = [];
  const colors = [];
  const indices = [];
  const baseCol = new THREE.Color('#35986E');
  const tipCol = new THREE.Color('#A7E87A');

  const bladeAngles = [0, (Math.PI * 2) / 3, (Math.PI * 4) / 3];
  for (let b = 0; b < 3; b++) {
    const a = bladeAngles[b] + b * 0.27;
    const cosA = Math.cos(a);
    const sinA = Math.sin(a);
    const offX = cosA * 0.06;
    const offZ = sinA * 0.06;
    const w0 = 0.075;
    const w1 = 0.048;
    const h1 = 0.24;
    const h2 = 0.48 + (b % 2) * 0.09;
    const lean = 0.12;
    const baseIdx = positions.length / 3;
    const tx = -sinA;
    const tz = cosA;

    positions.push(offX - tx * w0, 0.0, offZ - tz * w0);
    colors.push(baseCol.r, baseCol.g, baseCol.b);
    positions.push(offX + tx * w0, 0.0, offZ + tz * w0);
    colors.push(baseCol.r, baseCol.g, baseCol.b);

    const midR = baseCol.r * 0.45 + tipCol.r * 0.55;
    const midG = baseCol.g * 0.45 + tipCol.g * 0.55;
    const midB = baseCol.b * 0.45 + tipCol.b * 0.55;
    positions.push(offX + cosA * lean * 0.4 - tx * w1, h1, offZ + sinA * lean * 0.4 - tz * w1);
    colors.push(midR, midG, midB);
    positions.push(offX + cosA * lean * 0.4 + tx * w1, h1, offZ + sinA * lean * 0.4 + tz * w1);
    colors.push(midR, midG, midB);

    positions.push(offX + cosA * lean, h2, offZ + sinA * lean);
    colors.push(tipCol.r, tipCol.g, tipCol.b);

    // Front and back faces baked so single-sided shared decorMat renders from every camera angle!
    indices.push(baseIdx, baseIdx + 1, baseIdx + 2);
    indices.push(baseIdx + 1, baseIdx + 3, baseIdx + 2);
    indices.push(baseIdx + 2, baseIdx + 3, baseIdx + 4);
    indices.push(baseIdx, baseIdx + 2, baseIdx + 1);
    indices.push(baseIdx + 1, baseIdx + 2, baseIdx + 3);
    indices.push(baseIdx + 2, baseIdx + 4, baseIdx + 3);
  }

  const geo = new THREE.BufferGeometry();
  geo.setAttribute('position', new THREE.Float32BufferAttribute(positions, 3));
  geo.setAttribute('color', new THREE.Float32BufferAttribute(colors, 3));
  geo.setIndex(indices);
  geo.computeVertexNormals();

  const mat = sharedMat || createSharedDecorMaterial(0.72, 0.04);
  const inst = new THREE.InstancedMesh(geo, mat, count);
  inst.name = 'sanctuary_grass_instanced';
  inst.castShadow = false;
  inst.receiveShadow = true;

  const tufts = [];
  let placed = 0;
  let attempts = 0;
  while (placed < count && attempts < count * 12) {
    attempts += 1;
    const ang = rand() * Math.PI * 2;
    const rad = 4.8 + Math.sqrt(rand()) * 10.2;
    const x = Math.cos(ang) * rad;
    const z = Math.sin(ang) * rad;

    if (Math.hypot(x, z + 1.2) < 7.2) continue;
    if (Math.abs(x) < 2.0 && z > -10.8 && z < 8.6) continue;
    if (Math.hypot(x - layout.light.sageNpc.x, z - layout.light.sageNpc.z) < 2.2) continue;
    if (Math.hypot(x - layout.light.tavernStall.x, z - layout.light.tavernStall.z) < 2.6) continue;

    const rotY = rand() * Math.PI * 2;
    const sxz = 0.78 + rand() * 0.55;
    const sy = 0.72 + rand() * 0.62;
    tufts.push({ x, z, rotY, sxz, sy, phase: x * 0.35 + z * 0.28, bent: false });

    _scratchPos.set(x, 0, z);
    _scratchQuat.setFromAxisAngle(_scratchUp, rotY);
    _scratchScale.set(sxz, sy, sxz);
    _scratchMatrix.compose(_scratchPos, _scratchQuat, _scratchScale);
    inst.setMatrixAt(placed, _scratchMatrix);
    placed += 1;
  }

  inst.count = placed;
  inst.instanceMatrix.needsUpdate = true;
  return { mesh: inst, tufts };
}

// ============================================================================
// Merged Single-Geometry Decor Builders (1 draw call each, 0 shadow bloat!)
// ============================================================================

function createMergedMushroomClusterGeo() {
  const parts = [];
  const specs = [
    [0, 0, 0.36, 0.42, '#E84A6F'],
    [0.32, 0.18, 0.24, 0.28, '#FF9F43'],
    [-0.28, 0.22, 0.2, 0.24, '#7A6FF0'],
  ];
  for (let i = 0; i < specs.length; i++) {
    const [mx, mz, capR, h, capColor] = specs[i];
    parts.push({ geo: new THREE.CylinderGeometry(capR * 0.28, capR * 0.38, h, 6), color: '#F5E8D0', pos: [mx, h * 0.5, mz] });
    parts.push({ geo: new THREE.SphereGeometry(capR, 8, 6, 0, Math.PI * 2, 0, Math.PI * 0.58), color: capColor, pos: [mx, h * 0.88, mz] });
    parts.push({ geo: new THREE.SphereGeometry(capR * 0.18, 5, 4), color: '#FFF7D6', pos: [mx + capR * 0.24, h + capR * 0.2, mz + capR * 0.24] });
  }
  return mergeColoredGeometries(parts);
}

function createMergedLanternPostGeo() {
  return mergeColoredGeometries([
    { geo: new THREE.CylinderGeometry(0.08, 0.13, 2.8, 6), color: '#7D4D34', pos: [0, 1.4, 0] },
    { geo: new THREE.BoxGeometry(0.68, 0.08, 0.08), color: '#7D4D34', pos: [0.32, 2.68, 0] },
    { geo: new THREE.CylinderGeometry(0.16, 0.13, 0.32, 6), color: '#FFF0A8', pos: [0.58, 2.4, 0] },
    { geo: new THREE.ConeGeometry(0.22, 0.16, 6), color: '#D9A74A', pos: [0.58, 2.62, 0] },
  ]);
}

function createMergedCreepingVineGeo() {
  const curve = new THREE.CatmullRomCurve3([
    new THREE.Vector3(0, 0.02, 0),
    new THREE.Vector3(0.32, 0.25, 0.45),
    new THREE.Vector3(-0.18, 0.55, 0.82),
    new THREE.Vector3(0.24, 0.88, 1.15),
  ]);
  return mergeColoredGeometries([
    { geo: new THREE.TubeGeometry(curve, 10, 0.075, 5, false), color: '#4A1228' },
  ]);
}

function createMergedWildflowerBloomGeo() {
  const parts = [];
  const colors = ['#FFD84D', '#FFF0B2', '#FFB7D5', '#FFD84D'];
  for (let i = 0; i < 4; i++) {
    parts.push({
      geo: new THREE.DodecahedronGeometry(0.16, 0),
      color: colors[i],
      pos: [(i - 1.5) * 0.28, 0.18 + (i % 2) * 0.1, 0.2 + i * 0.18],
    });
  }
  return mergeColoredGeometries(parts);
}

// ============================================================================
// Stylized Procedural Fallback Builders (used ONLY if a Meshy GLB fails to load)
// ============================================================================

function createFallbackTree() {
  const geo = mergeColoredGeometries([
    { geo: new THREE.CylinderGeometry(0.28, 0.52, 2.3, 7), color: '#8C593B', pos: [0, 1.15, 0] },
    { geo: new THREE.DodecahedronGeometry(1.55, 1), color: PALETTES.light.foliageMint, pos: [0, 3.3, 0] },
    { geo: new THREE.DodecahedronGeometry(1.05, 1), color: '#66C78D', pos: [-0.95, 2.75, 0.55] },
    { geo: new THREE.DodecahedronGeometry(1.1, 1), color: PALETTES.light.foliageMint, pos: [0.95, 2.85, -0.45] },
    { geo: new THREE.DodecahedronGeometry(1.05, 1), color: PALETTES.light.foliageAmber, pos: [0.2, 4.35, 0.1] },
  ]);
  const g = new THREE.Group();
  g.add(new THREE.Mesh(geo, createSharedDecorMaterial(0.76, 0.02)));
  return g;
}

function createFallbackFountain() {
  const geo = mergeColoredGeometries([
    { geo: new THREE.CylinderGeometry(1.45, 1.58, 0.34, 8), color: '#EAE1D0', pos: [0, 0.17, 0] },
    { geo: new THREE.TorusGeometry(1.42, 0.22, 8, 8), color: '#EAE1D0', pos: [0, 0.34, 0], rot: [Math.PI * 0.5, 0, 0] },
    { geo: new THREE.TorusGeometry(1.38, 0.06, 6, 8), color: '#3CE0D0', pos: [0, 0.48, 0], rot: [Math.PI * 0.5, 0, 0] },
    { geo: new THREE.CylinderGeometry(0.24, 0.38, 1.35, 8), color: '#EAE1D0', pos: [0, 0.82, 0] },
    { geo: new THREE.OctahedronGeometry(0.32, 0), color: '#E3B34C', pos: [0, 1.62, 0] },
  ]);
  const g = new THREE.Group();
  g.add(new THREE.Mesh(geo, createSharedDecorMaterial(0.62, 0.12)));
  return g;
}

function createFallbackTavernStall() {
  const geo = mergeColoredGeometries([
    { geo: new THREE.BoxGeometry(2.3, 1.0, 1.2), color: '#A96B3D', pos: [0, 0.5, 0] },
    { geo: new THREE.CylinderGeometry(0.07, 0.08, 2.2, 6), color: '#8A5430', pos: [-1.02, 1.1, -0.48] },
    { geo: new THREE.CylinderGeometry(0.07, 0.08, 2.2, 6), color: '#8A5430', pos: [1.02, 1.1, -0.48] },
    { geo: new THREE.CylinderGeometry(0.07, 0.08, 2.2, 6), color: '#8A5430', pos: [-1.02, 1.1, 0.48] },
    { geo: new THREE.CylinderGeometry(0.07, 0.08, 2.2, 6), color: '#8A5430', pos: [1.02, 1.1, 0.48] },
    { geo: new THREE.BoxGeometry(2.65, 0.24, 1.65), color: PALETTES.light.berryPop, pos: [0, 2.25, 0], rot: [0.14, 0, 0] },
    { geo: new THREE.BoxGeometry(0.75, 0.26, 1.68), color: '#F8EFE2', pos: [0, 2.26, 0], rot: [0.14, 0, 0] },
  ]);
  const g = new THREE.Group();
  g.add(new THREE.Mesh(geo, createSharedDecorMaterial(0.72, 0.05)));
  return g;
}

export function createFallbackMirrorArch(isMirror = false) {
  const stoneColor = isMirror ? '#363759' : '#DDD2C2';
  const trimColor = isMirror ? '#FF3377' : '#E3B34C';
  const crystalColor = isMirror ? '#5CEBFF' : '#3CE0D0';
  const geo = mergeColoredGeometries([
    { geo: new THREE.BoxGeometry(0.9, 3.6, 0.9), color: stoneColor, pos: [-1.9, 1.8, 0] },
    { geo: new THREE.BoxGeometry(0.9, 3.6, 0.9), color: stoneColor, pos: [1.9, 1.8, 0] },
    { geo: new THREE.TorusGeometry(1.9, 0.45, 8, 16, Math.PI), color: stoneColor, pos: [0, 2.65, 0] },
    { geo: new THREE.OctahedronGeometry(0.45, 0), color: crystalColor, pos: [0, 4.45, 0.25] },
    { geo: new THREE.TorusGeometry(1.92, 0.1, 6, 16, Math.PI), color: trimColor, pos: [0, 2.65, 0.38] },
  ]);
  const g = new THREE.Group();
  g.add(new THREE.Mesh(geo, createSharedDecorMaterial(0.58, 0.2)));
  return g;
}

export function createFallbackBrazier() {
  const geo = mergeColoredGeometries([
    { geo: new THREE.CylinderGeometry(0.45, 0.24, 0.36, 7), color: '#6E533B', pos: [0, 1.1, 0] },
    { geo: new THREE.CylinderGeometry(0.12, 0.34, 1.0, 6), color: '#5A422E', pos: [0, 0.5, 0] },
  ]);
  const g = new THREE.Group();
  g.add(new THREE.Mesh(geo, createSharedDecorMaterial(0.48, 0.5)));
  return g;
}

function createFallbackSageNpc() {
  const geo = mergeColoredGeometries([
    { geo: new THREE.CylinderGeometry(0.28, 0.42, 0.82, 9), color: '#2F8F83', pos: [0, 0.44, 0] },
    { geo: new THREE.SphereGeometry(0.26, 10, 8), color: '#F2C5A2', pos: [0, 1.02, 0] },
    { geo: new THREE.ConeGeometry(0.2, 0.36, 7), color: '#F7F4EC', pos: [0, 0.82, 0.17], rot: [Math.PI, 0, 0] },
    { geo: new THREE.ConeGeometry(0.32, 0.54, 9), color: '#2F8F83', pos: [0, 1.44, -0.02] },
    { geo: new THREE.TorusGeometry(0.25, 0.04, 6, 10), color: '#E8BC4A', pos: [0, 1.18, 0], rot: [Math.PI * 0.5, 0, 0] },
  ]);
  const g = new THREE.Group();
  g.add(new THREE.Mesh(geo, createSharedDecorMaterial(0.68, 0.08)));
  return g;
}

// ============================================================================
// Main SanctuaryBuilder Class
// ============================================================================

export class SanctuaryBuilder {
  constructor(options = {}) {
    this._bus = options.bus || null;
    this._config = options.config || null;
    this._layout = options.config?.WORLD_LAYOUT || WORLD_LAYOUT;
    this._assetLoader = options.assetLoader || null;
    this._collisionSystem = options.collisionSystem || null;
    this._materialEnhancer = options.materialEnhancer || null;
    this._portalShader = options.portalShader || null;

    this.root = new THREE.Group();
    this.root.name = 'light_sanctuary_root';

    this.interactables = [];
    this.occluders = [];

    this._decorMat = null;
    this._grassInst = null;
    this._grassTufts = [];
    this._brazierBundle = null;
    this._mushroomInst = null;
    this._mushrooms = [];
    this._pennantFlagsInst = null;
    this._pennantFlagStates = [];
    this._vinesInst = null;
    this._bloomsInst = null;
    this._vineSpecs = [];

    this._fountainWater = null;
    this._fountainDroplets = null;
    this._dropletStates = [];
    this._portalVortexMat = null;
    this._thresholdSeal = null;
    this._groundMesh = null;

    // Rigged Sanctuary Sage NPC animation state
    this._sageRoot = null;
    this._sageMixer = null;
    this._sageActions = new Map();
    this._sageCurrentState = 'Idle';
    this._sageBaseYaw = this._layout.light.sageNpc.rotationY;
    this._sageWaveCooldown = 0;
    this._sageBoneCount = 0;
    this._sageHasSkeletalClips = false;
    this._sageInDialogue = false;

    this._restored = false;
    this._restorationActive = false;
    this._restorationElapsed = 0;

    this._elapsed = 0;
    this._glowTexture = null;
    this._unsubs = [];

    this._bindEvents();
  }

  /**
   * Build the complete Sunlit D&D Sanctuary world into `this.root`.
   * @returns {THREE.Group}
   */
  build() {
    this._glowTexture = createSoftGlowTexture('#FFF6CC', '#FF9B38');
    this._decorMat = createSharedDecorMaterial(0.66, 0.08);

    // 1. Sculpted meadow + warm honey-oak plaza floor (reusing W7 stylized-ground-v2)
    this._groundMesh = createSanctuaryGroundMesh(this._materialEnhancer);
    this.root.add(this._groundMesh);

    // 2. Hero-parting 240-blade instanced meadow grass sharing _decorMat (0 extra programs!)
    const grassBundle = createHeroPartingGrass(this._layout.light.grassTuftCount || 240, this._layout, this._decorMat);
    this._grassInst = grassBundle.mesh;
    this._grassTufts = grassBundle.tufts;
    this.root.add(this._grassInst);

    // 3. Sparkling Turquoise Sanctuary Fountain at (0, -2.5)
    this._buildFountain();

    // 4. Rigged Sanctuary Sage NPC at (-4.8, 1.5)
    this._buildSageNpc();

    // 5. Cozy Alchemist / Guild Tavern Stall at (5.2, 1.8)
    this._buildTavernStall();

    // 6. Northern Mirror Rift Portal Arch at (0, -10.5) + swirling vortex + instanced creeping vines
    this._buildMirrorArch();

    // 7. Flanking Arcane Braziers (instanced flames = 1 draw call)
    this._buildBraziers();

    // 8. 6 Symmetrical Framing Sunlit Storybook Trees (strictly preserving South Camera Corridor & tri budget)
    this._buildTrees();

    // 9. Instanced Lantern Posts + Instanced Festive Pennants + Merged Ropes & Glow Pools
    this._buildLanternsAndPennants();

    // 10. Instanced Breathing & Proximity-Bouncing Fairytale Mushrooms (1 draw call, 0 shadow casters!)
    this._buildMushrooms();

    return this.root;
  }

  update(realDt, scaledDt, playerPos, archSwirlSpeed = 1.45) {
    const dt = Math.min(Math.max(realDt || 0, 0), 0.05);
    const sDt = Math.min(Math.max(scaledDt || 0, 0), 0.05);
    this._elapsed = (this._elapsed + dt) % 600.0;

    ENVIRONMENT_SHADER_UNIFORMS.uWindStrength.value = 0.14;
    ENVIRONMENT_SHADER_UNIFORMS.uWindSpeed.value = 1.45;
    if (playerPos) {
      ENVIRONMENT_SHADER_UNIFORMS.uPlayerPos.value.set(playerPos.x, playerPos.y || 0, playerPos.z);
    }

    const isVisible = this.root.visible;

    // 1. Fountain turquoise ripple rotation + spray droplet arcs
    if (isVisible) {
      if (this._fountainWater) {
        this._fountainWater.rotation.y += dt * 0.42;
        const wPulse = 1.0 + Math.sin(this._elapsed * 3.4) * 0.025;
        this._fountainWater.scale.set(wPulse, 1.0, wPulse);
      }
      if (this._fountainDroplets) {
        this._updateFountainDroplets(dt);
      }
    }

    // 2. Rigged Sanctuary Sage AnimationMixer + look-at + wave greeting
    if (isVisible && this._sageRoot) {
      this._updateSageNpc(sDt, dt, playerPos);
    }

    // 3. Mirror Rift Arch vortex & threshold seal (supports W7 PortalShader & fallback)
    if (isVisible && this._portalVortexMat) {
      const arch = this._layout.mirrorArch;
      const distArch = playerPos ? Math.hypot(playerPos.x - arch.x, playerPos.z - arch.z) : 99;
      const prox = clamp01(1.0 - (distArch - 2.2) / 4.2);
      const u = this._portalVortexMat.uniforms;
      if (u) {
        if (u.uHeroProximity) u.uHeroProximity.value = prox;
        if (u.uProximity) u.uProximity.value = prox;
        if (u.uSwirlSpeed) u.uSwirlSpeed.value = archSwirlSpeed;
        if (u.uChargeBoost) u.uChargeBoost.value = Math.max(0, (archSwirlSpeed - 1.45) * 0.35);
      }
      if (this._thresholdSeal) {
        this._thresholdSeal.rotation.z += dt * (0.45 + prox * 1.15);
        const sPulse = 1.0 + Math.sin(this._elapsed * (2.4 + prox * 2.8)) * 0.05;
        this._thresholdSeal.scale.setScalar(sPulse);
        this._thresholdSeal.material.opacity = 0.36 + prox * 0.42;
      }
    }

    // 4. Instanced Flickering Braziers & Fluttering Pennants
    const festBoost = this._restored ? 1.32 : 1.0;
    updateInstancedBrazierFlames(this._brazierBundle, this._elapsed, festBoost, isVisible);

    if (isVisible && this._pennantFlagsInst) {
      for (let i = 0; i < this._pennantFlagStates.length; i++) {
        const fl = this._pennantFlagStates[i];
        _scratchPos.set(fl.x, fl.y, fl.z);
        _scratchEuler.set(
          Math.cos(this._elapsed * 2.6 + fl.phase) * 0.09,
          0,
          Math.sin(this._elapsed * 3.4 + fl.phase) * 0.17
        );
        _scratchQuat.setFromEuler(_scratchEuler);
        _scratchScale.setScalar(1.0);
        _scratchMatrix.compose(_scratchPos, _scratchQuat, _scratchScale);
        this._pennantFlagsInst.setMatrixAt(i, _scratchMatrix);
      }
      this._pennantFlagsInst.instanceMatrix.needsUpdate = true;
    }

    // 5. Instanced Breathing & Proximity-Bouncing Fairytale Mushrooms + Hero-Parting Grass
    if (isVisible && this._mushroomInst) {
      this._updateMushrooms(dt, playerPos);
    }
    if (isVisible && this._grassInst && playerPos) {
      this._updateGrass(playerPos);
    }

    // 6. Sanctuary Restoration Sweep animation
    if (this._restorationActive) {
      this._updateRestoration(dt);
    }
  }

  triggerRestorationSweep() {
    if (this._restored && !this._restorationActive) return;
    this._restorationActive = true;
    this._restorationElapsed = 0;
    if (this._bus) {
      this._bus.emit(EVENTS.WORLD_RESTORATION_START, {
        originX: 0,
        originZ: this._layout.mirrorArch.z,
        durationSec: 1.6,
      });
    }
    this.playSageAnimation('VictoryCheer', 0.2, true);
  }

  playSageAnimation(clipName, fadeSec = 0.22, loop = true) {
    if (!this._sageMixer) {
      this._sageCurrentState = clipName;
      return;
    }
    const nextAction = this._resolveSageAction(clipName);
    if (!nextAction) {
      this._sageCurrentState = clipName;
      return;
    }
    const prevAction = this._resolveSageAction(this._sageCurrentState);
    this._sageCurrentState = clipName;

    nextAction.reset();
    nextAction.setLoop(loop ? THREE.LoopRepeat : THREE.LoopOnce, loop ? Infinity : 1);
    nextAction.clampWhenFinished = !loop;
    nextAction.setEffectiveWeight(1.0);
    nextAction.play();

    if (prevAction && prevAction !== nextAction) {
      prevAction.crossFadeTo(nextAction, fadeSec, false);
    }
  }

  getNpcMixerTelemetry() {
    if (!this._sageRoot) return null;
    const activeAction = this._resolveSageAction(this._sageCurrentState);
    return {
      id: 'sanctuary_sage',
      time: this._sageMixer ? Number(this._sageMixer.time.toFixed(3)) : 0,
      activeClip: activeAction ? activeAction.getClip().name : this._sageCurrentState,
      weight: activeAction ? Number(activeAction.getEffectiveWeight().toFixed(2)) : 1,
      boneCount: this._sageBoneCount,
      state: this._sageCurrentState,
      hasSkeletalClips: this._sageHasSkeletalClips,
    };
  }

  reset() {
    this._restored = false;
    this._restorationActive = false;
    this._restorationElapsed = 0;
    this._sageInDialogue = false;
    this._sageWaveCooldown = 0;

    this._applyVineRestorationMatrices(0.0);

    if (this._sageRoot) {
      this._sageRoot.rotation.y = this._sageBaseYaw;
      this._sageRoot.scale.set(1, 1, 1);
      this.playSageAnimation('Idle', 0.15, true);
    }

    for (let i = 0; i < this.interactables.length; i++) {
      this.interactables[i].highlight = 0;
      setMaterialsHighlight(this.interactables[i].materials, 0);
    }
  }

  dispose() {
    for (let i = 0; i < this._unsubs.length; i++) {
      this._unsubs[i]();
    }
    this._unsubs.length = 0;

    if (this._sageMixer) {
      this._sageMixer.stopAllAction();
      this._sageMixer.uncacheRoot(this._sageRoot);
      this._sageMixer = null;
    }
    if (this._glowTexture) {
      this._glowTexture.dispose();
      this._glowTexture = null;
    }
    disposeObjectTree(this.root);
    this.interactables.length = 0;
    this.occluders.length = 0;
  }

  // --------------------------------------------------------------------------
  // Internal Builders
  // --------------------------------------------------------------------------

  _buildFountain() {
    const cfg = this._layout.light.fountain;
    const container = new THREE.Group();
    container.name = cfg.id;
    container.position.set(cfg.x, 0, cfg.z);
    container.rotation.y = cfg.rotationY || 0;

    const model = cloneMeshyAsset(this._assetLoader, cfg.assetKey) || createFallbackFountain();
    ensurePropNormalized(model, ASSETS.sanctuary_fountain.targetHeight, 1.0);
    enhanceWorldObjectMaterials(model, {
      role: 'prop',
      worldId: WORLD_IDS.LIGHT_SANCTUARY,
      castShadow: true,
      receiveShadow: true,
      materialEnhancer: this._materialEnhancer,
    });
    container.add(model);

    // Animated sparkling turquoise water disc (SRGBCanvasTexture on shared basic mat — 0 extra programs!)
    const waterTex = createFountainWaterTexture();
    const waterGeo = new THREE.CircleGeometry(cfg.basinRadius || 1.32, 24);
    waterGeo.rotateX(-Math.PI * 0.5);
    const waterMat = new THREE.MeshBasicMaterial({
      map: waterTex,
      fog: true,
      transparent: true,
      vertexColors: false,
      opacity: 0.92,
      depthWrite: false,
      side: THREE.DoubleSide,
    });
    this._fountainWater = new THREE.Mesh(waterGeo, waterMat);
    this._fountainWater.name = 'sanctuary_fountain_water';
    this._fountainWater.position.y = cfg.waterY || 0.44;
    this._fountainWater.renderOrder = 3;
    container.add(this._fountainWater);

    // 16 Pooled arching water spray droplets (shares exact MeshBasicMaterial+USE_INSTANCING_COLOR program with flames!)
    const dropCount = 16;
    const dropGeo = new THREE.SphereGeometry(0.058, 5, 4);
    const dropMat = new THREE.MeshBasicMaterial({
      color: '#FFFFFF',
      fog: true,
      transparent: true,
      vertexColors: false,
      depthWrite: false,
      side: THREE.DoubleSide,
      opacity: 0.88,
    });
    this._fountainDroplets = new THREE.InstancedMesh(dropGeo, dropMat, dropCount);
    this._fountainDroplets.name = 'fountain_spray_droplets';
    this._fountainDroplets.castShadow = false;
    this._fountainDroplets.frustumCulled = false;

    const dropCol = new THREE.Color('#CCFDFB');
    const waterY = cfg.waterY || 0.44;
    for (let i = 0; i < dropCount; i++) {
      const ang = (i / dropCount) * Math.PI * 2 + (i % 3) * 0.22;
      this._fountainDroplets.setColorAt(i, dropCol);
      this._dropletStates.push({
        phase: i / dropCount,
        speed: 0.82 + (i % 4) * 0.09,
        angle: ang,
        reach: 0.55 + (i % 3) * 0.24,
        apexY: waterY + 1.2 + (i % 2) * 0.18,
        baseY: waterY + 0.04,
      });
    }
    if (this._fountainDroplets.instanceColor) this._fountainDroplets.instanceColor.needsUpdate = true;
    container.add(this._fountainDroplets);
    this.root.add(container);

    if (this._collisionSystem) {
      this._collisionSystem.addCircle(cfg.id, cfg.x, cfg.z, cfg.colliderRadius, {
        worldId: WORLD_IDS.LIGHT_SANCTUARY,
        layer: COLLISION_LAYERS.WORLD,
        tag: 'fountain',
      });
    }
  }

  _buildSageNpc() {
    const cfg = this._layout.light.sageNpc;
    const container = new THREE.Group();
    container.name = cfg.id;
    container.position.set(cfg.x, 0, cfg.z);
    container.rotation.y = cfg.rotationY;

    const model = cloneMeshyAsset(this._assetLoader, cfg.assetKey) || createFallbackSageNpc();
    ensurePropNormalized(model, ASSETS.sanctuary_sage.targetHeight, 1.0);
    const mats = enhanceWorldObjectMaterials(model, {
      role: 'npc',
      worldId: WORLD_IDS.LIGHT_SANCTUARY,
      cloneMaterials: true,
      castShadow: true,
      receiveShadow: true,
      materialEnhancer: this._materialEnhancer,
    });
    container.add(model);

    let boneCount = 0;
    model.traverse((n) => {
      if (n.isBone) boneCount += 1;
    });
    this._sageBoneCount = boneCount;

    const clips = getMeshyClips(this._assetLoader, cfg.assetKey, model);
    if (clips.length > 0) {
      this._sageMixer = new THREE.AnimationMixer(model);
      this._sageHasSkeletalClips = true;
      for (let i = 0; i < clips.length; i++) {
        const clip = clips[i];
        const action = this._sageMixer.clipAction(clip);
        this._sageActions.set(clip.name, action);
        this._sageActions.set(clip.name.toLowerCase(), action);
      }
      this.playSageAnimation('Idle', 0.01, true);
    }

    this._sageRoot = container;
    this.root.add(container);

    this.interactables.push({
      id: cfg.id,
      type: 'npc_sage',
      object: container,
      materials: mats,
      x: cfg.x,
      y: 1.55,
      z: cfg.z,
      interactRadius: cfg.interactRadius,
      labelTr: UI_TEXT_TR.prompts.talkSage,
      keyHint: 'E',
      highlight: 0,
    });

    if (this._collisionSystem) {
      this._collisionSystem.addCircle(cfg.id, cfg.x, cfg.z, cfg.colliderRadius, {
        worldId: WORLD_IDS.LIGHT_SANCTUARY,
        layer: COLLISION_LAYERS.WORLD,
        tag: 'npc',
      });
    }
  }

  _buildTavernStall() {
    const cfg = this._layout.light.tavernStall;
    const container = new THREE.Group();
    container.name = cfg.id;
    container.position.set(cfg.x, 0, cfg.z);
    container.rotation.y = cfg.rotationY;

    const model = cloneMeshyAsset(this._assetLoader, cfg.assetKey) || createFallbackTavernStall();
    ensurePropNormalized(model, ASSETS.tavern_stall_prop.targetHeight, 1.0);
    const mats = enhanceWorldObjectMaterials(model, {
      role: 'prop',
      worldId: WORLD_IDS.LIGHT_SANCTUARY,
      cloneMaterials: true,
      castShadow: true,
      receiveShadow: true,
      materialEnhancer: this._materialEnhancer,
    });
    container.add(model);
    this.root.add(container);

    this.interactables.push({
      id: cfg.id,
      type: 'tavern_hearth',
      object: container,
      materials: mats,
      x: cfg.x,
      y: 2.35,
      z: cfg.z,
      interactRadius: cfg.interactRadius,
      labelTr: UI_TEXT_TR.prompts.healTavern,
      keyHint: 'E',
      highlight: 0,
    });

    if (this._collisionSystem) {
      this._collisionSystem.addCircle(cfg.id, cfg.x, cfg.z, cfg.colliderRadius, {
        worldId: WORLD_IDS.LIGHT_SANCTUARY,
        layer: COLLISION_LAYERS.WORLD,
        tag: 'tavern',
      });
    }

    this.occluders.push({
      id: cfg.id,
      object: container,
      x: cfg.x,
      z: cfg.z,
      radius: 1.5,
      height: 2.6,
    });
  }

  _buildMirrorArch() {
    const cfg = this._layout.mirrorArch;
    const container = new THREE.Group();
    container.name = 'sanctuary_mirror_arch';
    container.position.set(cfg.x, 0, cfg.z);
    container.rotation.y = cfg.rotationY || 0;

    const model = cloneMeshyAsset(this._assetLoader, cfg.assetKey) || createFallbackMirrorArch(false);
    ensurePropNormalized(model, ASSETS.mirror_rift_arch.targetHeight, cfg.scaleMultiplier || 1.05);
    const mats = enhanceWorldObjectMaterials(model, {
      role: 'prop',
      worldId: WORLD_IDS.LIGHT_SANCTUARY,
      cloneMaterials: true,
      castShadow: true,
      receiveShadow: true,
      materialEnhancer: this._materialEnhancer,
    });
    container.add(model);

    // Swirling PortalVortexShader plane filling the hollow arch opening (reuses W7 PortalShader!)
    const vortexMat =
      this._portalShader?.createVortexMaterial?.(0.0) || createPortalVortexMaterial(0.0);
    this._portalVortexMat = vortexMat;
    const vortexGeo = new THREE.PlaneGeometry(cfg.vortexSize.width, cfg.vortexSize.height, 1, 1);
    const vortexMesh = new THREE.Mesh(vortexGeo, vortexMat);
    vortexMesh.name = 'sanctuary_portal_vortex';
    vortexMesh.position.set(0, cfg.vortexCenter.y, 0.05);
    vortexMesh.renderOrder = 5;
    container.add(vortexMesh);
    this.root.add(container);

    // Counter-rotating Ground Threshold Arcane Rune Seal (uses shared additive map basic mat!)
    const sealMat = new THREE.MeshBasicMaterial({
      map: this._glowTexture,
      color: '#5CEBFF',
      fog: true,
      transparent: true,
      vertexColors: false,
      opacity: 0.42,
      blending: THREE.AdditiveBlending,
      depthWrite: false,
      side: THREE.DoubleSide,
    });
    this._thresholdSeal = new THREE.Mesh(new THREE.RingGeometry(1.5, cfg.thresholdSeal.radius, 24), sealMat);
    this._thresholdSeal.rotation.x = -Math.PI * 0.5;
    this._thresholdSeal.position.set(cfg.thresholdSeal.x, cfg.thresholdSeal.y, cfg.thresholdSeal.z);
    this.root.add(this._thresholdSeal);

    // 4 Encroaching Shadowfell Creeping Vines + 4 Wildflower Blooms (2 InstancedMesh draw calls, 0 shadows!)
    this._vineSpecs = this._layout.light.creepingVines || [];
    if (this._vineSpecs.length > 0) {
      this._vinesInst = new THREE.InstancedMesh(createMergedCreepingVineGeo(), this._decorMat, this._vineSpecs.length);
      this._vinesInst.name = 'sanctuary_creeping_vines';
      this._vinesInst.castShadow = false;
      this._vinesInst.receiveShadow = true;
      this.root.add(this._vinesInst);

      this._bloomsInst = new THREE.InstancedMesh(createMergedWildflowerBloomGeo(), this._decorMat, this._vineSpecs.length);
      this._bloomsInst.name = 'sanctuary_restoration_blooms';
      this._bloomsInst.castShadow = false;
      this._bloomsInst.receiveShadow = false;
      this._bloomsInst.visible = false;
      this.root.add(this._bloomsInst);

      this._applyVineRestorationMatrices(0.0);
    }

    this.interactables.push({
      id: cfg.id,
      type: 'portal_arch',
      object: container,
      materials: mats,
      x: cfg.x,
      y: 3.1,
      z: cfg.z + 1.2,
      interactRadius: cfg.interactRadius,
      labelTr: UI_TEXT_TR.prompts.enterMirror,
      keyHint: 'E',
      highlight: 0,
    });

    if (this._collisionSystem) {
      const pillars = cfg.pillarColliders || [];
      for (let i = 0; i < pillars.length; i++) {
        const p = pillars[i];
        this._collisionSystem.addCircle(`${cfg.id}_col_${i}`, p.x, p.z, p.radius, {
          worldId: WORLD_IDS.LIGHT_SANCTUARY,
          layer: COLLISION_LAYERS.WORLD,
          tag: 'portal_pillar',
        });
      }
    }

    this.occluders.push({
      id: 'sanctuary_mirror_arch',
      object: container,
      x: cfg.x,
      z: cfg.z,
      radius: 2.3,
      height: 4.8,
      isArch: true,
    });
  }

  _buildBraziers() {
    const braziers = this._layout.light.braziers || [];
    const flameSpecs = [];

    for (let i = 0; i < braziers.length; i++) {
      const cfg = braziers[i];
      const container = new THREE.Group();
      container.name = cfg.id;
      container.position.set(cfg.x, 0, cfg.z);
      container.rotation.y = cfg.rotationY || 0;

      const model = cloneMeshyAsset(this._assetLoader, cfg.assetKey) || createFallbackBrazier();
      ensurePropNormalized(model, ASSETS.arcane_brazier.targetHeight, 1.0);
      enhanceWorldObjectMaterials(model, {
        role: 'prop',
        worldId: WORLD_IDS.LIGHT_SANCTUARY,
        castShadow: false, // Keep shadow casters tight for 60 FPS!
        receiveShadow: true,
        materialEnhancer: this._materialEnhancer,
      });
      container.add(model);
      this.root.add(container);

      flameSpecs.push({
        x: cfg.x,
        y: 1.25,
        z: cfg.z,
        outerHex: PALETTES.light.brazierFlame,
        coreHex: PALETTES.light.brazierCore,
        hasLight: false, // LightingDirector owns constant-count PointLights so numPointLights never changes!
        phase: i * 1.9 + 0.4,
      });

      if (this._collisionSystem) {
        this._collisionSystem.addCircle(cfg.id, cfg.x, cfg.z, cfg.colliderRadius, {
          worldId: WORLD_IDS.LIGHT_SANCTUARY,
          layer: COLLISION_LAYERS.WORLD,
          tag: 'brazier',
        });
      }
    }

    this._brazierBundle = createInstancedBrazierFlames(flameSpecs, this.root);
  }

  _buildTrees() {
    // Keep 6 symmetrical framing trees (NW, NE, WNW, ENE, W, E) trimming behind-camera outer southern trees
    // to stay cleanly under the 180k triangle & 120 draw-call budgets while keeping the diorama lush!
    const allTrees = this._layout.light.trees || [];
    const corridor = this._layout.southCameraCorridor || { minX: -6.5, maxX: 6.5, minZ: 5.5 };

    for (let i = 0; i < allTrees.length; i++) {
      const cfg = allTrees[i];
      // Guardrail 1: never place tall trees inside Southern camera corridor
      if (cfg.x > corridor.minX && cfg.x < corridor.maxX && cfg.z > corridor.minZ) {
        continue;
      }
      // Guardrail 2: trim behind-hero off-edge outer trees (z > 5.0) to save ~22k tris & 4 shadow casters
      if (cfg.z > 5.0) {
        continue;
      }

      const container = new THREE.Group();
      container.name = cfg.id;
      container.position.set(cfg.x, 0, cfg.z);
      container.rotation.y = cfg.rotationY || 0;

      const model = cloneMeshyAsset(this._assetLoader, cfg.assetKey) || createFallbackTree();
      ensurePropNormalized(model, ASSETS.sunlit_storybook_tree.targetHeight, cfg.scaleMultiplier || 1.0);
      enhanceWorldObjectMaterials(model, {
        role: 'prop',
        worldId: WORLD_IDS.LIGHT_SANCTUARY,
        windSway: true,
        propHeight: ASSETS.sunlit_storybook_tree.targetHeight,
        windAmplitude: 1.0,
        castShadow: true,
        receiveShadow: true,
        materialEnhancer: this._materialEnhancer,
      });
      container.add(model);
      this.root.add(container);

      if (this._collisionSystem) {
        this._collisionSystem.addCircle(cfg.id, cfg.x, cfg.z, cfg.colliderRadius, {
          worldId: WORLD_IDS.LIGHT_SANCTUARY,
          layer: COLLISION_LAYERS.WORLD,
          tag: 'tree',
        });
      }

      this.occluders.push({
        id: cfg.id,
        object: container,
        x: cfg.x,
        z: cfg.z,
        radius: 1.65,
        height: ASSETS.sunlit_storybook_tree.targetHeight * (cfg.scaleMultiplier || 1.0),
      });
    }
  }

  _buildLanternsAndPennants() {
    const lanterns = this._layout.light.lanterns || [];
    if (lanterns.length > 0) {
      // All lantern posts merged into 1 single InstancedMesh draw call (0 shadow casters!)
      const lanternGeo = createMergedLanternPostGeo();
      const lanternInst = new THREE.InstancedMesh(lanternGeo, this._decorMat, lanterns.length);
      lanternInst.name = 'sanctuary_lantern_posts';
      lanternInst.castShadow = false;
      lanternInst.receiveShadow = true;

      for (let i = 0; i < lanterns.length; i++) {
        const cfg = lanterns[i];
        _scratchPos.set(cfg.x, 0, cfg.z);
        _scratchQuat.setFromAxisAngle(_scratchUp, cfg.rotationY || 0);
        _scratchScale.setScalar(1.0);
        _scratchMatrix.compose(_scratchPos, _scratchQuat, _scratchScale);
        lanternInst.setMatrixAt(i, _scratchMatrix);

        if (this._collisionSystem) {
          this._collisionSystem.addCircle(cfg.id, cfg.x, cfg.z, cfg.colliderRadius, {
            worldId: WORLD_IDS.LIGHT_SANCTUARY,
            layer: COLLISION_LAYERS.WORLD,
            tag: 'lantern',
          });
        }
      }
      lanternInst.instanceMatrix.needsUpdate = true;
      this.root.add(lanternInst);

      // Warm radial floor glow pools merged into 1 static non-instanced Mesh (reuses mapped MeshBasicMaterial program!)
      const poolSpots = lanterns.map((l) => [l.x, l.z]);
      poolSpots.push([this._layout.light.tavernStall.x, this._layout.light.tavernStall.z + 0.6]);
      const pPos = [];
      const pUv = [];
      const pIdx = [];
      for (let i = 0; i < poolSpots.length; i++) {
        const [px, pz] = poolSpots[i];
        const h = 1.6;
        const b = i * 4;
        pPos.push(px - h, 0.03, pz - h, px + h, 0.03, pz - h, px + h, 0.03, pz + h, px - h, 0.03, pz + h);
        pUv.push(0, 0, 1, 0, 1, 1, 0, 1);
        pIdx.push(b, b + 2, b + 1, b, b + 3, b + 2);
      }
      const poolGeo = new THREE.BufferGeometry();
      poolGeo.setAttribute('position', new THREE.Float32BufferAttribute(pPos, 3));
      poolGeo.setAttribute('uv', new THREE.Float32BufferAttribute(pUv, 2));
      poolGeo.setIndex(pIdx);
      const poolMat = new THREE.MeshBasicMaterial({
        map: this._glowTexture,
        color: '#FFB84D',
        fog: true,
        transparent: true,
        vertexColors: false,
        opacity: 0.3,
        blending: THREE.AdditiveBlending,
        depthWrite: false,
        side: THREE.DoubleSide,
      });
      const pools = new THREE.Mesh(poolGeo, poolMat);
      pools.name = 'sanctuary_warm_glow_pools';
      pools.castShadow = false;
      this.root.add(pools);
    }

    // Festive pennant ropes (1 merged rope mesh) + 16 triangular flags (1 InstancedMesh!)
    if (lanterns.length >= 2) {
      const spans = [
        [new THREE.Vector3(lanterns[0].x, 2.72, lanterns[0].z), new THREE.Vector3(-2.8, 3.65, -9.8)],
        [new THREE.Vector3(lanterns[1].x, 2.72, lanterns[1].z), new THREE.Vector3(2.8, 3.65, -9.8)],
      ];
      const ropeParts = [];
      const flagColors = ['#E83B5E', '#FFD84D', '#3CE0D0', '#F8EFE2', '#FF9B38'];
      const segs = 9;

      for (let s = 0; s < spans.length; s++) {
        const [p0, p1] = spans[s];
        const pts = [];
        for (let i = 0; i <= segs; i++) {
          const t = i / segs;
          const sag = Math.sin(t * Math.PI) * 0.65;
          pts.push(new THREE.Vector3(p0.x + (p1.x - p0.x) * t, p0.y + (p1.y - p0.y) * t - sag, p0.z + (p1.z - p0.z) * t));
        }
        const curve = new THREE.CatmullRomCurve3(pts);
        ropeParts.push({ geo: new THREE.TubeGeometry(curve, 12, 0.022, 4, false), color: '#6E4B3A' });

        for (let i = 1; i < segs; i++) {
          this._pennantFlagStates.push({
            x: pts[i].x,
            y: pts[i].y - 0.16,
            z: pts[i].z,
            phase: s * 2.1 + i * 0.72,
            color: flagColors[(i + s) % flagColors.length],
          });
        }
      }

      const ropeMesh = new THREE.Mesh(mergeColoredGeometries(ropeParts), this._decorMat);
      ropeMesh.name = 'sanctuary_pennant_ropes';
      ropeMesh.castShadow = false;
      this.root.add(ropeMesh);

      const flagGeo = mergeColoredGeometries([
        { geo: new THREE.ConeGeometry(0.16, 0.34, 3), color: '#FF9B38', rot: [Math.PI, 0, 0] },
      ]);
      this._pennantFlagsInst = new THREE.InstancedMesh(flagGeo, this._decorMat, this._pennantFlagStates.length);
      this._pennantFlagsInst.name = 'sanctuary_pennant_flags';
      this._pennantFlagsInst.castShadow = false;
      this.root.add(this._pennantFlagsInst);
    }
  }

  _buildMushrooms() {
    const mushrooms = this._layout.light.mushrooms || [];
    if (mushrooms.length === 0) return;

    // 6 multi-mushroom clusters rendered in ONE single InstancedMesh draw call (0 shadow casters!)
    const clusterGeo = createMergedMushroomClusterGeo();
    this._mushroomInst = new THREE.InstancedMesh(clusterGeo, this._decorMat, mushrooms.length);
    this._mushroomInst.name = 'sanctuary_mushrooms_instanced';
    this._mushroomInst.castShadow = false;
    this._mushroomInst.receiveShadow = true;

    for (let i = 0; i < mushrooms.length; i++) {
      const cfg = mushrooms[i];
      this._mushrooms.push({
        id: cfg.id,
        x: cfg.x,
        z: cfg.z,
        baseScale: cfg.scale || 1.0,
        rotY: i * 1.1,
        phase: i * 1.15,
        springY: 1.0,
        springVel: 0.0,
        bounceCooldown: 0.0,
      });
    }
    this._updateMushrooms(0, null);
    this.root.add(this._mushroomInst);
  }

  // --------------------------------------------------------------------------
  // Runtime Animation Helpers (Zero GC)
  // --------------------------------------------------------------------------

  _updateFountainDroplets(dt) {
    const count = this._dropletStates.length;
    for (let i = 0; i < count; i++) {
      const d = this._dropletStates[i];
      d.phase = (d.phase + dt * d.speed) % 1.0;
      const p = d.phase;
      const horiz = p * d.reach;
      const arcY = d.baseY + Math.sin(p * Math.PI) * (d.apexY - d.baseY);
      const dropScale = Math.sin(p * Math.PI) * 1.15 + 0.15;

      _scratchPos.set(Math.cos(d.angle) * horiz, arcY, Math.sin(d.angle) * horiz);
      _scratchQuat.identity();
      _scratchScale.set(dropScale * 0.85, dropScale * 1.25, dropScale * 0.85);
      _scratchMatrix.compose(_scratchPos, _scratchQuat, _scratchScale);
      this._fountainDroplets.setMatrixAt(i, _scratchMatrix);
    }
    this._fountainDroplets.instanceMatrix.needsUpdate = true;
  }

  _updateSageNpc(scaledDt, realDt, playerPos) {
    if (this._sageMixer) {
      this._sageMixer.update(scaledDt);
    } else {
      const breath = 1.0 + Math.sin(this._elapsed * 2.5) * 0.025;
      this._sageRoot.scale.set(1 / Math.sqrt(breath), breath, 1 / Math.sqrt(breath));
    }

    if (this._sageWaveCooldown > 0) {
      this._sageWaveCooldown = Math.max(0, this._sageWaveCooldown - realDt);
    }

    if (playerPos) {
      const cfg = this._layout.light.sageNpc;
      const dx = playerPos.x - cfg.x;
      const dz = playerPos.z - cfg.z;
      const dist = Math.hypot(dx, dz);

      const targetYaw = dist < 7.2 ? Math.atan2(dx, dz) : this._sageBaseYaw;
      let diff = targetYaw - this._sageRoot.rotation.y;
      while (diff > Math.PI) diff -= Math.PI * 2;
      while (diff < -Math.PI) diff += Math.PI * 2;
      this._sageRoot.rotation.y += diff * (1.0 - Math.exp(-6.0 * realDt));

      if (!this._sageInDialogue && !this._restored && dist < 5.6 && this._sageWaveCooldown <= 0) {
        this._sageWaveCooldown = 14.0;
        this.playSageAnimation('Wave', 0.2, false);
        if (this._sageMixer) {
          const waveAction = this._resolveSageAction('Wave');
          if (waveAction) {
            const onFinished = (ev) => {
              if (ev.action === waveAction) {
                this._sageMixer?.removeEventListener('finished', onFinished);
                if (!this._sageInDialogue && !this._restored) {
                  this.playSageAnimation('Idle', 0.25, true);
                }
              }
            };
            this._sageMixer.addEventListener('finished', onFinished);
          }
        }
      }
    }
  }

  _updateGrass(playerPos) {
    let dirty = false;
    const px = playerPos.x;
    const pz = playerPos.z;
    const pushR = 1.45;
    const pushRSq = pushR * pushR;

    for (let i = 0; i < this._grassTufts.length; i++) {
      const t = this._grassTufts[i];
      const dx = t.x - px;
      const dz = t.z - pz;
      const distSq = dx * dx + dz * dz;

      if (distSq < pushRSq) {
        const dist = Math.sqrt(distSq);
        const push = clamp01(1.0 - (dist - 0.18) / (pushR - 0.18));
        const tilt = push * 0.65;
        const nx = dist > 0.001 ? dx / dist : 1;
        const nz = dist > 0.001 ? dz / dist : 0;
        _scratchPos.set(t.x, 0, t.z);
        _scratchEuler.set(nz * tilt, t.rotY, -nx * tilt);
        _scratchQuat.setFromEuler(_scratchEuler);
        _scratchScale.set(t.sxz, t.sy * (1.0 - push * 0.28), t.sxz);
        _scratchMatrix.compose(_scratchPos, _scratchQuat, _scratchScale);
        this._grassInst.setMatrixAt(i, _scratchMatrix);
        t.bent = true;
        dirty = true;
      } else if (t.bent) {
        _scratchPos.set(t.x, 0, t.z);
        _scratchQuat.setFromAxisAngle(_scratchUp, t.rotY);
        _scratchScale.set(t.sxz, t.sy, t.sxz);
        _scratchMatrix.compose(_scratchPos, _scratchQuat, _scratchScale);
        this._grassInst.setMatrixAt(i, _scratchMatrix);
        t.bent = false;
        dirty = true;
      }
    }
    if (dirty) {
      this._grassInst.instanceMatrix.needsUpdate = true;
    }
  }

  _updateMushrooms(dt, playerPos) {
    for (let i = 0; i < this._mushrooms.length; i++) {
      const m = this._mushrooms[i];
      if (m.bounceCooldown > 0) m.bounceCooldown = Math.max(0, m.bounceCooldown - dt);

      if (playerPos && m.bounceCooldown <= 0) {
        const distSq = (playerPos.x - m.x) ** 2 + (playerPos.z - m.z) ** 2;
        if (distSq < 1.65 * 1.65) {
          m.bounceCooldown = 1.1;
          m.springY = 0.72;
          m.springVel = 4.6;
          if (this._bus) {
            this._bus.emit(EVENTS.VFX_SPAWN, {
              type: 'spore_puff',
              x: m.x,
              y: 0.45,
              z: m.z,
              colorHex: '#FFE57F',
              scale: 0.7,
              count: 8,
            });
          }
        }
      }

      if (dt > 0) {
        const acc = -190.0 * (m.springY - 1.0) - 14.0 * m.springVel;
        m.springVel += acc * dt;
        m.springY += m.springVel * dt;
      }

      const breath = 1.0 + Math.sin(this._elapsed * 2.1 + m.phase) * 0.05;
      const sy = Math.max(0.58, Math.min(1.32, breath * m.springY));
      const sxz = 1.0 / Math.sqrt(sy);
      _scratchPos.set(m.x, 0, m.z);
      _scratchEuler.set(0, m.rotY, Math.sin(this._elapsed * 1.4 + m.phase) * 0.035);
      _scratchQuat.setFromEuler(_scratchEuler);
      _scratchScale.set(m.baseScale * sxz, m.baseScale * sy, m.baseScale * sxz);
      _scratchMatrix.compose(_scratchPos, _scratchQuat, _scratchScale);
      this._mushroomInst.setMatrixAt(i, _scratchMatrix);
    }
    this._mushroomInst.instanceMatrix.needsUpdate = true;
  }

  _applyVineRestorationMatrices(p) {
    if (!this._vinesInst || !this._bloomsInst) return;
    const vineShrink = clamp01(1.0 - p * 1.8);
    this._vinesInst.visible = vineShrink > 0.02;

    const showBlooms = p > 0.35;
    this._bloomsInst.visible = showBlooms;
    const bloomT = showBlooms ? clamp01((p - 0.35) / 0.55) : 0;
    const pop = bloomT < 0.7 ? (bloomT / 0.7) * 1.18 : 1.18 - ((bloomT - 0.7) / 0.3) * 0.18;

    for (let i = 0; i < this._vineSpecs.length; i++) {
      const vc = this._vineSpecs[i];
      _scratchPos.set(vc.x, 0, vc.z);
      _scratchQuat.setFromAxisAngle(_scratchUp, vc.rotationY || 0);

      _scratchScale.setScalar(Math.max(0.001, vineShrink));
      _scratchMatrix.compose(_scratchPos, _scratchQuat, _scratchScale);
      this._vinesInst.setMatrixAt(i, _scratchMatrix);

      _scratchScale.setScalar(Math.max(0.001, pop));
      _scratchMatrix.compose(_scratchPos, _scratchQuat, _scratchScale);
      this._bloomsInst.setMatrixAt(i, _scratchMatrix);
    }
    this._vinesInst.instanceMatrix.needsUpdate = true;
    this._bloomsInst.instanceMatrix.needsUpdate = true;
  }

  _updateRestoration(dt) {
    this._restorationElapsed += dt;
    const p = clamp01(this._restorationElapsed / 1.6);
    this._applyVineRestorationMatrices(p);

    if (p >= 1.0) {
      this._restorationActive = false;
      this._restored = true;
      if (this._bus) {
        this._bus.emit(EVENTS.WORLD_RESTORATION_COMPLETE, {});
      }
    }
  }

  _resolveSageAction(name) {
    if (!this._sageActions.size) return null;
    const direct = this._sageActions.get(name) || this._sageActions.get(name.toLowerCase());
    if (direct) return direct;
    return this._sageActions.get('Idle') || this._sageActions.get('idle') || this._sageActions.values().next().value || null;
  }

  _bindEvents() {
    if (!this._bus) return;
    this._unsubs.push(
      this._bus.on(EVENTS.DIALOGUE_OPEN, (payload) => {
        if (payload?.speakerId === 'npc_sage') {
          this._sageInDialogue = true;
          this.playSageAnimation('Talk', 0.18, true);
        }
      }),
      this._bus.on(EVENTS.DIALOGUE_CLOSED, (payload) => {
        if (payload?.speakerId === 'npc_sage') {
          this._sageInDialogue = false;
          if (this._restored) {
            this.playSageAnimation('VictoryCheer', 0.22, true);
          } else {
            this.playSageAnimation('Encourage', 0.2, false);
            const enc = this._resolveSageAction('Encourage');
            if (enc && this._sageMixer) {
              const onDone = (ev) => {
                if (ev.action === enc) {
                  this._sageMixer?.removeEventListener('finished', onDone);
                  if (!this._sageInDialogue) {
                    this.playSageAnimation('Idle', 0.25, true);
                  }
                }
              };
              this._sageMixer.addEventListener('finished', onDone);
            }
          }
        }
      })
    );
  }
}

export default SanctuaryBuilder;
