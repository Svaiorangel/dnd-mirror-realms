/**
 * SceneManager — WebGL2 Renderer, Dual-World Procedural PMREM IBL,
 * Selective Half-Res UnrealBloomPass EffectComposer (with crisp direct fallback),
 * WebGL context-loss recovery, shader pre-warming, and resize management.
 */

import * as THREE from 'three';
import { EffectComposer } from 'three/addons/postprocessing/EffectComposer.js';
import { RenderPass } from 'three/addons/postprocessing/RenderPass.js';
import { UnrealBloomPass } from 'three/addons/postprocessing/UnrealBloomPass.js';
import { OutputPass } from 'three/addons/postprocessing/OutputPass.js';
import { RoomEnvironment } from 'three/addons/environments/RoomEnvironment.js';
import { EVENTS } from '../core/EventBus.js';
import { LIGHTING_PRESETS, VFX_CONFIG, WORLD_IDS } from '../data/gameConfig.js';

const BLOOM_DEFAULTS = Object.freeze({
  threshold: 0.92,
  strength: 0.42,
  radius: 0.35,
});

/**
 * Detect hardware vs mobile/software GPU tier so software/mobile devices stay
 * locked at 60 FPS (and lean shader program budgets) while capable desktops
 * enjoy selective HDR EffectComposer bloom.
 * @param {THREE.WebGLRenderer} renderer
 */
export function detectQualityTier(renderer) {
  const ua = typeof navigator !== 'undefined' ? navigator.userAgent || '' : '';
  const isMobile = /Mobi|Android|iPhone|iPad|iPod/i.test(ua);

  let gpuName = '';
  try {
    const gl = renderer.getContext();
    const dbg = gl && gl.getExtension('WEBGL_debug_renderer_info');
    if (dbg) {
      gpuName = String(gl.getParameter(dbg.UNMASKED_RENDERER_WEBGL) || '');
    }
  } catch {
    gpuName = '';
  }

  const isSoftware = /SwiftShader|llvmpipe|Software|Mesa OffScreen|ANGLE.*Warp/i.test(gpuName);
  const maxTex = renderer.capabilities?.maxTextureSize || 2048;

  if (isMobile || isSoftware || maxTex < 4096) {
    const cfg = VFX_CONFIG.qualityTiers.balanced;
    return {
      tier: 'balanced',
      isMobile,
      isSoftware,
      gpuName,
      maxPixelRatio: isSoftware ? 1.0 : Math.min(cfg.maxPixelRatio, 1.5),
      shadowMapSize: isSoftware ? 512 : 1024,
      useComposerBloom: false,
      maxAmbientMotes: cfg.maxAmbientMotes,
      maxDustPuffs: cfg.maxDustPuffs,
      maxSparkParticles: cfg.maxSparkParticles,
    };
  }

  const cfg = VFX_CONFIG.qualityTiers.high;
  return {
    tier: 'high',
    isMobile,
    isSoftware,
    gpuName,
    maxPixelRatio: Math.min(cfg.maxPixelRatio, 1.5),
    shadowMapSize: cfg.shadowMapSize,
    useComposerBloom: true,
    maxAmbientMotes: cfg.maxAmbientMotes,
    maxDustPuffs: cfg.maxDustPuffs,
    maxSparkParticles: cfg.maxSparkParticles,
  };
}

/**
 * Build a lightweight procedural Mirror World studio box for PMREM IBL
 * (deep void indigo ceiling, hot magenta & electric cyan bounce walls, crimson floor).
 * Disposed immediately after PMREM bake — zero retained scene geometry.
 */
function createMirrorStudioScene() {
  const studio = new THREE.Scene();
  studio.background = new THREE.Color('#130D24');

  const panelGeo = new THREE.PlaneGeometry(10, 10);
  const mats = [];

  const addPanel = (colorHex, intensity, pos, rot) => {
    const col = new THREE.Color(colorHex).multiplyScalar(intensity);
    const mat = new THREE.MeshBasicMaterial({ color: col, side: THREE.DoubleSide });
    mats.push(mat);
    const mesh = new THREE.Mesh(panelGeo, mat);
    mesh.position.set(pos[0], pos[1], pos[2]);
    mesh.rotation.set(rot[0], rot[1], rot[2]);
    studio.add(mesh);
  };

  // Top zenith (deep violet-indigo)
  addPanel('#2C1B4E', 1.2, [0, 5, 0], [Math.PI * 0.5, 0, 0]);
  // Floor bounce (deep crimson-plum wood)
  addPanel('#5A2438', 1.1, [0, -5, 0], [-Math.PI * 0.5, 0, 0]);
  // +X Electric cyan rim panel
  addPanel('#4CE8FF', 2.2, [5, 1, 0], [0, -Math.PI * 0.5, 0]);
  // -X Hot magenta-rose panel
  addPanel('#FF3377', 2.0, [-5, 1, 0], [0, Math.PI * 0.5, 0]);
  // -Z Amber sconce accent wall
  addPanel('#FFAA3B', 1.4, [0, 0.5, -5], [0, 0, 0]);
  // +Z Soft lavender-plum fill
  addPanel('#3E2563', 1.0, [0, 0.5, 5], [0, Math.PI, 0]);

  return {
    scene: studio,
    dispose: () => {
      panelGeo.dispose();
      for (let i = 0; i < mats.length; i++) mats[i].dispose();
    },
  };
}

export class SceneManager {
  /**
   * @param {object} [options]
   * @param {HTMLElement} [options.container] Mount target (defaults to #app or document.body)
   * @param {import('../core/EventBus.js').EventBus} [options.bus]
   * @param {object} [options.config]
   * @param {boolean} [options.forceBloom] Optional override for EffectComposer bloom
   */
  constructor({ container = null, bus = null, config = null, forceBloom = undefined } = {}) {
    this.bus = bus;
    this.config = config;
    this.container =
      container ||
      (typeof document !== 'undefined' ? document.getElementById('app') || document.body : null);

    this.scene = new THREE.Scene();
    this.scene.background = new THREE.Color(LIGHTING_PRESETS[WORLD_IDS.LIGHT_SANCTUARY].background);

    this.camera = null;
    this.activeWorld = WORLD_IDS.LIGHT_SANCTUARY;
    this.contextLost = false;
    this._disposed = false;

    this.width = this._measureWidth();
    this.height = this._measureHeight();

    // 1. WebGL2 Renderer (strictly WebGLRenderer — required for onBeforeCompile & GLSL ShaderMaterial)
    this.renderer = new THREE.WebGLRenderer({
      antialias: true,
      powerPreference: 'high-performance',
      alpha: false,
      stencil: false,
      preserveDrawingBuffer: false,
    });

    this.quality = detectQualityTier(this.renderer);
    if (typeof forceBloom === 'boolean') {
      this.quality.useComposerBloom = forceBloom;
    }

    this._configureRenderer();

    // Mount canvas cleanly inside container
    this.canvas = this.renderer.domElement;
    this.canvas.style.display = 'block';
    this.canvas.style.width = '100%';
    this.canvas.style.height = '100%';
    this.canvas.style.touchAction = 'none';
    if (this.container && !this.canvas.parentElement) {
      this.container.appendChild(this.canvas);
    }

    // 2. Dual Procedural PMREM IBL Environments (Light Sanctuary + Shadowfell Mirror)
    this._pmremGenerator = null;
    this.envLightRT = null;
    this.envMirrorRT = null;
    this._buildEnvironments();
    this.setWorldEnvironment(WORLD_IDS.LIGHT_SANCTUARY);

    // 3. Selective Half-Res Bloom EffectComposer (built lazily once camera attaches, or with fallback)
    this.composer = null;
    this.renderPass = null;
    this.bloomPass = null;
    this.outputPass = null;
    this._composerTarget = null;
    this._bloomEnabled = Boolean(this.quality.useComposerBloom);

    // 4. Context Loss & Resize Listeners
    this._onContextLost = this._handleContextLost.bind(this);
    this._onContextRestored = this._handleContextRestored.bind(this);
    this._onResize = this.resize.bind(this);

    this.canvas.addEventListener('webglcontextlost', this._onContextLost, false);
    this.canvas.addEventListener('webglcontextrestored', this._onContextRestored, false);

    if (typeof window !== 'undefined') {
      window.addEventListener('resize', this._onResize, { passive: true });
      // Expose canonical debug/QA hooks (Gate G2 & RuntimeBridge)
      window.renderer = this.renderer;
      window.scene = this.scene;
    }

    this._resizeObserver = null;
    if (typeof ResizeObserver !== 'undefined' && this.container) {
      this._resizeObserver = new ResizeObserver(() => this.resize());
      this._resizeObserver.observe(this.container);
    }

    // 5. EventBus Subscriptions
    this._unsubs = [];
    if (this.bus) {
      this._unsubs.push(
        this.bus.on(EVENTS.WORLD_SWAPPED, (payload) => {
          if (payload && payload.worldId) {
            this.setWorldEnvironment(payload.worldId);
          }
        })
      );
      this._unsubs.push(
        this.bus.on(EVENTS.CAMERA_BACKGROUND_BLUR, (payload) => {
          this.setBackgroundBlur(Boolean(payload?.active), payload?.radiusPx ?? 6);
        })
      );
      this._unsubs.push(
        this.bus.on(EVENTS.GAME_RESET, () => {
          this.setBackgroundBlur(false, 0);
          this.setWorldEnvironment(WORLD_IDS.LIGHT_SANCTUARY);
        })
      );
    }
  }

  _measureWidth() {
    if (this.container && this.container.clientWidth > 0) return this.container.clientWidth;
    if (typeof window !== 'undefined' && window.innerWidth > 0) return window.innerWidth;
    return 1280;
  }

  _measureHeight() {
    if (this.container && this.container.clientHeight > 0) return this.container.clientHeight;
    if (typeof window !== 'undefined' && window.innerHeight > 0) return window.innerHeight;
    return 720;
  }

  _configureRenderer() {
    const dpr = typeof window !== 'undefined' ? window.devicePixelRatio || 1 : 1;
    this.renderer.setPixelRatio(Math.min(dpr, this.quality.maxPixelRatio || 1.5));
    this.renderer.setSize(this.width, this.height, false);

    this.renderer.outputColorSpace = THREE.SRGBColorSpace;
    this.renderer.toneMapping = THREE.ACESFilmicToneMapping;
    this.renderer.toneMappingExposure = LIGHTING_PRESETS[WORLD_IDS.LIGHT_SANCTUARY].exposure;

    this.renderer.shadowMap.enabled = true;
    this.renderer.shadowMap.autoUpdate = true;

    // Version-safe soft shadows across Three.js r175–r187+ (zero deprecation warnings)
    const rev = parseInt(String(THREE.REVISION), 10) || 175;
    this.renderer.shadowMap.type =
      rev >= 182 ? THREE.PCFShadowMap : THREE.PCFSoftShadowMap;
  }

  _buildEnvironments() {
    this._disposeEnvironments();
    try {
      this._pmremGenerator = new THREE.PMREMGenerator(this.renderer);
      this._pmremGenerator.compileEquirectangularShader();

      // Light Sanctuary warm studio IBL via RoomEnvironment
      const lightRoom = new RoomEnvironment();
      this.envLightRT = this._pmremGenerator.fromScene(lightRoom, 0.04);
      lightRoom.dispose();

      // Shadowfell Mirror indigo/magenta/cyan studio IBL
      const mirrorStudio = createMirrorStudioScene();
      this.envMirrorRT = this._pmremGenerator.fromScene(mirrorStudio.scene, 0.04);
      mirrorStudio.dispose();

      this._pmremGenerator.dispose();
      this._pmremGenerator = null;
    } catch (err) {
      console.warn('[SceneManager] PMREM environment setup failed, falling back gracefully:', err);
    }
  }

  _disposeEnvironments() {
    if (this.envLightRT) {
      this.envLightRT.dispose();
      this.envLightRT = null;
    }
    if (this.envMirrorRT) {
      this.envMirrorRT.dispose();
      this.envMirrorRT = null;
    }
    if (this._pmremGenerator) {
      this._pmremGenerator.dispose();
      this._pmremGenerator = null;
    }
  }

  /**
   * Swap active PMREM environment texture without rebuilding render targets.
   * @param {string} worldId
   */
  setWorldEnvironment(worldId) {
    this.activeWorld = worldId;
    const isMirror = worldId === WORLD_IDS.SHADOW_MIRROR;
    const rt = isMirror ? this.envMirrorRT : this.envLightRT;
    if (rt && rt.texture) {
      this.scene.environment = rt.texture;
    }
    const preset = LIGHTING_PRESETS[worldId] || LIGHTING_PRESETS[WORLD_IDS.LIGHT_SANCTUARY];
    if ('environmentIntensity' in this.scene) {
      this.scene.environmentIntensity = preset.envIntensity;
    }
  }

  /**
   * Smoothly adjust PMREM environment intensity (driven by LightingDirector during transitions).
   * @param {number} intensity
   */
  setEnvironmentIntensity(intensity) {
    if ('environmentIntensity' in this.scene) {
      this.scene.environmentIntensity = intensity;
    }
  }

  /**
   * Attach primary camera and initialize EffectComposer if bloom tier is active.
   * @param {THREE.Camera} camera
   */
  attachCamera(camera) {
    this.camera = camera;
    if (typeof window !== 'undefined' && camera) {
      window.camera = camera;
    }
    if (camera && camera.isPerspectiveCamera) {
      camera.aspect = Math.max(0.1, this.width / Math.max(1, this.height));
      camera.updateProjectionMatrix();
    }
    if (this.renderPass && camera) {
      this.renderPass.camera = camera;
    } else if (this._bloomEnabled && camera) {
      this._initComposer(camera);
    }
  }

  _initComposer(camera) {
    this._disposeComposer();
    if (!camera || this.contextLost) return;

    try {
      const pixelRatio = this.renderer.getPixelRatio();
      const rtW = Math.max(1, Math.floor(this.width * pixelRatio));
      const rtH = Math.max(1, Math.floor(this.height * pixelRatio));
      const isWebGL2 = Boolean(this.renderer.capabilities?.isWebGL2);

      const rtOptions = {
        type: THREE.HalfFloatType,
        samples: isWebGL2 && !this.quality.isSoftware ? 4 : 0,
      };
      this._composerTarget = new THREE.WebGLRenderTarget(rtW, rtH, rtOptions);
      this._composerTarget.texture.name = 'SceneManager.ComposerRT';

      const composer = new EffectComposer(this.renderer, this._composerTarget);
      composer.setPixelRatio(pixelRatio);
      composer.setSize(this.width, this.height);

      const renderPass = new RenderPass(this.scene, camera);

      // Half-resolution selective HDR UnrealBloomPass
      const halfW = Math.max(1, Math.floor(this.width * 0.5));
      const halfH = Math.max(1, Math.floor(this.height * 0.5));
      const bloomPass = new UnrealBloomPass(
        new THREE.Vector2(halfW, halfH),
        BLOOM_DEFAULTS.strength,
        BLOOM_DEFAULTS.radius,
        BLOOM_DEFAULTS.threshold
      );

      // OutputPass MUST terminate EffectComposer for ACESFilmicToneMapping + sRGB encoding
      const outputPass = new OutputPass();

      composer.addPass(renderPass);
      composer.addPass(bloomPass);
      composer.addPass(outputPass);

      this.composer = composer;
      this.renderPass = renderPass;
      this.bloomPass = bloomPass;
      this.outputPass = outputPass;
    } catch (err) {
      console.warn('[SceneManager] EffectComposer initialization failed; using crisp direct render fallback:', err);
      this._disposeComposer();
      this._bloomEnabled = false;
    }
  }

  _disposeComposer() {
    if (this.bloomPass) {
      this.bloomPass.dispose?.();
      this.bloomPass = null;
    }
    if (this.outputPass) {
      this.outputPass.dispose?.();
      this.outputPass = null;
    }
    if (this.renderPass) {
      this.renderPass.dispose?.();
      this.renderPass = null;
    }
    if (this.composer) {
      this.composer.dispose?.();
      this.composer = null;
    }
    if (this._composerTarget) {
      this._composerTarget.dispose();
      this._composerTarget = null;
    }
  }

  /**
   * Dynamically toggle selective HDR EffectComposer bloom vs crisp direct rendering.
   * @param {boolean} enabled
   */
  setBloomEnabled(enabled) {
    const next = Boolean(enabled);
    if (this._bloomEnabled === next) return;
    this._bloomEnabled = next;
    if (next && this.camera) {
      this._initComposer(this.camera);
    } else if (!next) {
      this._disposeComposer();
    }
  }

  /**
   * Optional subtle CSS canvas blur during D20 sunburst / reward celebration modal.
   * Zero extra WebGL render pass overhead.
   * @param {boolean} active
   * @param {number} [radiusPx=6]
   */
  setBackgroundBlur(active, radiusPx = 6) {
    if (!this.canvas) return;
    this.canvas.style.filter = active && radiusPx > 0 ? `blur(${radiusPx}px)` : '';
  }

  /**
   * Pre-compile all WebGL2 shaders during loading screen to prevent first-use hitches.
   * Temporarily reveals hidden pooled meshes for one compile pass and restores their state.
   * @param {THREE.Camera} camera
   * @param {THREE.Object3D[]} [extraNodes=[]]
   */
  async prewarmShaders(camera, extraNodes = []) {
    const cam = camera || this.camera;
    if (!cam || this.contextLost) return;

    const savedStates = [];
    const rememberAndShow = (obj) => {
      if (!obj) return;
      savedStates.push({
        obj,
        visible: obj.visible,
        frustumCulled: obj.frustumCulled,
      });
      obj.visible = true;
      obj.frustumCulled = false;
    };

    for (let i = 0; i < extraNodes.length; i++) {
      const node = extraNodes[i];
      if (!node) continue;
      if (typeof node.traverse === 'function') {
        node.traverse((child) => {
          if (child.isMesh || child.isPoints || child.isSprite) {
            rememberAndShow(child);
          }
        });
      } else {
        rememberAndShow(node);
      }
    }

    try {
      const gl = this.renderer.getContext();
      const hasParallel = Boolean(gl && gl.getExtension('KHR_parallel_shader_compile'));
      if (hasParallel && typeof this.renderer.compileAsync === 'function') {
        await this.renderer.compileAsync(this.scene, cam);
      } else {
        this.renderer.compile(this.scene, cam);
      }
    } catch (err) {
      console.warn('[SceneManager] compileAsync fallback to compile:', err);
      try {
        this.renderer.compile(this.scene, cam);
      } catch {
        // Ignore non-fatal prewarm error
      }
    } finally {
      for (let i = savedStates.length - 1; i >= 0; i--) {
        const s = savedStates[i];
        s.obj.visible = s.visible;
        s.obj.frustumCulled = s.frustumCulled;
      }
    }
  }

  /**
   * Resize renderer, attached camera, and half-res bloom composer cleanly.
   */
  resize() {
    if (this._disposed) return;
    const w = this._measureWidth();
    const h = this._measureHeight();
    if (w <= 0 || h <= 0) return;

    this.width = w;
    this.height = h;

    const dpr = typeof window !== 'undefined' ? window.devicePixelRatio || 1 : 1;
    const cappedDpr = Math.min(dpr, this.quality.maxPixelRatio || 1.5);
    this.renderer.setPixelRatio(cappedDpr);
    this.renderer.setSize(w, h, false);

    if (this.camera && this.camera.isPerspectiveCamera) {
      this.camera.aspect = w / h;
      this.camera.updateProjectionMatrix();
    }

    if (this.composer) {
      this.composer.setPixelRatio(cappedDpr);
      this.composer.setSize(w, h);
      if (this.bloomPass) {
        // Keep UnrealBloomPass strictly half-resolution after composer.setSize
        this.bloomPass.setSize(
          Math.max(1, Math.floor(w * 0.5)),
          Math.max(1, Math.floor(h * 0.5))
        );
      }
    }
  }

  /**
   * Render one frame (selective bloom composer on high tier, crisp direct render fallback otherwise).
   * Zero allocations in hot path.
   * @param {THREE.Camera} [camera]
   */
  render(camera) {
    if (this._disposed || this.contextLost) return;
    const cam = camera || this.camera;
    if (!cam) return;

    if (this.camera !== cam) {
      this.attachCamera(cam);
    }

    if (this._bloomEnabled && this.composer) {
      if (this.renderPass && this.renderPass.camera !== cam) {
        this.renderPass.camera = cam;
      }
      this.composer.render();
    } else {
      this.renderer.render(this.scene, cam);
    }
  }

  _handleContextLost(event) {
    event.preventDefault();
    this.contextLost = true;
    this._disposeComposer();
    this._disposeEnvironments();
  }

  _handleContextRestored() {
    if (this._disposed) return;
    this.contextLost = false;

    this._configureRenderer();
    this._buildEnvironments();
    this.setWorldEnvironment(this.activeWorld);

    // Flag textures & materials for clean GPU re-upload after context restore
    this.scene.traverse((node) => {
      if (node.isMesh || node.isPoints || node.isSprite) {
        const mats = Array.isArray(node.material) ? node.material : [node.material];
        for (let i = 0; i < mats.length; i++) {
          const mat = mats[i];
          if (!mat) continue;
          mat.needsUpdate = true;
          for (const key in mat) {
            const val = mat[key];
            if (val && val.isTexture) {
              val.needsUpdate = true;
            }
          }
        }
      }
    });

    this.renderer.shadowMap.needsUpdate = true;

    if (this._bloomEnabled && this.camera) {
      this._initComposer(this.camera);
    }

    if (this.camera) {
      this.render(this.camera);
    }
  }

  /**
   * Snapshot renderer telemetry for RuntimeBridge / perf-budget.mjs.
   */
  getRenderStats() {
    const info = this.renderer.info;
    return {
      drawCalls: info.render.calls,
      triangles: info.render.triangles,
      geometries: info.memory.geometries,
      textures: info.memory.textures,
      programs: info.programs ? info.programs.length : 0,
      qualityTier: this.quality.tier,
      bloomActive: Boolean(this._bloomEnabled && this.composer),
      contextLost: this.contextLost,
    };
  }

  dispose() {
    if (this._disposed) return;
    this._disposed = true;

    for (let i = 0; i < this._unsubs.length; i++) {
      this._unsubs[i]();
    }
    this._unsubs.length = 0;

    if (this._resizeObserver) {
      this._resizeObserver.disconnect();
      this._resizeObserver = null;
    }
    if (typeof window !== 'undefined') {
      window.removeEventListener('resize', this._onResize);
    }
    if (this.canvas) {
      this.canvas.removeEventListener('webglcontextlost', this._onContextLost);
      this.canvas.removeEventListener('webglcontextrestored', this._onContextRestored);
    }

    this._disposeComposer();
    this._disposeEnvironments();
    this.renderer.dispose();
  }
}

export default SceneManager;
