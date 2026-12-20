// AURORA POST: Sky Courier — missions, terrain and course generation.
//
// The world runs north (+z) with a winding valley centreline. Each
// mission lays gold rings and mail-drop zones along that valley and
// ends at a runway. Terrain is an analytic height function (no
// stored grid), so the flight model, the renderer and the playtest
// all sample exactly the same ground.

import { clamp, fbm2, lerp, mulberry32, smoothstep } from './rng.js';

export const RING_RADIUS = 36; // metres — generous, readable at speed
export const RUNWAY_LENGTH = 720;
export const RUNWAY_WIDTH = 48;

// Five courier contracts. `sky` picks the palette, `wind` is the
// steady crosswind (m/s, +x), `gust` the turbulence amplitude,
// `par` the medal pace in seconds.
export const MISSIONS = [
  {
    id: 'dawn-mail', name: 'Dawn Mail Run', sub: 'First light over the valley',
    sky: 'dawn', rings: 8, drops: 2, fuel: 100, burn: 0.9,
    wind: 1.5, gust: 0.4, par: 210, pathAmp: 260, ridge: 150, water: false,
    medal: { S: 10800, A: 8500, B: 5800 },
  },
  {
    id: 'storm-leg', name: 'Canyon Storm Leg', sub: 'Thread the squall line',
    sky: 'storm', rings: 10, drops: 2, fuel: 92, burn: 1.0,
    wind: -6, gust: 3.2, par: 250, pathAmp: 340, ridge: 230, water: false,
    medal: { S: 12800, A: 10000, B: 6800 },
  },
  {
    id: 'night-freight', name: 'Night Freight', sub: 'Lights on, mail down',
    sky: 'night', rings: 9, drops: 3, fuel: 88, burn: 1.0,
    wind: 3, gust: 0.8, par: 240, pathAmp: 300, ridge: 170, water: false,
    medal: { S: 12400, A: 9700, B: 6600 },
  },
  {
    id: 'island-sprint', name: 'Island Sprint', sub: 'Sunset hop over the strait',
    sky: 'sunset', rings: 12, drops: 2, fuel: 84, burn: 1.1,
    wind: 4.5, gust: 1.2, par: 260, pathAmp: 380, ridge: 90, water: true,
    medal: { S: 14800, A: 11500, B: 7900 },
  },
  {
    id: 'grand-circuit', name: 'Grand Circuit', sub: 'The full courier trial',
    sky: 'dusk', rings: 14, drops: 3, fuel: 78, burn: 1.15,
    wind: -4, gust: 1.8, par: 320, pathAmp: 420, ridge: 260, water: false,
    medal: { S: 17600, A: 13800, B: 9400 },
  },
];

export const TOTAL_RINGS = MISSIONS.reduce((a, m) => a + m.rings, 0);
export const TOTAL_DROPS = MISSIONS.reduce((a, m) => a + m.drops, 0);

// Valley centreline: where the course wants the pilot to be.
export function centreX(world, z) {
  return world.def.pathAmp * Math.sin(z * 0.00042 + world.phase)
    + world.def.pathAmp * 0.35 * Math.sin(z * 0.0011 + world.phase * 2.7);
}

// River centreline, offset from the valley so it reads as its own line.
export function riverX(world, z) {
  return centreX(world, z) + 210 * Math.sin(z * 0.0016 + world.phase + 1.3) - 120;
}

function rawHeight(world, x, z) {
  const def = world.def;
  const cx = centreX(world, z);
  const away = Math.abs(x - cx);
  const rolling = (fbm2(x * 0.0016, z * 0.0016, world.seed) - 0.5) * 56
    + (fbm2(x * 0.008, z * 0.008, world.seed ^ 0x51ab) - 0.5) * 9;
  const ridge = def.ridge * smoothstep(520, 1750, away)
    * (0.72 + 0.55 * fbm2(x * 0.0009 + 40, z * 0.0009, world.seed ^ 0x9e37));
  let h = 34 + rolling + ridge;
  if (def.water) {
    // Island chain: bumps rising out of a flat sea at y=0.
    const isle = fbm2(x * 0.0011 + 90, z * 0.0011, world.seed ^ 0x77c3);
    const nearPath = 1 - smoothstep(380, 1100, away);
    h = -8 + Math.max(0, (isle - 0.34)) * 300 * (0.35 + 0.65 * nearPath) + rolling * 0.3;
  }
  // River carves a shallow channel through the valley floor.
  if (!def.water) {
    const rd = Math.abs(x - riverX(world, z));
    h -= 7 * (1 - smoothstep(10, 46, rd));
  }
  return h;
}

// Ground height, with the runway slab and its graded approach
// corridor flattened into the terrain, so a northbound final
// approach never has to thread a ridge at flare height.
export function terrainHeight(world, x, z) {
  const rw = world.runway;
  let h = rawHeight(world, x, z);
  if (rw) {
    const dx = Math.abs(x - rw.x);
    const dz = Math.abs(z - rw.z);
    const slab = (1 - smoothstep(RUNWAY_WIDTH * 0.9, RUNWAY_WIDTH * 2.4, dx))
      * (1 - smoothstep(RUNWAY_LENGTH * 0.55, RUNWAY_LENGTH * 0.85, dz));
    if (slab > 0) h = lerp(h, rw.elev, slab);
    // Approach corridor: from 1600 m south of the threshold to the
    // slab, graded flat at runway elevation near the centreline.
    const south = rw.z - RUNWAY_LENGTH / 2 - z;
    if (south > -80 && south < 1750) {
      const corridor = (1 - smoothstep(95, 260, dx))
        * (1 - smoothstep(1250, 1750, south));
      if (corridor > 0) h = lerp(h, rw.elev, corridor);
    }
  }
  return h;
}

// Biome code for a ground point: 0 water, 1 sand, 2 field, 3 forest,
// 4 rock, 5 snow, 6 river. The renderer maps codes to palettes.
export function biomeAt(world, x, z, h) {
  if (world.def.water && h < 1.2) return 0;
  if (!world.def.water && Math.abs(x - riverX(world, z)) < 24 && h < 46) return 6;
  if (h > 235) return 5;
  if (h > 150) return 4;
  if (world.def.water && h < 6) return 1;
  const forest = fbm2(x * 0.0021 + 7, z * 0.0021, world.seed ^ 0x33d5);
  if (forest > 0.62) return 3;
  return 2;
}

// Field patch index so neighbouring plots get different crops.
export function fieldPatch(world, x, z) {
  const ix = Math.floor(x / 190);
  const iz = Math.floor(z / 230);
  let h = (ix * 73856093) ^ (iz * 19349663) ^ world.seed;
  h = Math.imul(h ^ (h >>> 13), 1274126177);
  return ((h >>> 16) % 5 + 5) % 5;
}

export function generateWorld(seed, missionIndex) {
  const def = MISSIONS[missionIndex];
  const rng = mulberry32((seed ^ Math.imul(missionIndex + 1, 0x9e3779b9)) >>> 0);
  const world = {
    seed: (seed ^ Math.imul(missionIndex + 7, 0x85ebca6b)) >>> 0,
    def, missionIndex, phase: rng() * Math.PI * 2,
    rings: [], drops: [], objectives: [], scatter: [], clouds: [],
    runway: null, start: null, length: 0,
  };

  // Lay objectives along the valley: rings and mail drops interleaved
  // so the pilot alternates threading and delivering.
  const total = def.rings + def.drops;
  const dropSlots = new Set();
  for (let d = 0; d < def.drops; d++) {
    dropSlots.add(Math.floor(((d + 1) * total) / (def.drops + 1)));
  }
  let z = 950;
  let ringNo = 0;
  let dropNo = 0;
  for (let i = 0; i < total; i++) {
    z += 560 + rng() * 240;
    const cx = centreX(world, z);
    if (dropSlots.has(i)) {
      const x = cx + (rng() - 0.5) * 320;
      const zone = { kind: 'drop', id: dropNo++, x, z, y: 0, r: 60, done: false, points: 0, label: '' };
      zone.y = terrainHeight(world, x, z);
      world.drops.push(zone);
      world.objectives.push(zone);
    } else {
      const x = cx + (rng() - 0.5) * 380;
      const ground = terrainHeight(world, x, z);
      const ring = {
        kind: 'ring', id: ringNo++, x, z,
        y: ground + 105 + rng() * 85, r: RING_RADIUS,
        done: false, clipped: false,
      };
      world.rings.push(ring);
      world.objectives.push(ring);
    }
  }

  const runwayZ = z + 1500;
  const runwayX = centreX(world, runwayZ);
  world.runway = {
    x: runwayX, z: runwayZ, heading: 0,
    elev: rawHeight(world, runwayX, runwayZ),
  };
  world.length = runwayZ + RUNWAY_LENGTH;
  world.start = {
    x: centreX(world, 0), z: 0,
    y: terrainHeight(world, centreX(world, 0), 0) + 165,
    heading: 0, speed: 108,
  };

  // Scatter: trees, houses, a lighthouse and windmills. Kept off the
  // runway slab and out of the water.
  const scatterCount = 420;
  for (let i = 0; i < scatterCount; i++) {
    const sz = rng() * world.length;
    const sx = centreX(world, sz) + (rng() - 0.5) * 2600;
    if (Math.abs(sx - runwayX) < 120 && Math.abs(sz - runwayZ) < 520) continue;
    const h = terrainHeight(world, sx, sz);
    if (def.water && h < 2) continue;
    const roll = rng();
    const kind = roll < 0.72 ? 'tree' : roll < 0.9 ? 'house' : roll < 0.96 ? 'windmill' : 'tower';
    world.scatter.push({ kind, x: sx, z: sz, y: h, s: 0.8 + rng() * 0.7, rot: rng() * Math.PI * 2 });
  }
  world.scatter.sort((a, b) => a.z - b.z);

  const cloudCount = def.sky === 'storm' ? 46 : 26;
  for (let i = 0; i < cloudCount; i++) {
    world.clouds.push({
      x: centreX(world, rng() * world.length) + (rng() - 0.5) * 3200,
      z: rng() * world.length,
      y: 300 + rng() * 190,
      s: 90 + rng() * 190,
      dark: def.sky === 'storm' ? 0.75 + rng() * 0.25 : rng() * 0.25,
    });
  }
  return world;
}

// True when (x,z) sits on the runway slab.
export function onRunway(world, x, z) {
  const rw = world.runway;
  return Math.abs(x - rw.x) <= RUNWAY_WIDTH / 2
    && Math.abs(z - rw.z) <= RUNWAY_LENGTH / 2;
}

export function clampToWorld(world, v) {
  return clamp(v, -4000, world.length + 2000);
}
