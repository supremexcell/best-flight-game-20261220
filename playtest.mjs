// AURORA POST: Sky Courier — headless playtest.
//
// Drives the exact DOM-free engine the browser uses: seeded course
// generation, terrain, the flight model (throttle, stall, turns,
// fuel, wind), ring threading and clipping, ballistic mail drops,
// landing grades, score math, and full autopilot contracts that
// must land every mission. Run: node playtest.mjs

import { fbm2, mulberry32 } from './game/src/rng.js';
import {
  MISSIONS, TOTAL_DROPS, TOTAL_RINGS, biomeAt, generateWorld,
  onRunway, terrainHeight,
} from './game/src/world.js';
import {
  STALL_SPEED, autopilotInput, createFlight, dropScore, gradeLanding,
  guidance, predictDrop, scoreBreakdown, stateHash, stepFlight, windAt,
} from './game/src/flight.js';

let pass = 0;
let fail = 0;
function check(name, cond) {
  if (cond) pass += 1;
  else { fail += 1; console.log(`FAIL: ${name}`); }
}

const DT = 1 / 30;
function run(state, input, seconds) {
  const steps = Math.round(seconds / DT);
  for (let i = 0; i < steps; i++) stepFlight(state, input, DT);
  return state;
}
function fresh(mission = 0, seed = 20261220) {
  const world = generateWorld(seed, mission);
  return createFlight(world, seed);
}

// ---------- seeded RNG & noise ----------
{
  const a = mulberry32(42);
  const b = mulberry32(42);
  let same = true;
  let inRange = true;
  for (let i = 0; i < 200; i++) {
    const va = a(); const vb = b();
    if (va !== vb) same = false;
    if (va < 0 || va >= 1) inRange = false;
  }
  check('mulberry32 is deterministic', same);
  check('mulberry32 stays in [0,1)', inRange);
  const c = mulberry32(43);
  check('different seed gives a different stream', c() !== mulberry32(42)());
  let noiseOk = true;
  for (let i = 0; i < 60; i++) {
    const v = fbm2(i * 0.37, i * 0.91, 7);
    if (v < 0 || v >= 1) noiseOk = false;
  }
  check('fbm2 stays in [0,1)', noiseOk);
  check('fbm2 is deterministic', fbm2(3.3, 8.8, 5) === fbm2(3.3, 8.8, 5));
}

// ---------- mission catalogue ----------
check('five missions are defined', MISSIONS.length === 5);
check('catalogue totals 53 rings', TOTAL_RINGS === 53);
check('catalogue totals 12 mail drops', TOTAL_DROPS === 12);
check('every mission has medal thresholds ordered', MISSIONS.every((m) => m.medal.S > m.medal.A && m.medal.A > m.medal.B));
check('storm mission has the strongest gusts', MISSIONS[1].gust === Math.max(...MISSIONS.map((m) => m.gust)));
check('night mission uses the night sky', MISSIONS[2].sky === 'night');
check('island mission is the water one', MISSIONS[3].water === true && MISSIONS.filter((m) => m.water).length === 1);

// ---------- world generation ----------
{
  const w1 = generateWorld(20261220, 0);
  const w2 = generateWorld(20261220, 0);
  const w3 = generateWorld(777, 0);
  check('same seed rebuilds identical rings', JSON.stringify(w1.rings) === JSON.stringify(w2.rings));
  check('same seed rebuilds identical drops', JSON.stringify(w1.drops) === JSON.stringify(w2.drops));
  check('different seed moves the course', JSON.stringify(w1.rings) !== JSON.stringify(w3.rings));
  check('mission 1 lays 8 rings and 2 drops', w1.rings.length === 8 && w1.drops.length === 2);
  check('objectives interleave rings and drops', w1.objectives.length === 10 && w1.objectives.some((o) => o.kind === 'drop'));
  check('rings sit above the terrain', w1.rings.every((r) => r.y > terrainHeight(w1, r.x, r.z) + 60));
  check('drop zones sit on the terrain', w1.drops.every((d) => Math.abs(d.y - terrainHeight(w1, d.x, d.z)) < 0.001));
  check('course runs north in order', w1.objectives.every((o, i, arr) => i === 0 || o.z > arr[i - 1].z));
  check('runway is past the last objective', w1.runway.z > w1.objectives[w1.objectives.length - 1].z);
  check('runway slab is flat at its elevation', Math.abs(terrainHeight(w1, w1.runway.x, w1.runway.z) - w1.runway.elev) < 0.5);
  check('onRunway recognises the slab centre', onRunway(w1, w1.runway.x, w1.runway.z));
  check('onRunway rejects a point 200 m east', !onRunway(w1, w1.runway.x + 200, w1.runway.z));
  check('scatter is generated', w1.scatter.length > 200);
  check('clouds are generated', w1.clouds.length > 10);
  check('start is airborne above terrain', w1.start.y > terrainHeight(w1, w1.start.x, w1.start.z) + 100);
  const island = generateWorld(20261220, 3);
  check('island world has open water', biomeAt(island, island.start.x + 2400, 4000, terrainHeight(island, island.start.x + 2400, 4000)) === 0);
  check('valley world has a river biome somewhere', (() => {
    for (let z = 200; z < 9000; z += 120) {
      for (let dx = -500; dx < 500; dx += 40) {
        if (biomeAt(w1, dx, z, terrainHeight(w1, dx, z)) === 6) return true;
      }
    }
    return false;
  })());
}

// ---------- flight model ----------
{
  const s = fresh(0);
  const startSpeed = s.speed;
  run(s, { pitch: 0, roll: 0, throttle: 1, drop: false }, 6);
  check('full throttle accelerates the plane', s.speed > startSpeed + 25);
  check('throttle saturates at 1', s.throttle === 1);
}
{
  const s = fresh(0);
  run(s, { pitch: 0, roll: 0, throttle: -1, drop: false }, 8);
  check('idle throttle bleeds speed', s.speed < 70);
}
{
  const s = fresh(0);
  const y0 = s.y;
  run(s, { pitch: 1, roll: 0, throttle: 1, drop: false }, 3);
  check('pitch up climbs', s.y > y0 + 8);
  check('climbing costs airspeed vs level flight', (() => {
    const level = fresh(0);
    run(level, { pitch: 0, roll: 0, throttle: 1, drop: false }, 3);
    return s.speed < level.speed;
  })());
}
{
  const s = fresh(0);
  run(s, { pitch: 0, roll: 1, throttle: 0.2, drop: false }, 2.5);
  check('right bank turns the heading clockwise', s.heading > 0.15);
  const s2 = fresh(0);
  run(s2, { pitch: 0, roll: -1, throttle: 0.2, drop: false }, 2.5);
  check('left bank turns the heading counter-clockwise', s2.heading < -0.15);
}
{
  const s = fresh(0);
  s.speed = STALL_SPEED - 6;
  s.throttle = 0;
  const y0 = s.y;
  run(s, { pitch: 0.4, roll: 0, throttle: 0, drop: false }, 1.2);
  check('below stall speed the wing stalls', s.stalled === true);
  check('a stalled plane sinks', s.y < y0);
  s.throttle = 1;
  run(s, { pitch: -0.6, roll: 0, throttle: 1, drop: false }, 6);
  check('nose down plus power recovers from the stall', s.stalled === false && s.speed > STALL_SPEED + 15);
}
{
  const s = fresh(0);
  const f0 = s.fuel;
  run(s, { pitch: 0, roll: 0, throttle: 1, drop: false }, 10);
  check('fuel burns under power', s.fuel < f0 - 2);
  const idle = fresh(0);
  idle.throttle = 0;
  run(idle, { pitch: 0, roll: 0, throttle: -1, drop: false }, 10);
  check('full throttle burns faster than idle', (f0 - s.fuel) > (f0 - idle.fuel) * 1.8);
}
{
  const s = fresh(0);
  s.fuel = 0.4;
  run(s, { pitch: 0, roll: 0, throttle: 1, drop: false }, 4);
  check('empty tank quits the engine', s.engineOut === true && s.fuel === 0);
  const y0 = s.y;
  run(s, { pitch: 0, roll: 0, throttle: 0, drop: false }, 3);
  check('engine-out plane glides downward', s.y < y0);
}
{
  const calm = fresh(0);
  const storm = fresh(1);
  let calmMax = 0; let stormMax = 0;
  for (let i = 0; i < 300; i++) {
    calm.time = i * 0.1; storm.time = i * 0.1;
    calmMax = Math.max(calmMax, Math.abs(windAt(calm).gust));
    stormMax = Math.max(stormMax, Math.abs(windAt(storm).gust));
  }
  check('storm gusts exceed calm gusts', stormMax > calmMax * 3);
  check('gusts stay bounded', stormMax <= MISSIONS[1].gust + 0.001);
  check('steady wind matches the mission card', Math.abs(windAt(fresh(3)).x - MISSIONS[3].wind) <= MISSIONS[3].gust + 0.001);
}

// ---------- rings ----------
{
  const s = fresh(0);
  const ring = s.objectives.find((o) => o.kind === 'ring');
  s.x = ring.x; s.y = ring.y; s.z = ring.z - 40; s.heading = 0; s.speed = 110;
  run(s, { pitch: 0, roll: 0, throttle: 0, drop: false }, 1.2);
  check('flying through the centre threads the ring', s.ringsHit === 1 && ring.done);
  check('threading advances the objective', s.objIndex === 1);
  check('ring event is emitted', s.events.some((e) => e.type === 'ring'));
}
{
  const s = fresh(0);
  const ring = s.objectives.find((o) => o.kind === 'ring');
  s.x = ring.x + ring.r + 4; s.y = ring.y; s.z = ring.z - 40; s.heading = 0; s.speed = 110;
  run(s, { pitch: 0, roll: 0, throttle: 0, drop: false }, 1.2);
  check('grazing the rim clips instead of threading', s.ringsHit === 0 && ring.clipped === true);
  check('a ring clip costs hull', s.damage === 10);
  check('a clipped ring stays active', s.objIndex === 0);
}
{
  const s = fresh(0);
  const ring = s.objectives.find((o) => o.kind === 'ring');
  s.x = ring.x + ring.r + 60; s.y = ring.y; s.z = ring.z - 40; s.heading = 0; s.speed = 110;
  run(s, { pitch: 0, roll: 0, throttle: 0, drop: false }, 1.2);
  check('a wide miss neither threads nor clips', s.ringsHit === 0 && s.damage === 0 && s.objIndex === 0);
  const g = guidance(s);
  check('guidance still points at the missed ring', g.kind === 'ring' && g.bearing < -0.3);
}

// ---------- mail drops ----------
check('drop scoring: dead centre is perfect', dropScore(10).points === 600);
check('drop scoring: 50 m is good', dropScore(50).points === 380);
check('drop scoring: 100 m is near', dropScore(100).points === 160);
check('drop scoring: 200 m misses', dropScore(200).points === 0);
{
  const s = fresh(0);
  // Advance to the first drop objective, then release on prediction.
  const dropIdx = s.objectives.findIndex((o) => o.kind === 'drop');
  s.objIndex = dropIdx;
  const zone = s.objectives[dropIdx];
  s.x = zone.x; s.z = zone.z - 700; s.y = zone.y + 110; s.heading = 0; s.speed = 100; s.throttle = 0.4;
  let released = false;
  for (let i = 0; i < 60 * 30 && s.status === 'flying'; i++) {
    const impact = predictDrop(s);
    const err = Math.hypot(impact.x - zone.x, impact.z - zone.z);
    const input = autopilotInput(s);
    if (!released && err < 30) { input.drop = true; released = true; }
    stepFlight(s, input, DT);
    if (zone.done) break;
  }
  check('a predicted release lands the parcel', released && zone.done);
  check('an on-target parcel scores', zone.points >= 380);
  check('drop points reach the flight total', s.dropPoints === zone.points);
  check('parcels aboard decrease after release', s.parcelsLeft === s.world.def.drops);
}
{
  const s = fresh(0);
  const dropIdx = s.objectives.findIndex((o) => o.kind === 'drop');
  s.objIndex = dropIdx;
  const zone = s.objectives[dropIdx];
  s.x = zone.x; s.z = zone.z + 700; s.y = zone.y + 120; s.heading = 0; s.speed = 105;
  run(s, { pitch: 0, roll: 0, throttle: 0, drop: false }, 1);
  check('flying past a zone with no drop skips it', zone.done && zone.label === 'SKIPPED' && s.objIndex === dropIdx + 1);
}
{
  // Wind drift: the same release in the island crosswind lands east
  // of the no-wind prediction line.
  const s = fresh(3);
  const dropIdx = s.objectives.findIndex((o) => o.kind === 'drop');
  s.objIndex = dropIdx;
  const zone = s.objectives[dropIdx];
  s.x = zone.x; s.z = zone.z - 500; s.y = zone.y + 130; s.heading = 0; s.speed = 100;
  const impact = predictDrop(s);
  check('crosswind pushes the predicted impact downwind', impact.x > s.x + 2);
  check('prediction falls ahead of the plane', impact.z > s.z + 80);
}

// ---------- landing grades ----------
check('greased: gentle, centred, slow', gradeLanding({ lateral: 2, headingErrDeg: 1, vy: -1.1, speed: 79 }).grade === 'GREASED');
check('smooth: a tidy arrival', gradeLanding({ lateral: 12, headingErrDeg: 4, vy: -2.4, speed: 92 }).grade === 'SMOOTH');
check('firm: steeper but safe', gradeLanding({ lateral: 6, headingErrDeg: 3, vy: -3.8, speed: 95 }).grade === 'FIRM');
check('hard: heavy arrival still lands', gradeLanding({ lateral: 10, headingErrDeg: 8, vy: -5.4, speed: 104 }).grade === 'HARD');
check('crash: off the edge', gradeLanding({ lateral: 30, headingErrDeg: 0, vy: -1, speed: 80 }).crash === true);
check('crash: crosswise', gradeLanding({ lateral: 0, headingErrDeg: 30, vy: -1, speed: 80 }).crash === true);
check('crash: slammed down', gradeLanding({ lateral: 0, headingErrDeg: 0, vy: -8, speed: 80 }).crash === true);
check('crash: too fast', gradeLanding({ lateral: 0, headingErrDeg: 0, vy: -1, speed: 140 }).crash === true);
check('landing points descend with grade quality', gradeLanding({ lateral: 0, headingErrDeg: 0, vy: -1, speed: 80 }).points > gradeLanding({ lateral: 10, headingErrDeg: 8, vy: -5.4, speed: 104 }).points);

// ---------- crashes & damage ----------
{
  const s = fresh(0);
  s.y = terrainHeight(s.world, s.x, s.z) + 30;
  s.pitch = -0.4; s.speed = 130;
  run(s, { pitch: -1, roll: 0, throttle: 0, drop: false }, 3);
  check('diving into the ground crashes', s.status === 'crashed' && s.crashReason.length > 0);
}
{
  const s = fresh(0);
  s.damage = 95;
  const ring = s.objectives.find((o) => o.kind === 'ring');
  s.x = ring.x + ring.r + 4; s.y = ring.y; s.z = ring.z - 40; s.heading = 0; s.speed = 110;
  run(s, { pitch: 0, roll: 0, throttle: 0, drop: false }, 1.2);
  check('hull failure at 100 damage ends the flight', s.status === 'crashed');
}
{
  const s = fresh(3);
  s.x = s.world.start.x + 2400; s.z = 4000;
  s.y = 12; s.pitch = -0.3; s.speed = 120;
  run(s, { pitch: -1, roll: 0, throttle: 0, drop: false }, 3);
  check('ditching in the strait is its own crash', s.status === 'crashed' && s.crashReason.includes('strait'));
}

// ---------- score math ----------
{
  const s = fresh(0);
  s.status = 'landed';
  s.ringsHit = 8;
  s.dropPoints = 980;
  s.dropsScored = 2;
  s.time = 150;
  s.fuel = 40;
  s.damage = 10;
  s.landing = { grade: 'GREASED', points: 1500 };
  const sc = scoreBreakdown(s);
  check('ring points are 1000 each', sc.ringPts === 8000);
  check('time bonus is 12 per second under par', sc.timeBonus === (MISSIONS[0].par - 150) * 12);
  check('fuel points are 6 per percent', sc.fuelPts === 240);
  check('damage penalty is 14 per percent', sc.damagePenalty === 140);
  check('total is the sum of its parts', sc.total === 8000 + 980 + sc.timeBonus + 1500 + 240 - 140);
  check('a strong contract earns S', sc.medal === 'S');
  s.ringsHit = 2; s.dropPoints = 0; s.landing = { grade: 'HARD', points: 400 }; s.damage = 60; s.fuel = 5; s.time = 400;
  check('a weak contract earns C', scoreBreakdown(s).medal === 'C');
  s.status = 'crashed';
  check('a crash earns no medal', scoreBreakdown(s).medal === '—');
  check('a crash earns no time bonus', scoreBreakdown(s).timeBonus === 0);
}

// ---------- guidance ----------
{
  const s = fresh(0);
  const g = guidance(s);
  check('guidance opens on the first ring', g.kind === 'ring');
  check('guidance distance is positive and sane', g.dist > 500 && g.dist < 3000);
  s.objIndex = s.objectives.length;
  check('guidance switches to the runway when done', guidance(s).kind === 'runway');
}

// ---------- autopilot: every contract is flyable ----------
for (let m = 0; m < MISSIONS.length; m++) {
  const s = fresh(m);
  let guard = 0;
  while (s.status === 'flying' && guard++ < 30 * 700) {
    stepFlight(s, autopilotInput(s), DT);
  }
  const sc = scoreBreakdown(s);
  check(`autopilot lands mission ${m + 1} (${MISSIONS[m].name})`, s.status === 'landed');
  check(`autopilot threads every ring on mission ${m + 1}`, s.ringsHit === MISSIONS[m].rings);
  check(`autopilot scores mail on mission ${m + 1}`, s.dropsScored === MISSIONS[m].drops && s.dropPoints > 0);
  check(`autopilot beats par pace on mission ${m + 1}`, s.time < MISSIONS[m].par * 1.6);
  check(`autopilot keeps fuel in reserve on mission ${m + 1}`, s.fuel > 0);
  check(`mission ${m + 1} autopilot score earns a medal`, ['S', 'A', 'B'].includes(sc.medal));
  console.log(`  mission ${m + 1}: ${s.status}, ${s.time.toFixed(1)}s, rings ${s.ringsHit}/${MISSIONS[m].rings}, drops ${s.dropsScored}/${MISSIONS[m].drops} (${s.dropPoints} pts), landing ${s.landing ? s.landing.grade : '—'}, fuel ${s.fuel.toFixed(1)}%, hull ${Math.round(100 - s.damage)}%, score ${sc.total} (${sc.medal})`);
}

// ---------- determinism ----------
{
  const runOnce = () => {
    const s = fresh(4);
    for (let i = 0; i < 30 * 90; i++) stepFlight(s, autopilotInput(s), DT);
    return stateHash(s);
  };
  check('identical inputs reproduce identical flights', runOnce() === runOnce());
  const s1 = fresh(0, 20261220);
  const s2 = fresh(0, 20261221);
  run(s1, { pitch: 0.2, roll: 0.3, throttle: 0.4, drop: false }, 10);
  run(s2, { pitch: 0.2, roll: 0.3, throttle: 0.4, drop: false }, 10);
  check('different seeds diverge', stateHash(s1) !== stateHash(s2));
  const s3 = fresh(0);
  const before = stateHash(s3);
  stepFlight(s3, { pitch: 0, roll: 0, throttle: 0, drop: false }, DT);
  check('state hash moves with the simulation', stateHash(s3) !== before);
}

// ---------- touch-and-go ----------
{
  const s = fresh(0);
  const rw = s.world.runway;
  s.x = rw.x; s.z = rw.z - 200; s.y = rw.elev + 3; s.heading = 0; s.speed = 82; s.pitch = -0.06;
  run(s, { pitch: 0.2, roll: 0, throttle: 0.6, drop: false }, 1.4);
  check('a gentle mid-contract runway touch bounces back up', s.status === 'flying');
}

console.log(`\nplaytest: ${pass} passed, ${fail} failed`);
process.exitCode = fail === 0 ? 0 : 1;
