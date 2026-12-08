#!/usr/bin/env node
/**
 * scripts/optimize-glbs.mjs
 *
 * Deterministic skeleton-safe GLB optimization, glTF validation, inspection,
 * and provenance manifest generator for D&D: Ayna Diyarları — Gölge Kulesi.
 *
 * Pipeline per asset (all 16 canonical keys in src/data/gameConfig.js):
 *   1. For Tier A rigged characters: runs merge-character-clips.mjs if staged
 *      multi-clip sources exist under raw_models/.
 *   2. Runs @gltf-transform/cli optimize --compress meshopt --texture-compress webp
 *      with exact Tier A / Tier B / Tier C skeleton-safe presets (08-meshy-asset-plan.md §5.3).
 *   3. Runs @gltf-transform/cli validate on every output GLB (must have 0 errors!).
 *   4. Inspects every output GLB via @gltf-transform/core NodeIO for exact bone counts,
 *      socket bones, animation clip names & durations, triangle counts, texture dims/slots,
 *      extensions, bounds, and byte footprints.
 *   5. Merges/updates docs/meshy-assets-manifest.json preserving any coordinator provenance
 *      metadata (request_id, task_id, rig_task_id, animate_task_ids, credits).
 *
 * Usage:
 *   node scripts/optimize-glbs.mjs [--raw-dir raw_models] [--out-dir public/models] [--only key1,key2] [--skip-merge] [--dry-run]
 */

import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { NodeIO } from '@gltf-transform/core';
import { ALL_EXTENSIONS } from '@gltf-transform/extensions';
import { MeshoptDecoder, MeshoptEncoder } from 'meshoptimizer';
import { ASSETS, ASSET_KEYS } from '../src/data/gameConfig.js';
import { mergeAllCharacters } from './merge-character-clips.mjs';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const PROJECT_ROOT = path.resolve(__dirname, '..');

const GLTF_TRANSFORM_BIN = path.join(
  PROJECT_ROOT,
  'node_modules',
  '.bin',
  process.platform === 'win32' ? 'gltf-transform.cmd' : 'gltf-transform'
);

/**
 * Returns exact @gltf-transform/cli optimize arguments per Tier A / B / C preset
 * from 08-meshy-asset-plan.md §5.3.
 */
export function buildOptimizeArgs(assetDef, inputPath, outputPath) {
  const textureSize = String(
    assetDef.optimizeTextureSize || (assetDef.tier === 'B' ? 2048 : 1024)
  );

  if (assetDef.rigged || assetDef.tier === 'A') {
    // Tier A: Rigged & animated characters — NEVER flatten, join, simplify, or prune skin attributes!
    return [
      'optimize',
      inputPath,
      outputPath,
      '--compress',
      'meshopt',
      '--texture-compress',
      'webp',
      '--texture-size',
      textureSize,
      '--flatten',
      'false',
      '--join',
      'false',
      '--join-named',
      'false',
      '--instance',
      'false',
      '--simplify',
      'false',
      '--prune-attributes',
      'false',
    ];
  }

  if (assetDef.tier === 'B') {
    // Tier B: Ultra-detail 4K PBR hero landmarks — 2K WebP, no geometry simplification, preserve named nodes
    return [
      'optimize',
      inputPath,
      outputPath,
      '--compress',
      'meshopt',
      '--texture-compress',
      'webp',
      '--texture-size',
      textureSize,
      '--flatten',
      'false',
      '--join-named',
      'false',
      '--instance',
      'false',
      '--simplify',
      'false',
    ];
  }

  // Tier C: Modular weapons & environment props — 1K WebP, preserve named nodes
  return [
    'optimize',
    inputPath,
    outputPath,
    '--compress',
    'meshopt',
    '--texture-compress',
    'webp',
    '--texture-size',
    textureSize,
    '--flatten',
    'false',
    '--join-named',
    'false',
    '--instance',
    'false',
  ];
}

function runGltfTransform(args) {
  const cmd = fs.existsSync(GLTF_TRANSFORM_BIN) ? GLTF_TRANSFORM_BIN : 'npx';
  const finalArgs = cmd === 'npx' ? ['@gltf-transform/cli', ...args] : args;

  const res = spawnSync(cmd, finalArgs, {
    cwd: PROJECT_ROOT,
    encoding: 'utf8',
    maxBuffer: 16 * 1024 * 1024,
  });

  return {
    status: res.status ?? 1,
    stdout: res.stdout || '',
    stderr: res.stderr || '',
    error: res.error || null,
  };
}

/**
 * Validates a GLB using official Khronos glTF-Validator via @gltf-transform/cli validate.
 */
export function validateGlb(glbPath) {
  const res = runGltfTransform(['validate', glbPath, '--format', 'csv']);
  const combined = `${res.stdout}\n${res.stderr}`.trim();
  const lines = combined
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter(Boolean);

  let errors = 0;
  let warnings = 0;
  let infos = 0;
  const issueLines = [];

  for (const line of lines) {
    // CSV lines look like: code,message,severity,pointer
    const lower = line.toLowerCase();
    if (/,0,/.test(line) || /\berror\b/i.test(line)) {
      if (!lower.startsWith('code,') && !lower.includes('0 errors')) {
        errors += 1;
        issueLines.push(line);
      }
    } else if (/,1,/.test(line) || /\bwarning\b/i.test(line)) {
      if (!lower.startsWith('code,') && !lower.includes('0 warnings')) {
        warnings += 1;
        issueLines.push(line);
      }
    } else if (/,2,/.test(line)) {
      infos += 1;
    }
  }

  // gltf-transform validate exits 0 when valid (0 errors); non-zero on error.
  const passed = res.status === 0 && !res.error;
  if (!passed && errors === 0) errors = 1;

  return {
    passed,
    exitCode: res.status,
    errors,
    warnings,
    infos,
    issues: issueLines.slice(0, 12),
  };
}

let _inspectIoPromise = null;
async function getInspectIo() {
  if (!_inspectIoPromise) {
    _inspectIoPromise = (async () => {
      await MeshoptDecoder.ready;
      await MeshoptEncoder.ready;
      return new NodeIO()
        .registerExtensions(ALL_EXTENSIONS)
        .registerDependencies({
          'meshopt.decoder': MeshoptDecoder,
          'meshopt.encoder': MeshoptEncoder,
        });
    })();
  }
  return _inspectIoPromise;
}

/**
 * Inspects a GLB file to extract exact triangle count, bone counts, socket bones,
 * animation clips, PBR texture metadata, extensions, and byte size.
 */
export async function inspectGlb(glbPath) {
  const stat = fs.statSync(glbPath);
  const io = await getInspectIo();
  const doc = await io.read(glbPath);
  const root = doc.getRoot();

  let triangles = 0;
  let vertices = 0;
  let minX = Infinity,
    minY = Infinity,
    minZ = Infinity;
  let maxX = -Infinity,
    maxY = -Infinity,
    maxZ = -Infinity;

  for (const mesh of root.listMeshes()) {
    for (const prim of mesh.listPrimitives()) {
      const pos = prim.getAttribute('POSITION');
      if (pos) {
        vertices += pos.getCount();
        const bMin = pos.getMin([]);
        const bMax = pos.getMax([]);
        if (bMin.length === 3 && bMax.length === 3) {
          minX = Math.min(minX, bMin[0]);
          minY = Math.min(minY, bMin[1]);
          minZ = Math.min(minZ, bMin[2]);
          maxX = Math.max(maxX, bMax[0]);
          maxY = Math.max(maxY, bMax[1]);
          maxZ = Math.max(maxZ, bMax[2]);
        }
      }
      const indices = prim.getIndices();
      const mode = prim.getMode();
      // 4 = TRIANGLES, 5 = TRIANGLE_STRIP, 6 = TRIANGLE_FAN
      if (mode === 4) {
        triangles += indices ? Math.floor(indices.getCount() / 3) : pos ? Math.floor(pos.getCount() / 3) : 0;
      } else if (mode === 5 || mode === 6) {
        const c = indices ? indices.getCount() : pos ? pos.getCount() : 0;
        triangles += Math.max(0, c - 2);
      }
    }
  }

  // Skins & Bones
  const jointNames = new Set();
  for (const skin of root.listSkins()) {
    for (const joint of skin.listJoints()) {
      jointNames.add(joint.getName() || '(unnamed)');
    }
  }
  const jointList = Array.from(jointNames);
  const stemLen = (n) => String(n || '').replace(/^(?:Armature[|/:._-]?|mixamorig\d*[:_]?)+/i, '').length;
  const findBoneMatch = (...regexes) => {
    for (const rx of regexes) {
      const matches = jointList.filter((n) => rx.test(n)).sort((a, b) => stemLen(a) - stemLen(b));
      if (matches.length > 0) return matches[0];
    }
    return null;
  };

  // Animations
  const clips = [];
  for (const anim of root.listAnimations()) {
    let durationSec = 0;
    const channels = anim.listChannels();
    for (const ch of channels) {
      const inAcc = ch.getSampler()?.getInput();
      const arr = inAcc?.getArray();
      if (arr && arr.length > 0) {
        const last = arr[arr.length - 1];
        if (Number.isFinite(last) && last > durationSec) durationSec = last;
      }
    }
    clips.push({
      name: anim.getName() || '(unnamed)',
      durationSec: Number(durationSec.toFixed(3)),
      channels: channels.length,
    });
  }

  // Materials & Textures
  let hasBaseColorMap = false;
  let hasNormalMap = false;
  let hasMetallicRoughnessMap = false;
  let hasEmissiveMap = false;
  const textureSlots = new Map();

  for (const mat of root.listMaterials()) {
    const tag = (tex, slot) => {
      if (!tex) return;
      if (!textureSlots.has(tex)) textureSlots.set(tex, []);
      const list = textureSlots.get(tex);
      if (!list.includes(slot)) list.push(slot);
    };
    if (mat.getBaseColorTexture()) {
      hasBaseColorMap = true;
      tag(mat.getBaseColorTexture(), 'baseColor');
    }
    if (mat.getNormalTexture()) {
      hasNormalMap = true;
      tag(mat.getNormalTexture(), 'normal');
    }
    if (mat.getMetallicRoughnessTexture()) {
      hasMetallicRoughnessMap = true;
      tag(mat.getMetallicRoughnessTexture(), 'metallicRoughness');
    }
    if (mat.getEmissiveTexture()) {
      hasEmissiveMap = true;
      tag(mat.getEmissiveTexture(), 'emissive');
    }
    if (mat.getOcclusionTexture()) {
      tag(mat.getOcclusionTexture(), 'occlusion');
    }
  }

  const textures = root.listTextures().map((tex, idx) => {
    const img = tex.getImage();
    const size = tex.getSize() || [0, 0];
    return {
      name: tex.getName() || `texture_${idx}`,
      mimeType: tex.getMimeType() || 'unknown',
      width: size[0] || 0,
      height: size[1] || 0,
      bytes: img ? img.byteLength : 0,
      slots: textureSlots.get(tex) || [],
    };
  });

  const extensionsUsed = root.listExtensionsUsed().map((e) => e.extensionName);

  return {
    bytes: stat.size,
    sizeKB: Number((stat.size / 1024).toFixed(1)),
    triangles,
    vertices,
    meshes: root.listMeshes().length,
    materials: root.listMaterials().length,
    skins: root.listSkins().length,
    boneCount: jointList.length,
    sockets: {
      hips: findBoneMatch(/Hips/i, /Pelvis|Root_M|CG/i),
      rightHand: findBoneMatch(/RightHand$/i, /RightHand|Hand_R|hand\.r|wrist_r/i),
      head: findBoneMatch(/Head$/i, /Head(?!Top)/i, /Neck/i),
      spine: findBoneMatch(/Spine2/i, /Chest/i, /Spine1/i),
    },
    animationCount: clips.length,
    clipNames: clips.map((c) => c.name),
    clips,
    pbr: {
      hasBaseColorMap,
      hasNormalMap,
      hasMetallicRoughnessMap,
      hasEmissiveMap,
    },
    textures,
    extensionsUsed,
    bounds:
      Number.isFinite(minX) && Number.isFinite(maxX)
        ? {
            min: [Number(minX.toFixed(4)), Number(minY.toFixed(4)), Number(minZ.toFixed(4))],
            max: [Number(maxX.toFixed(4)), Number(maxY.toFixed(4)), Number(maxZ.toFixed(4))],
            size: [
              Number((maxX - minX).toFixed(4)),
              Number((maxY - minY).toFixed(4)),
              Number((maxZ - minZ).toFixed(4)),
            ],
          }
        : null,
  };
}

/**
 * Resolves the staged input GLB path for an asset key (prefers merged character GLB,
 * then raw_models/<key>.glb, then raw_models/<key>/<key>.glb or single GLB in subfolder).
 */
function resolveInputPath(key, rawDir, mergedDir) {
  const candidates = [
    path.join(mergedDir, `${key}.glb`),
    path.join(rawDir, `${key}.glb`),
    path.join(rawDir, `${key}_raw.glb`),
    path.join(rawDir, key, `${key}.glb`),
    path.join(rawDir, key, 'model.glb'),
    path.join(rawDir, key, 'Character_output.glb'),
  ];
  for (const p of candidates) {
    if (fs.existsSync(p)) return p;
  }

  // Fallback: single .glb file inside raw_models/<key>/
  const subDir = path.join(rawDir, key);
  if (fs.existsSync(subDir) && fs.statSync(subDir).isDirectory()) {
    const glbs = fs
      .readdirSync(subDir)
      .filter((f) => f.toLowerCase().endsWith('.glb'))
      .sort();
    if (glbs.length === 1) return path.join(subDir, glbs[0]);
  }
  return null;
}

function loadJsonIfExists(filePath) {
  if (!filePath || !fs.existsSync(filePath)) return null;
  try {
    return JSON.parse(fs.readFileSync(filePath, 'utf8'));
  } catch {
    return null;
  }
}

export async function runOptimizePipeline({
  rawDir = path.join(PROJECT_ROOT, 'raw_models'),
  mergedDir = path.join(PROJECT_ROOT, 'raw_models', '_merged'),
  outDir = path.join(PROJECT_ROOT, 'public', 'models'),
  manifestOutPath = path.join(PROJECT_ROOT, 'docs', 'meshy-assets-manifest.json'),
  onlyKeys = null,
  skipMerge = false,
  verifyOnly = false,
  dryRun = false,
} = {}) {
  fs.mkdirSync(outDir, { recursive: true });
  fs.mkdirSync(path.dirname(manifestOutPath), { recursive: true });

  // Step 1: Merge staged character clips first unless --skip-merge or --verify-only
  let mergeResults = {};
  if (!skipMerge && !verifyOnly && !dryRun && fs.existsSync(rawDir)) {
    mergeResults = await mergeAllCharacters({ rawDir, outDir: mergedDir, onlyKeys });
  }

  // Load existing manifest & optional coordinator provenance file to preserve Meshy task IDs & credits
  const existingManifest = loadJsonIfExists(manifestOutPath) || {};
  const externalProvenance =
    loadJsonIfExists(path.join(rawDir, 'provenance.json')) ||
    loadJsonIfExists(path.join(rawDir, 'meshy-provenance.json')) ||
    {};

  const existingAssets = existingManifest.assets || {};
  const manifestAssets = {};
  const keysToProcess = ASSET_KEYS.filter((k) => !onlyKeys || onlyKeys.includes(k));

  let batchFailCount = 0;

  for (const key of ASSET_KEYS) {
    const assetDef = ASSETS[key];
    const prevEntry = existingAssets[key] || {};
    const provEntry = externalProvenance[key] || externalProvenance.assets?.[key] || {};
    const outPath = path.join(outDir, `${key}.glb`);

    if (!keysToProcess.includes(key)) {
      manifestAssets[key] = prevEntry;
      continue;
    }

    const inputPath = verifyOnly ? null : resolveInputPath(key, rawDir, mergedDir);
    if (!inputPath) {
      // If an already-optimized GLB exists in public/models/, inspect & validate it directly!
      if (fs.existsSync(outPath)) {
        const validation = dryRun ? { passed: true, errors: 0, warnings: 0 } : validateGlb(outPath);
        const telemetry = dryRun ? null : await inspectGlb(outPath);
        if (!validation.passed) batchFailCount += 1;

        const expectedClips = assetDef.clips || [];
        const missingClips = telemetry
          ? expectedClips.filter((c) => !telemetry.clipNames.includes(c))
          : [];

        manifestAssets[key] = {
          ...prevEntry,
          ...provEntry,
          key,
          url: assetDef.url,
          labelTr: assetDef.labelTr,
          tier: assetDef.tier,
          category: assetDef.category,
          role: assetDef.role,
          world: assetDef.world,
          targetHeight: assetDef.targetHeight,
          rigged: assetDef.rigged,
          rigType: assetDef.rigType || null,
          pbrProfile: assetDef.pbrProfile,
          optimizeTextureSize: assetDef.optimizeTextureSize,
          expectedClips,
          missingClips,
          status: validation.passed ? 'ready' : 'validation_failed',
          optimizedPath: path.relative(PROJECT_ROOT, outPath),
          optimizedBytes: telemetry ? telemetry.bytes : prevEntry.optimizedBytes,
          telemetry,
          validation,
        };
        continue;
      }

      manifestAssets[key] = {
        ...prevEntry,
        ...provEntry,
        key,
        url: assetDef.url,
        tier: assetDef.tier,
        category: assetDef.category,
        role: assetDef.role,
        targetHeight: assetDef.targetHeight,
        rigged: assetDef.rigged,
        rigType: assetDef.rigType || null,
        pbrProfile: assetDef.pbrProfile,
        expectedClips: assetDef.clips || [],
        status: 'pending_raw_glb',
      };
      continue;
    }

    const rawBytes = fs.statSync(inputPath).size;
    const args = buildOptimizeArgs(assetDef, inputPath, outPath);

    if (dryRun) {
      console.log(`[optimize-glbs] DRY-RUN ${key}: gltf-transform ${args.join(' ')}`);
      continue;
    }

    console.log(
      `[optimize-glbs] Optimizing Tier ${assetDef.tier} ${key} (${(rawBytes / 1024).toFixed(1)} KB) -> ${path.relative(PROJECT_ROOT, outPath)}`
    );
    const optRes = runGltfTransform(args);
    if (optRes.status !== 0 || optRes.error || !fs.existsSync(outPath)) {
      console.error(`[optimize-glbs] ERROR optimizing ${key}:\n${optRes.stdout}\n${optRes.stderr}`);
      batchFailCount += 1;
      manifestAssets[key] = {
        ...prevEntry,
        ...provEntry,
        key,
        url: assetDef.url,
        tier: assetDef.tier,
        status: 'optimize_failed',
        error: (optRes.stderr || optRes.stdout || String(optRes.error)).trim().slice(0, 600),
      };
      continue;
    }

    const validation = validateGlb(outPath);
    const telemetry = await inspectGlb(outPath);
    const reductionPct = rawBytes > 0 ? Number((((rawBytes - telemetry.bytes) / rawBytes) * 100).toFixed(1)) : 0;

    if (!validation.passed) {
      batchFailCount += 1;
      console.error(`[optimize-glbs] VALIDATION FAILED for ${key}:`, validation.issues);
    }

    const expectedClips = assetDef.clips || [];
    const missingClips = expectedClips.filter((c) => !telemetry.clipNames.includes(c));

    const deltaSign = reductionPct >= 0 ? `-${reductionPct}%` : `+${Math.abs(reductionPct)}%`;
    console.log(
      `[optimize-glbs] ✓ ${key}: ${telemetry.sizeKB} KB (${deltaSign}) | ${telemetry.triangles.toLocaleString()} tris | ` +
        `bones=${telemetry.boneCount} | clips=${telemetry.animationCount}/${expectedClips.length} | ` +
        `tex=${telemetry.textures.map((t) => `${t.width}x${t.height} ${t.mimeType.replace('image/', '')}`).join(', ') || 'none'} | ` +
        `validate=${validation.passed ? 'PASS' : 'FAIL'}` +
        (missingClips.length ? ` | MISSING CLIPS: [${missingClips.join(', ')}]` : '')
    );

    manifestAssets[key] = {
      ...prevEntry,
      ...provEntry,
      key,
      url: assetDef.url,
      labelTr: assetDef.labelTr,
      tier: assetDef.tier,
      category: assetDef.category,
      role: assetDef.role,
      world: assetDef.world,
      targetHeight: assetDef.targetHeight,
      rigged: assetDef.rigged,
      rigType: assetDef.rigType || null,
      pbrProfile: assetDef.pbrProfile,
      optimizeTextureSize: assetDef.optimizeTextureSize,
      expectedClips,
      missingClips,
      status: validation.passed ? 'ready' : 'validation_failed',
      sourcePath: path.relative(PROJECT_ROOT, inputPath),
      optimizedPath: path.relative(PROJECT_ROOT, outPath),
      rawBytes,
      optimizedBytes: telemetry.bytes,
      reductionPct,
      mergeReport: mergeResults[key] || prevEntry.mergeReport || null,
      telemetry,
      validation,
    };
  }

  // Aggregate summary telemetry across ALL 16 assets in manifest
  let totalBytes = 0;
  let totalTriangles = 0;
  let totalBones = 0;
  let totalClips = 0;
  let readyCount = 0;
  let totalValidatedPass = 0;
  let totalValidatedFail = 0;

  for (const key of ASSET_KEYS) {
    const entry = manifestAssets[key];
    if (entry?.status === 'ready') readyCount += 1;
    if (entry?.validation) {
      if (entry.validation.passed) totalValidatedPass += 1;
      else totalValidatedFail += 1;
    }
    if (entry?.telemetry) {
      totalBytes += entry.telemetry.bytes || 0;
      totalTriangles += entry.telemetry.triangles || 0;
      totalBones += entry.telemetry.boneCount || 0;
      totalClips += entry.telemetry.animationCount || 0;
    }
  }

  const manifest = {
    schemaVersion: '2.0.0',
    project: 'dnd-mirror-realms',
    generatedAt: new Date().toISOString(),
    pipeline: {
      compression: 'EXT_meshopt_compression',
      textureFormat: 'image/webp (EXT_texture_webp)',
      validator: '@gltf-transform/cli validate (Khronos glTF-Validator)',
    },
    summary: {
      totalExpectedAssets: ASSET_KEYS.length,
      readyAssets: readyCount,
      pendingAssets: ASSET_KEYS.length - readyCount,
      validationPassed: totalValidatedPass,
      validationFailed: totalValidatedFail,
      totalBytes,
      totalMB: Number((totalBytes / (1024 * 1024)).toFixed(2)),
      totalTriangles,
      totalBones,
      totalClips,
    },
    assets: manifestAssets,
  };

  if (!dryRun) {
    fs.writeFileSync(manifestOutPath, `${JSON.stringify(manifest, null, 2)}\n`, 'utf8');
    console.log(
      `\n[optimize-glbs] Manifest written -> ${path.relative(PROJECT_ROOT, manifestOutPath)}\n` +
        `  Ready: ${readyCount}/${ASSET_KEYS.length} | Validated: ${totalValidatedPass} pass, ${totalValidatedFail} fail | ` +
        `Bundle: ${manifest.summary.totalMB} MB | Tris: ${totalTriangles.toLocaleString()} | Clips: ${totalClips}`
    );
  }

  if (batchFailCount > 0) {
    throw new Error(`${batchFailCount} GLB(s) failed optimization or glTF validation.`);
  }

  return manifest;
}

function parseCliArgs(argv) {
  const opts = {
    rawDir: path.join(PROJECT_ROOT, 'raw_models'),
    mergedDir: path.join(PROJECT_ROOT, 'raw_models', '_merged'),
    outDir: path.join(PROJECT_ROOT, 'public', 'models'),
    manifestOutPath: path.join(PROJECT_ROOT, 'docs', 'meshy-assets-manifest.json'),
    onlyKeys: null,
    skipMerge: false,
    verifyOnly: false,
    dryRun: false,
  };

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--raw-dir' && argv[i + 1]) opts.rawDir = path.resolve(argv[++i]);
    else if (arg === '--merged-dir' && argv[i + 1]) opts.mergedDir = path.resolve(argv[++i]);
    else if (arg === '--out-dir' && argv[i + 1]) opts.outDir = path.resolve(argv[++i]);
    else if (arg === '--manifest' && argv[i + 1]) opts.manifestOutPath = path.resolve(argv[++i]);
    else if (arg === '--only' && argv[i + 1]) {
      opts.onlyKeys = argv[++i]
        .split(',')
        .map((s) => s.trim())
        .filter(Boolean);
    } else if (arg === '--skip-merge') opts.skipMerge = true;
    else if (arg === '--verify-only') opts.verifyOnly = true;
    else if (arg === '--dry-run') opts.dryRun = true;
  }
  return opts;
}

if (process.argv[1] && path.resolve(process.argv[1]) === __filename) {
  const opts = parseCliArgs(process.argv.slice(2));
  runOptimizePipeline(opts).catch((err) => {
    console.error('[optimize-glbs] Pipeline error:', err?.message || err);
    process.exitCode = 1;
  });
}
