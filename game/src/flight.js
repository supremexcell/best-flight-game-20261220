// AURORA POST: Sky Courier — flight model, mission rules, scoring.
//
// DOM-free and deterministic: the browser loop and the headless
// playtest drive the same step function. Speeds are knots, angles
// radians, distances metres. Heading 0 points north (+z) and grows
// clockwise, compass-style. The model is arcade-honest: bank turns
// the plane, pitch trades speed for height, the wing stalls below
// 54 knots, fuel burns with throttle, and mail parcels fall with
// gravity and drift with the wind.

import { clamp, rngNext, wrapAngle } from './rng.js';
import { RING_RADIUS, onRunway, terrainHeight } from './world.js';

export const STALL_SPEED = 54; // knots
export const MAX_SPEED = 215;
export const KT_TO_MS = 0.514444;
const GRAV = 9.81;

export function createFlight(world, seed) {
  const s = world.start;
  // Fresh objective state per flight: clone the generated course so
  // a retry never inherits last run's progress.
  const objectives = world.objectives.map((o) => ({ ...o, done: false, points: 0, label: '', clipped: false }));
  return {
    world, objectives,
    objIndex: 0,
    x: s.x, y: s.y, z: s.z,
    prevX: s.x, prevY: s.y, prevZ: s.z,
    heading: s.heading, pitch: 0, roll: 0,
    speed: s.speed, throttle: 0.6, vy: 0,
    fuel: world.def.fuel, engineOut: false, stalled: false,
    damage: 0, wobble: 0,
    parcels: [], parcelsLeft: world.def.drops + 1,
    ringsHit: 0, dropPoints: 0, dropsScored: 0,
    time: 0, status: 'flying', // flying | landed | crashed
    crashReason: '', landing: null,
    events: [], rng: (seed ^ 0x2545f491) | 0,
    gustPhase: 0,
  };
}

export function activeObjective(state) {
  return state.objIndex < state.objectives.length
    ? state.objectives[state.objIndex] : null;
}

export function headingDeg(state) {
  const d = (state.heading * 180) / Math.PI;
  return ((d % 360) + 360) % 360;
}

// Guidance toward the active objective (or the runway once every
// objective is done). Bearings are relative: + means turn right.
export function guidance(state) {
  const obj = activeObjective(state);
  let tx; let ty; let tz; let kind;
  if (obj) {
    kind = obj.kind;
    tx = obj.x; tz = obj.z;
    ty = obj.kind === 'ring' ? obj.y : obj.y + 95;
  } else {
    kind = 'runway';
    const rw = state.world.runway;
    tx = rw.x; tz = rw.z - 120; ty = rw.elev;
  }
  const dx = tx - state.x;
  const dz = tz - state.z;
  const dist = Math.hypot(dx, dz);
  const bearing = wrapAngle(Math.atan2(dx, dz) - state.heading);
  return {
    kind, tx, ty, tz, dist,
    dist3: Math.hypot(dx, dz, ty - state.y),
    bearing, altErr: ty - state.y,
  };
}

// Wind at the plane right now: steady crosswind plus a smooth gust
// field. Deterministic in time and position — no hidden randomness.
export function windAt(state) {
  const def = state.world.def;
  const t = state.time;
  const gust = def.gust * (
    Math.sin(t * 0.9 + state.z * 0.004) * 0.6
    + Math.sin(t * 2.3 + state.x * 0.006) * 0.4
  );
  return { x: def.wind + gust, gust };
}

// Predicted parcel impact point if dropped this instant, from a
// short ballistic integration. The HUD uses it for the drop cue and
// the autopilot uses it to release on target.
export function predictDrop(state) {
  const ms = state.speed * KT_TO_MS;
  let px = state.x; let py = state.y - 3; let pz = state.z;
  let vx = Math.sin(state.heading) * ms * 0.92;
  let vz = Math.cos(state.heading) * ms * 0.92;
  let vy = state.vy * 0.6;
  const wind = windAt(state).x;
  const dt = 1 / 30;
  for (let i = 0; i < 600; i++) {
    vy -= GRAV * dt;
    vx += (wind - vx) * 0.55 * dt;
    px += vx * dt; py += vy * dt; pz += vz * dt;
    if (py <= terrainHeight(state.world, px, pz)) break;
  }
  return { x: px, z: pz };
}

export function dropScore(dist) {
  if (dist <= 26) return { points: 600, label: 'PERFECT DROP' };
  if (dist <= 62) return { points: 380, label: 'GOOD DROP' };
  if (dist <= 125) return { points: 160, label: 'NEAR DROP' };
  return { points: 0, label: 'MISSED DROP' };
}

// Landing judgement from the touchdown state. Pure function so the
// playtest can grade the whole matrix.
export function gradeLanding({ lateral, headingErrDeg, vy, speed }) {
  const aLat = Math.abs(lateral);
  const aHead = Math.abs(headingErrDeg);
  if (aLat > 24) return { grade: 'CRASH', points: 0, crash: true, reason: 'Off the runway edge' };
  if (aHead > 22) return { grade: 'CRASH', points: 0, crash: true, reason: 'Landed crosswise' };
  if (vy < -6.2) return { grade: 'CRASH', points: 0, crash: true, reason: 'Slammed into the runway' };
  if (speed > 118) return { grade: 'CRASH', points: 0, crash: true, reason: 'Too fast — ran out of runway' };
  if (vy >= -1.6 && aLat <= 9 && aHead <= 6 && speed <= 88) return { grade: 'GREASED', points: 1500, crash: false, reason: 'Butter-smooth touchdown' };
  if (vy >= -2.8 && aLat <= 14 && aHead <= 10 && speed <= 98) return { grade: 'SMOOTH', points: 1100, crash: false, reason: 'A tidy arrival' };
  if (vy >= -4.2 && aLat <= 19 && speed <= 108) return { grade: 'FIRM', points: 750, crash: false, reason: 'Firm, but down in one piece' };
  return { grade: 'HARD', points: 400, crash: false, reason: 'Hard landing — the mail felt that' };
}

function pushEvent(state, type, data = {}) {
  state.events.push({ type, t: state.time, ...data });
}

function advanceObjective(state) {
  state.objIndex += 1;
  const next = activeObjective(state);
  pushEvent(state, next ? 'objective' : 'runway-open', { kind: next ? next.kind : 'runway' });
}

function checkRing(state, ring) {
  // Crossing the ring plane (z) between the previous and current
  // step, with the radial offset interpolated at the crossing.
  const z0 = state.prevZ - ring.z;
  const z1 = state.z - ring.z;
  if (z0 === 0 || (z0 < 0 && z1 < 0) || (z0 > 0 && z1 > 0)) return;
  const f = z0 / (z0 - z1);
  const cx = state.prevX + (state.x - state.prevX) * f;
  const cy = state.prevY + (state.y - state.prevY) * f;
  const radial = Math.hypot(cx - ring.x, cy - ring.y);
  if (radial <= ring.r) {
    ring.done = true;
    state.ringsHit += 1;
    pushEvent(state, 'ring', { id: ring.id, radial });
    advanceObjective(state);
  } else if (radial <= ring.r + 8 && !ring.clipped) {
    ring.clipped = true;
    state.damage = Math.min(100, state.damage + 10);
    state.wobble = 1;
    pushEvent(state, 'ring-clip', { id: ring.id });
    if (state.damage >= 100) crash(state, 'Airframe failed after a ring strike');
  }
}

function checkDropZone(state, zone) {
  // A zone is missed once the plane is well past it with no parcel
  // in the air: the mail stays aboard and the contract moves on.
  const parcelFlying = state.parcels.some((p) => p.zoneId === zone.id && !p.landed);
  if (!parcelFlying && state.z > zone.z + 650) {
    zone.done = true;
    zone.label = 'SKIPPED';
    pushEvent(state, 'drop-skip', { id: zone.id });
    advanceObjective(state);
  }
}

function stepParcels(state, dt) {
  const wind = windAt(state).x;
  for (const p of state.parcels) {
    if (p.landed) continue;
    p.vy -= GRAV * dt;
    p.vx += (wind - p.vx) * 0.55 * dt;
    p.x += p.vx * dt; p.y += p.vy * dt; p.z += p.vz * dt;
    const ground = terrainHeight(state.world, p.x, p.z);
    if (p.y <= ground) {
      p.y = ground;
      p.landed = true;
      const zone = state.objectives.find((o) => o.kind === 'drop' && o.id === p.zoneId);
      if (zone && !zone.done) {
        const dist = Math.hypot(p.x - zone.x, p.z - zone.z);
        const scored = dropScore(dist);
        zone.done = true;
        zone.points = scored.points;
        zone.label = scored.label;
        zone.dist = dist;
        state.dropPoints += scored.points;
        state.dropsScored += 1;
        pushEvent(state, 'drop-scored', { id: zone.id, points: scored.points, label: scored.label, dist });
        if (activeObjective(state) === zone) advanceObjective(state);
      }
    }
  }
}

export function crash(state, reason) {
  if (state.status !== 'flying') return;
  state.status = 'crashed';
  state.crashReason = reason;
  pushEvent(state, 'crash', { reason });
}

function touchdown(state) {
  const rw = state.world.runway;
  const lateral = state.x - rw.x;
  const headingErrDeg = (wrapAngle(state.heading - rw.heading) * 180) / Math.PI;
  const graded = gradeLanding({ lateral, headingErrDeg, vy: state.vy, speed: state.speed });
  if (graded.crash) {
    crash(state, graded.reason);
    return;
  }
  state.status = 'landed';
  state.landing = { ...graded, lateral, headingErrDeg, vy: state.vy, speed: state.speed };
  if (graded.grade === 'HARD') state.damage = Math.min(99, state.damage + 18);
  if (graded.grade === 'FIRM') state.damage = Math.min(99, state.damage + 7);
  pushEvent(state, 'landed', { grade: graded.grade });
}

// One simulation step. input: { pitch:-1..1, roll:-1..1,
// throttle:-1..1 (rate), drop:bool }.
export function stepFlight(state, input, dt) {
  if (state.status !== 'flying') return state;
  dt = clamp(dt, 0, 0.05);
  const world = state.world;
  const def = world.def;
  state.prevX = state.x; state.prevY = state.y; state.prevZ = state.z;
  state.time += dt;

  // --- controls -------------------------------------------------
  state.throttle = clamp(state.throttle + (input.throttle || 0) * 0.55 * dt, 0, 1);
  state.pitch = clamp(state.pitch + (input.pitch || 0) * 0.85 * dt, -0.42, 0.38);
  state.roll = clamp(state.roll + (input.roll || 0) * 2.4 * dt, -1.05, 1.05);
  if (!input.roll) state.roll *= Math.max(0, 1 - 0.85 * dt); // wings level themselves

  // --- airspeed & vertical --------------------------------------
  const ms = state.speed * KT_TO_MS;
  const thrustTarget = state.engineOut ? 0 : 42 + state.throttle * 178;
  state.speed += (thrustTarget - state.speed) * 0.22 * dt;
  state.speed -= Math.sin(state.pitch) * 26 * dt; // climbing bleeds speed
  state.speed = clamp(state.speed, 24, MAX_SPEED);
  state.stalled = state.speed < STALL_SPEED;
  let vy = Math.sin(state.pitch) * ms * 0.88;
  if (state.stalled) vy -= 7.5 + (STALL_SPEED - state.speed) * 0.35;
  if (state.engineOut) vy -= 1.6; // glide sink
  state.vy = vy;

  // --- heading & position ---------------------------------------
  const turnRate = clamp((GRAV * Math.tan(state.roll)) / Math.max(ms, 12), -1.1, 1.1);
  state.heading = wrapAngle(state.heading + turnRate * dt);
  const wind = windAt(state);
  state.x += (Math.sin(state.heading) * ms + wind.x * 0.55) * dt;
  state.z += Math.cos(state.heading) * ms * dt;
  state.y += vy * dt;
  state.wobble = Math.max(0, state.wobble - dt * 1.4);

  // --- fuel ------------------------------------------------------
  if (!state.engineOut) {
    state.fuel -= (0.09 + state.throttle * 0.42) * def.burn * dt;
    if (state.fuel <= 0) {
      state.fuel = 0;
      state.engineOut = true;
      pushEvent(state, 'engine-out');
    }
  }

  // --- mail drop --------------------------------------------------
  if (input.drop && state.parcelsLeft > 0) {
    const obj = activeObjective(state);
    const alreadyFalling = obj && state.parcels.some((p) => p.zoneId === obj.id && !p.landed);
    if (obj && obj.kind === 'drop' && !alreadyFalling) {
      const msNow = state.speed * KT_TO_MS;
      state.parcels.push({
        zoneId: obj.id,
        x: state.x, y: state.y - 3, z: state.z,
        vx: Math.sin(state.heading) * msNow * 0.92,
        vy: state.vy * 0.6,
        vz: Math.cos(state.heading) * msNow * 0.92,
        landed: false,
      });
      state.parcelsLeft -= 1;
      pushEvent(state, 'drop-release', { id: obj.id });
    }
  }
  stepParcels(state, dt);

  // --- objectives -------------------------------------------------
  const obj = activeObjective(state);
  if (obj && obj.kind === 'ring') checkRing(state, obj);
  else if (obj && obj.kind === 'drop') checkDropZone(state, obj);
  if (state.status !== 'flying') return state;

  // --- ground contact ---------------------------------------------
  const ground = terrainHeight(world, state.x, state.z);
  const agl = state.y - ground;
  if (agl <= 1.2) {
    if (onRunway(world, state.x, state.z) && !activeObjective(state)) {
      touchdown(state);
    } else if (onRunway(world, state.x, state.z) && state.vy > -2.2 && state.speed < 100) {
      // Touch-and-go on the strip mid-contract: bounce back up.
      state.y = ground + 4;
      state.vy = 2.5;
      state.damage = Math.min(100, state.damage + 5);
      pushEvent(state, 'touch-and-go');
    } else {
      crash(state, world.def.water && ground < 1 ? 'Ditched in the strait' : 'Flew into the terrain');
    }
  } else if (agl < 6 && state.vy >= -4 && state.vy < 0 && !onRunway(world, state.x, state.z) && activeObjective(state)) {
    // A shallow graze across the ridge tops mid-contract: hull
    // damage and a hard push upward. A steep dive skips this and
    // impacts instead, and the landing flare is never scraped —
    // ground contact in the runway phase is judged as a landing.
    state.damage = Math.min(100, state.damage + 20 * dt);
    state.y = ground + 6;
    state.wobble = 1;
    pushEvent(state, 'terrain-scrape');
    if (state.damage >= 100) crash(state, 'Airframe failed on the ridges');
  }

  // A long contract still ends: flying far past the runway with
  // objectives open counts as lost.
  if (state.z > world.length + 2600) crash(state, 'Lost beyond the contract area');
  return state;
}

export function scoreBreakdown(state) {
  const def = state.world.def;
  const ringPts = state.ringsHit * 1000;
  const dropPts = state.dropPoints;
  const timeBonus = state.status === 'landed'
    ? Math.max(0, Math.round((def.par - state.time) * 12)) : 0;
  const landingPts = state.landing ? state.landing.points : 0;
  const fuelPts = Math.round(state.fuel * 6);
  const damagePenalty = Math.round(state.damage * 14);
  const total = Math.max(0, ringPts + dropPts + timeBonus + landingPts + fuelPts - damagePenalty);
  let medal = '—';
  if (state.status === 'landed') {
    if (total >= def.medal.S) medal = 'S';
    else if (total >= def.medal.A) medal = 'A';
    else if (total >= def.medal.B) medal = 'B';
    else medal = 'C';
  }
  return { ringPts, dropPts, timeBonus, landingPts, fuelPts, damagePenalty, total, medal };
}

// Proportional autopilot: steers to the guidance target, releases
// mail on a predicted impact, and flies a two-phase runway
// approach. Used by the playtest (proving every contract flyable),
// the title-screen attract mode and screenshot staging.
export function autopilotInput(state) {
  const input = { pitch: 0, roll: 0, throttle: 0, drop: false };
  if (state.status !== 'flying') return input;
  const world = state.world;
  const rw = world.runway;
  const g = guidance(state);
  const groundHere = terrainHeight(world, state.x, state.z);

  let targetSpeed = 112;
  let desiredVy;
  let aimX = g.tx;
  let aimZ = g.tz;

  if (g.kind === 'runway') {
    const thresholdZ = rw.z - 360;
    const distToThreshold = thresholdZ - state.z;
    const altAbove = state.y - rw.elev;
    const lateral = Math.abs(state.x - rw.x);
    if ((state.z > rw.z + 220 && altAbove > 22)
      || (altAbove < 22 && lateral > 30 && distToThreshold < 320)) {
      // Missed approach: climb away and rejoin from the south.
      aimX = rw.x; aimZ = rw.z - 1700;
      desiredVy = clamp((rw.elev + 125 - state.y) * 0.25, -2, 4.5);
      targetSpeed = 98;
    } else {
      // One consistent glidepath: 0.15 gradient to the threshold,
      // capped at cruise height far out, flaring in the last metres.
      // The aim lookahead shortens on short final so lateral error
      // is corrected firmly before the flare.
      aimX = rw.x;
      // Sliding aim on the centreline — never capped behind the
      // plane, so the heading stays north through the touchdown.
      aimZ = state.z + (distToThreshold < 550 ? 150 : 280);
      const glideAlt = rw.elev + clamp(distToThreshold * 0.12, 0, 122) + 1.5;
      // Catch-down authority (-6) exceeds the glidepath's own
      // descent rate (0.12 * ground speed) so the plane intercepts
      // from above instead of floating past the far end.
      desiredVy = clamp((glideAlt - state.y) * 0.28, -6.0, 3.5);
      if (altAbove < 16) desiredVy = Math.max(desiredVy, -2.0); // flare
      if (altAbove < 7) desiredVy = -1.2; // hold a gentle sink to touchdown
      targetSpeed = distToThreshold > 650 ? 96 : 80;
    }
  } else if (g.kind === 'drop') {
    const zoneAlt = g.ty - 15; // a touch lower: shorter fall, less drift
    desiredVy = clamp((zoneAlt - state.y) * 0.2, -5, 5);
    targetSpeed = 104;
    const impact = predictDrop(state);
    const err = Math.hypot(impact.x - g.tx, impact.z - g.tz);
    const distZone = Math.hypot(g.tx - state.x, g.tz - state.z);
    const parcelFalling = state.parcels.some((p) => !p.landed);
    // Release on a tight prediction, or when the predicted impact
    // has already swept past the zone and the error can only grow.
    if (((err < 58) || (impact.z > g.tz + 20 && err < 90))
      && distZone < 950 && state.parcelsLeft > 0 && !parcelFalling) input.drop = true;
    if (distZone < 650) targetSpeed = 90; // slow final: shorter lead, tighter turns
    const southbound = Math.cos(state.heading) < 0;
    if ((state.z > g.tz + 110 || (state.z > g.tz - 450 && southbound)) && !parcelFalling) {
      // Overshot the zone: swing back to a southern rejoin point and
      // make a fresh, aligned run instead of orbiting the target.
      // Stay in rejoin while still southbound near the zone so the
      // turn back north has room to complete.
      aimX = g.tx; aimZ = g.tz - 680;
      targetSpeed = 94;
    } else {
      // Converge on the approach line (offset upwind for parcel
      // drift) with a PD-style aim: point past the line by half the
      // lateral error so the plane settles onto the line heading
      // north well before the release point, instead of crossing
      // the zone diagonally.
      const lineX = g.tx - windAt(state).x * 3.0;
      aimX = lineX - (state.x - lineX) * 0.5;
      aimZ = state.z + 300;
    }
  } else {
    // Ring: converge onto the ring's approach line (x = ring.x)
    // with a sliding aim point 240 m ahead, so the crossing is
    // square-on; after a miss, rejoin from the south instead of
    // orbiting the ring plane.
    desiredVy = clamp(g.altErr * 0.24, -6.5, 6.5);
    targetSpeed = 110;
    if (state.z > g.tz + 60 || (state.z > g.tz - 480 && Math.cos(state.heading) < 0)) {
      aimX = g.tx; aimZ = g.tz - 700;
      targetSpeed = 94;
    } else {
      aimX = g.tx;
      aimZ = Math.min(g.tz, state.z + 330);
      if (g.tz - state.z < 300) targetSpeed = 106;
    }
  }

  // Terrain guard: never let the autopilot aim into a ridge.
  const minAlt = groundHere + 42;
  if (state.y < minAlt && g.kind !== 'runway') desiredVy = Math.max(desiredVy, 3.5);

  const desiredHeading = Math.atan2(aimX - state.x, aimZ - state.z);
  const headErr = wrapAngle(desiredHeading - state.heading);
  const rollTarget = clamp(headErr * 1.6, -0.98, 0.98);
  input.roll = clamp((rollTarget - state.roll) * 3.2, -1, 1);

  const ms = Math.max(state.speed * KT_TO_MS, 16);
  let pitchTarget = clamp(Math.asin(clamp(desiredVy / (ms * 0.88), -0.4, 0.4)), -0.3, 0.3);
  if (state.speed < STALL_SPEED + 12) pitchTarget = Math.min(pitchTarget, -0.05); // unstall first
  input.pitch = clamp((pitchTarget - state.pitch) * 4.5, -1, 1);

  if (state.speed < targetSpeed - 3) input.throttle = 1;
  else if (state.speed > targetSpeed + 4) input.throttle = -1;
  else input.throttle = clamp((targetSpeed - state.speed) * 0.08, -0.4, 0.4);
  return input;
}

// A compact fingerprint of a flight state for determinism checks.
export function stateHash(state) {
  const parts = [
    state.x, state.y, state.z, state.heading, state.speed,
    state.fuel, state.damage, state.ringsHit, state.dropPoints, state.time,
  ];
  let h = 2166136261;
  for (const v of parts) {
    const s = v.toFixed(4);
    for (let i = 0; i < s.length; i++) {
      h ^= s.charCodeAt(i);
      h = Math.imul(h, 16777619);
    }
  }
  return (h >>> 0).toString(16);
}

export { RING_RADIUS };
