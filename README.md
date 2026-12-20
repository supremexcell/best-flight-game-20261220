# AURORA POST: Sky Courier — 5 Contracts, 53 Rings, 12 Mail Drops, Storm & Night Landings

[![make.fun](https://make.fun/badge/best-flight-game-20261220-1200.svg)](https://make.fun/c/best-flight-game-20261220-1200)
[![rank](https://make.fun/badge/best-flight-game-20261220-1200/supremexcell/best-flight-game-20261220/rank.svg)](https://make.fun/c/best-flight-game-20261220-1200/leaderboard)
[![reward](https://make.fun/badge/best-flight-game-20261220-1200/supremexcell/best-flight-game-20261220/reward.svg)](https://make.fun/c/best-flight-game-20261220-1200/leaderboard)

An original flight game that plays offline in a desktop browser
from its own files: no network, no build step, no external
assets. You are the valley's mail pilot. Thread gold rings down
river valleys and island straits from a chase view, drop parcels
onto green target zones, then grease the landing on a lit runway
— at dawn, in a canyon storm, and in the dark.

## How it plays

- **Real flight model.** Bank to turn, pitch to climb and dive,
  throttle for speed. Drop below 54 knots and the wing stalls:
  the nose drops and you sink until speed recovers. Clip a ring
  rim or graze a ridge and the hull takes damage; fly into the
  terrain and the flight ends.
- **5 contracts, 53 rings, 12 mail drops.** Dawn Mail Run (8
  rings, 2 drops), Canyon Storm Leg (10/2, gusting crosswind and
  rain), Night Freight (9/3, lit runway and headlamp), Island
  Sprint (12/2 over open water at sunset) and the Grand Circuit
  (14/3 on a short tank). The gold ring is live, with a beacon
  pillar, a guidance arrow and a distance readout; a missed ring
  stays live until you thread it.
- **Mail drops with real ballistics.** Parcels fall with gravity
  and drift with the wind. A predicted-impact X marker shows
  where the parcel will land — release over the green target for
  up to 600 points (Perfect ≤26 m, Good ≤62 m, Near ≤125 m).
- **Runway landings, graded.** After the last objective the
  runway opens, with PAPI glidepath lights beside the threshold.
  Land aligned, slow and gentle for a Greased grade; arrive
  fast, hard or crosswise and you crash. Score = rings × 1000 +
  drop points + time bonus + landing grade + fuel remaining −
  hull damage, ranked S/A/B/C with a medal debrief.
- **Full instruments.** Airspeed with a stall band, altimeter
  with AGL and vertical-speed readout, heading compass ribbon,
  artificial horizon, fuel/hull/throttle bars, wind readout,
  course minimap, and STALL / TERRAIN / LOW FUEL / DROP NOW
  warnings — all lit and readable in flight.
- **Fuel matters.** The tank drains with throttle; empty means
  the engine quits and you glide. The Grand Circuit starts at
  78%.
- **Seeded and deterministic.** Terrain, rings, drops and
  scatter all derive from a seeded RNG: `?seed=N` replays the
  same contract, and the headless playtest proves it across 123
  assertions, including autopilot flights that thread every
  ring, score every drop and land all 5 contracts.

## Controls

- W / S (or Shift / Ctrl): throttle up / down
- ← → or A / D: bank and turn · ↑ ↓: climb / dive
- SPACE: drop mail parcel · mouse drag: steer · wheel: throttle
- 1–5: pick a contract · ENTER: take off / next · R: refly ·
  P: pause · M: mute · ESC: title

## Run it

```
node serve.ts          # then open http://localhost:8097
node playtest.mjs      # headless verification of the engine
MAKEFUN_OUTPUT_DIR=out node main.ts   # build the hand-in dossier
```

## Structure

- `game/src/rng.js` — mulberry32 seeded RNG, value noise, math helpers
- `game/src/world.js` — 5 missions, analytic terrain, course generation
- `game/src/flight.js` — DOM-free flight model, drops, landings, scoring, autopilot
- `game/src/render.js` — pseudo-3D canvas renderer, HUD, screens
- `game/src/audio.js` — WebAudio synth: engine, wind, chimes, fanfare
- `game/src/main.js` — input, loop, screens, screenshot staging
- `playtest.mjs` — 123-assertion headless verification

Built for the make.fun [best flight game bounty](https://make.fun/c/best-flight-game-20261220-1200).
