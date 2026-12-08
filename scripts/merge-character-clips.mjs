#!/usr/bin/env node
/**
 * scripts/merge-character-clips.mjs
 *
 * Build-time GLB skeletal animation clip merger for D&D: Ayna Diyarları.
 * Merges a base rigged GLB (Character_output.glb / <key>_base.glb) + free
 * walking/running GLBs + individual or batched animate_model GLBs into ONE
 * self-contained GLB per character with:
 *   - Canonical clip names matching src/data/gameConfig.js (ASSETS[key].clips)
 *   - Bone-name normalization across Mixamo / MeshyRig / Blender prefixes
 *   - In-place Hips XZ root-motion drift stripping (preserving Y hip bounce,
 *     supporting LINEAR, STEP, and CUBICSPLINE samplers)
 *
 * Usage:
 *   node scripts/merge-character-clips.mjs [--raw-dir raw_models] [--out-dir raw_models/_merged] [--only hero_battlemage]
 *   node scripts/merge-character-clips.mjs --manifest raw_models/clip-plan.json
 */

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { NodeIO } from '@gltf-transform/core';
import { ALL_EXTENSIONS } from '@gltf-transform/extensions';
import { MeshoptDecoder, MeshoptEncoder } from 'meshoptimizer';
import { ASSETS } from '../src/data/gameConfig.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const PROJECT_ROOT = path.resolve(__dirname, '..');

/**
 * Matches root/pelvis bones across Mixamo, MeshyRig, and quadruped skeletons.
 */
export const CANONICAL_HIPS =
  /^(mixamorig\d*[:_]?Hips|Hips|pelvis|Root|root|hips|Bone_Pelvis|Root_M|CG|Bip01_Pelvis|Armature_Hips)$/i;

/**
 * Clips whose horizontal XZ root drift must be stripped so gameplay physics
 * owns horizontal translation while preserving vertical Y hip bounce.
 */
export const STRIP_XZ_CLIPS = new Set([
  'Walk',
  'Run',
  'Dash',
  'Jump',
  'HitReact',
  'Knockback',
  'Pounce',
  'LeapSlam',
  'WhirlwindSpin',
]);

/**
 * Normalizes a skeleton node/bone name across Armature/Mixamo/Blender exports.
 * Keeps `mixamorig` prefix normalized so Mixamo bones match deterministically.
 */
export function normalizeBone(name = '') {
  return String(name)
    .replace(/^Armature[|/:._-]?/i, '')
    .replace(/^mixamorig\d*[:_]?/i, 'mixamorig')
    .replace(/\.\d+$/, '')
    .replace(/[\s:_-]+/g, '')
    .toLowerCase();
}

/**
 * Strips `mixamorig` prefix as a secondary bone-matching fallback when a clip
 * and base skeleton differ only by Mixamo prefixing.
 */
export function stripMixamoPrefix(normalizedName = '') {
  return normalizedName.replace(/^mixamorig/, '');
}

let _sharedIoPromise = null;
async function getIo() {
  if (!_sharedIoPromise) {
    _sharedIoPromise = (async () => {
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
  return _sharedIoPromise;
}

/**
 * Finds the root-most joint node(s) of all skins in a glTF Document so quadruped
 * rigs with custom pelvis bone names still have XZ root drift stripped cleanly.
 */
function collectSkinRootNodes(doc) {
  const skinRoots = new Set();
  for (const skin of doc.getRoot().listSkins()) {
    const joints = skin.listJoints();
    const jointSet = new Set(joints);
    for (const joint of joints) {
      const parent = joint.getParentNode();
      if (!parent || !jointSet.has(parent)) {
        skinRoots.add(joint);
      }
    }
    const explicitSkeleton = skin.getSkeleton();
    if (explicitSkeleton) {
      skinRoots.add(explicitSkeleton);
    }
  }
  return skinRoots;
}

/**
 * Sanitizes animation keyframe timestamps (clamps negative timestamps to 0 and
 * guarantees monotonically non-decreasing input times).
 */
function sanitizeInputTimes(rawArray) {
  const arr = rawArray.slice();
  if (arr.length === 0) return arr;
  let prev = Math.max(0, Number.isFinite(arr[0]) ? arr[0] : 0);
  arr[0] = prev;
  for (let i = 1; i < arr.length; i++) {
    let t = Number.isFinite(arr[i]) ? arr[i] : prev;
    if (t < prev) t = prev;
    arr[i] = t;
    prev = t;
  }
  return arr;
}

/**
 * Strips horizontal XZ translation drift from a Hips/Pelvis translation track
 * while preserving vertical Y bounce across LINEAR, STEP, and CUBICSPLINE modes.
 */
function stripHorizontalDrift(outArray, interpolation) {
  if (interpolation === 'CUBICSPLINE') {
    // 3 vec3s per keyframe: [inTangent(3), value(3), outTangent(3)] => stride 9
    if (outArray.length < 9) return;
    const x0 = outArray[3];
    const z0 = outArray[5];
    for (let i = 0; i + 8 < outArray.length; i += 9) {
      // Zero XZ tangents
      outArray[i] = 0;
      outArray[i + 2] = 0;
      // Lock XZ value to frame-0
      outArray[i + 3] = x0;
      outArray[i + 5] = z0;
      // Zero XZ out-tangents
      outArray[i + 6] = 0;
      outArray[i + 8] = 0;
    }
    return;
  }

  // LINEAR or STEP: 1 vec3 per keyframe => stride 3
  if (outArray.length < 3) return;
  const x0 = outArray[0];
  const z0 = outArray[2];
  for (let i = 0; i + 2 < outArray.length; i += 3) {
    outArray[i] = x0;
    outArray[i + 2] = z0;
  }
}

/**
 * Merges a base rigged GLB and an ordered list of clip source GLBs into a single GLB.
 *
 * @param {object} params
 * @param {string} params.basePath - Path to base rigged GLB (bind pose + skeleton + mesh + textures).
 * @param {Array<{ filePath: string, renameMap?: string[] }>} params.clipSources - Source clip GLBs & canonical names.
 * @param {string} params.outPath - Destination merged GLB path.
 * @param {Set<string>} [params.stripXzClips=STRIP_XZ_CLIPS] - Clip names to strip XZ hip drift from.
 * @param {boolean} [params.keepBaseAnimations=false] - Preserve existing animations on base if no clipSources provided.
 * @returns {Promise<{ outPath: string, clips: Array<{ name: string, durationSec: number, channels: number, strippedXZ: boolean }>, boneCount: number, unmatchedBones: string[] }>}
 */
export async function mergeCharacterGlb({
  basePath,
  clipSources = [],
  outPath,
  stripXzClips = STRIP_XZ_CLIPS,
  keepBaseAnimations = false,
}) {
  const io = await getIo();
  const baseDoc = await io.read(basePath);
  const root = baseDoc.getRoot();
  const baseBuffer = root.listBuffers()[0] || baseDoc.createBuffer();

  // Build multi-tier lookup from bone/node name -> base Document Node
  const exactNodeMap = new Map();
  const normNodeMap = new Map();
  const bareNodeMap = new Map();

  for (const node of root.listNodes()) {
    const name = node.getName();
    if (!name) continue;
    if (!exactNodeMap.has(name)) exactNodeMap.set(name, node);
    const norm = normalizeBone(name);
    if (norm && !normNodeMap.has(norm)) normNodeMap.set(norm, node);
    const bare = stripMixamoPrefix(norm);
    if (bare && !bareNodeMap.has(bare)) bareNodeMap.set(bare, node);
  }

  const skinRootNodes = collectSkinRootNodes(baseDoc);
  const boneSet = new Set();
  for (const skin of root.listSkins()) {
    for (const joint of skin.listJoints()) boneSet.add(joint);
  }

  const resolveBaseNode = (srcName) => {
    if (!srcName) return null;
    if (exactNodeMap.has(srcName)) return exactNodeMap.get(srcName);
    const norm = normalizeBone(srcName);
    if (normNodeMap.has(norm)) return normNodeMap.get(norm);
    const bare = stripMixamoPrefix(norm);
    if (bareNodeMap.has(bare)) return bareNodeMap.get(bare);
    return null;
  };

  // Clear stray bind-pose animations on base when merging fresh clip sources
  if (clipSources.length > 0 && !keepBaseAnimations) {
    for (const anim of root.listAnimations()) {
      anim.dispose();
    }
  }

  const addedClipNames = new Set(root.listAnimations().map((a) => a.getName()));
  const clipReports = [];
  const unmatchedBones = new Set();

  for (const src of clipSources) {
    if (!src?.filePath || !fs.existsSync(src.filePath)) {
      console.warn(`[merge-clips] Missing clip source skipped: ${src?.filePath}`);
      continue;
    }

    const clipDoc = await io.read(src.filePath);
    const srcAnims = clipDoc.getRoot().listAnimations();

    if (srcAnims.length === 0) {
      console.warn(`[merge-clips] Clip GLB has 0 animations: ${src.filePath}`);
      continue;
    }

    const renameMap = Array.isArray(src.renameMap) ? src.renameMap : [];

    srcAnims.forEach((srcAnim, idx) => {
      const rawName = renameMap[idx] || (srcAnims.length === 1 && renameMap[0]) || srcAnim.getName() || `Clip_${idx}`;
      // Deduplicate if the same canonical clip name was provided twice
      if (addedClipNames.has(rawName)) {
        const existing = root.listAnimations().find((a) => a.getName() === rawName);
        if (existing) existing.dispose();
      }
      addedClipNames.add(rawName);

      const newAnim = baseDoc.createAnimation(rawName);
      const shouldStripXZ = stripXzClips.has(rawName);
      let channelCount = 0;
      let maxTime = 0;
      let strippedXZ = false;

      for (const ch of srcAnim.listChannels()) {
        const srcNode = ch.getTargetNode();
        const targetPath = ch.getTargetPath(); // 'translation' | 'rotation' | 'scale' | 'weights'
        if (!srcNode || !targetPath) continue;

        const srcNodeName = srcNode.getName();
        const baseNode = resolveBaseNode(srcNodeName);
        if (!baseNode) {
          unmatchedBones.add(srcNodeName);
          continue;
        }

        const srcSampler = ch.getSampler();
        if (!srcSampler) continue;
        const inAcc = srcSampler.getInput();
        const outAcc = srcSampler.getOutput();
        if (!inAcc || !outAcc) continue;

        const rawIn = inAcc.getArray();
        const rawOut = outAcc.getArray();
        if (!rawIn || !rawOut || rawIn.length === 0 || rawOut.length === 0) continue;

        const inArray = sanitizeInputTimes(rawIn);
        const outArray = rawOut.slice();
        const interpolation = srcSampler.getInterpolation() || 'LINEAR';

        const lastTime = inArray[inArray.length - 1];
        if (Number.isFinite(lastTime) && lastTime > maxTime) {
          maxTime = lastTime;
        }

        const isHipsBone =
          CANONICAL_HIPS.test(srcNodeName) ||
          CANONICAL_HIPS.test(baseNode.getName()) ||
          skinRootNodes.has(baseNode);

        if (shouldStripXZ && targetPath === 'translation' && isHipsBone) {
          stripHorizontalDrift(outArray, interpolation);
          strippedXZ = true;
        }

        const newIn = baseDoc
          .createAccessor()
          .setType(inAcc.getType())
          .setArray(inArray)
          .setNormalized(inAcc.getNormalized())
          .setBuffer(baseBuffer);

        const newOut = baseDoc
          .createAccessor()
          .setType(outAcc.getType())
          .setArray(outArray)
          .setNormalized(outAcc.getNormalized())
          .setBuffer(baseBuffer);

        const newSampler = baseDoc
          .createAnimationSampler()
          .setInput(newIn)
          .setOutput(newOut)
          .setInterpolation(interpolation);

        const newChannel = baseDoc
          .createAnimationChannel()
          .setTargetNode(baseNode)
          .setTargetPath(targetPath)
          .setSampler(newSampler);

        newAnim.addSampler(newSampler).addChannel(newChannel);
        channelCount += 1;
      }

      if (channelCount === 0) {
        newAnim.dispose();
        addedClipNames.delete(rawName);
        console.warn(`[merge-clips] Dropped empty clip "${rawName}" from ${path.basename(src.filePath)} (0 matched channels)`);
      } else {
        clipReports.push({
          name: rawName,
          durationSec: Number(maxTime.toFixed(3)),
          channels: channelCount,
          strippedXZ,
        });
      }
    });
  }

  // If no external clipSources were provided, still strip XZ drift on any existing
  // locomotion clips in baseDoc and report them cleanly.
  if (clipSources.length === 0) {
    for (const anim of root.listAnimations()) {
      const name = anim.getName();
      const shouldStripXZ = stripXzClips.has(name);
      let maxTime = 0;
      let strippedXZ = false;
      const channels = anim.listChannels();
      for (const ch of channels) {
        const sampler = ch.getSampler();
        const inAcc = sampler?.getInput();
        const outAcc = sampler?.getOutput();
        if (inAcc?.getArray()?.length) {
          const t = inAcc.getArray()[inAcc.getArray().length - 1];
          if (Number.isFinite(t) && t > maxTime) maxTime = t;
        }
        const node = ch.getTargetNode();
        if (
          shouldStripXZ &&
          ch.getTargetPath() === 'translation' &&
          node &&
          (CANONICAL_HIPS.test(node.getName()) || skinRootNodes.has(node)) &&
          outAcc?.getArray()
        ) {
          const outArr = outAcc.getArray().slice();
          stripHorizontalDrift(outArr, sampler.getInterpolation() || 'LINEAR');
          outAcc.setArray(outArr);
          strippedXZ = true;
        }
      }
      clipReports.push({
        name,
        durationSec: Number(maxTime.toFixed(3)),
        channels: channels.length,
        strippedXZ,
      });
    }
  }

  fs.mkdirSync(path.dirname(outPath), { recursive: true });
  await io.write(outPath, baseDoc);

  return {
    outPath,
    clips: clipReports,
    boneCount: boneSet.size,
    unmatchedBones: Array.from(unmatchedBones),
  };
}

/**
 * Infers canonical clip name(s) from a staged GLB filename using ASSETS[key] metadata.
 * Supports:
 *   - walking.glb / walk.glb / <key>_walking.glb -> ['Walk']
 *   - running.glb / run.glb / <key>_running.glb -> ['Run']
 *   - Idle.glb / LightAttack1.glb / <key>_LightAttack1.glb -> exact canonical clip name
 *   - action_219.glb / 219_Right-hand_Sword_Slash.glb -> matched via clipActionIds
 *   - batch_0_89_158.glb -> ['Idle', 'CombatIdle', 'Dash'] (ordered by IDs in filename)
 */
export function inferClipRenameMap(assetKey, fileName) {
  const def = ASSETS[assetKey];
  const stem = path
    .basename(fileName, path.extname(fileName))
    .replace(new RegExp(`^${assetKey}[_-]?`, 'i'), '');
  const lower = stem.toLowerCase();

  if (/^(walk|walking|free[_-]?walk(ing)?)$/i.test(lower)) return ['Walk'];
  if (/^(run|running|free[_-]?run(ning)?)$/i.test(lower)) return ['Run'];

  if (def?.clips) {
    // 1. Direct case-insensitive / separator-stripped match against canonical clip names
    const compact = lower.replace(/[\s_-]+/g, '');
    for (const clipName of def.clips) {
      if (clipName.toLowerCase() === lower || clipName.toLowerCase() === compact) {
        return [clipName];
      }
    }
  }

  // 2. Action-ID match (single or multi-ID batch like batch_0_89_158.glb or action_219.glb)
  if (def?.clipActionIds) {
    const idToClip = new Map();
    for (const [clipName, actionId] of Object.entries(def.clipActionIds)) {
      idToClip.set(String(actionId), clipName);
    }

    const numericTokens = stem.match(/\d+/g) || [];
    const matched = [];
    for (const tok of numericTokens) {
      if (idToClip.has(tok) && !matched.includes(idToClip.get(tok))) {
        matched.push(idToClip.get(tok));
      }
    }
    if (matched.length > 0) return matched;

    // 3. Substring match against canonical clip names (longest match first)
    const sortedClips = [...(def.clips || [])].sort((a, b) => b.length - a.length);
    for (const clipName of sortedClips) {
      if (compactContains(lower, clipName.toLowerCase())) {
        return [clipName];
      }
    }
  }

  return [stem];
}

function compactContains(haystack, needle) {
  return haystack.replace(/[\s_-]+/g, '').includes(needle.replace(/[\s_-]+/g, ''));
}

/**
 * Discovers base rigged GLB and clip GLBs for a rigged character asset under rawDir.
 * Supports both per-character folders (`raw_models/<key>/...`) and flat files
 * (`raw_models/<key>_base.glb`, `raw_models/<key>_Idle.glb`, etc.).
 */
export function discoverCharacterSources(assetKey, rawDir) {
  const charDir = path.join(rawDir, assetKey);
  const clipSources = [];
  let basePath = null;

  const isBaseFile = (fileName) => {
    const stem = path.basename(fileName, path.extname(fileName)).toLowerCase();
    return (
      stem === 'base' ||
      stem === 'rig' ||
      stem === 'character_output' ||
      stem === assetKey.toLowerCase() ||
      stem === `${assetKey.toLowerCase()}_base` ||
      stem === `${assetKey.toLowerCase()}_rig` ||
      stem === `${assetKey.toLowerCase()}_rigged`
    );
  };

  if (fs.existsSync(charDir) && fs.statSync(charDir).isDirectory()) {
    const entries = fs
      .readdirSync(charDir)
      .filter((f) => f.toLowerCase().endsWith('.glb'))
      .sort();

    for (const file of entries) {
      const full = path.join(charDir, file);
      if (isBaseFile(file)) {
        if (!basePath) basePath = full;
      } else {
        clipSources.push({
          filePath: full,
          renameMap: inferClipRenameMap(assetKey, file),
        });
      }
    }

    // Also check a `clips/` subdirectory inside `raw_models/<key>/clips/`
    const nestedClipsDir = path.join(charDir, 'clips');
    if (fs.existsSync(nestedClipsDir) && fs.statSync(nestedClipsDir).isDirectory()) {
      const nested = fs
        .readdirSync(nestedClipsDir)
        .filter((f) => f.toLowerCase().endsWith('.glb'))
        .sort();
      for (const file of nested) {
        clipSources.push({
          filePath: path.join(nestedClipsDir, file),
          renameMap: inferClipRenameMap(assetKey, file),
        });
      }
    }
  }

  // Check flat files in rawDir: `<key>_base.glb`, `<key>.glb`, `<key>_<clip>.glb`
  if (fs.existsSync(rawDir)) {
    const flatFiles = fs
      .readdirSync(rawDir)
      .filter((f) => f.toLowerCase().endsWith('.glb'))
      .sort();

    const prefix = `${assetKey.toLowerCase()}_`;
    for (const file of flatFiles) {
      const lower = file.toLowerCase();
      const full = path.join(rawDir, file);
      if (isBaseFile(file)) {
        if (!basePath) basePath = full;
      } else if (lower.startsWith(prefix)) {
        clipSources.push({
          filePath: full,
          renameMap: inferClipRenameMap(assetKey, file),
        });
      }
    }
  }

  // Fallback: if no explicit base GLB was staged, promote Walk or first clip GLB as base
  // (all Meshy animate_model / walking GLBs carry the exact same rigged mesh & textures!)
  if (!basePath && clipSources.length > 0) {
    const walkIdx = clipSources.findIndex((c) => c.renameMap?.[0] === 'Walk');
    basePath = clipSources[walkIdx >= 0 ? walkIdx : 0].filePath;
  }

  // Order clips deterministically according to ASSETS[key].clips order
  const canonicalOrder = ASSETS[assetKey]?.clips || [];
  clipSources.sort((a, b) => {
    const ia = canonicalOrder.indexOf(a.renameMap?.[0]);
    const ib = canonicalOrder.indexOf(b.renameMap?.[0]);
    const ra = ia === -1 ? 999 : ia;
    const rb = ib === -1 ? 999 : ib;
    return ra - rb || a.filePath.localeCompare(b.filePath);
  });

  return { basePath, clipSources };
}

/**
 * Merges all rigged character GLBs discovered under rawDir (or specified by manifestPath)
 * into outDir (`<outDir>/<key>.glb`).
 */
export async function mergeAllCharacters({
  rawDir = path.join(PROJECT_ROOT, 'raw_models'),
  outDir = path.join(PROJECT_ROOT, 'raw_models', '_merged'),
  manifestPath = null,
  onlyKeys = null,
} = {}) {
  const results = {};
  const riggedKeys = Object.values(ASSETS)
    .filter((a) => a.rigged)
    .map((a) => a.key)
    .filter((k) => !onlyKeys || onlyKeys.includes(k));

  // Optional explicit manifest override (e.g. raw_models/clip-plan.json)
  let explicitPlan = null;
  const candidateManifest =
    manifestPath ||
    [
      path.join(rawDir, 'clip-plan.json'),
      path.join(rawDir, 'merge-plan.json'),
    ].find((p) => fs.existsSync(p));

  if (candidateManifest && fs.existsSync(candidateManifest)) {
    explicitPlan = JSON.parse(fs.readFileSync(candidateManifest, 'utf8'));
  }

  for (const key of riggedKeys) {
    let basePath = null;
    let clipSources = [];

    if (explicitPlan?.[key]) {
      const plan = explicitPlan[key];
      basePath = path.isAbsolute(plan.basePath) ? plan.basePath : path.resolve(rawDir, plan.basePath);
      clipSources = (plan.clipSources || []).map((src) => ({
        filePath: path.isAbsolute(src.filePath) ? src.filePath : path.resolve(rawDir, src.filePath),
        renameMap: src.renameMap || inferClipRenameMap(key, src.filePath),
      }));
    } else {
      const discovered = discoverCharacterSources(key, rawDir);
      basePath = discovered.basePath;
      clipSources = discovered.clipSources;
    }

    if (!basePath || !fs.existsSync(basePath)) {
      continue;
    }

    const outPath = path.join(outDir, `${key}.glb`);
    console.log(
      `[merge-clips] Merging ${key}: base=${path.relative(PROJECT_ROOT, basePath)}, clipFiles=${clipSources.length}`
    );
    const report = await mergeCharacterGlb({ basePath, clipSources, outPath });
    results[key] = report;

    const expected = ASSETS[key]?.clips || [];
    const actualNames = report.clips.map((c) => c.name);
    const missing = expected.filter((c) => !actualNames.includes(c));
    console.log(
      `[merge-clips] -> ${path.relative(PROJECT_ROOT, outPath)} | bones=${report.boneCount} | clips(${actualNames.length}): [${actualNames.join(', ')}]` +
        (missing.length ? ` | MISSING: [${missing.join(', ')}]` : ' | ALL CANONICAL CLIPS PRESENT')
    );
    if (report.unmatchedBones.length > 0) {
      console.warn(
        `[merge-clips]    Unmatched source nodes (${report.unmatchedBones.length}): ${report.unmatchedBones.slice(0, 8).join(', ')}`
      );
    }
  }

  return results;
}

function parseCliArgs(argv) {
  const args = {
    rawDir: path.join(PROJECT_ROOT, 'raw_models'),
    outDir: path.join(PROJECT_ROOT, 'raw_models', '_merged'),
    manifestPath: null,
    onlyKeys: null,
  };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--raw-dir' && argv[i + 1]) args.rawDir = path.resolve(argv[++i]);
    else if (arg === '--out-dir' && argv[i + 1]) args.outDir = path.resolve(argv[++i]);
    else if (arg === '--manifest' && argv[i + 1]) args.manifestPath = path.resolve(argv[++i]);
    else if (arg === '--only' && argv[i + 1]) {
      args.onlyKeys = argv[++i]
        .split(',')
        .map((s) => s.trim())
        .filter(Boolean);
    }
  }
  return args;
}

if (process.argv[1] && path.resolve(process.argv[1]) === __filename) {
  const opts = parseCliArgs(process.argv.slice(2));
  mergeAllCharacters(opts)
    .then((results) => {
      const count = Object.keys(results).length;
      console.log(`[merge-clips] Complete: merged ${count} character GLB(s).`);
    })
    .catch((err) => {
      console.error('[merge-clips] Failed:', err);
      process.exitCode = 1;
    });
}
