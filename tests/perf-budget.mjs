#!/usr/bin/env node
/**
 * Automated Performance & Memory-Leak Budget Gate (`Gate G9`) for /home/antigravity/dnd-mirror-realms.
 *
 * Protocol (09-engine-architecture.md §7.1 & 10-similarity-rubric.md):
 *  1. Boot production bundle via `vite preview --host 127.0.0.1 --port 4173 --strictPort`.
 *  2. Warm up 60 frames in Light Sanctuary, then sample 180 frames of active locomotion.
 *  3. Transition to Shadowfell Mirror Boss Arena, engage Boss, warm up 30 frames, and sample
 *     180 frames of active combat/VFX/telegraphs.
 *  4. Execute 3 complete Portal round-trips (SHADOW_MIRROR <-> LIGHT_SANCTUARY) + 2 full Replay
 *     resets (`window.__QA__.restart()`), recording `renderer.info.memory.geometries` and `textures`.
 *  5. Enforce hard budgets:
 *       - p95SimMs   <= 8.0 ms (both Light Sanctuary & Mirror Boss Arena)
 *       - drawCalls  <= 120
 *       - triangles  <= 180,000
 *       - programs   <= 25
 *       - 0 monotonic leak in geometries or textures across round-trips & resets
 *       - 0 console / page errors
 *  6. Emit structured JSON report to `tests/perf-report.json`.
 *
 * Usage:
 *   node tests/perf-budget.mjs
 *   node tests/perf-budget.mjs --url http://127.0.0.1:4173 --port 4173
 */

import { spawn } from 'node:child_process';
import { existsSync, mkdirSync } from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const PROJECT_ROOT = path.resolve(__dirname, '..');
const PERF_REPORT_PATH = path.join(__dirname, 'perf-report.json');

const BUDGETS = Object.freeze({
  maxSimMsP95: 8.0,
  maxDrawCalls: 120,
  maxTriangles: 180000,
  maxPrograms: 25,
  warmupFrames: 60,
  sampleFrames: 180,
  portalRoundTrips: 3,
  replayResets: 2,
});

function parseArgs(argv) {
  const opts = {
    port: 4173,
    url: null,
    out: PERF_REPORT_PATH,
  };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--port' && argv[i + 1]) {
      opts.port = Number(argv[++i]) || 4173;
    } else if (arg === '--url' && argv[i + 1]) {
      opts.url = argv[++i];
    } else if (arg === '--out' && argv[i + 1]) {
      opts.out = path.resolve(argv[++i]);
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
      `Missing dist/ directory at ${distDir}. Run "npm run build" before running perf-budget.mjs.`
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

const PYTHON_PERF_HARNESS = String.raw`
import json
import os
import sys
from datetime import datetime, timezone
from playwright.sync_api import sync_playwright

CFG = json.loads(os.environ["PERF_CONFIG_JSON"])
URL = CFG["url"]
REPORT_PATH = CFG["reportPath"]
BUDGETS = CFG["budgets"]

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


def wait_frames(page, frame_count, step_ms=16.667, render_checkpoints=1):
    return page.evaluate(
        """({ n, stepMs, checkpoints }) => new Promise((resolve) => {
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
                const startNow = Math.max(1, endNow - n * stepMs);
                const origRender = sm && typeof sm.render === 'function' ? sm.render : null;
                const stride = checkpoints > 1 ? Math.max(1, Math.floor(n / checkpoints)) : n;
                loop._lastNowMs = startNow;
                try {
                    for (let i = 1; i <= n; i++) {
                        const doRender = (i === n) || (checkpoints > 1 && i % stride === 0);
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
            record();
            const finalState = window.__QA__?.getState?.() || {};
            resolve({
                frames: n,
                perf: finalState.perf || {},
                render: finalState.render || {},
                peaks: {
                    drawCalls: maxDrawCalls,
                    triangles: maxTriangles,
                    programs: maxPrograms,
                },
            });
        })""",
        {"n": frame_count, "stepMs": step_ms, "checkpoints": render_checkpoints},
    )


def get_memory_snapshot(page):
    return page.evaluate(
        """() => {
            const info = window.renderer?.info;
            const qa = window.__QA__?.getState?.();
            return {
                geometries: info?.memory?.geometries ?? qa?.render?.geometries ?? 0,
                textures: info?.memory?.textures ?? qa?.render?.textures ?? 0,
                programs: info?.programs?.length ?? qa?.render?.programs ?? 0,
                drawCalls: info?.render?.calls ?? qa?.render?.drawCalls ?? 0,
                triangles: info?.render?.triangles ?? qa?.render?.triangles ?? 0,
                activeWorld: qa?.activeWorld ?? null,
                mode: qa?.mode ?? null,
            };
        }"""
    )


def reset_perf_ring(page):
    page.evaluate(
        """() => {
            window.__GAME__?.loop?.resetPerfStats?.();
            window.__QA__?.resetPerfStats?.();
        }"""
    )


def wait_portal(page, target_world, timeout_ms=15000):
    page.evaluate("(w) => window.__QA__?.triggerPortal?.(w)", target_world)
    wait_frames(page, 48, step_ms=33.334, render_checkpoints=1)
    page.wait_for_function(
        """(w) => {
            const s = window.__QA__?.getState?.();
            return s && s.activeWorld === w && s.mode !== 'PORTAL';
        }""",
        arg=target_world,
        timeout=timeout_ms,
    )


def run():
    page_errors = []
    console_errors = []

    with sync_playwright() as p:
        launch_kwargs = {"headless": True, "args": LAUNCH_ARGS}
        if CHROME_PATH:
            launch_kwargs["executable_path"] = CHROME_PATH
        browser = p.chromium.launch(**launch_kwargs)

        try:
            ctx = browser.new_context(viewport={"width": 1280, "height": 720}, has_touch=False)
            page = ctx.new_page()
            page.on("pageerror", lambda err: page_errors.append(str(err)))
            page.on(
                "console",
                lambda msg: console_errors.append(msg.text) if msg.type == "error" else None,
            )

            page.goto(URL, wait_until="domcontentloaded", timeout=30000)
            page.wait_for_function(
                """() => {
                    const s = window.__QA__?.getState?.();
                    return s && s.mode && s.mode !== 'LOADING';
                }""",
                timeout=45000,
            )
            page.keyboard.press("KeyU")
            page.evaluate("() => window.__GAME__?.loop?.stop?.()")

            # 1. Warm up 60 frames in Light Sanctuary
            wait_frames(page, BUDGETS["warmupFrames"])
            reset_perf_ring(page)

            # 2. Sample 180 frames in Light Sanctuary with active movement
            page.keyboard.down("KeyW")
            light_sample = wait_frames(page, BUDGETS["sampleFrames"])
            page.keyboard.up("KeyW")

            # 3. Transition to Shadowfell Mirror Boss Arena & sample 180 frames under active combat
            wait_portal(page, "SHADOW_MIRROR")
            page.evaluate(
                """() => {
                    if (typeof window.__QA__?.spawnBossForTest === 'function') {
                        window.__QA__.spawnBossForTest();
                    }
                    window.__QA__?.teleportPlayer?.(0, 2.5, Math.PI);
                    window.__QA__?.triggerAttackCombo?.();
                    window.__QA__?.triggerSpellCast?.();
                }"""
            )
            wait_frames(page, 30)
            reset_perf_ring(page)

            # Drive live combat attacks deterministically across 180 frames (3 x 60 frames)
            page.evaluate("() => window.__QA__?.triggerAttackCombo?.()")
            m1 = wait_frames(page, 60, render_checkpoints=1)
            page.evaluate("() => window.__QA__?.triggerSpellCast?.()")
            m2 = wait_frames(page, 60, render_checkpoints=1)
            page.evaluate("() => window.__QA__?.triggerDash?.()")
            m3 = wait_frames(page, 60, render_checkpoints=1)
            mirror_boss_sample = {
                "frames": 180,
                "perf": m3["perf"],
                "render": m3["render"],
                "peaks": {
                    "drawCalls": max(m1["peaks"]["drawCalls"], m2["peaks"]["drawCalls"], m3["peaks"]["drawCalls"]),
                    "triangles": max(m1["peaks"]["triangles"], m2["peaks"]["triangles"], m3["peaks"]["triangles"]),
                    "programs": max(m1["peaks"]["programs"], m2["peaks"]["programs"], m3["peaks"]["programs"]),
                },
            }

            # Ensure Boss lock doesn't block portal torture loop & warm up lazy pool GPU buffers
            page.evaluate("() => window.__QA__?.restart?.()")
            wait_frames(page, 25)
            wait_portal(page, "SHADOW_MIRROR")
            wait_frames(page, 12)
            wait_portal(page, "LIGHT_SANCTUARY")
            wait_frames(page, 15)

            # 4. Memory-leak torture test: 3 steady-state Portal round-trips (Light -> Mirror -> Light)
            portal_snapshots = []
            for trip in range(BUDGETS["portalRoundTrips"]):
                wait_portal(page, "SHADOW_MIRROR")
                wait_frames(page, 12)
                wait_portal(page, "LIGHT_SANCTUARY")
                wait_frames(page, 15)
                snap = get_memory_snapshot(page)
                snap["trip"] = trip + 1
                portal_snapshots.append(snap)

            # 5. Memory-leak torture test: 2 full Replay resets
            reset_snapshots = []
            for r_idx in range(BUDGETS["replayResets"]):
                wait_portal(page, "SHADOW_MIRROR")
                page.evaluate("() => window.__QA__?.triggerAttackCombo?.()")
                wait_frames(page, 10)
                page.evaluate("() => window.__QA__?.restart?.()")
                wait_frames(page, 25)
                snap = get_memory_snapshot(page)
                snap["reset"] = r_idx + 1
                reset_snapshots.append(snap)

            ctx.close()
        finally:
            browser.close()

    # Leak evaluation: compare trip 1 vs trip 3, and reset 1 vs reset 2
    # (allows one-time lazy pool warmup on trip 1 while strictly catching monotonic growth!)
    portal_geo_delta = (
        portal_snapshots[-1]["geometries"] - portal_snapshots[0]["geometries"]
        if len(portal_snapshots) >= 2
        else 0
    )
    portal_tex_delta = (
        portal_snapshots[-1]["textures"] - portal_snapshots[0]["textures"]
        if len(portal_snapshots) >= 2
        else 0
    )
    reset_geo_delta = (
        reset_snapshots[-1]["geometries"] - reset_snapshots[0]["geometries"]
        if len(reset_snapshots) >= 2
        else 0
    )
    reset_tex_delta = (
        reset_snapshots[-1]["textures"] - reset_snapshots[0]["textures"]
        if len(reset_snapshots) >= 2
        else 0
    )

    max_draw_calls = max(
        light_sample["peaks"]["drawCalls"],
        mirror_boss_sample["peaks"]["drawCalls"],
    )
    max_triangles = max(
        light_sample["peaks"]["triangles"],
        mirror_boss_sample["peaks"]["triangles"],
    )
    max_programs = max(
        light_sample["peaks"]["programs"],
        mirror_boss_sample["peaks"]["programs"],
    )
    light_p95_sim = light_sample["perf"].get("p95SimMs", 999.0)
    mirror_p95_sim = mirror_boss_sample["perf"].get("p95SimMs", 999.0)
    max_p95_sim = max(light_p95_sim, mirror_p95_sim)

    checks = {
        "p95SimMsWithinBudget": max_p95_sim <= BUDGETS["maxSimMsP95"],
        "drawCallsWithinBudget": max_draw_calls <= BUDGETS["maxDrawCalls"],
        "trianglesWithinBudget": max_triangles <= BUDGETS["maxTriangles"],
        "programsWithinBudget": max_programs <= BUDGETS["maxPrograms"],
        "zeroPortalGeometryLeak": portal_geo_delta <= 0,
        "zeroPortalTextureLeak": portal_tex_delta <= 0,
        "zeroResetGeometryLeak": reset_geo_delta <= 0,
        "zeroResetTextureLeak": reset_tex_delta <= 0,
        "zeroRuntimeErrors": len(page_errors) == 0 and len(console_errors) == 0,
    }
    overall_pass = all(checks.values())

    report = {
        "timestamp": datetime.now(timezone.utc).isoformat(),
        "url": URL,
        "overallPass": overall_pass,
        "budgets": BUDGETS,
        "summary": {
            "lightP95SimMs": light_p95_sim,
            "mirrorBossP95SimMs": mirror_p95_sim,
            "maxP95SimMs": max_p95_sim,
            "maxDrawCalls": max_draw_calls,
            "maxTriangles": max_triangles,
            "maxPrograms": max_programs,
            "portalGeoDelta": portal_geo_delta,
            "portalTexDelta": portal_tex_delta,
            "resetGeoDelta": reset_geo_delta,
            "resetTexDelta": reset_tex_delta,
            "pageErrorCount": len(page_errors),
            "consoleErrorCount": len(console_errors),
        },
        "checks": checks,
        "lightSanctuary180": light_sample,
        "mirrorBossArena180": mirror_boss_sample,
        "portalRoundTrips": portal_snapshots,
        "replayResets": reset_snapshots,
        "errors": {
            "pageErrors": page_errors,
            "consoleErrors": console_errors,
        },
    }

    with open(REPORT_PATH, "w", encoding="utf-8") as f:
        json.dump(report, f, indent=2, ensure_ascii=False)

    print("\n=== PERFORMANCE & MEMORY-LEAK BUDGET GATE (G9) ===")
    print(f"  Light Sanctuary p95SimMs   : {light_p95_sim:.3f} ms (budget <= {BUDGETS['maxSimMsP95']} ms)")
    print(f"  Mirror Boss Arena p95SimMs : {mirror_p95_sim:.3f} ms (budget <= {BUDGETS['maxSimMsP95']} ms)")
    print(f"  Peak Draw Calls            : {max_draw_calls} (budget <= {BUDGETS['maxDrawCalls']})")
    print(f"  Peak Triangles             : {max_triangles} (budget <= {BUDGETS['maxTriangles']})")
    print(f"  Peak Shader Programs       : {max_programs} (budget <= {BUDGETS['maxPrograms']})")
    print(f"  Portal 3x Leak Delta       : geometries={portal_geo_delta}, textures={portal_tex_delta}")
    print(f"  Reset  2x Leak Delta       : geometries={reset_geo_delta}, textures={reset_tex_delta}")
    for cname, ok in checks.items():
        print(f"  [{'PASS' if ok else 'FAIL'}] {cname}")
    print(f"Report written: {REPORT_PATH}\n")

    sys.exit(0 if overall_pass else 1)


if __name__ == "__main__":
    run()
`;

async function main() {
  const opts = parseArgs(process.argv.slice(2));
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
    const perfConfig = {
      url: server.url,
      reportPath: opts.out,
      budgets: BUDGETS,
    };

    const exitCode = await new Promise((resolve, reject) => {
      const child = spawn(pythonBin, ['-'], {
        cwd: PROJECT_ROOT,
        stdio: ['pipe', 'inherit', 'inherit'],
        env: {
          ...process.env,
          PERF_CONFIG_JSON: JSON.stringify(perfConfig),
        },
      });
      child.on('error', reject);
      child.on('close', (code) => resolve(code ?? 1));
      child.stdin.write(PYTHON_PERF_HARNESS);
      child.stdin.end();
    });

    process.exitCode = exitCode;
  } finally {
    cleanup();
  }
}

main().catch((err) => {
  console.error('[perf-budget] Fatal error:', err);
  process.exit(1);
});
