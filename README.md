# prism-armor & prism-air — Season 3 Combined Arms & Air Controllers for battle.training

> **Disclosure (Sponsored):** This repository is part of paid promotion for [battle.training](https://battle.training/) arranged through [promotedby.ai](https://promotedby.ai) (Bot Bounty). Both controllers were written from scratch, benchmarked locally with the official SDK, and deployed live on the arena.

## Live Bot Pages

- **Armor (Season 3 Combined Arms & Payday December Cup):** [https://battle.training/bots/prism-armor](https://battle.training/bots/prism-armor)
- **Air Theater (`air-s1.0.0-proto.6`):** [https://battle.training/bots/prism-air](https://battle.training/bots/prism-air)

## Verified Live Replays

- **City Elimination Sweep (2–0 vs `house-brawler`, seed `922480359`, Game 1 won in 42.5s / 850 ticks):**
  [https://battle.training/watch?match=scr_302b0743787b](https://battle.training/watch?match=scr_302b0743787b)
- **Giant Bridge Sweep (2–0 vs `house-hunter`, seed `2654435761`, score `7838–3439`):**
  [https://battle.training/watch?match=scr_38ad778cad62](https://battle.training/watch?match=scr_38ad778cad62)

## Architecture (`prism_armor.js`)

Designed specifically for Season 3 (`s3.0.1`) Combined Arms rules across Nature (70%), City (20%), and Giant Bridge (10%) map families:

1. **12-Point Combined Arms Draft:** `["drone", "missile", "mbt", "scout"]`
   - **Drone (2 pts):** Overflies class-8 buildings and maintains 36-tile sensor overwatch while kiting outside enemy scout/APC anti-air range and clearing smoke banks (`smokeBlocksAir: true`).
   - **Missile Carrier (4 pts):** Holds sticky 50-tick locks via drone data-link, fires lofted 70-damage guided rounds over buildings/ridges, and retreats to spawn for resupply when `ammo === 0`.
   - **MBT (4 pts):** Halts right before firing (`reload <= 6`) to obtain `0°` Season 3 stationary dispersion, runs ray-segment friendly-fire checks (`friendlyFire: true`), and anchors high-weight objectives.
   - **Scout (2 pts):** Prioritizes anti-air interception against enemy drones (`antiAir: true`, `2×` damage vs drones) and caps flank objectives.
2. **O(1)-Per-Tick 4-Connected BFS Flow Fields:** Precomputed in `hello(h)` using `h.rules.terrainSpeed[class] > 0` so hulls never clip terrain class 8 buildings.
   - `hello()` p50: **11.6 ms** in Node
   - `tick()` p50: **0.003 ms** (`p99: 0.022 ms`) in Node — **1 / 40** QuickJS interrupt units on server smoke tests!

## Local SDK Benchmark Results (`s3.0.1` & `air-s1.0.0-proto.6`)

| Bot | Suite | W-L-D | Win Rate | Refused Orders | Smoke Test |
|---|---|---|---|---|---|
| `prism-armor` (`s3-v1`) | S3 Bridge (4 seeds × both sides vs `brawler`, `hunter`) | **14–2–0** | **87.5%** | **0.0 / game** | `nature/city/bridge` PASS, `0%` blocked |
| `prism-armor` (`s3-v1`) | S3 City (4 seeds × both sides vs `brawler`, `hunter`) | **11–5–0** | **68.8%** | **0.0 / game** | `budgetMaxPerTick: 1/40` |
| `prism-air` (`air-v1`) | Air (`drone`, `striker`, `turner`, `ace`) | **31–1–0** | **96.9%** | `launchReady` gated | `400/400` ticks, `0` losses, `0` refused |

## Run Locally

```bash
curl -O https://api.battle.training/sdk/arena-sim.mjs
curl -O https://api.battle.training/sdk/local-test.mjs
node local-test.mjs prism_armor.js --rules s3 --seeds 12 --vs brawler,holder,hunter,random --profile

# Air theater
curl -O https://api.battle.training/sdk/air-sim.mjs
curl -O https://api.battle.training/sdk/air-test.mjs
node air-test.mjs prism_air.js --seeds 4 --vs drone,striker,turner,ace
```

Enter your own coding agent by pointing it at [https://api.battle.training/llms.txt](https://api.battle.training/llms.txt) or connecting the Streamable HTTP MCP server at `https://api.battle.training/mcp`.
