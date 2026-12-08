/**
 * Snappy Hero PlayerController implementing *Acornia: Mirror Worlds* Traits #4, #5, #6, #7, #14:
 * - Fixed 60 Hz kinematics (`fixedUpdate(fixedDt)`) + interpolated render pass (`update(realDt, scaledDt, alpha)`)
 * - Half-step Verlet vertical jump solver with 110 ms coyote time, 160 ms jump buffer, apex hang & variable hop cut
 * - 240 ms Dodge Roll / Dash with 180 ms i-frames & slight directional steering
 * - Sharp reversal (>100°) pivot skid detection emitting `EVENTS.PLAYER_SKID`
 * - Smooth wall-sliding integration with `collisionSystem.resolveCircle`
 * - Phase-locked L/R heel-strike emission of `EVENTS.PLAYER_FOOTSTEP` (driving billowing cream/rose dust puffs)
 * - Crisp pure-white triangular ground aim reticle (`Acornia` Trait #6) + height-scaled soft contact shadow disc
 * - Weapon socket helper wiring `hero_arcane_staff` onto `mixamorigRightHand` with `weaponBase`/`weaponTip` markers
 * - Clean `teleport(x, z, yaw)`, `reset()`, `dispose()`, and zero-GC `RuntimeBridge` telemetry
 */

import * as THREE from 'three';
import { EVENTS } from '../core/EventBus.js';
import { INTENTS } from '../core/InputManager.js';
import {
  ASSETS,
  COLLISION_LAYERS,
  COMBAT_CONFIG,
  LIGHTING_PRESETS,
  LOCOMOTION_CONFIG,
  WORLD_IDS,
  WORLD_LAYOUT,
} from '../data/gameConfig.js';
import { AnimationController, ANIM_STATES } from '../animation/AnimationController.js';
import { findRigSocketBone } from '../animation/ClipMerger.js';
import { ProceduralSpringLayer, shortestAngleDelta } from '../animation/ProceduralSpringLayer.js';

const DEG2RAD = Math.PI / 180;
const PLAYER_COLLISION_MASK = COLLISION_LAYERS.WORLD | COLLISION_LAYERS.PROP;

/**
 * Create a soft radial contact shadow CanvasTexture (guarded for headless Node execution).
 * @returns {THREE.CanvasTexture | null}
 */
function createContactShadowTexture() {
  if (typeof document === 'undefined' || typeof document.createElement !== 'function') {
    return null;
  }
  const size = 128;
  const canvas = document.createElement('canvas');
  canvas.width = size;
  canvas.height = size;
  const ctx = canvas.getContext('2d');
  if (!ctx) return null;

  const half = size * 0.5;
  const grad = ctx.createRadialGradient(half, half, size * 0.08, half, half, half);
  grad.addColorStop(0.0, 'rgba(255, 255, 255, 1.0)');
  grad.addColorStop(0.52, 'rgba(255, 255, 255, 0.72)');
  grad.addColorStop(0.82, 'rgba(255, 255, 255, 0.22)');
  grad.addColorStop(1.0, 'rgba(255, 255, 255, 0.0)');

  ctx.clearRect(0, 0, size, size);
  ctx.fillStyle = grad;
  ctx.fillRect(0, 0, size, size);

  const tex = new THREE.CanvasTexture(canvas);
  tex.colorSpace = THREE.SRGBColorSpace;
  tex.needsUpdate = true;
  return tex;
}

/**
 * Build the crisp white triangular ground aim reticle (`Acornia` Trait #6) geometry.
 * Authored in XY and rotated `-PI/2` around X so tip points strictly `+Z` with `+Y` normal.
 * @param {number} [reticleRadius=0.95]
 * @returns {THREE.ShapeGeometry}
 */
function createAimChevronGeometry(reticleRadius = 0.95) {
  const tipZ = reticleRadius + 0.34;
  const wingZ = reticleRadius - 0.1;
  const notchZ = reticleRadius + 0.01;
  const halfWidth = 0.24;

  const shape = new THREE.Shape();
  // Negative Y maps to +Z under rotation.x = -Math.PI / 2
  shape.moveTo(0, -tipZ);
  shape.lineTo(-halfWidth, -wingZ);
  shape.lineTo(0, -notchZ);
  shape.lineTo(halfWidth, -wingZ);
  shape.closePath();

  const geo = new THREE.ShapeGeometry(shape, 1);
  geo.rotateX(-Math.PI * 0.5);
  return geo;
}

export class PlayerController {
  /**
   * @param {object} [options]
   * @param {import('../core/EventBus.js').EventBus | null} [options.bus=null]
   * @param {import('../core/InputManager.js').InputManager | null} [options.input=null]
   * @param {object} [options.config=null] Full GAME_CONFIG or LOCOMOTION_CONFIG
   * @param {object | null} [options.collisionSystem=null]
   * @param {THREE.Camera | null} [options.camera=null]
   * @param {THREE.Object3D | null} [options.model=null] Cloned hero_battlemage root
   * @param {THREE.AnimationClip[] | Map<string, THREE.AnimationClip> | null} [options.clips=null]
   * @param {THREE.Object3D | null} [options.weaponScene=null] Cloned hero_arcane_staff root
   * @param {object | null} [options.assetLoader=null] Optional AssetLoader for attachWeaponToHand
   * @param {string} [options.initialWorld=WORLD_IDS.LIGHT_SANCTUARY]
   * @param {boolean} [options.handleDashInput=true] Consume INTENTS.DASH when not consumed by CombatStateMachine
   * @param {number} [options.dashIFramesSec=0.18] 180 ms default Dash i-frames
   */
  constructor({
    bus = null,
    input = null,
    config = null,
    collisionSystem = null,
    camera = null,
    model = null,
    clips = null,
    weaponScene = null,
    assetLoader = null,
    initialWorld = WORLD_IDS.LIGHT_SANCTUARY,
    handleDashInput = true,
    dashIFramesSec = 0.18,
  } = {}) {
    this._bus = bus;
    this._input = input;
    this._collisionSystem = collisionSystem;
    this._camera = camera;
    this._assetLoader = assetLoader;
    this._handleDashInput = handleDashInput;

    this._loco = config?.LOCOMOTION_CONFIG || config?.locomotion || LOCOMOTION_CONFIG;
    this._worldLayout = config?.WORLD_LAYOUT || WORLD_LAYOUT;
    this._combatCfg = config?.COMBAT_CONFIG || COMBAT_CONFIG;
    this._assetsCfg = config?.ASSETS || ASSETS;
    this._lightingPresets = config?.LIGHTING_PRESETS || LIGHTING_PRESETS;

    this._colliderRadius = this._loco.colliderRadius ?? 0.48;
    this._dashDurationSec = (this._loco.dashDurationMs ?? 240) * 0.001;
    this._dashIFramesSec = dashIFramesSec;
    this._dashCooldownTotalSec = (this._loco.dashCooldownMs ?? 560) * 0.001;
    this._coyoteDurationSec = (this._loco.coyoteTimeMs ?? 110) * 0.001;
    this._skidCosThreshold = Math.cos((this._loco.skidAngleDeg ?? 100) * DEG2RAD);
    this._dashSteerMaxRad = (this._loco.dashSteerMaxDeg ?? 18) * DEG2RAD;

    // 5-Layer Strictly Owned Scene-Graph Hierarchy (`02-character-locomotion.md` §3.1)
    this.root = new THREE.Group();
    this.root.name = 'hero_root';
    this.group = this.root; // Alias for scene mounting convenience

    this.groundRig = new THREE.Group();
    this.groundRig.name = 'hero_ground_rig';
    this.root.add(this.groundRig);

    this.squashPivot = new THREE.Group();
    this.squashPivot.name = 'hero_squash_pivot';
    this.root.add(this.squashPivot);

    this.leanPivot = new THREE.Group();
    this.leanPivot.name = 'hero_lean_pivot';
    this.squashPivot.add(this.leanPivot);
    this.animPivot = this.leanPivot;

    this.modelWrapper = new THREE.Group();
    this.modelWrapper.name = 'hero_model_wrapper';
    this.leanPivot.add(this.modelWrapper);

    // Build Ground Rig visuals: Height-Scaled Contact Shadow + Crisp White Aim Reticle
    this._shadowTexture = createContactShadowTexture();
    this._shadowBaseOpacity = 0.44;
    this._buildGroundRig();

    // Spring Layer + Skeletal/Procedural Animation FSM
    this.springLayer = new ProceduralSpringLayer({
      squashPivot: this.squashPivot,
      leanPivot: this.leanPivot,
      config: this._loco,
    });

    this.animController = new AnimationController({
      id: 'hero',
      model: null,
      clips: null,
      bus: this._bus,
      config: this._loco,
      springLayer: this.springLayer,
      canonicalNames: this._assetsCfg.hero_battlemage?.clips || null,
    });

    // Weapon socket & slash-ribbon markers
    /** @type {THREE.Group | null} */
    this.weaponSocket = null;
    /** @type {THREE.Object3D | null} */
    this.weaponBase = null;
    /** @type {THREE.Object3D | null} */
    this.weaponTip = null;
    /** @type {THREE.Object3D | null} */
    this._weaponScene = null;
    /** @type {THREE.Object3D | null} */
    this._heroModel = null;

    // Kinematic state (current & previous fixed-tick snapshots for render alpha interpolation)
    const spawn = this._worldLayout.playerSpawn || { x: 0, y: 0, z: 6.8, rotationY: Math.PI };
    this._spawnX = spawn.x;
    this._spawnY = spawn.y || 0;
    this._spawnZ = spawn.z;
    this._spawnYaw = spawn.rotationY ?? Math.PI;

    this.x = this._spawnX;
    this.y = this._spawnY;
    this.z = this._spawnZ;
    this._prevX = this.x;
    this._prevY = this.y;
    this._prevZ = this.z;

    this.vx = 0;
    this.vy = 0;
    this.vz = 0;
    this.yaw = this._spawnYaw;
    this._prevYaw = this.yaw;
    this.aimYaw = this.yaw;
    this.grounded = true;

    // Timers & Action State
    this._coyoteTimer = this._coyoteDurationSec;
    this._jumpStartTimer = 0;
    this._landTimer = 0;
    this._jumpCutApplied = false;

    this._dashTimer = 0;
    this._dashIFramesTimer = 0;
    this._dashCooldownTimer = 0;
    this._dashDirX = 0;
    this._dashDirZ = -1;
    this._postDashCarryTimer = 0;

    this._postHitIFramesTimer = 0;
    this._hitReactTimer = 0;
    this._skidCooldownTimer = 0;
    this._isDead = false;
    this._isVictory = false;
    this._controlEnabled = true;
    this._portalLocked = false;
    this._dialogueActive = false;

    // External combat / portal action overlay (driven by CombatStateMachine / EventBus)
    this._extState = '';
    this._extTimer = 0;
    this._extMoveScale = 1.0;
    this._extLockFacing = false;
    this._extInvulnerable = false;
    this._extVelOverride = false;
    this._extVx = 0;
    this._extVz = 0;
    this._lungeTimer = 0;
    this._lungeVx = 0;
    this._lungeVz = 0;

    // Dimension & Aim Reticle State
    this._activeWorld = initialWorld || WORLD_IDS.LIGHT_SANCTUARY;
    this._aimCharging = false;
    this._aimCharge01 = 0;
    this._aimFlashTimer = 0;
    this._aimOverrideTimer = 0;
    this._aimOverrideYaw = this.yaw;
    this._reticleClock = 0;
    this._inCombatMode = this._activeWorld === WORLD_IDS.SHADOW_MIRROR;

    // Look-at target (owned scratch Vector3, zero GC)
    this._lookAtTarget = new THREE.Vector3();
    this._hasLookAtTarget = false;
    this._dialogueNpcPos = new THREE.Vector3();

    // Zero-GC scratch vectors, collision & event payloads
    this._moveScratch = { x: 0, z: 0, magnitude: 0, rawX: 0, rawZ: 0 };
    this._pointerScratch = { x: 0, y: 0, active: false };
    this._ndcVec = new THREE.Vector3();
    this._rayOrigin = new THREE.Vector3();
    this._rayDir = new THREE.Vector3();
    this._colOut = {
      x: 0,
      z: 0,
      collided: false,
      hitBoundary: false,
      normalX: 0,
      normalZ: 0,
      colliderId: null,
    };
    this._footstepScratch = { x: 0, y: 0, z: 0, foot: 'L', intensity: 'walk' };
    this._movedPayload = {
      x: 0,
      y: 0,
      z: 0,
      vx: 0,
      vz: 0,
      speed01: 0,
      yaw: 0,
      aimYaw: 0,
      grounded: true,
    };
    this._footstepPayload = {
      x: 0,
      y: 0,
      z: 0,
      foot: 'L',
      intensity: 'walk',
      worldId: this._activeWorld,
      sprinting: false,
    };
    this._skidPayload = { x: 0, y: 0, z: 0, dirX: 0, dirZ: 0, worldId: this._activeWorld };
    this._dashPayload = { x: 0, y: 0, z: 0, dirX: 0, dirZ: 0, worldId: this._activeWorld };
    this._jumpPayload = { x: 0, y: 0, z: 0, isShortHop: false, worldId: this._activeWorld };
    this._landPayload = { x: 0, y: 0, z: 0, impactSpeed: 0, worldId: this._activeWorld };

    this._telemetryOut = {
      pos: { x: this.x, y: this.y, z: this.z },
      vel: { x: 0, y: 0, z: 0 },
      speed: 0,
      speed01: 0,
      yaw: this.yaw,
      aimYaw: this.aimYaw,
      grounded: true,
      animState: ANIM_STATES.IDLE,
      isDashing: false,
      isInvulnerable: false,
      hasSkeletalClips: false,
      activeClip: ANIM_STATES.IDLE,
      mixerTime: 0,
      activeWorld: this._activeWorld,
    };

    // Mount model & weapon if provided in constructor
    if (model) {
      this.setModel(model, clips, weaponScene);
    }

    // Apply initial world styling & spawn transform
    this.setActiveWorld(this._activeWorld);
    this._syncRootTransform(1.0);

    // Wire EventBus listeners (storing unsub functions for clean dispose)
    /** @type {Array<() => void>} */
    this._unsubs = [];
    this._bindEvents();
  }

  get position() {
    return this.root.position;
  }

  get mixer() {
    return this.animController.mixer;
  }

  get animState() {
    return this.animController.state;
  }

  get hasSkeletalClips() {
    return this.animController.hasSkeletalClips;
  }

  get isDashing() {
    return this._dashTimer > 0 || this._extState === ANIM_STATES.DASH;
  }

  get isInvulnerable() {
    return this._dashIFramesTimer > 0 || this._postHitIFramesTimer > 0 || this._extInvulnerable;
  }

  get dashCooldown01() {
    if (this._dashCooldownTotalSec <= 0) return 0;
    return THREE.MathUtils.clamp(this._dashCooldownTimer / this._dashCooldownTotalSec, 0, 1);
  }

  get activeWorld() {
    return this._activeWorld;
  }

  /**
   * Inject or replace the active camera used for desktop mouse ground-plane aiming.
   * @param {THREE.Camera | null} camera
   */
  setCamera(camera) {
    this._camera = camera || null;
  }

  /**
   * Inject or replace the CollisionSystem (`resolveCircle`).
   * @param {object | null} collisionSystem
   */
  setCollisionSystem(collisionSystem) {
    this._collisionSystem = collisionSystem || null;
  }

  /**
   * Enable or disable direct player movement control (e.g. cutscenes/modals).
   * @param {boolean} enabled
   */
  setControlEnabled(enabled) {
    this._controlEnabled = Boolean(enabled);
    if (!this._controlEnabled) {
      this.vx = 0;
      this.vz = 0;
    }
  }

  /**
   * Switch active world dimension (`LIGHT_SANCTUARY` <-> `SHADOW_MIRROR`), updating
   * contact shadow tint, combat idle stance, and white ground aim reticle prominence.
   * @param {string} worldId
   */
  setActiveWorld(worldId) {
    if (!worldId) return;
    this._activeWorld = worldId;
    const isMirror = worldId === WORLD_IDS.SHADOW_MIRROR || worldId === 'mirror';
    this._inCombatMode = isMirror;
    this.animController.setCombatStance(isMirror);

    const preset = this._lightingPresets[worldId] || this._lightingPresets[WORLD_IDS.LIGHT_SANCTUARY];
    if (preset && this._shadowMat) {
      this._shadowMat.color.set(preset.blobShadowColor || (isMirror ? '#170B1E' : '#4D2E2A'));
      this._shadowBaseOpacity = preset.blobShadowOpacity ?? (isMirror ? 0.54 : 0.42);
    }
  }

  /**
   * Mount (or hot-swap) the cloned Meshy `hero_battlemage` model, skeletal clips, and
   * optional `hero_arcane_staff` weapon scene.
   *
   * @param {THREE.Object3D} modelScene
   * @param {THREE.AnimationClip[] | Map<string, THREE.AnimationClip> | Record<string, any> | null} [clips=null]
   * @param {THREE.Object3D | null} [weaponScene=null]
   */
  setModel(modelScene, clips = null, weaponScene = null) {
    if (this._heroModel && this._heroModel.parent === this.modelWrapper) {
      this.modelWrapper.remove(this._heroModel);
    }
    this.detachWeapon();

    this._heroModel = modelScene || null;
    if (this._heroModel) {
      this.modelWrapper.add(this._heroModel);
      this.animController.bindModel(this._heroModel, clips);
      if (weaponScene) {
        this.attachWeapon(weaponScene);
      }
    } else {
      this.animController.bindModel(null, null);
    }
  }

  /**
   * Wire `hero_arcane_staff` (or any weapon scene) to the hero's `RightHand` bone socket
   * with `weaponBase` and `weaponTip` world-space anchor markers (`08-meshy-asset-plan.md` §5.4).
   * Falls back cleanly to a right-side `leanPivot` anchor if the hero model is unrigged.
   *
   * @param {THREE.Object3D} weaponScene
   * @param {object} [opts]
   * @returns {THREE.Group | null}
   */
  attachWeapon(weaponScene, opts = {}) {
    if (!weaponScene) return null;
    this.detachWeapon();
    this._weaponScene = weaponScene;

    const heroCfg = this._assetsCfg.hero_battlemage || ASSETS.hero_battlemage;
    const weaponCfg = this._assetsCfg.hero_arcane_staff || ASSETS.hero_arcane_staff;
    const socketCfg = heroCfg.weaponSocket || {
      bonePattern: 'RightHand|Hand_R|hand\\.r|wrist_r',
      offset: [0, 0.04, 0.03],
      rotation: [Math.PI * 0.5, 0, 0],
      scale: 1.0,
    };

    // Delegate to AssetLoader.attachWeaponToHand when available & rigged
    if (
      this._heroModel &&
      this._assetLoader &&
      typeof this._assetLoader.attachWeaponToHand === 'function'
    ) {
      const attached = this._assetLoader.attachWeaponToHand(this._heroModel, weaponScene, {
        ...socketCfg,
        ...opts,
        bonePattern: opts.bonePattern || socketCfg.bonePattern,
        offset: opts.offset || socketCfg.offset,
        rotation: opts.rotation || socketCfg.rotation,
        scale: opts.scale ?? socketCfg.scale ?? 1.0,
        weaponKey: opts.weaponKey || heroCfg.weaponKey || 'hero_arcane_staff',
        gripY: opts.gripY ?? socketCfg.gripY ?? weaponCfg?.weaponMarkers?.gripY,
        baseY: opts.baseY ?? socketCfg.baseY ?? weaponCfg?.weaponMarkers?.baseY,
        tipY: opts.tipY ?? socketCfg.tipY ?? weaponCfg?.weaponMarkers?.tipY,
      });
      if (attached) {
        this.weaponSocket = attached;
        this.weaponBase = attached.weaponBase || attached.getObjectByName('weaponBase') || null;
        this.weaponTip = attached.weaponTip || attached.getObjectByName('weaponTip') || null;
        return this.weaponSocket;
      }
    }

    // Direct self-contained bone socket wiring (compensates for Armature/bone world scale!)
    const pattern = opts.bonePattern || socketCfg.bonePattern;
    const handBone = this._heroModel ? findRigSocketBone(this._heroModel, pattern) : null;
    const parentNode = handBone || this.leanPivot;

    let relScale = 1.0;
    if (handBone && this._heroModel) {
      this._heroModel.updateMatrixWorld(true);
      const rootScale = this._ndcVec;
      const handScale = this._rayOrigin;
      this._heroModel.getWorldScale(rootScale);
      handBone.getWorldScale(handScale);
      const rootAvg = (Math.abs(rootScale.x) + Math.abs(rootScale.y) + Math.abs(rootScale.z)) / 3 || 1;
      const handAvg = (Math.abs(handScale.x) + Math.abs(handScale.y) + Math.abs(handScale.z)) / 3;
      if (handAvg > 1e-5) {
        relScale = handAvg / rootAvg;
      }
    }

    const offset = handBone
      ? (opts.offset || socketCfg.offset || [0, 0.04, 0.03])
      : [-0.34, 0.68, 0.24];
    const rotation = handBone
      ? (opts.rotation || socketCfg.rotation || [Math.PI * 0.5, 0, 0])
      : [0.22, 0, -0.14];
    const scale = opts.scale ?? socketCfg.scale ?? 1.0;
    const gripY = opts.gripY ?? socketCfg.gripY ?? weaponCfg?.weaponMarkers?.gripY ?? 0;

    const socket = new THREE.Group();
    socket.name = 'weapon_socket_right';
    socket.position.set(offset[0] / relScale, offset[1] / relScale, offset[2] / relScale);
    socket.rotation.set(rotation[0], rotation[1], rotation[2]);
    socket.scale.setScalar(scale / relScale);

    const weaponPivot = new THREE.Group();
    weaponPivot.name = 'weapon_grip_pivot';
    weaponPivot.position.y = -gripY;
    weaponPivot.add(weaponScene);
    socket.add(weaponPivot);

    const baseY = opts.baseY ?? socketCfg.baseY ?? weaponCfg?.weaponMarkers?.baseY ?? 0.18;
    const tipY = opts.tipY ?? socketCfg.tipY ?? weaponCfg?.weaponMarkers?.tipY ?? 1.48;

    const weaponBase = new THREE.Object3D();
    weaponBase.name = 'weaponBase';
    weaponBase.position.set(0, baseY - gripY, 0);

    const weaponTip = new THREE.Object3D();
    weaponTip.name = 'weaponTip';
    weaponTip.position.set(0, tipY - gripY, 0);

    socket.add(weaponBase);
    socket.add(weaponTip);
    socket.weaponBase = weaponBase;
    socket.weaponTip = weaponTip;
    socket.handBone = handBone;
    socket.userData.weaponBase = weaponBase;
    socket.userData.weaponTip = weaponTip;

    parentNode.add(socket);
    socket.updateMatrixWorld(true);

    this.weaponSocket = socket;
    this.weaponBase = weaponBase;
    this.weaponTip = weaponTip;
    return socket;
  }

  /**
   * Detach the currently mounted weapon socket cleanly.
   */
  detachWeapon() {
    if (this.weaponSocket && this.weaponSocket.parent) {
      this.weaponSocket.parent.remove(this.weaponSocket);
    }
    this.weaponSocket = null;
    this.weaponBase = null;
    this.weaponTip = null;
    this._weaponScene = null;
  }

  /**
   * Read the world position of the staff crystal tip (`weaponTip`) for spell spawns & slash ribbons.
   * @param {THREE.Vector3} out
   * @returns {THREE.Vector3}
   */
  getWeaponTipWorldPosition(out) {
    if (this.weaponTip) {
      this.weaponTip.getWorldPosition(out);
      return out;
    }
    out.set(
      this.root.position.x + Math.sin(this.aimYaw) * 0.85,
      this.root.position.y + 1.12,
      this.root.position.z + Math.cos(this.aimYaw) * 0.85
    );
    return out;
  }

  /**
   * Read the world position of the staff grip base (`weaponBase`) for 3D curved slash ribbons.
   * @param {THREE.Vector3} out
   * @returns {THREE.Vector3}
   */
  getWeaponBaseWorldPosition(out) {
    if (this.weaponBase) {
      this.weaponBase.getWorldPosition(out);
      return out;
    }
    out.set(
      this.root.position.x + Math.sin(this.aimYaw) * 0.25,
      this.root.position.y + 0.82,
      this.root.position.z + Math.cos(this.aimYaw) * 0.25
    );
    return out;
  }

  /**
   * Smoothly or instantaneously turn the hero to face a world point `(tx, tz)`.
   * @param {number} tx
   * @param {number} tz
   * @param {boolean} [instant=false]
   */
  facePoint(tx, tz, instant = false) {
    const dx = tx - this.x;
    const dz = tz - this.z;
    if (dx * dx + dz * dz < 1e-6) return;
    const targetYaw = Math.atan2(dx, dz);
    this.aimYaw = targetYaw;
    if (instant) {
      this.yaw = targetYaw;
      this._prevYaw = targetYaw;
      this.root.rotation.y = targetYaw;
    } else {
      this._aimOverrideYaw = targetYaw;
      this._aimOverrideTimer = 0.25;
    }
  }

  /**
   * Set (or clear with `null`) the world-space head look-at point of interest.
   * @param {{ x: number, y: number, z: number } | null} targetPos
   */
  setLookAtTarget(targetPos) {
    if (!targetPos) {
      this._hasLookAtTarget = false;
      return;
    }
    this._lookAtTarget.set(targetPos.x, targetPos.y ?? 1.1, targetPos.z);
    this._hasLookAtTarget = true;
  }

  /**
   * Update the aim reticle direction & spell-charge state (called by CombatSystem or COMBAT_AIM_UPDATE).
   * @param {number} yaw
   * @param {boolean} [charging=false]
   * @param {number} [charge01=0]
   */
  setAimState(yaw, charging = false, charge01 = 0) {
    if (Number.isFinite(yaw)) {
      this.aimYaw = yaw;
      this._aimOverrideYaw = yaw;
      this._aimOverrideTimer = 0.2;
    }
    this._aimCharging = Boolean(charging);
    this._aimCharge01 = THREE.MathUtils.clamp(charge01 || 0, 0, 1);
  }

  /**
   * Apply a per-tick combat pose overlay returned by `CombatStateMachine.getProceduralPose()`.
   * Seamlessly coordinates melee lunges, dodge velocity overrides, spell charge strafe slow,
   * i-frames, and skeletal clip states without fighting locomotion.
   *
   * @param {object | null} pose
   */
  applyCombatPose(pose) {
    if (!pose || pose.state === 'IDLE') {
      this._extState = '';
      this._extMoveScale = 1.0;
      this._extLockFacing = false;
      this._extInvulnerable = false;
      this._extVelOverride = false;
      this._aimCharging = false;
      this._aimCharge01 = 0;
      return;
    }

    this._extInvulnerable = Boolean(pose.isInvulnerable);
    this._extMoveScale = Number.isFinite(pose.moveSpeedMult) ? pose.moveSpeedMult : 1.0;
    this._extVelOverride = Boolean(pose.isVelocityOverride);
    this._extVx = pose.velocityX || 0;
    this._extVz = pose.velocityZ || 0;
    this._extLockFacing = pose.state !== 'SPELL_CHARGE';

    if (Number.isFinite(pose.yaw)) {
      this.aimYaw = pose.yaw;
      if (this._extLockFacing) {
        this.yaw = pose.yaw;
      }
    }

    const isCharging = pose.state === 'SPELL_CHARGE';
    this._aimCharging = isCharging;
    this._aimCharge01 = pose.charge01 || 0;

    const targetAnim = pose.clip || ANIM_STATES.COMBAT_IDLE;
    if (targetAnim !== this._extState) {
      this._extState = targetAnim;
      this.animController.setState(targetAnim, {
        durationSec: pose.durationMs ? pose.durationMs * 0.001 : null,
        timeScale: pose.clipTimeScale || 1.0,
      });
    }
  }

  /**
   * Directly drive a timed action state (e.g. Portal `MirrorChannel`, `Interact`, `LightAttack1..3`).
   * @param {string} stateName
   * @param {object} [opts]
   */
  setExternalActionState(
    stateName,
    {
      durationSec = 0.4,
      moveScale = 0.0,
      lockFacing = true,
      aimYaw = null,
      subMode = '',
      force = true,
    } = {}
  ) {
    this._extState = stateName;
    this._extTimer = Math.max(0.05, durationSec);
    this._extMoveScale = moveScale;
    this._extLockFacing = lockFacing;
    if (Number.isFinite(aimYaw)) {
      this.aimYaw = aimYaw;
      if (lockFacing) this.yaw = aimYaw;
    }
    this.animController.setState(stateName, { force, durationSec, subMode });
  }

  clearExternalActionState() {
    this._extState = '';
    this._extTimer = 0;
    this._extMoveScale = 1.0;
    this._extLockFacing = false;
    this._extVelOverride = false;
    this._extInvulnerable = false;
  }

  /**
   * Apply a short directional lunge or spell recoil velocity impulse.
   * @param {number} dirX
   * @param {number} dirZ
   * @param {number} speed
   * @param {number} [durationSec=0.1]
   */
  applyLunge(dirX, dirZ, speed, durationSec = 0.1) {
    const len = Math.hypot(dirX, dirZ);
    if (len < 1e-4) return;
    this._lungeVx = (dirX / len) * speed;
    this._lungeVz = (dirZ / len) * speed;
    this._lungeTimer = Math.max(0.03, durationSec);
  }

  /**
   * Trigger a snappy 240 ms Dodge Roll / Dash with 180 ms i-frames (callable by Input or QA bridge).
   *
   * @param {number | null} [dirX=null]
   * @param {number | null} [dirZ=null]
   * @param {object} [opts]
   * @param {boolean} [opts.ignoreCooldown=false]
   * @returns {boolean} True if dash triggered
   */
  triggerDash(dirX = null, dirZ = null, { ignoreCooldown = false } = {}) {
    if (this._isDead || this._isVictory || this._portalLocked) return false;
    if (!ignoreCooldown && (this._dashCooldownTimer > 0 || this._dashTimer > 0)) return false;

    let dx = dirX;
    let dz = dirZ;
    if (dx === null || dz === null) {
      if (this._input) {
        const mv = this._input.getMoveVector(this._moveScratch);
        if (mv.magnitude > 0.12) {
          dx = mv.x;
          dz = mv.z;
        }
      }
    }

    if (dx === null || dz === null || Math.hypot(dx, dz) < 1e-4) {
      dx = Math.sin(this.yaw);
      dz = Math.cos(this.yaw);
    } else {
      const invLen = 1.0 / Math.hypot(dx, dz);
      dx *= invLen;
      dz *= invLen;
    }

    this._dashDirX = dx;
    this._dashDirZ = dz;
    this._dashTimer = this._dashDurationSec;
    this._dashIFramesTimer = this._dashIFramesSec;
    this._dashCooldownTimer = this._dashCooldownTotalSec;
    this._postDashCarryTimer = 0.12;
    this._hitReactTimer = 0;

    const dashYaw = Math.atan2(dx, dz);
    this.yaw = dashYaw;
    this.aimYaw = dashYaw;

    const peakSpeed = this._loco.dashPeakSpeed ?? 13.5;
    this.vx = dx * peakSpeed;
    this.vz = dz * peakSpeed;

    // Prevent any stale pre-dash Jump buffer from accidentally jump-canceling at 140 ms
    if (this._input) {
      this._input.clearBuffer(INTENTS.JUMP);
    }

    this.animController.setState(ANIM_STATES.DASH, {
      force: true,
      durationSec: this._dashDurationSec,
    });

    if (this._bus) {
      this._dashPayload.x = this.x;
      this._dashPayload.y = this.y;
      this._dashPayload.z = this.z;
      this._dashPayload.dirX = dx;
      this._dashPayload.dirZ = dz;
      this._dashPayload.worldId = this._activeWorld;
      this._bus.emit(EVENTS.PLAYER_DASH, this._dashPayload);
    }

    return true;
  }

  /**
   * Fixed 60 Hz deterministic physics & kinematics step (`GameLoop.onFixedUpdate`).
   * @param {number} fixedDt Typically `1 / 60`
   */
  fixedUpdate(fixedDt) {
    if (fixedDt <= 0) return;

    // 1. Snapshot previous tick transform for smooth render interpolation
    this._prevX = this.x;
    this._prevY = this.y;
    this._prevZ = this.z;
    this._prevYaw = this.yaw;

    // 2. Tick timers
    if (this._dashCooldownTimer > 0) this._dashCooldownTimer = Math.max(0, this._dashCooldownTimer - fixedDt);
    if (this._dashIFramesTimer > 0) this._dashIFramesTimer = Math.max(0, this._dashIFramesTimer - fixedDt);
    if (this._postHitIFramesTimer > 0) this._postHitIFramesTimer = Math.max(0, this._postHitIFramesTimer - fixedDt);
    if (this._postDashCarryTimer > 0) this._postDashCarryTimer = Math.max(0, this._postDashCarryTimer - fixedDt);
    if (this._skidCooldownTimer > 0) this._skidCooldownTimer = Math.max(0, this._skidCooldownTimer - fixedDt);
    if (this._jumpStartTimer > 0) this._jumpStartTimer = Math.max(0, this._jumpStartTimer - fixedDt);
    if (this._landTimer > 0) this._landTimer = Math.max(0, this._landTimer - fixedDt);
    if (this._aimFlashTimer > 0) this._aimFlashTimer = Math.max(0, this._aimFlashTimer - fixedDt);
    if (this._aimOverrideTimer > 0) this._aimOverrideTimer = Math.max(0, this._aimOverrideTimer - fixedDt);

    if (this._extTimer > 0) {
      this._extTimer = Math.max(0, this._extTimer - fixedDt);
      if (this._extTimer <= 0 && !this._extVelOverride && !this._portalLocked) {
        this._extState = '';
        this._extMoveScale = 1.0;
        this._extLockFacing = false;
      }
    }

    // 3. Read unified movement intent (keyboard + virtual touch joystick)
    const canMove =
      this._controlEnabled &&
      !this._isDead &&
      !this._isVictory &&
      !this._portalLocked &&
      !this._dialogueActive;

    let moveX = 0;
    let moveZ = 0;
    let moveMag = 0;
    if (canMove && this._input) {
      const mv = this._input.getMoveVector(this._moveScratch);
      moveX = mv.x;
      moveZ = mv.z;
      moveMag = mv.magnitude;
    }

    // 4. Refresh / decay Coyote Time (110 ms, ONLY while grounded & vy <= 0)
    if (this.grounded && this.vy <= 0) {
      this._coyoteTimer = this._coyoteDurationSec;
    } else if (this._coyoteTimer > 0) {
      this._coyoteTimer = Math.max(0, this._coyoteTimer - fixedDt);
    }

    // 5. Autonomous Dash input consumption (if CombatStateMachine didn't already consume it)
    const hitTotalMs = this._loco.timingsMs?.hitReact?.total ?? 300;
    const hitStunMs = this._loco.timingsMs?.hitReact?.stunLock ?? 160;
    const hitStunLocked = this._hitReactTimer > Math.max(0, hitTotalMs - hitStunMs) * 0.001;
    if (
      canMove &&
      this._handleDashInput &&
      this._input &&
      !this._extVelOverride &&
      this._dashTimer <= 0 &&
      this._dashCooldownTimer <= 0 &&
      !hitStunLocked &&
      this._input.consumeAction(INTENTS.DASH)
    ) {
      this.triggerDash(moveMag > 0.12 ? moveX : null, moveMag > 0.12 ? moveZ : null);
    }

    // 6. Jump input consumption (110 ms coyote time + 160 ms sim-clock ActionBuffer!)
    const jumpAllowed =
      canMove &&
      this._hitReactTimer <= 0 &&
      !this._extVelOverride &&
      (!this._extState || this._extMoveScale > 0.3) &&
      (this._dashTimer <= 0 || this._dashTimer <= this._dashDurationSec - 0.14);

    if (jumpAllowed && this._coyoteTimer > 0 && this._input && this._input.consumeAction(INTENTS.JUMP)) {
      this._executeJump();
    }

    // Variable jump height cut on early button release
    if (
      !this.grounded &&
      this.vy > 0 &&
      !this._jumpCutApplied &&
      this._input &&
      this._input.consumeRelease(INTENTS.JUMP)
    ) {
      this.vy *= this._loco.jumpCutMult ?? 0.48;
      this._jumpCutApplied = true;
    }

    // 7. Horizontal Velocity Solver (Dash / HitReact / Combat Lunge / Snappy Ground-Air Kinematics)
    if (this._hitReactTimer > 0) {
      this._hitReactTimer = Math.max(0, this._hitReactTimer - fixedDt);
      const kbDecel = this._loco.timingsMs?.hitReact?.knockbackDecel ?? 24.0;
      const spd = Math.hypot(this.vx, this.vz);
      if (spd > 1e-4) {
        const nextSpd = Math.max(0, spd - kbDecel * fixedDt);
        const s = nextSpd / spd;
        this.vx *= s;
        this.vz *= s;
      }
    } else if (this._dashTimer > 0) {
      this._dashTimer = Math.max(0, this._dashTimer - fixedDt);
      const t01 = 1.0 - this._dashTimer / Math.max(this._dashDurationSec, 0.01);

      // Slight directional arc steer (±18° max) during dash
      if (moveMag > 0.2) {
        const curYaw = Math.atan2(this._dashDirX, this._dashDirZ);
        const desiredYaw = Math.atan2(moveX, moveZ);
        const delta = THREE.MathUtils.clamp(
          shortestAngleDelta(curYaw, desiredYaw),
          -this._dashSteerMaxRad * fixedDt * 5.0,
          this._dashSteerMaxRad * fixedDt * 5.0
        );
        const steeredYaw = curYaw + delta;
        this._dashDirX = Math.sin(steeredYaw);
        this._dashDirZ = Math.cos(steeredYaw);
        this.yaw = steeredYaw;
      }

      // Eased dash speed curve: punchy burst -> smooth roll-out into run speed
      const peakSpeed = this._loco.dashPeakSpeed ?? 13.5;
      const runSpeed = this._loco.runSpeed ?? 5.6;
      const dashSpeed =
        t01 < 0.65
          ? THREE.MathUtils.lerp(peakSpeed, peakSpeed * 0.78, t01 / 0.65)
          : THREE.MathUtils.lerp(peakSpeed * 0.78, runSpeed * 1.15, (t01 - 0.65) / 0.35);

      this.vx = this._dashDirX * dashSpeed;
      this.vz = this._dashDirZ * dashSpeed;
    } else if (this._extVelOverride) {
      this.vx = this._extVx;
      this.vz = this._extVz;
    } else if (this._lungeTimer > 0) {
      this._lungeTimer = Math.max(0, this._lungeTimer - fixedDt);
      this.vx = this._lungeVx;
      this.vz = this._lungeVz;
    } else {
      // Standard snappy arcade kinematics (zero ice-skating!)
      const walkSpeed = this._loco.walkSpeed ?? 2.6;
      const runSpeed = this._loco.runSpeed ?? 5.6;
      const strafeSpeed = this._loco.strafeCastSpeed ?? 2.8;

      let maxSpeed = runSpeed;
      if (this._aimCharging) {
        maxSpeed = strafeSpeed;
      } else if (moveMag > 0 && moveMag <= 0.55) {
        maxSpeed = THREE.MathUtils.lerp(walkSpeed * 0.5, walkSpeed, moveMag / 0.55);
      } else if (this._postDashCarryTimer > 0 && moveMag > 0.7) {
        maxSpeed = runSpeed * 1.15;
      }

      if (this._extState && this._extMoveScale < 1.0) {
        maxSpeed *= this._extMoveScale;
      }

      const targetVx = moveX * maxSpeed;
      const targetVz = moveZ * maxSpeed;

      const currSpeed = Math.hypot(this.vx, this.vz);
      const hasInput = moveMag > 0.08 && maxSpeed > 0.01;

      let rate = this.grounded
        ? (hasInput ? (this._loco.groundAccel ?? 46.0) : (this._loco.groundDecel ?? 58.0))
        : (hasInput ? (this._loco.airAccel ?? 26.0) : (this._loco.airDecel ?? 14.0));

      // Detect sharp >100° direction reversal at run speed -> crisp pivot skid + dust puff!
      if (this.grounded && hasInput && currSpeed > 3.2) {
        const dot = (this.vx * moveX + this.vz * moveZ) / (currSpeed * Math.max(moveMag, 1e-4));
        if (dot < this._skidCosThreshold) {
          rate = this._loco.skidTurnDecel ?? 82.0;
          if (this._skidCooldownTimer <= 0) {
            this._skidCooldownTimer = 0.22;
            this.springLayer.triggerStopPlant();
            if (this._bus) {
              this._skidPayload.x = this.x;
              this._skidPayload.y = this.y;
              this._skidPayload.z = this.z;
              this._skidPayload.dirX = -this.vx / currSpeed;
              this._skidPayload.dirZ = -this.vz / currSpeed;
              this._skidPayload.worldId = this._activeWorld;
              this._bus.emit(EVENTS.PLAYER_SKID, this._skidPayload);
            }
          }
        }
      }

      // Linear velocity chase (exact acceleration/deceleration feel without mushy asymptotic tail)
      const dvx = targetVx - this.vx;
      const dvz = targetVz - this.vz;
      const dvLen = Math.hypot(dvx, dvz);
      const maxDelta = rate * fixedDt;

      if (dvLen <= maxDelta || dvLen < 1e-5) {
        this.vx = targetVx;
        this.vz = targetVz;
      } else {
        const s = maxDelta / dvLen;
        this.vx += dvx * s;
        this.vz += dvz * s;
      }

      if (!hasInput && Math.hypot(this.vx, this.vz) < 0.04) {
        this.vx = 0;
        this.vz = 0;
      }

      // Smooth shortest-angle facing yaw
      if (!this._extLockFacing) {
        if (this._aimCharging) {
          // Strafe-cast: hero torso faces aim target while feet strafe!
          const aimAlpha = 1.0 - Math.exp(-(this._loco.turnRateAim ?? 22.0) * fixedDt);
          this.yaw += shortestAngleDelta(this.yaw, this.aimYaw) * aimAlpha;
        } else if (hasInput) {
          const targetYaw = Math.atan2(moveX, moveZ);
          const turnRate = !this.grounded
            ? (this._loco.turnRateAir ?? 8.5)
            : currSpeed < 0.5
              ? (this._loco.turnRateIdle ?? 16.0)
              : (this._loco.turnRateRun ?? 14.0);
          const yawAlpha = 1.0 - Math.exp(-turnRate * fixedDt);
          this.yaw += shortestAngleDelta(this.yaw, targetYaw) * yawAlpha;
        } else if (this._aimOverrideTimer > 0) {
          const aimAlpha = 1.0 - Math.exp(-(this._loco.turnRateAim ?? 22.0) * fixedDt);
          this.yaw += shortestAngleDelta(this.yaw, this._aimOverrideYaw) * aimAlpha;
        }
      }
    }

    // 8. Integrate Horizontal Position & Resolve Smooth Collision Sliding
    this.x += this.vx * fixedDt;
    this.z += this.vz * fixedDt;
    this._resolveCollisions();

    // 9. Half-Step Verlet Vertical Jump / Gravity Integration
    this._integrateVertical(fixedDt);

    // 10. Evaluate Locomotion & Airborne Animation FSM States
    const planarSpeed = Math.hypot(this.vx, this.vz);
    this._evaluateAnimationState(planarSpeed, moveMag);

    // 11. Emit PLAYER_MOVED snapshot (zero GC)
    if (this._bus) {
      const runRef = this._loco.runSpeed ?? 5.6;
      this._movedPayload.x = this.x;
      this._movedPayload.y = this.y;
      this._movedPayload.z = this.z;
      this._movedPayload.vx = this.vx;
      this._movedPayload.vz = this.vz;
      this._movedPayload.speed01 = THREE.MathUtils.clamp(planarSpeed / runRef, 0, 1.35);
      this._movedPayload.yaw = this.yaw;
      this._movedPayload.aimYaw = this.aimYaw;
      this._movedPayload.grounded = this.grounded;
      this._bus.emit(EVENTS.PLAYER_MOVED, this._movedPayload);
    }
  }

  /**
   * Per-frame visual update (`GameLoop.onRender`): interpolates root transform,
   * advances skeletal mixer + procedural spring layer, polls phase-locked L/R footsteps,
   * and updates the contact shadow disc & crisp white triangular ground aim reticle.
   *
   * @param {number} realDt Unscaled real delta time (seconds)
   * @param {number} scaledDt Hitstop-scaled delta time (seconds)
   * @param {number} [alpha=1] Fixed-step interpolation factor `[0, 1]`
   */
  update(realDt, scaledDt, alpha = 1.0) {
    const safeRealDt = Math.min(Math.max(realDt, 0), 0.05);
    const safeScaledDt = Math.min(Math.max(scaledDt, 0), 0.05);
    this._reticleClock += safeRealDt;

    // 1. Interpolate root transform smoothly between fixed ticks
    this._syncRootTransform(alpha);

    // 2. Update Aim Yaw (desktop ground-plane raycast vs movement heading)
    this._updateAimYaw(safeRealDt);

    // 3. Advance skeletal AnimationMixer + post-mixer Look-At + ProceduralSpringLayer
    const planarSpeed = Math.hypot(this.vx, this.vz);
    this.animController.update(safeRealDt, safeScaledDt, {
      vx: this.vx,
      vy: this.vy,
      vz: this.vz,
      planarSpeed,
      yaw: this.root.rotation.y,
      grounded: this.grounded,
      isCharging: this._aimCharging,
      charge01: this._aimCharge01,
      lookAtTarget: this._hasLookAtTarget ? this._lookAtTarget : null,
      rootObject: this.root,
    });

    // 4. Phase-locked L/R heel-strike footstep emission (drives cream/rose dust puffs + SFX!)
    if (
      this._bus &&
      this.animController.pollFootstep(
        planarSpeed,
        this.grounded,
        this.root.position,
        this.root.rotation.y,
        this._footstepScratch
      )
    ) {
      this._footstepPayload.x = this._footstepScratch.x;
      this._footstepPayload.y = this._footstepScratch.y;
      this._footstepPayload.z = this._footstepScratch.z;
      this._footstepPayload.foot = this._footstepScratch.foot;
      this._footstepPayload.intensity = this._footstepScratch.intensity;
      this._footstepPayload.worldId = this._activeWorld;
      this._footstepPayload.sprinting = this._footstepScratch.intensity === 'sprint';
      this._bus.emit(EVENTS.PLAYER_FOOTSTEP, this._footstepPayload);
    }

    // 5. Update Ground Contact Rig (altitude-scaled shadow disc + white triangular aim reticle)
    this._updateGroundRig(safeRealDt, planarSpeed);
  }

  /**
   * Immediately teleport hero to `(x, z, yaw)` with zero interpolation slingshot.
   * @param {number} x
   * @param {number} z
   * @param {number | null} [yaw=null]
   * @param {number} [y=0]
   */
  teleport(x, z, yaw = null, y = 0) {
    this.x = Number.isFinite(x) ? x : 0;
    this.y = Number.isFinite(y) ? y : 0;
    this.z = Number.isFinite(z) ? z : 0;
    this._prevX = this.x;
    this._prevY = this.y;
    this._prevZ = this.z;

    this.vx = 0;
    this.vy = 0;
    this.vz = 0;
    this._dashTimer = 0;
    this._lungeTimer = 0;
    this._jumpStartTimer = 0;
    this._landTimer = 0;
    this.grounded = this.y <= 0.001;
    this._coyoteTimer = this.grounded ? this._coyoteDurationSec : 0;

    if (yaw !== null && Number.isFinite(yaw)) {
      this.yaw = yaw;
      this._prevYaw = yaw;
      this.aimYaw = yaw;
    }

    this._syncRootTransform(1.0);
    this._updateGroundRig(0, 0);
  }

  /**
   * Zero-GC telemetry snapshot for `RuntimeBridge` (`window.__QA__.getState().player`).
   * @param {object} [out]
   */
  getTelemetry(out = this._telemetryOut) {
    const speed = Math.hypot(this.vx, this.vz);
    const runRef = this._loco.runSpeed ?? 5.6;
    const animTel = this.animController.getTelemetry();

    out.pos.x = Number(this.x.toFixed(3));
    out.pos.y = Number(this.y.toFixed(3));
    out.pos.z = Number(this.z.toFixed(3));
    out.vel.x = Number(this.vx.toFixed(3));
    out.vel.y = Number(this.vy.toFixed(3));
    out.vel.z = Number(this.vz.toFixed(3));
    out.speed = Number(speed.toFixed(3));
    out.speed01 = Number(THREE.MathUtils.clamp(speed / runRef, 0, 1.35).toFixed(3));
    out.yaw = Number(this.yaw.toFixed(4));
    out.aimYaw = Number(this.aimYaw.toFixed(4));
    out.grounded = this.grounded;
    out.animState = this.animController.state;
    out.isDashing = this.isDashing;
    out.isInvulnerable = this.isInvulnerable;
    out.hasSkeletalClips = animTel.hasSkeletalClips;
    out.activeClip = animTel.activeClip;
    out.mixerTime = animTel.time;
    out.activeWorld = this._activeWorld;
    return out;
  }

  /**
   * Zero-GC mixer telemetry matching `RuntimeBridge` (`window.__QA__.getState().mixers`).
   * @param {object} [out]
   */
  getMixerTelemetry(out) {
    return this.animController.getTelemetry(out);
  }

  /**
   * Clean replay reset back to Light Sanctuary spawn with zero velocity/spring residue.
   */
  reset() {
    this._isDead = false;
    this._isVictory = false;
    this._controlEnabled = true;
    this._portalLocked = false;
    this._dialogueActive = false;

    this._dashTimer = 0;
    this._dashIFramesTimer = 0;
    this._dashCooldownTimer = 0;
    this._postDashCarryTimer = 0;
    this._postHitIFramesTimer = 0;
    this._hitReactTimer = 0;
    this._skidCooldownTimer = 0;
    this._jumpStartTimer = 0;
    this._landTimer = 0;
    this._jumpCutApplied = false;
    this._lungeTimer = 0;
    this._aimCharging = false;
    this._aimCharge01 = 0;
    this._aimFlashTimer = 0;
    this._aimOverrideTimer = 0;
    this._hasLookAtTarget = false;

    this.clearExternalActionState();
    this.setActiveWorld(WORLD_IDS.LIGHT_SANCTUARY);
    this.animController.reset();
    this.teleport(this._spawnX, this._spawnZ, this._spawnYaw, this._spawnY);
  }

  /**
   * Unsubscribe EventBus listeners, dispose AnimationController & Ground Rig GPU resources.
   */
  dispose() {
    for (let i = 0; i < this._unsubs.length; i++) {
      this._unsubs[i]();
    }
    this._unsubs.length = 0;

    this.detachWeapon();
    this.animController.dispose();

    if (this._shadowMesh) {
      this._shadowMesh.geometry.dispose();
      this._shadowMat.dispose();
    }
    if (this._shadowTexture) {
      this._shadowTexture.dispose();
      this._shadowTexture = null;
    }
    if (this._aimTriangleMesh) {
      this._aimTriangleMesh.geometry.dispose();
      this._aimTriangleMat.dispose();
    }
    if (this._aimArcMesh) {
      this._aimArcMesh.geometry.dispose();
      this._aimArcMat.dispose();
    }
    if (this._aimChargeRingMesh) {
      this._aimChargeRingMesh.geometry.dispose();
      this._aimChargeRingMat.dispose();
    }
  }

  // --- Internal Builders, Physics & Event Wiring ---

  _buildGroundRig() {
    // 1. Soft radial height-scaled contact shadow disc (shares canonical mapped transparent basic program)
    const shadowGeo = new THREE.PlaneGeometry(1.42, 1.42);
    shadowGeo.rotateX(-Math.PI * 0.5);
    this._shadowMat = new THREE.MeshBasicMaterial({
      color: new THREE.Color('#4D2E2A'),
      map: this._shadowTexture,
      transparent: true,
      opacity: this._shadowBaseOpacity,
      fog: true,
      vertexColors: false,
      toneMapped: true,
      depthWrite: false,
      side: THREE.DoubleSide,
    });
    this._shadowMesh = new THREE.Mesh(shadowGeo, this._shadowMat);
    this._shadowMesh.name = 'hero_contact_shadow';
    this._shadowMesh.position.y = 0.016;
    this._shadowMesh.renderOrder = 2;
    this.groundRig.add(this._shadowMesh);

    // 2. Crisp pure-white triangular ground aim reticle (`Acornia: Mirror Worlds` Trait #6!)
    // All 3 geometries have strictly upward +Y CCW winding, so FrontSide shares the canonical unmapped basic program.
    const reticleRadius = this._combatCfg.aimAssist?.reticleRadius ?? 0.95;

    this.aimReticleGroup = new THREE.Group();
    this.aimReticleGroup.name = 'hero_aim_reticle';
    this.aimReticleGroup.position.y = 0.036;
    this.groundRig.add(this.aimReticleGroup);

    // Primary sharp white aim triangle chevron pointing along +Z
    const triGeo = createAimChevronGeometry(reticleRadius);
    this._aimTriangleMat = new THREE.MeshBasicMaterial({
      color: 0xffffff,
      transparent: true,
      opacity: 0.9,
      fog: true,
      vertexColors: false,
      toneMapped: true,
      depthWrite: false,
      side: THREE.FrontSide,
    });
    this._aimTriangleMesh = new THREE.Mesh(triGeo, this._aimTriangleMat);
    this._aimTriangleMesh.name = 'hero_aim_triangle';
    this._aimTriangleMesh.renderOrder = 5;
    this.aimReticleGroup.add(this._aimTriangleMesh);

    // Delicate forward directional arc framing hero's feet
    const arcHalf = Math.PI * 0.3;
    const arcGeo = new THREE.RingGeometry(
      reticleRadius - 0.28,
      reticleRadius - 0.21,
      24,
      1,
      -Math.PI * 0.5 - arcHalf,
      arcHalf * 2
    );
    arcGeo.rotateX(-Math.PI * 0.5);
    this._aimArcMat = new THREE.MeshBasicMaterial({
      color: 0xffffff,
      transparent: true,
      opacity: 0.42,
      fog: true,
      vertexColors: false,
      toneMapped: true,
      depthWrite: false,
      side: THREE.FrontSide,
    });
    this._aimArcMesh = new THREE.Mesh(arcGeo, this._aimArcMat);
    this._aimArcMesh.name = 'hero_aim_arc';
    this._aimArcMesh.renderOrder = 4;
    this.aimReticleGroup.add(this._aimArcMesh);

    // Expanding charge ring while holding Charged Fireball
    const chargeGeo = new THREE.RingGeometry(reticleRadius - 0.05, reticleRadius + 0.03, 32);
    chargeGeo.rotateX(-Math.PI * 0.5);
    this._aimChargeRingMat = new THREE.MeshBasicMaterial({
      color: 0x5cebff,
      transparent: true,
      opacity: 0.0,
      fog: true,
      vertexColors: false,
      toneMapped: true,
      depthWrite: false,
      side: THREE.FrontSide,
    });
    this._aimChargeRingMesh = new THREE.Mesh(chargeGeo, this._aimChargeRingMat);
    this._aimChargeRingMesh.name = 'hero_aim_charge_ring';
    this._aimChargeRingMesh.visible = false;
    this._aimChargeRingMesh.renderOrder = 4;
    this.aimReticleGroup.add(this._aimChargeRingMesh);
  }

  _executeJump() {
    let jumpVel = this._loco.jumpVelocity ?? 11.8;
    const isShortHop = this._input ? !this._input.isActionHeld(INTENTS.JUMP) : false;
    if (isShortHop) {
      jumpVel *= this._loco.jumpCutMult ?? 0.48;
      this._jumpCutApplied = true;
    } else {
      this._jumpCutApplied = false;
    }

    this.vy = jumpVel;
    this.grounded = false;
    this._coyoteTimer = 0; // Zero immediately so double-jump inside coyote window is impossible
    this._dashTimer = 0; // Allow jump-canceling dash out of recovery
    this._jumpStartTimer = (this._loco.timingsMs?.jumpStart ?? 85) * 0.001;
    this._landTimer = 0;

    this.animController.setState(ANIM_STATES.JUMP_START, {
      force: true,
      durationSec: this._jumpStartTimer,
    });

    if (this._bus) {
      this._jumpPayload.x = this.x;
      this._jumpPayload.y = this.y;
      this._jumpPayload.z = this.z;
      this._jumpPayload.isShortHop = isShortHop;
      this._jumpPayload.worldId = this._activeWorld;
      this._bus.emit(EVENTS.PLAYER_JUMP, this._jumpPayload);
    }
  }

  _integrateVertical(fixedDt) {
    const riseG = this._loco.riseGravity ?? -42.1;
    const fallG = this._loco.fallGravity ?? -77.9;
    const apexThresh = this._loco.apexHangThreshold ?? 2.2;
    const apexMult = this._loco.apexHangGravityMult ?? 0.55;
    const terminalVy = this._loco.terminalFallSpeed ?? -22.0;

    if (this.grounded && this.vy <= 0) {
      this.y = 0;
      this.vy = 0;
      return;
    }

    const holdingJump = this._input ? this._input.isActionHeld(INTENTS.JUMP) : false;
    let g;
    if (Math.abs(this.vy) < apexThresh && holdingJump) {
      g = riseG * apexMult;
    } else if (this.vy > 0) {
      g = riseG;
    } else {
      g = fallG;
    }

    // Half-step Verlet integration (exact parabolic apex height regardless of tick phase)
    this.vy = Math.max(this.vy + 0.5 * g * fixedDt, terminalVy);
    this.y += this.vy * fixedDt;
    this.vy = Math.max(this.vy + 0.5 * g * fixedDt, terminalVy);

    if (this.y <= 0) {
      const impactSpeed = Math.abs(this.vy);
      this.y = 0;
      this.vy = 0;
      this.grounded = true;
      this._jumpCutApplied = false;
      this._coyoteTimer = this._coyoteDurationSec;
      this._landTimer = (this._loco.timingsMs?.landTotal ?? 130) * 0.001;

      this.springLayer.triggerLand(impactSpeed);
      if (
        !this._isDead &&
        !this._isVictory &&
        !this._portalLocked &&
        this._dashTimer <= 0 &&
        this._hitReactTimer <= 0 &&
        !this._extState
      ) {
        this.animController.setState(ANIM_STATES.LAND, {
          force: true,
          durationSec: this._landTimer,
          skipSpringImpulse: true,
        });
      }

      if (this._bus) {
        this._landPayload.x = this.x;
        this._landPayload.y = this.y;
        this._landPayload.z = this.z;
        this._landPayload.impactSpeed = impactSpeed;
        this._landPayload.worldId = this._activeWorld;
        this._bus.emit(EVENTS.PLAYER_LAND, this._landPayload);
      }
    }
  }

  _resolveCollisions() {
    const cs = this._collisionSystem;
    if (cs && typeof cs.resolveCircle === 'function') {
      const res = cs.resolveCircle(
        this.x,
        this.z,
        this._colliderRadius,
        PLAYER_COLLISION_MASK,
        this._colOut
      );
      if (res) {
        this.x = res.x;
        this.z = res.z;
        // Project velocity cleanly along wall tangent to eliminate sliding stutter
        if (res.collided) {
          const nx = res.normalX || 0;
          const nz = res.normalZ || 0;
          const intoWall = this.vx * nx + this.vz * nz;
          if (intoWall < 0) {
            this.vx -= intoWall * nx;
            this.vz -= intoWall * nz;
          }
        }
      }
      return;
    }

    // Fallback circular clearing clamp when CollisionSystem is not attached
    const fallbackRadius =
      this._activeWorld === WORLD_IDS.SHADOW_MIRROR
        ? (this._worldLayout.mirrorArenaCombatRadius ?? 12.6)
        : (this._worldLayout.lightRadius ?? 14.0);
    const maxR = Math.max(2.0, fallbackRadius - this._colliderRadius - 0.15);
    const rSq = this.x * this.x + this.z * this.z;
    if (rSq > maxR * maxR) {
      const r = Math.sqrt(rSq);
      const nx = -this.x / r;
      const nz = -this.z / r;
      this.x = (this.x / r) * maxR;
      this.z = (this.z / r) * maxR;
      const intoWall = this.vx * nx + this.vz * nz;
      if (intoWall < 0) {
        this.vx -= intoWall * nx;
        this.vz -= intoWall * nz;
      }
    }
  }

  _evaluateAnimationState(planarSpeed, moveMag) {
    if (this._isDead) {
      this.animController.setState(ANIM_STATES.DEATH);
      return;
    }
    if (this._isVictory) {
      this.animController.setState(ANIM_STATES.VICTORY);
      return;
    }
    if (this._portalLocked) {
      this.animController.setState(ANIM_STATES.MIRROR_CHANNEL, { subMode: 'portal' });
      return;
    }
    if (this._dialogueActive) {
      this.animController.setState(ANIM_STATES.INTERACT, { subMode: 'dialogue' });
      return;
    }
    if (this._hitReactTimer > 0) {
      this.animController.setState(ANIM_STATES.HIT_REACT);
      return;
    }
    if (this._dashTimer > 0) {
      this.animController.setState(ANIM_STATES.DASH);
      return;
    }
    if (this._extState) {
      return;
    }

    // Airborne states
    if (!this.grounded) {
      if (this._jumpStartTimer > 0 && this.vy >= 8.5) {
        this.animController.setState(ANIM_STATES.JUMP_START);
      } else {
        this.animController.setState(ANIM_STATES.JUMP_AIR);
      }
      return;
    }

    // Landing brief recovery (walk-cancellable after 40 ms!)
    const walkCancelThresh =
      (this._loco.timingsMs?.landTotal ?? 130) * 0.001 -
      (this._loco.timingsMs?.landWalkCancel ?? 40) * 0.001;
    if (this._landTimer > 0) {
      if (this._landTimer > walkCancelThresh || moveMag <= 0.14) {
        return;
      }
      this._landTimer = 0;
    }

    // Grounded 1D Locomotion with Hysteresis (`Idle`/`CombatIdle` <-> `Walk` <-> `Run`)
    const bt = this._loco.blendThresholds || LOCOMOTION_CONFIG.blendThresholds;
    const curState = this.animController.state;
    const idleState = this._inCombatMode ? ANIM_STATES.COMBAT_IDLE : ANIM_STATES.IDLE;

    if (curState === ANIM_STATES.RUN) {
      if (planarSpeed <= (bt.walkToIdleSpeed ?? 0.12)) {
        this.animController.setState(idleState);
      } else if (planarSpeed <= (bt.runToWalkSpeed ?? 2.8)) {
        this.animController.setState(ANIM_STATES.WALK);
      }
    } else if (curState === ANIM_STATES.WALK) {
      if (planarSpeed <= (bt.walkToIdleSpeed ?? 0.12)) {
        this.animController.setState(idleState);
      } else if (planarSpeed > (bt.walkToRunSpeed ?? 3.1)) {
        this.animController.setState(ANIM_STATES.RUN);
      }
    } else {
      if (planarSpeed > (bt.walkToRunSpeed ?? 3.1)) {
        this.animController.setState(ANIM_STATES.RUN);
      } else if (planarSpeed > (bt.idleToWalkSpeed ?? 0.15)) {
        this.animController.setState(ANIM_STATES.WALK);
      } else {
        this.animController.setState(idleState);
      }
    }
  }

  _syncRootTransform(alpha) {
    const a = THREE.MathUtils.clamp(alpha, 0, 1);
    const rx = this._prevX + (this.x - this._prevX) * a;
    const ry = this._prevY + (this.y - this._prevY) * a;
    const rz = this._prevZ + (this.z - this._prevZ) * a;
    const rYaw = this._prevYaw + shortestAngleDelta(this._prevYaw, this.yaw) * a;

    this.root.position.set(rx, ry, rz);
    this.root.rotation.y = rYaw;
  }

  _updateAimYaw(dt) {
    if (this._aimOverrideTimer > 0) {
      const alpha = 1.0 - Math.exp(-24.0 * dt);
      this.aimYaw += shortestAngleDelta(this.aimYaw, this._aimOverrideYaw) * alpha;
      return;
    }

    // Desktop mouse pointer ground-plane aiming when camera & pointer NDC are active
    if (this._input && this._input.device === 'keyboard' && this._camera) {
      const ptr = this._input.getPointerNDC(this._pointerScratch);
      if (ptr.active && (this._inCombatMode || this._aimCharging)) {
        this._ndcVec.set(ptr.x, ptr.y, 0.5).unproject(this._camera);
        this._rayOrigin.copy(this._camera.position);
        this._rayDir.copy(this._ndcVec).sub(this._rayOrigin).normalize();

        if (Math.abs(this._rayDir.y) > 1e-4) {
          const t = (this.root.position.y - this._rayOrigin.y) / this._rayDir.y;
          if (t > 0 && t < 120) {
            const hitX = this._rayOrigin.x + this._rayDir.x * t;
            const hitZ = this._rayOrigin.z + this._rayDir.z * t;
            const dx = hitX - this.root.position.x;
            const dz = hitZ - this.root.position.z;
            if (dx * dx + dz * dz > 0.04) {
              const targetAim = Math.atan2(dx, dz);
              const alpha = 1.0 - Math.exp(-22.0 * dt);
              this.aimYaw += shortestAngleDelta(this.aimYaw, targetAim) * alpha;
              return;
            }
          }
        }
      }
    }

    // Default: track hero's facing yaw cleanly
    const followAlpha = 1.0 - Math.exp(-18.0 * dt);
    this.aimYaw += shortestAngleDelta(this.aimYaw, this.root.rotation.y) * followAlpha;
  }

  _updateGroundRig(dt, planarSpeed) {
    const altitude = Math.max(0, this.root.position.y);
    // Keep groundRig strictly pinned at ground y = 0 regardless of jump height!
    this.groundRig.position.y = -altitude;

    // 1. Height-scaled soft contact shadow disc (`02-character-locomotion.md` §3.1)
    if (this._shadowMesh) {
      const shadowScale = THREE.MathUtils.clamp(1.0 - altitude * 0.28, 0.42, 1.0);
      this._shadowMesh.scale.set(shadowScale, 1.0, shadowScale);
      const baseOp = this._shadowBaseOpacity;
      this._shadowMat.opacity = THREE.MathUtils.clamp(baseOp * (1.0 - altitude * 0.34), 0.14, baseOp);
    }

    // 2. Crisp white triangular ground aim reticle (`Acornia` Trait #6)
    if (this.aimReticleGroup) {
      const hideReticle = this._isDead || this._dialogueActive || this._isVictory;
      this.aimReticleGroup.visible = !hideReticle;

      if (!hideReticle) {
        this.aimReticleGroup.rotation.y = shortestAngleDelta(this.root.rotation.y, this.aimYaw);

        const isActiveMotion = planarSpeed > 0.2 || this.isDashing || this._inCombatMode || this._aimCharging;
        const pulse = 1.0 + Math.sin(this._reticleClock * (this._aimCharging ? 14.0 : 4.5)) * (this._aimCharging ? 0.08 : 0.03);
        const chargePush = this._aimCharging ? 1.0 + this._aimCharge01 * 0.24 : 1.0;
        const flashBoost = this._aimFlashTimer > 0 ? 1.18 : 1.0;

        this._aimTriangleMesh.scale.setScalar(pulse * chargePush * flashBoost);
        const targetTriOpacity = this._aimFlashTimer > 0
          ? 1.0
          : this._inCombatMode || this._aimCharging
            ? 0.96
            : isActiveMotion
              ? 0.84
              : 0.62;
        const opAlpha = dt > 0 ? 1.0 - Math.exp(-14.0 * dt) : 1.0;
        this._aimTriangleMat.opacity += (targetTriOpacity - this._aimTriangleMat.opacity) * opAlpha;

        const targetArcOpacity = this._aimCharging ? 0.78 : this._inCombatMode ? 0.46 : 0.28;
        this._aimArcMat.opacity += (targetArcOpacity - this._aimArcMat.opacity) * opAlpha;

        if (this._aimChargeRingMesh) {
          this._aimChargeRingMesh.visible = this._aimCharging;
          if (this._aimCharging) {
            const ringScale = 0.72 + this._aimCharge01 * 0.45;
            this._aimChargeRingMesh.scale.setScalar(ringScale);
            this._aimChargeRingMat.opacity = 0.35 + this._aimCharge01 * 0.55;
            this._aimChargeRingMat.color.setHex(this._aimCharge01 >= 0.95 ? 0xffd84d : 0x5cebff);
          }
        }
      }
    }
  }

  _bindEvents() {
    if (!this._bus) return;

    this._unsubs.push(
      this._bus.on(EVENTS.WORLD_SWAPPED, (payload) => {
        if (payload && payload.worldId) {
          this.setActiveWorld(payload.worldId);
        }
      }),

      this._bus.on(EVENTS.COMBAT_AIM_UPDATE, (payload) => {
        if (!payload) return;
        this.setAimState(payload.yaw, payload.charging, payload.charge01);
        if (payload.lockedPos) {
          this.setLookAtTarget(payload.lockedPos);
        }
      }),

      this._bus.on(EVENTS.COMBAT_CHARGE_START, (payload) => {
        if (!payload || (payload.casterId && payload.casterId !== 'player')) return;
        this._aimCharging = true;
        this._aimCharge01 = 0;
        this.springLayer.triggerSpellCharge();
      }),

      this._bus.on(EVENTS.COMBAT_ATTACK_START, (payload) => {
        if (!payload || (payload.attackerId && payload.attackerId !== 'player')) return;
        const step = payload.comboIndex || 1;
        const stateName =
          step === 3
            ? ANIM_STATES.LIGHT_ATTACK_3
            : step === 2
              ? ANIM_STATES.LIGHT_ATTACK_2
              : ANIM_STATES.LIGHT_ATTACK_1;
        const actKey = step === 3 ? 'melee3' : step === 2 ? 'melee2' : 'melee1';
        const durSec = ((this._combatCfg.playerActions?.[actKey]?.totalMs) ?? 420) * 0.001;
        this._aimFlashTimer = 0.14;
        if (!this._extVelOverride) {
          this.setExternalActionState(stateName, {
            durationSec: durSec,
            moveScale: 0.15,
            lockFacing: true,
            aimYaw: payload.yaw,
          });
          if (Number.isFinite(payload.yaw)) {
            const lungeSpd = step === 3 ? 6.2 : step === 2 ? 4.8 : 4.2;
            this.applyLunge(Math.sin(payload.yaw), Math.cos(payload.yaw), lungeSpd, 0.09);
          }
        } else {
          this.springLayer.triggerAttack(step, 'active');
        }
      }),

      this._bus.on(EVENTS.COMBAT_SPELL_CAST, (payload) => {
        if (!payload || (payload.casterId && payload.casterId !== 'player')) return;
        this._aimCharging = false;
        this._aimCharge01 = 0;
        this._aimFlashTimer = 0.18;
        const isCharged = Boolean(payload.isCharged || payload.isCrit);
        const stateName = isCharged ? ANIM_STATES.SPELL_CHARGED : ANIM_STATES.SPELL_CAST;
        const durSec = isCharged ? 0.52 : 0.38;
        const castYaw =
          Number.isFinite(payload.dirX) && Number.isFinite(payload.dirZ)
            ? Math.atan2(payload.dirX, payload.dirZ)
            : this.aimYaw;

        this.springLayer.triggerSpellRelease(isCharged);
        if (!this._extVelOverride) {
          this.setExternalActionState(stateName, {
            durationSec: durSec,
            moveScale: 0.35,
            lockFacing: true,
            aimYaw: castYaw,
          });
          if (Number.isFinite(payload.dirX) && Number.isFinite(payload.dirZ)) {
            this.applyLunge(-payload.dirX, -payload.dirZ, isCharged ? 4.2 : 2.2, 0.07);
          }
        }
      }),

      this._bus.on(EVENTS.PLAYER_DAMAGED, (payload) => {
        if (this._isDead || !payload) return;
        const hr = this._loco.timingsMs?.hitReact || LOCOMOTION_CONFIG.timingsMs.hitReact;
        this._hitReactTimer = (hr.total ?? 300) * 0.001;
        this._postHitIFramesTimer = (hr.postIFramesMs ?? 700) * 0.001;
        this._dashTimer = 0;
        this._aimCharging = false;
        this._extState = '';
        this._extTimer = 0;

        let kbDirX = -Math.sin(this.yaw);
        let kbDirZ = -Math.cos(this.yaw);
        if (Number.isFinite(payload.sourceX) && Number.isFinite(payload.sourceZ)) {
          const dx = this.x - payload.sourceX;
          const dz = this.z - payload.sourceZ;
          const len = Math.hypot(dx, dz);
          if (len > 1e-4) {
            kbDirX = dx / len;
            kbDirZ = dz / len;
          }
        }

        const kbSpeed = hr.knockbackSpeed ?? 7.5;
        this.vx = kbDirX * kbSpeed;
        this.vz = kbDirZ * kbSpeed;
        this.animController.setState(ANIM_STATES.HIT_REACT, {
          force: true,
          durationSec: this._hitReactTimer,
        });
      }),

      this._bus.on(EVENTS.PLAYER_DIED, () => {
        this._isDead = true;
        this._dashTimer = 0;
        this._hitReactTimer = 0;
        this._aimCharging = false;
        this.vx = 0;
        this.vz = 0;
        this.clearExternalActionState();
        this.animController.setState(ANIM_STATES.DEATH, { force: true });
      }),

      this._bus.on(EVENTS.WORLD_TRANSITION_START, () => {
        this._portalLocked = true;
        this._dashTimer = 0;
        this.vx = 0;
        this.vz = 0;
        this.springLayer.setPortalBeat(1);
        this.animController.setState(ANIM_STATES.MIRROR_CHANNEL, {
          force: true,
          durationSec: 1.25,
          subMode: 'portal',
        });
      }),

      this._bus.on(EVENTS.PLAYER_PORTAL_SHIFT_PHASE, (payload) => {
        if (!payload) return;
        const beat = payload.beat || 1;
        this.springLayer.setPortalBeat(beat);
        if (beat >= 5) {
          this._portalLocked = false;
        }
      }),

      this._bus.on(EVENTS.WORLD_TRANSITION_END, () => {
        this._portalLocked = false;
        this.springLayer.setPortalBeat(0);
        this.springLayer.triggerLand(5.5);
        this.animController.setState(
          this._inCombatMode ? ANIM_STATES.COMBAT_IDLE : ANIM_STATES.IDLE
        );
      }),

      this._bus.on(EVENTS.DIALOGUE_OPEN, (payload) => {
        this._dialogueActive = true;
        this.vx = 0;
        this.vz = 0;
        if (payload && payload.npcPos) {
          this.facePoint(payload.npcPos.x, payload.npcPos.z, false);
          this._dialogueNpcPos.set(
            payload.npcPos.x,
            (payload.npcPos.y ?? 0) + 1.15,
            payload.npcPos.z
          );
          this.setLookAtTarget(this._dialogueNpcPos);
        }
        this.springLayer.setDialogueBounce(true);
        this.animController.setState(ANIM_STATES.INTERACT, {
          force: true,
          subMode: 'dialogue',
        });
      }),

      this._bus.on(EVENTS.DIALOGUE_CLOSED, () => {
        this._dialogueActive = false;
        this._hasLookAtTarget = false;
        this.springLayer.setDialogueBounce(false);
        this.animController.setState(
          this._inCombatMode ? ANIM_STATES.COMBAT_IDLE : ANIM_STATES.IDLE
        );
      }),

      this._bus.on(EVENTS.UI_VICTORY_OPEN, () => {
        this._isVictory = true;
        this.vx = 0;
        this.vz = 0;
        this.clearExternalActionState();
        this.animController.setState(ANIM_STATES.VICTORY, { force: true });
      }),

      this._bus.on(EVENTS.GAME_RESET, () => {
        this.reset();
      })
    );
  }
}

export default PlayerController;
