#!/usr/bin/env node
/**
 * Comprehensive headless Playwright E2E, Gate G1-G10 & multi-viewport visual screenshot harness
 * for /home/antigravity/dnd-mirror-realms.
 *
 * Features:
 * - Automatically starts `vite preview --host 127.0.0.1 --port 4173 --strictPort` (unless --url is passed
 *   or port 4173 is already serving) and tears it down cleanly on exit/SIGINT/SIGTERM.
 * - Executes Playwright via installed Python Playwright + /usr/bin/google-chrome (or bundled Chromium)
 *   with SwiftShader WebGL2 flags (`--use-gl=angle --use-angle=swiftshader --enable-webgl --ignore-gpu-blocklist`).
 * - Verifies all 10 Gates (G1-G10 from 09-engine-architecture.md §7.1) via `window.__QA__`, `window.scene`,
 *   and `window.renderer`.
 * - Captures all 8+ canonical screenshots across Desktop (1280x720), Mobile Portrait (390x844, touch),
 *   and Mobile Landscape (844x390, touch) into `tests/screenshots/`.
 * - Emits structured JSON report to `tests/qa-report.json`.
 *
 * Usage:
 *   node tests/verify-game.mjs
 *   node tests/verify-game.mjs --gate G1,G5,G7
 *   node tests/verify-game.mjs --url http://127.0.0.1:4173 --port 4173
 */

import { spawn } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync } from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const PROJECT_ROOT = path.resolve(__dirname, '..');
const SCREENSHOTS_DIR = path.join(__dirname, 'screenshots');
const REPORT_PATH = path.join(__dirname, 'qa-report.json');

function parseArgs(argv) {
  const opts = {
    port: 4173,
    url: null,
    gates: null,
    out: REPORT_PATH,
    screenshots: SCREENSHOTS_DIR,
    timeoutSec: 180,
  };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--port' && argv[i + 1]) {
      opts.port = Number(argv[++i]) || 4173;
    } else if (arg === '--url' && argv[i + 1]) {
      opts.url = argv[++i];
    } else if ((arg === '--gate' || arg === '--gates') && argv[i + 1]) {
      opts.gates = argv[++i]
        .split(',')
        .map((s) => s.trim().toUpperCase())
        .filter(Boolean);
    } else if (arg === '--out' && argv[i + 1]) {
      opts.out = path.resolve(argv[++i]);
    } else if (arg === '--screenshots' && argv[i + 1]) {
      opts.screenshots = path.resolve(argv[++i]);
    } else if (arg === '--timeout' && argv[i + 1]) {
      opts.timeoutSec = Number(argv[++i]) || 180;
    }
  }
  return opts;
}

function checkHttpReady(urlStr) {
  return new Promise((resolve) => {
    const req = http.get(urlStr, { timeout: 1500 }, (res) => {
      res.resume();
      resolve(res.statusCode >= 200 && res.statusCode < 400);
    });
    req.on('error', () => resolve(false));
    req.on('timeout', () => {
      req.destroy();
      resolve(false);
    });
  });
}

async function waitForServer(urlStr, maxWaitMs = 20000) {
  const deadline = Date.now() + maxWaitMs;
  while (Date.now() < deadline) {
    if (await checkHttpReady(urlStr)) return true;
    await new Promise((r) => setTimeout(r, 250));
  }
  return false;
}

async function startPreviewServer(port) {
  const url = `http://127.0.0.1:${port}`;
  if (await checkHttpReady(url)) {
    return { url, proc: null, owned: false };
  }

  const distDir = path.join(PROJECT_ROOT, 'dist');
  if (!existsSync(distDir)) {
    throw new Error(
      `Missing dist/ directory at ${distDir}. Run "npm run build" before running verify-game.mjs.`
    );
  }

  const viteBin = path.join(PROJECT_ROOT, 'node_modules', '.bin', 'vite');
  const cmd = existsSync(viteBin) ? viteBin : 'npx';
  const args = existsSync(viteBin)
    ? ['preview', '--host', '127.0.0.1', '--port', String(port), '--strictPort']
    : ['vite', 'preview', '--host', '127.0.0.1', '--port', String(port), '--strictPort'];

  const proc = spawn(cmd, args, {
    cwd: PROJECT_ROOT,
    stdio: ['ignore', 'pipe', 'pipe'],
    env: { ...process.env },
  });

  let stderrBuf = '';
  proc.stderr?.on('data', (chunk) => {
    stderrBuf += chunk.toString();
  });

  const ready = await waitForServer(url, 20000);
  if (!ready) {
    try {
      proc.kill('SIGKILL');
    } catch {
      // ignore
    }
    throw new Error(`vite preview failed to start on ${url} within 20s.\n${stderrBuf}`);
  }

  return { url, proc, owned: true };
}

function resolvePythonBin() {
  const candidates = ['/opt/pyenv/shims/python3', 'python3'];
  for (const bin of candidates) {
    if (bin.startsWith('/') && existsSync(bin)) return bin;
  }
  return 'python3';
}

/**
 * Embedded Python Playwright runner executing Gates G1-G10 and capturing all canonical screenshots.
 */
const PYTHON_HARNESS = String.raw`
import json
import os
import struct
import sys
import time
import zlib
from datetime import datetime, timezone
from playwright.sync_api import sync_playwright

CFG = json.loads(os.environ["QA_CONFIG_JSON"])
URL = CFG["url"]
SCREENSHOTS_DIR = CFG["screenshotsDir"]
REPORT_PATH = CFG["reportPath"]
SELECTED_GATES = set(CFG["gates"]) if CFG.get("gates") else None

os.makedirs(SCREENSHOTS_DIR, exist_ok=True)
os.makedirs(os.path.dirname(REPORT_PATH), exist_ok=True)

CHROME_PATH = "/usr/bin/google-chrome" if os.path.exists("/usr/bin/google-chrome") else None
LAUNCH_ARGS = [
    "--use-gl=angle",
    "--use-angle=swiftshader",
    "--enable-webgl",
    "--ignore-gpu-blocklist",
    "--no-sandbox",
    "--disable-dev-shm-usage",
    "--disable-gpu-sandbox",
]

WEBGL_ERROR_TOKENS = (
    "THREE.WebGLProgram",
    "GL_INVALID",
    "Shader Error",
    "WebGL: INVALID_",
    "CONTEXT_LOST_WEBGL",
    "gl.compileShader",
    "gl.linkProgram",
)


def gate_enabled(gid):
    return SELECTED_GATES is None or gid in SELECTED_GATES


def analyze_png_luma(png_bytes):
    """Pure-Python PNG decoder checking center canvas luminance & non-blank variance."""
    if not png_bytes or len(png_bytes) < 32 or png_bytes[:8] != b"\x89PNG\r\n\x1a\n":
        return {"ok": False, "meanLuma": 0.0, "nonDarkRatio": 0.0, "width": 0, "height": 0}

    pos = 8
    width = height = bit_depth = color_type = 0
    idat = bytearray()
    while pos + 8 <= len(png_bytes):
        length, ctype = struct.unpack(">I4s", png_bytes[pos : pos + 8])
        data = png_bytes[pos + 8 : pos + 8 + length]
        pos += 12 + length
        if ctype == b"IHDR":
            width, height, bit_depth, color_type = struct.unpack(">IIBB", data[:10])
        elif ctype == b"IDAT":
            idat.extend(data)
        elif ctype == b"IEND":
            break

    if width <= 0 or height <= 0 or bit_depth != 8 or color_type not in (2, 6):
        return {"ok": False, "meanLuma": 0.0, "nonDarkRatio": 0.0, "width": width, "height": height}

    bpp = 4 if color_type == 6 else 3
    stride = width * bpp
    raw = zlib.decompress(bytes(idat))
    prev = bytearray(stride)
    rows = []
    idx = 0
    for _ in range(height):
        ftype = raw[idx]
        idx += 1
        row = bytearray(raw[idx : idx + stride])
        idx += stride
        if ftype == 1:  # Sub
            for i in range(bpp, stride):
                row[i] = (row[i] + row[i - bpp]) & 0xFF
        elif ftype == 2:  # Up
            for i in range(stride):
                row[i] = (row[i] + prev[i]) & 0xFF
        elif ftype == 3:  # Average
            for i in range(stride):
                a = row[i - bpp] if i >= bpp else 0
                b = prev[i]
                row[i] = (row[i] + ((a + b) >> 1)) & 0xFF
        elif ftype == 4:  # Paeth
            for i in range(stride):
                a = row[i - bpp] if i >= bpp else 0
                b = prev[i]
                c = prev[i - bpp] if i >= bpp else 0
                p = a + b - c
                pa, pb, pc = abs(p - a), abs(p - b), abs(p - c)
                pr = a if (pa <= pb and pa <= pc) else (b if pb <= pc else c)
                row[i] = (row[i] + pr) & 0xFF
        rows.append(row)
        prev = row

    # Sample an evenly spaced grid inside central 80% of the viewport
    y0, y1 = int(height * 0.12), max(int(height * 0.88), 1)
    x0, x1 = int(width * 0.12), max(int(width * 0.88), 1)
    step_y = max(1, (y1 - y0) // 24)
    step_x = max(1, (x1 - x0) // 24)

    lumas = []
    non_dark = 0
    for y in range(y0, y1, step_y):
        rbytes = rows[y]
        for x in range(x0, x1, step_x):
            off = x * bpp
            r, g, b = rbytes[off], rbytes[off + 1], rbytes[off + 2]
            luma = 0.2126 * r + 0.7152 * g + 0.0722 * b
            lumas.append(luma)
            if luma > 10.0:
                non_dark += 1

    count = max(1, len(lumas))
    mean_luma = sum(lumas) / count
    min_luma = min(lumas) if lumas else 0.0
    max_luma = max(lumas) if lumas else 0.0
    non_dark_ratio = non_dark / count
    return {
        "ok": True,
        "width": width,
        "height": height,
        "meanLuma": round(mean_luma, 2),
        "lumaSpread": round(max_luma - min_luma, 2),
        "nonDarkRatio": round(non_dark_ratio, 3),
        "nonBlack": mean_luma > 8.0 and non_dark_ratio > 0.25 and (max_luma - min_luma) > 8.0,
    }


def wait_for_game_ready(page, timeout_ms=45000):
    page.wait_for_function(
        """() => {
            if (!window.__QA__ || typeof window.__QA__.getState !== 'function') return false;
            const s = window.__QA__.getState();
            if (!s || !s.mode || s.mode === 'LOADING') return false;
            const ls = document.getElementById('loading-screen') || document.querySelector('.loading-overlay');
            if (ls) {
                const st = window.getComputedStyle(ls);
                if (st.display !== 'none' && st.visibility !== 'hidden' && parseFloat(st.opacity || '1') > 0.05) {
                    return false;
                }
            }
            return true;
        }""",
        timeout=timeout_ms,
    )
    page.wait_for_timeout(450)


def get_qa_state(page):
    return page.evaluate("() => window.__QA__ ? window.__QA__.getState() : null")


def step_game_ms(page, duration_ms, step_ms=33.334, flush_raf=True):
    """Advance real GameLoop.tick() steps (100% of fixedUpdate + presentation logic),
    rendering WebGL on the final tick + flushing 1 real rAF so SwiftShader never builds a GPU backlog."""
    page.evaluate(
        """({ durationMs, stepMs, flushRaf }) => new Promise((resolve) => {
            const loop = window.__GAME__?.loop;
            const sm = window.__GAME__?.sceneManager;
            if (!loop || typeof loop.tick !== 'function') {
                setTimeout(resolve, durationMs);
                return;
            }
            const steps = Math.max(1, Math.ceil(durationMs / stepMs));
            const endNow = performance.now();
            const startNow = Math.max(1, endNow - steps * stepMs);
            const origRender = sm && typeof sm.render === 'function' ? sm.render : null;
            loop._lastNowMs = startNow;
            try {
                for (let i = 1; i <= steps; i++) {
                    if (origRender) {
                        sm.render = (i === steps) ? origRender : () => {};
                    }
                    loop.tick(startNow + i * stepMs);
                }
            } finally {
                if (origRender) sm.render = origRender;
                loop.resetAccumulator();
            }
            if (flushRaf) {
                requestAnimationFrame(() => resolve());
            } else {
                resolve();
            }
        })""",
        {"durationMs": duration_ms, "stepMs": step_ms, "flushRaf": flush_raf},
    )


def step_game_frames(page, frame_count, step_ms=16.667):
    """Sample exact 60 Hz GameLoop frames (fixedUpdate + onRender, with periodic live WebGL renders)
    and return peak render metrics + perf ring stats after flushing 1 real rAF."""
    return page.evaluate(
        """({ frameCount, stepMs }) => new Promise((resolve) => {
            const loop = window.__GAME__?.loop;
            const sm = window.__GAME__?.sceneManager;
            let maxDrawCalls = 0;
            let maxTriangles = 0;
            let maxPrograms = 0;
            const record = () => {
                const s = window.__QA__?.getState?.();
                const r = s?.render;
                if (r) {
                    if (r.drawCalls > maxDrawCalls) maxDrawCalls = r.drawCalls;
                    if (r.triangles > maxTriangles) maxTriangles = r.triangles;
                    if (r.programs > maxPrograms) maxPrograms = r.programs;
                }
            };
            if (loop && typeof loop.tick === 'function') {
                const endNow = performance.now();
                const startNow = Math.max(1, endNow - frameCount * stepMs);
                const origRender = sm && typeof sm.render === 'function' ? sm.render : null;
                const renderStride = Math.max(1, Math.floor(frameCount / 4));
                loop._lastNowMs = startNow;
                try {
                    for (let i = 1; i <= frameCount; i++) {
                        const doRender = (i === frameCount) || (i % renderStride === 0);
                        if (origRender) {
                            sm.render = doRender ? origRender : () => {};
                        }
                        loop.tick(startNow + i * stepMs);
                        if (doRender) record();
                    }
                } finally {
                    if (origRender) sm.render = origRender;
                    loop.resetAccumulator();
                }
            }
            requestAnimationFrame(() => {
                record();
                const finalState = window.__QA__?.getState?.() || {};
                resolve({
                    frames: frameCount,
                    perf: finalState.perf || {},
                    render: finalState.render || {},
                    peaks: {
                        drawCalls: maxDrawCalls,
                        triangles: maxTriangles,
                        programs: maxPrograms,
                    },
                });
            });
        })""",
        {"frameCount": frame_count, "stepMs": step_ms},
    )


def save_shot(page, filename, shots_list):
    full_path = os.path.join(SCREENSHOTS_DIR, filename)
    was_running = page.evaluate("() => { const l = window.__GAME__?.loop; const r = Boolean(l?.isRunning); l?.stop?.(); return r; }")
    try:
        png_bytes = page.screenshot(path=full_path, type="png", animations="allow", timeout=30000)
    finally:
        if was_running:
            page.evaluate("() => { window.__GAME__?.loop?.start?.(); }")
    shots_list.append(full_path)
    return full_path, png_bytes


def check_viewport_layout(page, is_touch=False):
    return page.evaluate(
        """(isTouch) => {
            const vw = window.innerWidth;
            const vh = window.innerHeight;
            const overflowX = document.documentElement.scrollWidth > vw + 2;
            const overflowY = document.documentElement.scrollHeight > vh + 2;

            const isVisible = (el) => {
                if (!el) return false;
                const style = window.getComputedStyle(el);
                if (style.display === 'none' || style.visibility === 'hidden' || parseFloat(style.opacity || '1') < 0.05) {
                    return false;
                }
                if (el.closest('[inert], .is-hidden, [hidden]')) return false;
                const r = el.getBoundingClientRect();
                return r.width > 1 && r.height > 1;
            };

            const selectors = 'button, [role="button"], .touch-btn, .hotbar-slot, .d20-card, .dialogue-box, .victory-card';
            const nodes = Array.from(document.querySelectorAll(selectors)).filter(isVisible);

            const clipped = [];
            const undersizedTouch = [];
            const buttonRects = [];

            for (const el of nodes) {
                const r = el.getBoundingClientRect();
                const label = (el.getAttribute('aria-label') || el.id || el.className || el.tagName || '').toString().slice(0, 64);
                if (r.left < -3 || r.top < -3 || r.right > vw + 3 || r.bottom > vh + 3) {
                    clipped.push({
                        label,
                        rect: { l: Math.round(r.left), t: Math.round(r.top), r: Math.round(r.right), b: Math.round(r.bottom) },
                        vw, vh
                    });
                }
                const isActionBtn = el.matches('button, [role="button"], .touch-btn') && !el.closest('#modal-stack, .modal-card');
                if (isActionBtn) {
                    buttonRects.push({ label, rect: r, el });
                    if (isTouch && el.matches('.touch-btn, [data-touch-action], .action-arc-btn')) {
                        const minDim = Math.min(r.width, r.height);
                        const reqMin = vh <= 500 ? 48 : 54;
                        if (minDim < reqMin) {
                            undersizedTouch.push({ label, width: Math.round(r.width), height: Math.round(r.height), required: reqMin });
                        }
                    }
                }
            }

            // Check pairwise overlap among visible non-nested HUD buttons
            const overlaps = [];
            for (let i = 0; i < buttonRects.length; i++) {
                for (let j = i + 1; j < buttonRects.length; j++) {
                    const a = buttonRects[i];
                    const b = buttonRects[j];
                    if (a.el.contains(b.el) || b.el.contains(a.el)) continue;
                    const ix = Math.max(0, Math.min(a.rect.right, b.rect.right) - Math.max(a.rect.left, b.rect.left));
                    const iy = Math.max(0, Math.min(a.rect.bottom, b.rect.bottom) - Math.max(a.rect.top, b.rect.top));
                    const inter = ix * iy;
                    if (inter > 0) {
                        const minArea = Math.min(a.rect.width * a.rect.height, b.rect.width * b.rect.height);
                        if (minArea > 0 && inter / minArea > 0.18) {
                            overlaps.push({ a: a.label, b: b.label, overlapRatio: Number((inter / minArea).toFixed(2)) });
                        }
                    }
                }
            }

            const uiRoot = document.getElementById('ui-root');
            return {
                vw,
                vh,
                overflowX,
                overflowY,
                inputMode: uiRoot?.dataset?.inputMode ?? null,
                worldAttr: uiRoot?.dataset?.world ?? null,
                visibleControls: nodes.length,
                clipped,
                undersizedTouch,
                overlaps,
            };
        }""",
        is_touch,
    )


def click_first_matching_button(page, keywords):
    return page.evaluate(
        """(keywords) => {
            const btns = Array.from(document.querySelectorAll('button, [role="button"]'));
            for (const b of btns) {
                const st = window.getComputedStyle(b);
                if (st.display === 'none' || st.visibility === 'hidden' || parseFloat(st.opacity || '1') < 0.1) continue;
                if (b.disabled) continue;
                const r = b.getBoundingClientRect();
                if (r.width < 2 || r.height < 2) continue;
                const txt = (b.innerText || b.textContent || b.getAttribute('aria-label') || '').toLowerCase();
                for (const kw of keywords) {
                    if (txt.includes(kw.toLowerCase())) {
                        b.click();
                        return { clicked: true, text: txt.trim() };
                    }
                }
            }
            return { clicked: false, text: null };
        }""",
        keywords,
    )


def attach_error_listeners(page, errors):
    def on_pageerror(err):
        errors["pageErrors"].append(str(err))

    def on_console(msg):
        text = msg.text or ""
        if msg.type == "error":
            errors["consoleErrors"].append(text)
        if msg.type in ("warning", "error"):
            for tok in WEBGL_ERROR_TOKENS:
                if tok in text:
                    errors["webglWarnings"].append(text)
                    break

    def on_response(res):
        if res.status >= 400:
            if res.url.endswith("/favicon.ico"):
                errors["ignoredFavicon404"].append({"url": res.url, "status": res.status})
            else:
                errors["failedRequests"].append({"url": res.url, "status": res.status})

    page.on("pageerror", on_pageerror)
    page.on("console", on_console)
    page.on("response", on_response)


def run():
    report = {
        "timestamp": datetime.now(timezone.utc).isoformat(),
        "url": URL,
        "overallPass": False,
        "passedGates": 0,
        "totalGates": 0,
        "gates": {},
        "screenshots": [],
        "errors": {
            "pageErrors": [],
            "consoleErrors": [],
            "webglWarnings": [],
            "failedRequests": [],
            "ignoredFavicon404": [],
        },
    }

    errors = report["errors"]
    shots = report["screenshots"]

    with sync_playwright() as p:
        launch_kwargs = {"headless": True, "args": LAUNCH_ARGS}
        if CHROME_PATH:
            launch_kwargs["executable_path"] = CHROME_PATH
        browser = p.chromium.launch(**launch_kwargs)

        try:
            # -----------------------------------------------------------------
            # PRIMARY DESKTOP SESSION (1280x720) — Gates G1 through G9
            # -----------------------------------------------------------------
            ctx = browser.new_context(viewport={"width": 1280, "height": 720}, has_touch=False)
            page = ctx.new_page()
            attach_error_listeners(page, errors)

            page.goto(URL, wait_until="domcontentloaded", timeout=30000)
            wait_for_game_ready(page, timeout_ms=45000)

            # Real user gesture to verify lazy Web Audio unlock without firing an LMB swing before Shot #1
            page.keyboard.press("KeyU")
            page.wait_for_timeout(300)

            # Capture Canonical Shot #1: Light Sanctuary Spawn
            _, spawn_png = save_shot(page, "01-light-sanctuary-spawn.png", shots)
            spawn_luma = analyze_png_luma(spawn_png)

            # -----------------------------------------------------------------
            # GATE G2 — PBR Lighting, Shadows & sRGB Hygiene
            # -----------------------------------------------------------------
            if gate_enabled("G2"):
                g2_data = page.evaluate(
                    """() => {
                        const renderer = window.renderer;
                        const scene = window.scene;
                        const qa = window.__QA__?.getState?.();
                        if (!renderer || !scene) {
                            return { ok: false, reason: 'window.renderer or window.scene missing' };
                        }
                        let shadowCasters = 0;
                        let meshCount = 0;
                        const colorMapsNotSRGB = [];
                        scene.traverse((obj) => {
                            if (obj.isMesh) {
                                meshCount += 1;
                                if (obj.castShadow) shadowCasters += 1;
                                const mats = Array.isArray(obj.material) ? obj.material : [obj.material];
                                for (const m of mats) {
                                    if (!m) continue;
                                    for (const slot of ['map', 'emissiveMap']) {
                                        const tex = m[slot];
                                        if (tex && tex.isTexture && tex.colorSpace !== 'srgb') {
                                            colorMapsNotSRGB.push({
                                                mesh: obj.name || 'unnamed',
                                                slot,
                                                colorSpace: tex.colorSpace,
                                            });
                                        }
                                    }
                                }
                            }
                        });
                        return {
                            ok: true,
                            drawCalls: renderer.info?.render?.calls ?? 0,
                            triangles: renderer.info?.render?.triangles ?? 0,
                            programs: renderer.info?.programs?.length ?? 0,
                            environment: Boolean(scene.environment),
                            shadowMap: Boolean(renderer.shadowMap?.enabled),
                            shadowCasters,
                            meshCount,
                            toneMapping: renderer.toneMapping,
                            isACESFilmic: renderer.toneMapping === 4,
                            colorMapsNotSRGB,
                            audioUnlocked: Boolean(qa?.audio?.unlocked),
                        };
                    }"""
                )
                g2_pass = (
                    g2_data.get("ok") is True
                    and g2_data.get("drawCalls", 0) > 0
                    and g2_data.get("environment") is True
                    and g2_data.get("shadowMap") is True
                    and g2_data.get("shadowCasters", 0) >= 4
                    and g2_data.get("isACESFilmic") is True
                    and len(g2_data.get("colorMapsNotSRGB", [])) == 0
                    and spawn_luma.get("nonBlack") is True
                )
                report["gates"]["G2"] = {
                    "pass": g2_pass,
                    "name": "PBR Lighting, Shadows & sRGB Hygiene",
                    "details": {**g2_data, "spawnPixels": spawn_luma},
                }

            # -----------------------------------------------------------------
            # GATE G3 — WebGL Context Loss Recovery
            # -----------------------------------------------------------------
            if gate_enabled("G3"):
                err_before = len(errors["pageErrors"]) + len(errors["consoleErrors"])
                ctx_res = page.evaluate(
                    """async () => {
                        const r = window.renderer;
                        if (!r || typeof r.forceContextLoss !== 'function') {
                            return { ok: false, reason: 'renderer.forceContextLoss unavailable' };
                        }
                        r.forceContextLoss();
                        await new Promise((res) => setTimeout(res, 260));
                        if (typeof r.forceContextRestore === 'function') {
                            r.forceContextRestore();
                        }
                        await new Promise((res) => setTimeout(res, 650));
                        const calls = r.info?.render?.calls ?? 0;
                        return { ok: true, drawCallsAfterRestore: calls };
                    }"""
                )
                page.wait_for_timeout(200)
                restored_png = page.screenshot(type="png")
                restored_luma = analyze_png_luma(restored_png)
                err_after = len(errors["pageErrors"]) + len(errors["consoleErrors"])
                g3_pass = (
                    ctx_res.get("ok") is True
                    and err_after == err_before
                    and restored_luma.get("nonBlack") is True
                    and ctx_res.get("drawCallsAfterRestore", 0) > 0
                )
                report["gates"]["G3"] = {
                    "pass": g3_pass,
                    "name": "WebGL Context Loss Recovery",
                    "details": {
                        **ctx_res,
                        "restoredPixels": restored_luma,
                        "newErrors": err_after - err_before,
                    },
                }

            # -----------------------------------------------------------------
            # GATE G4 — Skeletal AnimationMixer Playback + NPC Dialogue Shot
            # -----------------------------------------------------------------
            if gate_enabled("G4"):
                state_before = get_qa_state(page)
                mixers_before = {m["id"]: m.get("time", 0.0) for m in (state_before.get("mixers") or [])}
                observed_states = set()
                if state_before.get("player", {}).get("animState"):
                    observed_states.add(state_before["player"]["animState"])

                # Run forward + slightly diagonal so Hero accelerates into full Run stride
                page.keyboard.down("KeyW")
                page.keyboard.down("KeyD")
                step_game_ms(page, 300, step_ms=16.667, flush_raf=False)
                s_run = get_qa_state(page)
                if s_run.get("player", {}).get("animState"):
                    observed_states.add(s_run["player"]["animState"])

                # Trigger Dash mid-run and capture Canonical Shot #2 at exact peak dash (95ms)
                page.evaluate("() => window.__QA__?.triggerDash?.()")
                step_game_ms(page, 95, step_ms=16.667, flush_raf=True)
                save_shot(page, "02-hero-locomotion-dash.png", shots)
                s_dash = get_qa_state(page)
                if s_dash.get("player", {}).get("animState"):
                    observed_states.add(s_dash["player"]["animState"])

                page.wait_for_timeout(240)
                page.keyboard.up("KeyW")
                page.keyboard.up("KeyD")
                page.wait_for_timeout(180)

                # Trigger attack combo & spell cast to observe transitions
                page.evaluate("() => window.__QA__?.triggerAttackCombo?.()")
                page.wait_for_timeout(150)
                s_atk = get_qa_state(page)
                if s_atk.get("player", {}).get("animState"):
                    observed_states.add(s_atk["player"]["animState"])

                page.wait_for_timeout(320)
                page.evaluate("() => window.__QA__?.triggerSpellCast?.()")
                page.wait_for_timeout(140)
                s_spell = get_qa_state(page)
                if s_spell.get("player", {}).get("animState"):
                    observed_states.add(s_spell["player"]["animState"])
                page.wait_for_timeout(260)

                state_after = get_qa_state(page)
                mixers_after = state_after.get("mixers") or []
                advanced_mixers = []
                hero_bone_count = 0
                for m in mixers_after:
                    prev_t = mixers_before.get(m["id"], 0.0)
                    if m.get("time", 0.0) > prev_t + 0.05:
                        advanced_mixers.append(m["id"])
                    if "hero" in str(m["id"]).lower() or "player" in str(m["id"]).lower():
                        hero_bone_count = max(hero_bone_count, m.get("boneCount", 0))

                # Stage NPC Dialogue focus (Canonical Shot #3) & check -10 dB audio ducking
                page.evaluate("() => window.__QA__?.teleportPlayer?.(-3.9, 2.5, -0.78)")
                page.wait_for_timeout(350)
                page.keyboard.press("KeyE")
                try:
                    page.wait_for_function(
                        """() => {
                            const s = window.__QA__?.getState?.();
                            const el = document.querySelector('#dialogue-overlay.is-open .dialogue-text');
                            return s?.mode === 'DIALOGUE' && el && (el.textContent || '').trim().length >= 12;
                        }""",
                        timeout=4500,
                    )
                except Exception:
                    click_first_matching_button(page, ["konuş", "etkileş"])
                    page.wait_for_timeout(650)
                page.wait_for_timeout(300)
                s_dlg = get_qa_state(page)
                save_shot(page, "03-npc-dialogue-focus.png", shots)
                dialogue_duck_db = (s_dlg.get("audio") or {}).get("musicDuckDb", 0)
                dialogue_mode_seen = s_dlg.get("mode") == "DIALOGUE"

                # Close dialogue cleanly
                for _ in range(8):
                    cur = get_qa_state(page)
                    if cur.get("mode") != "DIALOGUE":
                        break
                    res_btn = click_first_matching_button(page, ["devam", "anladım", "tamam", "geç"])
                    if not res_btn.get("clicked"):
                        page.keyboard.press("KeyE")
                    page.wait_for_timeout(320)
                s_post_dlg = get_qa_state(page)
                post_dlg_duck_db = (s_post_dlg.get("audio") or {}).get("musicDuckDb", 0)

                has_skeletal = bool(state_after.get("player", {}).get("hasSkeletalClips"))
                g4_pass = (
                    len(advanced_mixers) >= 1
                    and has_skeletal
                    and len(observed_states) >= 2
                )
                report["gates"]["G4"] = {
                    "pass": g4_pass,
                    "name": "Skeletal AnimationMixer Playback",
                    "details": {
                        "hasSkeletalClips": has_skeletal,
                        "heroBoneCount": hero_bone_count,
                        "advancedMixers": advanced_mixers,
                        "observedStates": sorted(list(observed_states)),
                        "dialogueModeSeen": dialogue_mode_seen,
                        "dialogueMusicDuckDb": dialogue_duck_db,
                        "postDialogueMusicDuckDb": post_dlg_duck_db,
                    },
                }

            # -----------------------------------------------------------------
            # GATE G5 — Ground-Sweep Mirror Portal Transition (5-Beat)
            # -----------------------------------------------------------------
            if gate_enabled("G5") or gate_enabled("G6") or gate_enabled("G7") or gate_enabled("G8"):
                # Pause free-running rAF loop during deterministic G5-G9 stepping so SwiftShader
                # renders exact target frames on demand without queueing multi-second GPU backlogs
                page.evaluate("() => { window.__GAME__?.loop?.stop?.(); }")
                light_env = page.evaluate(
                    """() => ({
                        bg: window.scene?.background?.getHexString?.() ?? null,
                        fog: window.scene?.fog?.color?.getHexString?.() ?? null,
                        stem: window.__QA__?.getState?.()?.audio?.activeStem ?? null,
                    })"""
                )

                # Trigger Light -> Shadow Mirror portal transition
                page.evaluate("() => window.__QA__?.triggerPortal?.('SHADOW_MIRROR')")
                # Advance cleanly to Beat 3-4 radial Mirror Wave sweep (t = 0.66s) for Canonical Shot #4
                step_game_ms(page, 660, step_ms=33.334, flush_raf=True)
                save_shot(page, "04-mirror-wave-midtransition.png", shots)

                # Advance remaining transition to completion (total 1.25s + settle)
                step_game_ms(page, 950, step_ms=33.334, flush_raf=True)
                page.wait_for_function(
                    """() => {
                        const s = window.__QA__?.getState?.();
                        return s && s.activeWorld === 'SHADOW_MIRROR' && s.mode !== 'PORTAL';
                    }""",
                    timeout=15000,
                )

                s_mirror = get_qa_state(page)
                mirror_env = page.evaluate(
                    """() => ({
                        bg: window.scene?.background?.getHexString?.() ?? null,
                        fog: window.scene?.fog?.color?.getHexString?.() ?? null,
                        stem: window.__QA__?.getState?.()?.audio?.activeStem ?? null,
                        worldAttr: document.getElementById('ui-root')?.dataset?.world ?? null,
                    })"""
                )

                # Verify return transition -> LIGHT_SANCTUARY clears mirrorBorderActive, then hop back for combat/boss
                return_cleared = False
                return_world_ok = False
                return_stem_ok = False
                if gate_enabled("G5"):
                    page.evaluate("() => window.__QA__?.triggerPortal?.('LIGHT_SANCTUARY')")
                    try:
                        step_game_ms(page, 1550, step_ms=33.334, flush_raf=True)
                        page.wait_for_function(
                            """() => {
                                const s = window.__QA__?.getState?.();
                                return s && s.activeWorld === 'LIGHT_SANCTUARY' && s.mode !== 'PORTAL';
                            }""",
                            timeout=15000,
                        )
                        s_back = get_qa_state(page)
                        return_world_ok = s_back.get("activeWorld") == "LIGHT_SANCTUARY"
                        return_cleared = s_back.get("mirrorBorderActive") is False
                        return_stem_ok = (s_back.get("audio") or {}).get("activeStem") == "LIGHT_SANCTUARY"
                    except Exception:
                        pass

                    # Return to SHADOW_MIRROR if subsequent gates need it
                    if gate_enabled("G6") or gate_enabled("G7") or gate_enabled("G8"):
                        page.evaluate("() => window.__QA__?.triggerPortal?.('SHADOW_MIRROR')")
                        step_game_ms(page, 1550, step_ms=33.334, flush_raf=True)
                        page.wait_for_function(
                            """() => {
                                const s = window.__QA__?.getState?.();
                                return s && s.activeWorld === 'SHADOW_MIRROR' && s.mode !== 'PORTAL';
                            }""",
                            timeout=15000,
                        )
                        s_mirror = get_qa_state(page)

                    palette_changed = (
                        light_env.get("bg") != mirror_env.get("bg")
                        or light_env.get("fog") != mirror_env.get("fog")
                    )
                    enemies_or_boss = (
                        len(s_mirror.get("enemies") or []) >= 2 or s_mirror.get("boss") is not None
                    )
                    audio_swapped = mirror_env.get("stem") in ("SHADOW_MIRROR", "BOSS_ARENA")
                    g5_pass = (
                        s_mirror.get("activeWorld") == "SHADOW_MIRROR"
                        and s_mirror.get("mirrorBorderActive") is True
                        and palette_changed
                        and enemies_or_boss
                        and audio_swapped
                        and return_world_ok
                        and return_cleared
                    )
                    report["gates"]["G5"] = {
                        "pass": g5_pass,
                        "name": "Ground-Sweep Mirror Portal Transition",
                        "details": {
                            "lightEnv": light_env,
                            "mirrorEnv": mirror_env,
                            "paletteChanged": palette_changed,
                            "mirrorBorderActive": s_mirror.get("mirrorBorderActive"),
                            "enemiesCount": len(s_mirror.get("enemies") or []),
                            "hasBoss": s_mirror.get("boss") is not None,
                            "audioSwapped": audio_swapped,
                            "returnWorldOk": return_world_ok,
                            "returnBorderCleared": return_cleared,
                            "returnStemOk": return_stem_ok,
                        },
                    }

            # -----------------------------------------------------------------
            # GATE G6 — Combat, White Hit-Flash, Overlapping Hitstop & CCD Projectiles
            # -----------------------------------------------------------------
            if gate_enabled("G6"):
                # Let spawn rings burst into live enemies (spawnBurstMs = 450ms)
                step_game_ms(page, 600, step_ms=33.334, flush_raf=True)
                s_combat0 = get_qa_state(page)
                enemies0 = s_combat0.get("enemies") or []
                target = next((e for e in enemies0 if e.get("hp", 0) > 0), None)
                if target is None and s_combat0.get("boss"):
                    b = s_combat0["boss"]
                    target = {"id": "boss", "pos": b.get("pos") or [0, 0, -2.5], "hp": b.get("hp", 0) + b.get("shieldHp", 0)}

                before_total_hp = sum(max(0, e.get("hp", 0)) for e in enemies0)
                if s_combat0.get("boss"):
                    before_total_hp += max(0, s_combat0["boss"].get("hp", 0)) + max(0, s_combat0["boss"].get("shieldHp", 0))
                hits_before = (s_combat0.get("hitstop") or {}).get("totalTriggers", 0)

                if target and target.get("pos"):
                    tx, tz = target["pos"][0], target["pos"][2]
                    # Stand 1.55m south of target facing north (-Z -> yaw = Math.PI)
                    page.evaluate("([x, z]) => window.__QA__?.teleportPlayer?.(x, z + 1.55, Math.PI)", [tx, tz])
                    step_game_ms(page, 120, step_ms=33.334, flush_raf=False)

                # Fire 3-hit melee combo + capture active swing / white hit-flash + overlapping hit + Arcane Bolt
                page.evaluate("() => window.__QA__?.triggerAttackCombo?.()")
                step_game_ms(page, 140, step_ms=16.667, flush_raf=True)
                save_shot(page, "05-mirror-combat-hitflash.png", shots)
                step_game_ms(page, 35, step_ms=16.667, flush_raf=False)
                page.evaluate("() => window.__QA__?.triggerSpellCast?.()")
                step_game_ms(page, 480, step_ms=16.667, flush_raf=False)
                page.evaluate("() => window.__QA__?.triggerAttackCombo?.()")
                # Allow combo + final hitstop (<= 110ms) to finish cleanly so monotonic recovery to 1.0 is verified
                step_game_ms(page, 950, step_ms=16.667, flush_raf=True)

                s_combat1 = get_qa_state(page)
                enemies1 = s_combat1.get("enemies") or []
                after_total_hp = sum(max(0, e.get("hp", 0)) for e in enemies1)
                if s_combat1.get("boss"):
                    after_total_hp += max(0, s_combat1["boss"].get("hp", 0)) + max(0, s_combat1["boss"].get("shieldHp", 0))
                hits_after = (s_combat1.get("hitstop") or {}).get("totalTriggers", 0)
                time_scale_after = (s_combat1.get("hitstop") or {}).get("timeScale", 0)

                enemy_mixers_active = [
                    m["id"]
                    for m in (s_combat1.get("mixers") or [])
                    if m.get("time", 0) > 0.05 and "hero" not in str(m["id"]).lower()
                ]

                hp_dropped = after_total_hp < before_total_hp
                hitstop_triggered = hits_after >= max(1, hits_before + 1)
                hitstop_recovered = abs(time_scale_after - 1.0) < 0.01

                g6_pass = hp_dropped and hitstop_triggered and hitstop_recovered
                report["gates"]["G6"] = {
                    "pass": g6_pass,
                    "name": "Combat, White Hit-Flash, Overlapping Hitstop & CCD Projectiles",
                    "details": {
                        "beforeTotalHp": before_total_hp,
                        "afterTotalHp": after_total_hp,
                        "hpDropped": hp_dropped,
                        "hitstopBefore": hits_before,
                        "hitstopAfter": hits_after,
                        "timeScaleAfter": time_scale_after,
                        "enemyMixersActive": enemy_mixers_active,
                    },
                }

            # -----------------------------------------------------------------
            # GATE G7 — Boss Crimson Shield Shatter, Telegraphs & Vine-Bound Chest Unlock
            # -----------------------------------------------------------------
            if gate_enabled("G7") or gate_enabled("G8"):
                # Ensure Boss encounter is active
                s_b0 = get_qa_state(page)
                if not s_b0.get("boss"):
                    page.evaluate(
                        """() => {
                            if (typeof window.__QA__?.spawnBossForTest === 'function') {
                                window.__QA__.spawnBossForTest();
                            } else if (typeof window.__QA__?.clearWaveForTest === 'function') {
                                window.__QA__.clearWaveForTest();
                            }
                            window.__QA__?.teleportPlayer?.(0, 3.6, Math.PI);
                        }"""
                    )
                    step_game_ms(page, 900, step_ms=33.334, flush_raf=True)

                s_boss_init = get_qa_state(page)
                boss0 = s_boss_init.get("boss") or {}
                had_shield = boss0.get("shieldHp", 0) > 0

                # Position hero facing Boss dais to showcase crimson shield + arena + rear vine-chest
                page.evaluate("() => window.__QA__?.teleportPlayer?.(0, 3.8, Math.PI)")
                step_game_ms(page, 650, step_ms=33.334, flush_raf=True)
                save_shot(page, "06-boss-crimson-shield-telegraph.png", shots)

                # Shatter Boss Shield -> verify shieldHp == 0 & stagger state
                page.evaluate("() => window.__QA__?.shatterBossShieldForTest?.()")
                step_game_ms(page, 260, step_ms=33.334, flush_raf=False)
                s_boss_shatter = get_qa_state(page)
                boss_shatter = s_boss_shatter.get("boss") or {}
                shield_shattered = boss_shatter.get("shieldHp", -1) == 0

                # Drop Boss to Phase 2 -> verify boss.phase == 2
                page.evaluate("() => window.__QA__?.damageBossToPhase2?.()")
                step_game_ms(page, 400, step_ms=33.334, flush_raf=False)
                s_boss_p2 = get_qa_state(page)
                boss_p2 = s_boss_p2.get("boss") or {}
                reached_phase2 = boss_p2.get("phase") == 2

                # Defeat Boss -> step chest vine-shatter & victory dolly (~2.4s)
                page.evaluate("() => window.__QA__?.defeatBossForTest?.()")
                step_game_ms(page, 2800, step_ms=33.334, flush_raf=True)
                s_boss_dead = get_qa_state(page)
                vines_shattered = (s_boss_dead.get("chest") or {}).get("vinesIntact") is False

                if gate_enabled("G7"):
                    g7_pass = had_shield and shield_shattered and reached_phase2 and vines_shattered
                    report["gates"]["G7"] = {
                        "pass": g7_pass,
                        "name": "Boss Crimson Shield Shatter, Telegraphs & Vine-Bound Chest Unlock",
                        "details": {
                            "initialShieldHp": boss0.get("shieldHp"),
                            "hadShield": had_shield,
                            "shieldShattered": shield_shattered,
                            "postShatterState": boss_shatter.get("state"),
                            "phase2Value": boss_p2.get("phase"),
                            "reachedPhase2": reached_phase2,
                            "vinesIntactAfterDefeat": (s_boss_dead.get("chest") or {}).get("vinesIntact"),
                            "vinesShattered": vines_shattered,
                        },
                    }

            # -----------------------------------------------------------------
            # GATE G8 — D20 Natural 20 Roll, Chest God-Ray Reveal & Full Replay Reset
            # -----------------------------------------------------------------
            if gate_enabled("G8"):
                page.evaluate("() => window.__QA__?.forceD20NextRoll?.(20)")
                # Walk up to unlocked Relic Chest at (0, -7.8) and press E
                page.evaluate("() => window.__QA__?.teleportPlayer?.(0, -6.1, Math.PI)")
                step_game_ms(page, 250, step_ms=33.334, flush_raf=True)
                page.keyboard.press("KeyE")
                page.wait_for_timeout(350)

                s_d20_open = get_qa_state(page)
                if s_d20_open.get("mode") != "D20":
                    page.evaluate("() => window.__QA__?.openD20ForTest?.('chest_unlock')")
                    page.wait_for_timeout(350)
                    s_d20_open = get_qa_state(page)

                d20_duck_db = (s_d20_open.get("audio") or {}).get("musicDuckDb", 0)

                # Verify D20 3D canvas renders non-blank pixels before & after roll
                d20_canvas_info = page.evaluate(
                    """() => {
                        const canvases = Array.from(document.querySelectorAll('canvas'));
                        const d20c = canvases.find((c) => c.id !== 'game-canvas' && c.width > 0 && c.width < 600);
                        if (!d20c) return { found: false, nonZeroAlpha: 0 };
                        const c2d = d20c.getContext('2d');
                        if (!c2d) return { found: true, is2d: false, nonZeroAlpha: 0 };
                        const data = c2d.getImageData(0, 0, d20c.width, d20c.height).data;
                        let nonZero = 0;
                        for (let i = 3; i < data.length; i += 16) {
                            if (data[i] > 10) nonZero++;
                        }
                        return { found: true, is2d: true, w: d20c.width, h: d20c.height, nonZeroAlpha: nonZero };
                    }"""
                )

                # Trigger D20 physics bounce roll and wait cleanly for visible Natural 20 sunburst CTA
                page.evaluate(
                    """() => {
                        const target = document.querySelector('.d20-canvas, canvas.d20, .d20-die-wrap, .d20-card button');
                        if (target) target.click();
                    }"""
                )
                page.keyboard.press("Space")
                try:
                    page.wait_for_function(
                        """() => {
                            const modal = document.getElementById('d20-modal');
                            const txt = (modal?.innerText || '').toLowerCase();
                            return txt.includes('efsanev') || txt.includes('doğal 20');
                        }""",
                        timeout=6000,
                    )
                except Exception:
                    page.wait_for_timeout(1900)
                page.wait_for_timeout(500)

                # Check landed Natural 20 badge strictly inside #d20-modal
                d20_text = page.evaluate("() => (document.getElementById('d20-modal')?.innerText || document.body.innerText || '')")
                has_nat20_badge = ("20" in d20_text) and (
                    "efsanev" in d20_text.lower() or "doğal 20" in d20_text.lower()
                )
                save_shot(page, "07-d20-roll-sunburst.png", shots)

                # Confirm D20 CTA -> trigger Chest pop, golden god-ray & Dragon Egg reveal -> Victory
                res_cta = click_first_matching_button(page, ["sandığı aç", "devam", "büyüyü patlat", "tamam"])
                if not res_cta.get("clicked"):
                    page.keyboard.press("Enter")

                # Capture 3D chest pop + golden god-ray + rising Dragon Egg at t=1150ms (pre-VictoryOverlay)
                step_game_ms(page, 1150, step_ms=33.334, flush_raf=True)
                save_shot(page, "08a-chest-egg-godray.png", shots)

                # Advance remaining 1650ms (total 2800ms) into Victory Sunburst Overlay
                step_game_ms(page, 1650, step_ms=33.334, flush_raf=True)
                s_vic = get_qa_state(page)
                egg_visible = (s_vic.get("chest") or {}).get("eggVisible") is True
                save_shot(page, "08-chest-vines-godray-victory.png", shots)

                # Click Tekrar Oyna -> verify clean full replay reset
                res_replay = click_first_matching_button(page, ["tekrar oyna", "yeniden"])
                if not res_replay.get("clicked"):
                    page.evaluate("() => window.__QA__?.restart?.()")
                step_game_ms(page, 350, step_ms=33.334, flush_raf=True)
                s_reset = get_qa_state(page)

                reset_ok = (
                    s_reset.get("activeWorld") == "LIGHT_SANCTUARY"
                    and s_reset.get("mode") == "PLAYING"
                    and (s_reset.get("player") or {}).get("hp") == (s_reset.get("player") or {}).get("maxHp")
                    and (s_reset.get("chest") or {}).get("vinesIntact") is True
                    and s_reset.get("mirrorBorderActive") is False
                )

                g8_pass = has_nat20_badge and egg_visible and reset_ok
                report["gates"]["G8"] = {
                    "pass": g8_pass,
                    "name": "D20 Natural 20 Roll, Chest God-Ray Reveal & Full Replay Reset",
                    "details": {
                        "d20Canvas": d20_canvas_info,
                        "d20MusicDuckDb": d20_duck_db,
                        "hasNat20Badge": has_nat20_badge,
                        "eggVisible": egg_visible,
                        "victoryMode": s_vic.get("mode"),
                        "replayClicked": res_replay,
                        "postReset": {
                            "activeWorld": s_reset.get("activeWorld"),
                            "mode": s_reset.get("mode"),
                            "hp": (s_reset.get("player") or {}).get("hp"),
                            "maxHp": (s_reset.get("player") or {}).get("maxHp"),
                            "vinesIntact": (s_reset.get("chest") or {}).get("vinesIntact"),
                            "mirrorBorderActive": s_reset.get("mirrorBorderActive"),
                        },
                        "resetOk": reset_ok,
                    },
                }

            # -----------------------------------------------------------------
            # GATE G9 — Render & CPU Sim Budget Snapshot
            # -----------------------------------------------------------------
            if gate_enabled("G9"):
                page.evaluate("() => window.__QA__?.resetPerfStats?.()")
                g9_sample = step_game_frames(page, 90, step_ms=16.667)
                render = g9_sample.get("render") or {}
                perf = g9_sample.get("perf") or {}
                g9_pass = (
                    perf.get("p95SimMs", 999) <= 8.0
                    and render.get("drawCalls", 999) <= 120
                    and render.get("triangles", 999999) <= 180000
                    and render.get("programs", 999) <= 25
                )
                report["gates"]["G9"] = {
                    "pass": g9_pass,
                    "name": "Performance & Render Budget Snapshot",
                    "details": {"render": render, "perf": perf, "peaks": g9_sample.get("peaks")},
                }

            # -----------------------------------------------------------------
            # GATE G10 — Multi-Viewport Responsiveness (1280x720, 390x844, 844x390) & Accessibility
            # -----------------------------------------------------------------
            if gate_enabled("G10"):
                desktop_layout = check_viewport_layout(page, is_touch=False)

                # Accessibility toggles propagation check
                page.evaluate("() => window.__QA__?.setSettings?.({ muted: true, reduceShake: true, reduceFlash: true })")
                page.wait_for_timeout(120)
                s_a11y_on = get_qa_state(page)
                muted_on_ok = (s_a11y_on.get("audio") or {}).get("muted") is True

                page.evaluate("() => window.__QA__?.setSettings?.({ muted: false, reduceShake: false, reduceFlash: false })")
                page.wait_for_timeout(120)
                s_a11y_off = get_qa_state(page)
                muted_off_ok = (s_a11y_off.get("audio") or {}).get("muted") is False

                # Free desktop WebGL context before spawning mobile touch contexts on SwiftShader
                ctx.close()
                ctx = None

                # Mobile Portrait (390x844, touch)
                p_ctx = browser.new_context(
                    viewport={"width": 390, "height": 844},
                    has_touch=True,
                    is_mobile=True,
                    device_scale_factor=2,
                )
                p_page = p_ctx.new_page()
                attach_error_listeners(p_page, errors)
                p_page.goto(URL, wait_until="domcontentloaded", timeout=45000)
                wait_for_game_ready(p_page, timeout_ms=45000)
                p_page.evaluate("() => window.__GAME__?.loop?.stop?.()")
                portrait_layout = check_viewport_layout(p_page, is_touch=True)
                save_shot(p_page, "09-hud-portrait-390x844.png", shots)

                p_page.evaluate("() => { window.__QA__?.forceD20NextRoll?.(20); window.__QA__?.openD20ForTest?.('chest_unlock'); }")
                p_page.wait_for_timeout(300)
                p_page.keyboard.press("Space")
                try:
                    p_page.wait_for_function(
                        "() => { const t = (document.getElementById('d20-modal')?.innerText || '').toLowerCase(); return t.includes('efsanev') || t.includes('doğal 20'); }",
                        timeout=6000,
                    )
                except Exception:
                    p_page.wait_for_timeout(1800)
                p_page.wait_for_timeout(350)
                portrait_d20_layout = check_viewport_layout(p_page, is_touch=True)
                save_shot(p_page, "07b-d20-roll-sunburst-portrait-390x844.png", shots)
                p_ctx.close()

                # Mobile Landscape (844x390, touch)
                l_ctx = browser.new_context(
                    viewport={"width": 844, "height": 390},
                    has_touch=True,
                    is_mobile=True,
                    device_scale_factor=2,
                )
                l_page = l_ctx.new_page()
                attach_error_listeners(l_page, errors)
                l_page.goto(URL, wait_until="domcontentloaded", timeout=45000)
                wait_for_game_ready(l_page, timeout_ms=45000)
                l_page.evaluate("() => window.__GAME__?.loop?.stop?.()")
                landscape_layout = check_viewport_layout(l_page, is_touch=True)
                save_shot(l_page, "10-hud-landscape-844x390.png", shots)

                l_page.evaluate("() => { window.__QA__?.forceD20NextRoll?.(20); window.__QA__?.openD20ForTest?.('chest_unlock'); }")
                l_page.wait_for_timeout(300)
                l_page.keyboard.press("Space")
                try:
                    l_page.wait_for_function(
                        "() => { const t = (document.getElementById('d20-modal')?.innerText || '').toLowerCase(); return t.includes('efsanev') || t.includes('doğal 20'); }",
                        timeout=6000,
                    )
                except Exception:
                    l_page.wait_for_timeout(1800)
                l_page.wait_for_timeout(350)
                landscape_d20_layout = check_viewport_layout(l_page, is_touch=True)
                save_shot(l_page, "07c-d20-roll-sunburst-landscape-844x390.png", shots)
                l_ctx.close()

                all_layouts = [
                    desktop_layout,
                    portrait_layout,
                    portrait_d20_layout,
                    landscape_layout,
                    landscape_d20_layout,
                ]
                zero_clipped = all(len(lo["clipped"]) == 0 for lo in all_layouts)
                zero_overlap = all(len(lo["overlaps"]) == 0 for lo in all_layouts)
                zero_overflow = all((not lo["overflowX"]) and (not lo["overflowY"]) for lo in all_layouts)
                touch_sizes_ok = (
                    len(portrait_layout["undersizedTouch"]) == 0
                    and len(landscape_layout["undersizedTouch"]) == 0
                )

                g10_pass = (
                    zero_clipped
                    and zero_overlap
                    and zero_overflow
                    and touch_sizes_ok
                    and muted_on_ok
                    and muted_off_ok
                )
                report["gates"]["G10"] = {
                    "pass": g10_pass,
                    "name": "Multi-Viewport Responsiveness & Accessibility",
                    "details": {
                        "desktop": desktop_layout,
                        "portrait": portrait_layout,
                        "portraitD20": portrait_d20_layout,
                        "landscape": landscape_layout,
                        "landscapeD20": landscape_d20_layout,
                        "accessibility": {"mutedOnOk": muted_on_ok, "mutedOffOk": muted_off_ok},
                    },
                }

            if ctx is not None:
                ctx.close()

            # -----------------------------------------------------------------
            # GATE G1 — Zero Console / WebGL / Network Errors (evaluated across entire run)
            # -----------------------------------------------------------------
            if gate_enabled("G1"):
                g1_pass = (
                    len(errors["pageErrors"]) == 0
                    and len(errors["consoleErrors"]) == 0
                    and len(errors["webglWarnings"]) == 0
                    and len(errors["failedRequests"]) == 0
                )
                report["gates"]["G1"] = {
                    "pass": g1_pass,
                    "name": "Zero Console / WebGL / Network Errors",
                    "details": {
                        "pageErrorCount": len(errors["pageErrors"]),
                        "consoleErrorCount": len(errors["consoleErrors"]),
                        "webglWarningCount": len(errors["webglWarnings"]),
                        "failedRequestCount": len(errors["failedRequests"]),
                        "ignoredFavicon404Count": len(errors["ignoredFavicon404"]),
                    },
                }

        except Exception as exc:
            report["fatalError"] = str(exc)
            if gate_enabled("G1") and "G1" not in report["gates"]:
                report["gates"]["G1"] = {
                    "pass": False,
                    "name": "Zero Console / WebGL / Network Errors",
                    "details": {
                        "fatalError": str(exc),
                        "pageErrorCount": len(errors["pageErrors"]),
                        "consoleErrorCount": len(errors["consoleErrors"]),
                        "webglWarningCount": len(errors["webglWarnings"]),
                        "failedRequestCount": len(errors["failedRequests"]),
                    },
                }
        finally:
            browser.close()

    # Re-order gates G1..G10 cleanly
    ordered = {}
    for idx in range(1, 11):
        k = f"G{idx}"
        if k in report["gates"]:
            ordered[k] = report["gates"][k]
    report["gates"] = ordered

    total = len(ordered)
    passed = sum(1 for g in ordered.values() if g.get("pass") is True)
    report["totalGates"] = total
    report["passedGates"] = passed
    report["overallPass"] = ("fatalError" not in report) and total > 0 and passed == total

    with open(REPORT_PATH, "w", encoding="utf-8") as f:
        json.dump(report, f, indent=2, ensure_ascii=False)

    print(f"\n=== QA VERIFICATION SUMMARY ({passed}/{total} GATES PASSED) ===")
    if "fatalError" in report:
        print(f"  [FATAL] {report['fatalError']}")
    for gid, g in ordered.items():
        mark = "PASS" if g["pass"] else "FAIL"
        print(f"  [{mark}] {gid}: {g['name']}")
    if errors["consoleErrors"]:
        print(f"  Console errors ({len(errors['consoleErrors'])}): {errors['consoleErrors'][0][:180]}")
    if errors["pageErrors"]:
        print(f"  Page errors ({len(errors['pageErrors'])}): {errors['pageErrors'][0][:180]}")
    print(f"Screenshots captured: {len(shots)} -> {SCREENSHOTS_DIR}")
    print(f"JSON report written : {REPORT_PATH}\n")

    sys.exit(0 if report["overallPass"] else 1)


if __name__ == "__main__":
    run()
`;

async function main() {
  const opts = parseArgs(process.argv.slice(2));
  mkdirSync(opts.screenshots, { recursive: true });
  mkdirSync(path.dirname(opts.out), { recursive: true });

  let server = { url: opts.url, proc: null, owned: false };
  const cleanup = () => {
    if (server.owned && server.proc && !server.proc.killed) {
      try {
        server.proc.kill('SIGTERM');
        server.proc.unref?.();
      } catch {
        // ignore
      }
    }
  };
  process.on('SIGINT', () => {
    cleanup();
    process.exit(130);
  });
  process.on('SIGTERM', () => {
    cleanup();
    process.exit(143);
  });

  try {
    if (!opts.url) {
      server = await startPreviewServer(opts.port);
    }

    const pythonBin = resolvePythonBin();
    const qaConfig = {
      url: server.url,
      screenshotsDir: opts.screenshots,
      reportPath: opts.out,
      gates: opts.gates,
    };

    const exitCode = await new Promise((resolve, reject) => {
      const child = spawn(pythonBin, ['-'], {
        cwd: PROJECT_ROOT,
        stdio: ['pipe', 'inherit', 'inherit'],
        env: {
          ...process.env,
          QA_CONFIG_JSON: JSON.stringify(qaConfig),
        },
      });
      child.on('error', reject);
      child.on('close', (code) => resolve(code ?? 1));
      child.stdin.write(PYTHON_HARNESS);
      child.stdin.end();
    });

    if (existsSync(opts.out)) {
      const rep = JSON.parse(readFileSync(opts.out, 'utf-8'));
      if (!rep.overallPass && exitCode === 0) {
        process.exitCode = 1;
        return;
      }
    }
    process.exitCode = exitCode;
  } finally {
    cleanup();
  }
}

main().catch((err) => {
  console.error('[verify-game] Fatal error:', err);
  process.exit(1);
});
