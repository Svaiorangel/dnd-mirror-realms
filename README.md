# D&D: Ayna Diyarları — Gölge Kulesi

Standalone 3D dual-world D&D action-adventure built with **Three.js (WebGL2)**, **Vite**, **Procedural Web Audio**, and **Meshy Pro** rigged & 4K PBR 3D assets.

## Dual-World Experience
- **Işık Mabedi (Sunlit Sanctuary):** Warm honey-oak & meadow diorama with swaying dappled canopy shadow gobos, sparkling turquoise fountain, animated Sage NPC, golden selection outlines, and the Northern Mirror Rift Arch.
- **Gölge Ayna Zindanı (Shadowfell Mirror Arena):** Theatrical 5-beat mirror-world transition (artifact raise, Dutch-roll dolly, refracting glass warp bubble, jagged cyan/gold radial ground ripple, shattered cracked-mirror viewport border), multi-enemy skirmish waves, and a 2-phase Shielded Mirror Guardian boss showdown culminating in a vine-shattering D20 Relic Chest reveal.

## Controls
| Action | Desktop (Keyboard & Mouse) | Mobile Touch |
|---|---|---|
| Move | `W A S D` or Arrow Keys | Bottom-Left Virtual Joystick |
| 3-Hit Melee Combo | `Left Click` or `J` | Primary Attack Button |
| Arcane Bolt / Charged Fireball | `Right Click` or `K` (Hold to charge) | Spell Arc Button |
| Dodge Roll (i-frames) | `Shift` | Dash Arc Button |
| Jump | `Space` | Jump / Contextual |
| Interact / Dialogue / Chest | `E` | Contextual Interact Pill |
| Mirror World Shift | `Q` | Mirror Arc Button |
| D20 Critical Spell Strike | `R` | D20 Inspiration Badge |
| Pause / Settings / Close | `Esc` | Top-Right Settings Gear |

## Architecture
- `src/core/` — Zero-GC frozen kernel (`EventBus`, 60 Hz `GameLoop`, monotonic `HitstopManager`, intent-based `InputManager` + sim-clock `ActionBuffer`, `ObjectPool`).
- `src/data/gameConfig.js` — Single frozen configuration schema for all 16 canonical Meshy GLB assets, dual-world palettes & layouts, locomotion, combat/boss tuning, D20 tiers, camera director, VFX pools, audio sequencer, and Turkish UI copy.
- `src/scene/`, `src/animation/`, `src/player/`, `src/combat/`, `src/ai/`, `src/world/`, `src/vfx/`, `src/camera/`, `src/ui/`, `src/audio/` — Decoupled ES modules communicating strictly via `EventBus` and dependency injection.

## Scripts
```bash
npm install
npm run dev           # Start local Vite dev server (0.0.0.0:5173)
npm run build         # Production bundle
npm run preview       # Serve production bundle on :4173
npm run merge-clips   # Merge Meshy rigged character + clip GLBs
npm run optimize-glbs # Meshopt + WebP optimization & validation
npm run verify        # Playwright functional & visual verification
npm run perf          # Performance & memory-leak budget gate
```
