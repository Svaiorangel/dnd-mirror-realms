/**
 * Bone-name normalizer, runtime fallback clip retargeter, in-place Hips XZ
 * root-motion sanitizer (preserving Y hip bounce), Jump subclip slicer, and
 * canonical clip map builder (`Map<string, THREE.AnimationClip>`).
 *
 * Handles Meshy `mixamo` (meters), `meshyrig` (centimeters), Blender `.L/.R`,
 * and prefixed hierarchy tracks (`Armature|`, `Skeleton|`, `mixamorig:`).
 */

import * as THREE from 'three';

const AUX_BONE_PATTERN = /cape|cloak|robe|scarf|hat|tail|hair|plume|tassel|ponytail|ear/i;

/**
 * Bidirectional bone alias groups for runtime retargeting across Mixamo,
 * MeshyRig, and Blender naming conventions.
 */
const BONE_ALIAS_GROUPS = Object.freeze([
  ['hips', 'pelvis', 'hip', 'rootbone', 'cog'],
  ['spine', 'spine0', 'abdomen'],
  ['spine1', 'midspine', 'waist'],
  ['spine2', 'chest', 'upperchest', 'thorax'],
  ['neck', 'neck1'],
  ['head', 'headtop'],
  ['leftshoulder', 'shoulderl', 'claviclel', 'lshoulder'],
  ['rightshoulder', 'shoulderr', 'clavicler', 'rshoulder'],
  ['leftarm', 'upperarml', 'arml', 'lupperarm', 'larm'],
  ['rightarm', 'upperarmr', 'armr', 'rupperarm', 'rarm'],
  ['leftforearm', 'forearml', 'lowerarml', 'lforearm', 'elbow_l'],
  ['rightforearm', 'forearmr', 'lowerarmr', 'rforearm', 'elbow_r'],
  ['lefthand', 'handl', 'wristl', 'lhand', 'lwrist'],
  ['righthand', 'handr', 'wristr', 'rhand', 'rwrist'],
  ['leftupleg', 'thighl', 'uplegl', 'lthigh', 'lupleg'],
  ['rightupleg', 'thighr', 'uplegr', 'rthigh', 'rupleg'],
  ['leftleg', 'shinl', 'calfl', 'legl', 'lshin', 'lleg'],
  ['rightleg', 'shinr', 'calfr', 'legr', 'rshin', 'rleg'],
  ['leftfoot', 'footl', 'anklel', 'lfoot'],
  ['rightfoot', 'footr', 'ankler', 'rfoot'],
  ['lefttoebase', 'toel', 'toesl', 'balll'],
  ['righttoebase', 'toer', 'toesr', 'ballr'],
]);

/** @type {Map<string, readonly string[]>} */
const ALIAS_LOOKUP = new Map();
for (let i = 0; i < BONE_ALIAS_GROUPS.length; i++) {
  const group = BONE_ALIAS_GROUPS[i];
  for (let j = 0; j < group.length; j++) {
    ALIAS_LOOKUP.set(group[j], group);
  }
}

/**
 * Ordered regex matchers mapping raw Meshy/Mixamo clip names (including
 * literal Meshy typos such as "Mage Soell Cast" and "Combat Idel") to
 * canonical state keys.
 */
const CANONICAL_CLIP_MATCHERS = Object.freeze([
  // Hero & shared locomotion / combat
  { key: 'CombatIdle', pattern: /combat.?id[el]{2}|fight.?id[el]{2}|guard.?id[el]{2}|battle.?stance/i },
  { key: 'Idle', pattern: /^idle\b|^idle\d+$|stand.?idle|breath|leopard.?idle|wolf.?idle/i },
  { key: 'Walk', pattern: /^walk\b|walking|casual.?walk|quick.?walk|stride|leopard.?walk/i },
  { key: 'Run', pattern: /^run\b|running|run.?fast|sprint|jog|leopard.?run/i },
  { key: 'Dash', pattern: /^dash\b|sprint.?dash|roll.?dodge|dodge.?roll|dodge|evade/i },
  { key: 'JumpStart', pattern: /^jump.?start|jump.?takeoff|jump.?launch/i },
  { key: 'JumpAir', pattern: /^jump.?air|jump.?loop|fall.?loop|in.?air/i },
  { key: 'Land', pattern: /^land\b|jump.?land|landing/i },
  { key: 'Jump', pattern: /^jump\b|regular.?jump|jump.?run|run.?and.?jump/i },
  { key: 'LightAttack3', pattern: /^light.?attack.?3|charged.?upward|upward.?slash|triple.?combo|finisher/i },
  { key: 'LightAttack2', pattern: /^light.?attack.?2|left.?slash|double.?combo|weapon.?combo.?2/i },
  { key: 'LightAttack1', pattern: /^light.?attack.?1|right.?hand.?sword|sword.?slash|^slash\b/i },
  { key: 'SpellCharged', pattern: /^spell.?charged|charged.?s[oe]ell|charged.?cast|mirror.?channel/i },
  { key: 'SpellCast', pattern: /^spell.?cast|mage.?s[oe]ell|s[oe]ell.?cast|cast.?spell/i },
  { key: 'MirrorChannel', pattern: /^mirror.?channel|portal.?shift|relic.?raise/i },
  { key: 'ShieldBreakStagger', pattern: /^shield.?break|stagger/i },
  { key: 'Phase2Roar', pattern: /^phase.?2.?roar|chest.?pound|taunt|rage/i },
  { key: 'GroundSlam', pattern: /^ground.?slam|charged.?ground|stomp/i },
  { key: 'LeapSlam', pattern: /^leap.?slam|jump.?and.?slam|jump.?attack/i },
  { key: 'WhirlwindSpin', pattern: /^whirlwind|axe.?spin|blade.?spin/i },
  { key: 'SummonCast', pattern: /^summon/i },
  { key: 'Cleave', pattern: /^cleave\b|charged.?slash/i },
  { key: 'AttackFlurry', pattern: /^attack.?flurry|flurry/i },
  { key: 'Attack1', pattern: /^attack.?1|^attack\b/i },
  { key: 'Pounce', pattern: /^pounce|leopard.?pounce/i },
  { key: 'TailWhip', pattern: /^tail.?whip/i },
  { key: 'Roar', pattern: /^roar|howl/i },
  { key: 'Knockback', pattern: /^knockback|behit.?flyup|fly.?up/i },
  { key: 'HitReact', pattern: /^hit.?react|hit.?reaction|behit|cower|hurt|flinch/i },
  { key: 'Death', pattern: /^death\b|^dead\b|dying|fall.?dead|leopard.?death/i },
  { key: 'VictoryCheer', pattern: /^victory.?cheer|cheer.?with.?both/i },
  { key: 'Victory', pattern: /^victory\b|celebrat|cheer/i },
  { key: 'Wave', pattern: /^wave\b|big.?wave|hello/i },
  { key: 'Talk', pattern: /^talk\b|chat|speak/i },
  { key: 'Encourage', pattern: /^encourage|motivational/i },
  { key: 'Interact', pattern: /^interact\b|open.?chest/i },
]);

const _tmpWorldQuat = new THREE.Quaternion();
const _tmpInvQuat = new THREE.Quaternion();
const _tmpLocalUp = new THREE.Vector3();

/**
 * Normalize a raw bone or track node name across Mixamo, MeshyRig, and Blender rigs.
 * Strips path/hierarchy prefixes (`Armature|`, `mixamorig:`, `meshyrig_`) and
 * zero-padded digit suffixes (`Spine01` -> `spine1`).
 *
 * @param {string} rawName
 * @returns {string}
 */
export function normalizeBoneKey(rawName) {
  if (!rawName || typeof rawName !== 'string') return '';

  let s = rawName.trim();
  const pipeIdx = s.lastIndexOf('|');
  if (pipeIdx !== -1) s = s.slice(pipeIdx + 1);
  const slashIdx = s.lastIndexOf('/');
  if (slashIdx !== -1) s = s.slice(slashIdx + 1);

  // Strip known rig/armature prefixes repeatedly in case of nested prefixes
  let prev = '';
  while (s !== prev) {
    prev = s;
    s = s
      .replace(/^mixamorig\d*[:_.-]?/i, '')
      .replace(/^meshyrig\d*[:_.-]?/i, '')
      .replace(/^armature[:_.-]?/i, '')
      .replace(/^skeleton[:_.-]?/i, '')
      .replace(/^bip01[:_.-]?/i, '')
      .replace(/^def[:_.-]?/i, '');
  }

  // Strip non-alphanumeric chars and normalize zero-padded indices (spine01 -> spine1)
  s = s.replace(/[^a-z0-9]/gi, '').toLowerCase();
  s = s.replace(/([a-z])0+(\d)/g, '$1$2');
  return s;
}

/**
 * Parse a Three.js KeyframeTrack name into its target node name and property path.
 * Supports `NodeName.position`, `Armature|mixamorigHips.quaternion`, and
 * `.bones[mixamorigRightHand].quaternion`.
 *
 * @param {string} trackName
 * @returns {{ nodeName: string, property: string, isBonesBinding: boolean } | null}
 */
export function parseTrackName(trackName) {
  if (!trackName || typeof trackName !== 'string') return null;

  const bonesMatch = /^\.bones\[([^\]]+)\]\.(.+)$/.exec(trackName);
  if (bonesMatch) {
    return {
      nodeName: bonesMatch[1],
      property: bonesMatch[2],
      isBonesBinding: true,
    };
  }

  const lastDot = trackName.lastIndexOf('.');
  if (lastDot <= 0 || lastDot >= trackName.length - 1) {
    return null;
  }

  return {
    nodeName: trackName.slice(0, lastDot),
    property: trackName.slice(lastDot + 1),
    isBonesBinding: false,
  };
}

/**
 * Find the first bone in `root` matching a RegExp or string pattern.
 * Matches the `08-meshy-asset-plan.md` §5.4 rig socket helper contract.
 *
 * @param {THREE.Object3D | null} root
 * @param {RegExp | string} pattern
 * @returns {THREE.Object3D | null}
 */
export function findRigSocketBone(root, pattern) {
  if (!root || !pattern) return null;
  const regex = pattern instanceof RegExp ? pattern : new RegExp(pattern, 'i');
  let foundBone = null;
  let foundNode = null;

  root.traverse((obj) => {
    if (foundBone) return;
    if (obj.isBone && regex.test(obj.name)) {
      foundBone = obj;
    } else if (!foundNode && obj.name && regex.test(obj.name)) {
      foundNode = obj;
    }
  });

  return foundBone || foundNode;
}

/**
 * Inspect a character root and construct a canonical bone map + semantic landmark
 * bone handles (`hipsBone`, `headBone`, `neckBone`, `spine2Bone`, `leftFootBone`,
 * `rightFootBone`, `rightHandBone`, `auxBones`).
 *
 * @param {THREE.Object3D | null} root
 */
export function buildBoneMap(root) {
  /** @type {Map<string, THREE.Object3D>} */
  const boneByKey = new Map();
  /** @type {Map<string, THREE.Object3D>} */
  const nodeByKey = new Map();
  /** @type {Map<string, THREE.Object3D>} */
  const nodeByExactName = new Map();
  /** @type {THREE.Bone[]} */
  const bones = [];
  /** @type {THREE.Bone[]} */
  const auxBones = [];

  if (root) {
    root.updateMatrixWorld(true);
    root.traverse((obj) => {
      if (obj.name) {
        if (!nodeByExactName.has(obj.name)) {
          nodeByExactName.set(obj.name, obj);
        }
        const key = normalizeBoneKey(obj.name);
        if (key && !nodeByKey.has(key)) {
          nodeByKey.set(key, obj);
        }
      }
      if (obj.isBone) {
        bones.push(obj);
        const key = normalizeBoneKey(obj.name);
        if (key && !boneByKey.has(key)) {
          boneByKey.set(key, obj);
        }
        if (AUX_BONE_PATTERN.test(obj.name)) {
          auxBones.push(obj);
        }
      } else if (obj.isSkinnedMesh && obj.skeleton && Array.isArray(obj.skeleton.bones)) {
        const skelBones = obj.skeleton.bones;
        for (let i = 0; i < skelBones.length; i++) {
          const b = skelBones[i];
          if (!b) continue;
          const key = normalizeBoneKey(b.name);
          if (key && !boneByKey.has(key)) {
            boneByKey.set(key, b);
          }
        }
      }
    });
  }

  const lookup = (canonicalKey) => {
    const direct = boneByKey.get(canonicalKey) || nodeByKey.get(canonicalKey);
    if (direct) return direct;
    const aliases = ALIAS_LOOKUP.get(canonicalKey);
    if (aliases) {
      for (let i = 0; i < aliases.length; i++) {
        const hit = boneByKey.get(aliases[i]) || nodeByKey.get(aliases[i]);
        if (hit) return hit;
      }
    }
    return null;
  };

  const hipsBone = lookup('hips') || (bones.length > 0 ? bones[0] : null);
  const hipsBindPos = hipsBone ? hipsBone.position.clone() : new THREE.Vector3();

  // Determine which local axis of hipsBone aligns with world +Y (handles Armature -90° X exports)
  let hipsUpAxis = 1; // default Y
  if (hipsBone && hipsBone.parent) {
    hipsBone.parent.getWorldQuaternion(_tmpWorldQuat);
    _tmpInvQuat.copy(_tmpWorldQuat).invert();
    _tmpLocalUp.set(0, 1, 0).applyQuaternion(_tmpInvQuat);
    const ax = Math.abs(_tmpLocalUp.x);
    const ay = Math.abs(_tmpLocalUp.y);
    const az = Math.abs(_tmpLocalUp.z);
    if (az > ay && az > ax) {
      hipsUpAxis = 2;
    } else if (ax > ay && ax > az) {
      hipsUpAxis = 0;
    }
  }

  return {
    boneByKey,
    nodeByKey,
    nodeByExactName,
    bones,
    boneCount: bones.length,
    hipsBone,
    hipsBindPos,
    hipsUpAxis,
    headBone: lookup('head'),
    neckBone: lookup('neck'),
    spine2Bone: lookup('spine2') || lookup('spine1') || lookup('spine'),
    leftFootBone: lookup('leftfoot'),
    rightFootBone: lookup('rightfoot'),
    rightHandBone: lookup('righthand'),
    auxBones,
    lookup,
  };
}

/**
 * Resolve a raw track node name against a `boneMap` built by `buildBoneMap`.
 *
 * @param {string} rawNodeName
 * @param {ReturnType<typeof buildBoneMap>} boneMap
 * @returns {THREE.Object3D | null}
 */
export function resolveTargetBone(rawNodeName, boneMap) {
  if (!rawNodeName || !boneMap) return null;

  // 1. Exact node name match
  const exact = boneMap.nodeByExactName.get(rawNodeName);
  if (exact) return exact;

  // 2. Normalized bone key match
  const normKey = normalizeBoneKey(rawNodeName);
  if (!normKey) return null;

  const directBone = boneMap.boneByKey.get(normKey);
  if (directBone) return directBone;

  // 3. Bidirectional Mixamo/MeshyRig/Blender alias match
  const aliases = ALIAS_LOOKUP.get(normKey);
  if (aliases) {
    for (let i = 0; i < aliases.length; i++) {
      const aliasBone = boneMap.boneByKey.get(aliases[i]);
      if (aliasBone) return aliasBone;
    }
  }

  // 4. Fallback to non-bone scene node (e.g. morph or root container track)
  const fallbackNode = boneMap.nodeByKey.get(normKey);
  if (fallbackNode) return fallbackNode;

  return null;
}

/**
 * Match a raw clip name to a canonical clip state key.
 * Checks exact match first, then case-insensitive exact match, then Meshy/Mixamo regex rules.
 *
 * @param {string} rawName
 * @param {readonly string[]} [canonicalNames]
 * @returns {string}
 */
export function matchCanonicalClipName(rawName, canonicalNames = null) {
  if (!rawName || typeof rawName !== 'string') return '';
  const trimmed = rawName.trim();
  if (!trimmed) return '';

  if (Array.isArray(canonicalNames) && canonicalNames.length > 0) {
    for (let i = 0; i < canonicalNames.length; i++) {
      if (canonicalNames[i] === trimmed) return canonicalNames[i];
    }
    const lower = trimmed.toLowerCase();
    for (let i = 0; i < canonicalNames.length; i++) {
      if (canonicalNames[i].toLowerCase() === lower) return canonicalNames[i];
    }
  }

  for (let i = 0; i < CANONICAL_CLIP_MATCHERS.length; i++) {
    const entry = CANONICAL_CLIP_MATCHERS[i];
    if (entry.pattern.test(trimmed)) {
      return entry.key;
    }
  }

  return trimmed;
}

/**
 * Retarget a single `THREE.AnimationClip` onto `baseRoot`'s live bone names and
 * sanitize `Hips.position` to strip horizontal XZ root-motion drift while
 * preserving authentic vertical Y hip bounce (and fixing cm-vs-m 100x mismatches).
 *
 * @param {THREE.AnimationClip} sourceClip
 * @param {THREE.Object3D | ReturnType<typeof buildBoneMap>} baseRootOrBoneMap
 * @param {object} [options]
 * @param {string} [options.name]
 * @param {boolean} [options.stripRootMotionXZ=true]
 * @param {boolean} [options.preserveHipY=true]
 * @param {boolean} [options.fixUnitScale=true]
 * @param {boolean} [options.dropBoneScaleTracks=true]
 * @param {boolean} [options.dropUnmatchedTracks=true]
 * @returns {THREE.AnimationClip}
 */
export function retargetAndSanitizeClip(
  sourceClip,
  baseRootOrBoneMap,
  {
    name = undefined,
    stripRootMotionXZ = true,
    preserveHipY = true,
    fixUnitScale = true,
    dropBoneScaleTracks = true,
    dropUnmatchedTracks = true,
  } = {}
) {
  const boneMap =
    baseRootOrBoneMap && baseRootOrBoneMap.boneByKey instanceof Map
      ? baseRootOrBoneMap
      : buildBoneMap(baseRootOrBoneMap);

  const hasBones = boneMap.boneCount > 0;
  const clipName = name || sourceClip.name || 'UnnamedClip';
  const newTracks = [];

  const hipsNormKey = boneMap.hipsBone ? normalizeBoneKey(boneMap.hipsBone.name) : 'hips';
  const hipsBindArr = [boneMap.hipsBindPos.x, boneMap.hipsBindPos.y, boneMap.hipsBindPos.z];
  const upAxis = boneMap.hipsUpAxis;

  for (let t = 0; t < sourceClip.tracks.length; t++) {
    const srcTrack = sourceClip.tracks[t];
    const parsed = parseTrackName(srcTrack.name);
    if (!parsed) {
      if (!dropUnmatchedTracks) {
        newTracks.push(srcTrack.clone());
      }
      continue;
    }

    const { nodeName, property, isBonesBinding } = parsed;
    const normNode = normalizeBoneKey(nodeName);
    const liveNode = hasBones ? resolveTargetBone(nodeName, boneMap) : null;

    if (hasBones && !liveNode && dropUnmatchedTracks) {
      continue;
    }

    // Prevent skeletal bone scale tracks from fighting ProceduralSpringLayer's squashPivot
    if (dropBoneScaleTracks && property === 'scale' && (!liveNode || liveNode.isBone)) {
      continue;
    }

    const track = srcTrack.clone();
    const targetName = liveNode && liveNode.name ? liveNode.name : nodeName;
    track.name = isBonesBinding ? `.bones[${targetName}].${property}` : `${targetName}.${property}`;

    const isHipsTrack =
      property === 'position' &&
      (liveNode === boneMap.hipsBone ||
        normNode === hipsNormKey ||
        normNode === 'hips' ||
        normNode === 'pelvis');

    if (isHipsTrack && stripRootMotionXZ && track.values && track.values.length >= 3) {
      const values = track.values;
      const keyCount = Math.floor(values.length / 3);
      const bindUp = hipsBindArr[upAxis];
      const clipUp0 = values[upAxis];

      let unitScale = 1.0;
      if (fixUnitScale && Math.abs(bindUp) > 1e-4 && Math.abs(clipUp0) > 1e-4) {
        const ratio = Math.abs(bindUp) / Math.abs(clipUp0);
        // Only rescale if there is a true cm-vs-m (or similar order-of-magnitude) unit mismatch
        if (ratio < 0.12 || ratio > 8.0) {
          unitScale = ratio;
        }
      }

      for (let i = 0; i < keyCount; i++) {
        const base = i * 3;
        for (let axis = 0; axis < 3; axis++) {
          if (axis === upAxis) {
            if (preserveHipY) {
              const rawVal = values[base + axis];
              values[base + axis] = Number.isFinite(rawVal) ? rawVal * unitScale : bindUp;
            } else {
              values[base + axis] = bindUp;
            }
          } else {
            // Lock horizontal axes to bind pose so PlayerController owns 100% of world XZ motion
            values[base + axis] = hipsBindArr[axis];
          }
        }
      }
    }

    newTracks.push(track);
  }

  const sanitized = new THREE.AnimationClip(clipName, sourceClip.duration, newTracks);
  sanitized.resetDuration();
  if (!Number.isFinite(sanitized.duration) || sanitized.duration <= 0) {
    sanitized.duration = Math.max(sourceClip.duration || 0.04, 0.04);
  }
  return sanitized;
}

/**
 * Slice a unified Meshy `Jump` (`Regular Jump` #466) clip into three clean
 * phase subclips (`JumpStart` 0-22%, `JumpAir` 22-70%, `Land` 70-100%) so the
 * midair pose holds seamlessly across variable jump arcs and landing snaps
 * cleanly on touchdown.
 *
 * @param {THREE.AnimationClip} jumpClip
 * @param {number} [fps=30]
 * @returns {{ JumpStart: THREE.AnimationClip, JumpAir: THREE.AnimationClip, Land: THREE.AnimationClip } | null}
 */
export function extractJumpSubclips(jumpClip, fps = 30) {
  if (!jumpClip || !Number.isFinite(jumpClip.duration) || jumpClip.duration < 0.12) {
    return null;
  }

  const totalFrames = Math.max(6, Math.round(jumpClip.duration * fps));
  const fStartEnd = Math.max(2, Math.round(totalFrames * 0.22));
  const fAirEnd = Math.max(fStartEnd + 2, Math.round(totalFrames * 0.7));
  const fEnd = Math.max(fAirEnd + 2, totalFrames);

  try {
    const startClip = THREE.AnimationUtils.subclip(jumpClip, 'JumpStart', 0, fStartEnd, fps);
    const airClip = THREE.AnimationUtils.subclip(jumpClip, 'JumpAir', fStartEnd, fAirEnd, fps);
    const landClip = THREE.AnimationUtils.subclip(jumpClip, 'Land', fAirEnd, fEnd, fps);

    // Ensure non-zero durations
    if (startClip.duration <= 0.02) startClip.duration = 0.085;
    if (airClip.duration <= 0.02) airClip.duration = 0.25;
    if (landClip.duration <= 0.02) landClip.duration = 0.13;

    return {
      JumpStart: startClip,
      JumpAir: airClip,
      Land: landClip,
    };
  } catch {
    return null;
  }
}

/**
 * Build a clean `Map<string, THREE.AnimationClip>` bound to `baseRoot`,
 * normalizing bone tracks, stripping horizontal Hips XZ root drift, and
 * auto-slicing `Jump` into `JumpStart`/`JumpAir`/`Land` if absent.
 *
 * Accepts:
 * - `THREE.AnimationClip[]` (from a merged GLB via `AssetLoader.getClips(key)`),
 * - `Map<string, THREE.AnimationClip>`, or
 * - `Record<string, THREE.AnimationClip | THREE.AnimationClip[]>` (runtime external clip GLBs).
 *
 * @param {THREE.Object3D | null} baseRoot
 * @param {THREE.AnimationClip[] | Map<string, THREE.AnimationClip> | Record<string, any> | null} clipsInput
 * @param {object} [options]
 * @param {readonly string[]} [options.canonicalNames]
 * @param {boolean} [options.stripRootMotionXZ=true]
 * @param {boolean} [options.preserveHipY=true]
 * @param {boolean} [options.dropBoneScaleTracks=true]
 * @param {boolean} [options.dropUnmatchedTracks=true]
 * @param {boolean} [options.sliceJumpSubclips=true]
 * @returns {Map<string, THREE.AnimationClip>}
 */
export function buildClipMap(
  baseRoot,
  clipsInput,
  {
    canonicalNames = null,
    stripRootMotionXZ = true,
    preserveHipY = true,
    dropBoneScaleTracks = true,
    dropUnmatchedTracks = true,
    sliceJumpSubclips = true,
  } = {}
) {
  /** @type {Map<string, THREE.AnimationClip>} */
  const clipMap = new Map();
  if (!clipsInput) return clipMap;

  const boneMap = buildBoneMap(baseRoot);
  const sanitizeOpts = {
    stripRootMotionXZ,
    preserveHipY,
    dropBoneScaleTracks,
    dropUnmatchedTracks,
  };

  /** @type {Array<{ explicitKey: string | null, clip: THREE.AnimationClip }>} */
  const rawEntries = [];

  if (Array.isArray(clipsInput)) {
    for (let i = 0; i < clipsInput.length; i++) {
      const c = clipsInput[i];
      if (c && c.tracks) {
        rawEntries.push({ explicitKey: null, clip: c });
      }
    }
  } else if (clipsInput instanceof Map) {
    for (const [key, value] of clipsInput.entries()) {
      if (value && value.tracks) {
        rawEntries.push({ explicitKey: key, clip: value });
      }
    }
  } else if (typeof clipsInput === 'object') {
    const keys = Object.keys(clipsInput);
    for (let i = 0; i < keys.length; i++) {
      const key = keys[i];
      const val = clipsInput[key];
      if (Array.isArray(val)) {
        for (let j = 0; j < val.length; j++) {
          if (val[j] && val[j].tracks) {
            rawEntries.push({
              explicitKey: val.length === 1 ? key : null,
              clip: val[j],
            });
          }
        }
      } else if (val && val.tracks) {
        rawEntries.push({ explicitKey: key, clip: val });
      } else if (val && Array.isArray(val.animations) && val.animations.length > 0) {
        // Allows passing a loaded GLTF result object directly: { Idle: gltfIdle, ... }
        const firstClip = val.animations[0];
        if (firstClip && firstClip.tracks) {
          rawEntries.push({ explicitKey: key, clip: firstClip });
        }
      }
    }
  }

  for (let i = 0; i < rawEntries.length; i++) {
    const { explicitKey, clip } = rawEntries[i];
    const resolvedKey =
      explicitKey || matchCanonicalClipName(clip.name, canonicalNames) || clip.name || `Clip_${i}`;

    const retargeted = retargetAndSanitizeClip(clip, boneMap, {
      ...sanitizeOpts,
      name: resolvedKey,
    });

    // Skip completely empty clips if a richer clip already occupies the key
    if (retargeted.tracks.length === 0 && clipMap.has(resolvedKey)) {
      continue;
    }

    if (!clipMap.has(resolvedKey)) {
      clipMap.set(resolvedKey, retargeted);
    }

    // Also index under original clip name if different and unmapped
    if (clip.name && clip.name !== resolvedKey && !clipMap.has(clip.name)) {
      clipMap.set(clip.name, retargeted);
    }
  }

  // Auto-slice Jump into JumpStart / JumpAir / Land subclips when unified Jump is present
  if (sliceJumpSubclips && clipMap.has('Jump')) {
    const jumpClip = clipMap.get('Jump');
    if (!clipMap.has('JumpStart') || !clipMap.has('JumpAir') || !clipMap.has('Land')) {
      const subclips = extractJumpSubclips(jumpClip);
      if (subclips) {
        if (!clipMap.has('JumpStart')) clipMap.set('JumpStart', subclips.JumpStart);
        if (!clipMap.has('JumpAir')) clipMap.set('JumpAir', subclips.JumpAir);
        if (!clipMap.has('Land')) clipMap.set('Land', subclips.Land);
      }
    }
  }

  // Provide clean semantic aliases when hero states share a merged Meshy clip
  if (!clipMap.has('MirrorChannel')) {
    if (clipMap.has('SpellCharged')) {
      clipMap.set('MirrorChannel', clipMap.get('SpellCharged'));
    } else if (clipMap.has('SpellCast')) {
      clipMap.set('MirrorChannel', clipMap.get('SpellCast'));
    }
  }

  return clipMap;
}

/**
 * Convenience alias matching `09-engine-architecture.md` naming.
 * Merges base GLB clips + any optional external clip GLBs into a single sanitized `Map`.
 *
 * @param {THREE.Object3D | null} baseRoot
 * @param {THREE.AnimationClip[]} [baseClips=[]]
 * @param {Record<string, THREE.AnimationClip | THREE.AnimationClip[]> | Map<string, THREE.AnimationClip> | null} [externalClips=null]
 * @param {object} [options]
 * @returns {Map<string, THREE.AnimationClip>}
 */
export function mergeClips(baseRoot, baseClips = [], externalClips = null, options = {}) {
  const merged = buildClipMap(baseRoot, baseClips, options);
  if (!externalClips) return merged;

  const extra = buildClipMap(baseRoot, externalClips, options);
  for (const [key, clip] of extra.entries()) {
    merged.set(key, clip);
  }

  if (options.sliceJumpSubclips !== false && merged.has('Jump')) {
    if (!merged.has('JumpStart') || !merged.has('JumpAir') || !merged.has('Land')) {
      const subclips = extractJumpSubclips(merged.get('Jump'));
      if (subclips) {
        if (!merged.has('JumpStart')) merged.set('JumpStart', subclips.JumpStart);
        if (!merged.has('JumpAir')) merged.set('JumpAir', subclips.JumpAir);
        if (!merged.has('Land')) merged.set('Land', subclips.Land);
      }
    }
  }

  if (!merged.has('MirrorChannel')) {
    if (merged.has('SpellCharged')) {
      merged.set('MirrorChannel', merged.get('SpellCharged'));
    } else if (merged.has('SpellCast')) {
      merged.set('MirrorChannel', merged.get('SpellCast'));
    }
  }

  return merged;
}

export const ClipMerger = Object.freeze({
  normalizeBoneKey,
  parseTrackName,
  findRigSocketBone,
  buildBoneMap,
  resolveTargetBone,
  matchCanonicalClipName,
  retargetAndSanitizeClip,
  extractJumpSubclips,
  buildClipMap,
  mergeClips,
});

export default ClipMerger;
