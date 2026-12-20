// AURORA POST: Sky Courier — input, game loop and screens.
//
// The browser shell around the DOM-free flight model: keyboard and
// pointer input, a fixed-step simulation loop, the title / brief /
// flight / debrief / crash / pause state machine, the title-screen
// attract flight, and deterministic screenshot staging via ?shot=.

import { MISSIONS, generateWorld } from './world.js';
import {
  STALL_SPEED, autopilotInput, createFlight, scoreBreakdown, stepFlight,
} from './flight.js';
import { Renderer } from './render.js';
import { CourierAudio } from './audio.js';

const params = new URLSearchParams(location.search);
const seed = Number(params.get('seed')) || 20261220;
const shot = params.get('shot');
const statusEl = document.getElementById('status');

const canvas = document.getElementById('game');
const renderer = new Renderer(canvas);
const audio = new CourierAudio();

const STEP = 1 / 60;
let screen = 'title'; // title | brief | fly | debrief | crash | pause
let selected = 0;
let world = generateWorld(seed, 0);
let state = createFlight(world, seed);
let best = MISSIONS.map(() => null);
let score = null;
let accumulator = 0;
let lastTs = 0;
let demoTime = 0;

const keys = new Set();
let pointer = null;
let dropQueued = false;

function announce(text) {
  if (statusEl) statusEl.textContent = text;
}

function newFlight(missionIndex) {
  world = generateWorld(seed, missionIndex);
  state = createFlight(world, seed);
  score = null;
  renderer.particles.length = 0;
  renderer.floaters.length = 0;
}

function startMission(i) {
  selected = i;
  newFlight(i);
  screen = 'brief';
  announce(`${MISSIONS[i].name}. Press Enter to take off.`);
}

function finishFlight() {
  score = scoreBreakdown(state);
  if (state.status === 'landed') {
    const order = { S: 4, A: 3, B: 2, C: 1 };
    const prev = best[selected];
    if (!prev || order[score.medal] > order[prev]) best[selected] = score.medal;
    audio.fanfare(score.medal);
    screen = 'debrief';
    announce(`Contract complete. Medal ${score.medal}, score ${score.total}.`);
  } else {
    audio.crash();
    screen = 'crash';
    announce(`Flight ended. ${state.crashReason}. Press R to refly.`);
  }
}

function readInput() {
  const input = { pitch: 0, roll: 0, throttle: 0, drop: false };
  if (keys.has('arrowup') || keys.has('w2')) input.pitch += 1;
  if (keys.has('arrowdown')) input.pitch -= 1;
  if (keys.has('arrowleft') || keys.has('a')) input.roll -= 1;
  if (keys.has('arrowright') || keys.has('d')) input.roll += 1;
  if (keys.has('w') || keys.has('shift')) input.throttle += 1;
  if (keys.has('s') || keys.has('control')) input.throttle -= 1;
  if (pointer) {
    input.roll += pointer.dx;
    input.pitch += pointer.dy;
  }
  input.pitch = Math.max(-1, Math.min(1, input.pitch));
  input.roll = Math.max(-1, Math.min(1, input.roll));
  if (dropQueued) {
    input.drop = true;
    dropQueued = false;
  }
  return input;
}

function stepSim(dt) {
  if (screen === 'title') {
    // Attract mode: the autopilot flies the dawn contract behind
    // the title cards, restarting when it lands or crashes.
    demoTime += dt;
    stepFlight(state, autopilotInput(state), dt);
    if (state.status !== 'flying' || demoTime > 150) {
      newFlight(0);
      demoTime = 0;
    }
    drainEvents(false);
    return;
  }
  if (screen !== 'fly') return;
  stepFlight(state, readInput(), dt);
  drainEvents(true);
  if (state.status !== 'flying') finishFlight();
}

function drainEvents(sound) {
  if (!state.events.length) return;
  const events = state.events.splice(0, state.events.length);
  renderer.handleEvents(events, state);
  if (!sound) return;
  for (const e of events) {
    if (e.type === 'ring') audio.ring();
    else if (e.type === 'ring-clip' || e.type === 'terrain-scrape') audio.clip();
    else if (e.type === 'drop-release') audio.release();
    else if (e.type === 'drop-scored') audio.scored(e.points >= 600);
    else if (e.type === 'landed') audio.thud(e.grade === 'HARD');
  }
  if (state.stalled || (state.fuel < 15 && !state.engineOut)) audio.warn();
  void STALL_SPEED;
}

function frame(ts) {
  requestAnimationFrame(frame);
  if (!lastTs) lastTs = ts;
  let dt = (ts - lastTs) / 1000;
  lastTs = ts;
  if (dt > 0.25) dt = 0.25;
  if (screen !== 'pause') {
    accumulator += dt;
    while (accumulator >= STEP) {
      stepSim(STEP);
      accumulator -= STEP;
    }
    renderer.stepFx(dt, state);
    audio.update(state);
  }
  draw();
}

function draw() {
  const u = renderer.H / 480;
  if (screen === 'title') {
    renderer.drawTitle(state, { missions: MISSIONS, selected, best });
  } else if (screen === 'brief') {
    renderer.drawScene(state);
    renderer.drawBrief(state, u);
  } else if (screen === 'debrief') {
    renderer.drawDebrief(state, score || scoreBreakdown(state), u);
  } else if (screen === 'crash') {
    renderer.drawCrash(state, u);
  } else if (screen === 'pause') {
    renderer.drawScene(state);
    renderer.drawPause(u);
  } else {
    renderer.drawScene(state);
  }
}

// ---- screenshot staging -------------------------------------------
// Each shot runs the real simulation with the autopilot to a chosen
// moment, freezes it there, and lets the normal renderer draw it.
// No image is ever composited by hand.
function stageShot(name) {
  if (name === 'title') {
    selected = 1;
    best = ['S', null, 'A', null, null];
    screen = 'title';
    newFlight(0);
    for (let i = 0; i < 60 * 26; i++) stepFlight(state, autopilotInput(state), STEP);
    state.events.length = 0;
    renderer.stepFx(0.016, state);
    draw();
    return;
  }
  if (name === 'cover') {
    selected = 0;
    newFlight(0);
    screen = 'fly';
    // Fly to the third ring, then bank toward it for the cover frame.
    let guard = 0;
    while (guard++ < 60 * 240) {
      const obj = state.objectives[state.objIndex];
      stepFlight(state, autopilotInput(state), STEP);
      if (obj && obj.kind === 'ring' && obj.id === 2) {
        const dist = Math.hypot(obj.x - state.x, obj.z - state.z);
        if (dist < 300) break;
      }
      if (state.status !== 'flying') break;
    }
    // A short banked settle so the cover shows a turning courier.
    for (let i = 0; i < 16; i++) {
      stepFlight(state, { pitch: 0.08, roll: 0.5, throttle: 1, drop: false }, STEP);
    }
    state.events.length = 0;
    renderer.burst(state.x, state.y + 10, state.z + 130, '#ffd23e', 16, 9);
    for (let i = 0; i < 8; i++) renderer.stepFx(0.03, state);
    draw();
    return;
  }
  if (name === 'debrief') {
    selected = 0;
    newFlight(0);
    screen = 'fly';
    let guard = 0;
    while (state.status === 'flying' && guard++ < 60 * 600) {
      stepFlight(state, autopilotInput(state), STEP);
    }
    state.events.length = 0;
    score = scoreBreakdown(state);
    best[0] = score.medal;
    screen = 'debrief';
    renderer.stepFx(0.016, state);
    draw();
    return;
  }
  if (name === 'night') {
    selected = 2;
    newFlight(2);
    screen = 'fly';
    let guard = 0;
    while (guard++ < 60 * 600) {
      stepFlight(state, autopilotInput(state), STEP);
      if (state.status !== 'flying') break;
      const done = state.objIndex >= state.objectives.length;
      const rw = world.runway;
      const dist = Math.hypot(rw.x - state.x, rw.z - state.z);
      if (done && dist < 1150 && dist > 500) break;
    }
    state.events.length = 0;
    renderer.stepFx(0.016, state);
    draw();
  }
}

// ---- input wiring ----------------------------------------------------
window.addEventListener('resize', () => renderer.resize());
renderer.resize();

window.addEventListener('keydown', (e) => {
  audio.ensure();
  const k = e.key.toLowerCase();
  if (['arrowup', 'arrowdown', 'arrowleft', 'arrowright', ' '].includes(k)) e.preventDefault();
  keys.add(k === ' ' ? 'space' : k);
  if (k === ' ') dropQueued = true;
  if (k === 'm') {
    audio.setMuted(!audio.muted);
    announce(audio.muted ? 'Sound off' : 'Sound on');
  }

  if (screen === 'title') {
    if (k >= '1' && k <= '5') { selected = Number(k) - 1; audio.click(); }
    if (k === 'arrowleft') selected = (selected + MISSIONS.length - 1) % MISSIONS.length;
    if (k === 'arrowright') selected = (selected + 1) % MISSIONS.length;
    if (k === 'enter') startMission(selected);
  } else if (screen === 'brief') {
    if (k === 'enter' || k === ' ') { screen = 'fly'; announce('Airborne. Thread the gold rings.'); }
    if (k === 'escape') { screen = 'title'; newFlight(0); }
  } else if (screen === 'fly') {
    if (k === 'p' || k === 'escape') screen = 'pause';
    if (k === 'r') { newFlight(selected); screen = 'fly'; }
  } else if (screen === 'pause') {
    if (k === 'p' || k === 'escape') screen = 'fly';
    if (k === 'r') { newFlight(selected); screen = 'fly'; }
  } else if (screen === 'debrief') {
    if (k === 'enter') startMission(Math.min(selected + 1, MISSIONS.length - 1));
    if (k === 'r') { newFlight(selected); screen = 'fly'; }
    if (k === 'escape') { screen = 'title'; newFlight(0); }
  } else if (screen === 'crash') {
    if (k === 'r' || k === 'enter') { newFlight(selected); screen = 'fly'; }
    if (k === 'escape') { screen = 'title'; newFlight(0); }
  }
});
window.addEventListener('keyup', (e) => {
  const k = e.key.toLowerCase();
  keys.delete(k === ' ' ? 'space' : k);
});

canvas.addEventListener('pointerdown', (e) => {
  audio.ensure();
  pointer = { x0: e.clientX, y0: e.clientY, dx: 0, dy: 0 };
  canvas.setPointerCapture(e.pointerId);
  if (screen === 'title') {
    // Clicking a mission card selects and briefs it.
    const u = renderer.H / 480;
    const ch = 128 * u;
    const cy = renderer.H - ch - 44 * u;
    if (e.clientY >= cy && e.clientY <= cy + ch) {
      const gap = 8 * u;
      const cw = (renderer.W - 32 * u - gap * (MISSIONS.length - 1)) / MISSIONS.length;
      const idx = Math.floor((e.clientX - 16 * u) / (cw + gap));
      if (idx >= 0 && idx < MISSIONS.length) startMission(idx);
    }
  } else if (screen === 'brief') {
    screen = 'fly';
  }
});
canvas.addEventListener('pointermove', (e) => {
  if (!pointer) return;
  pointer.dx = Math.max(-1, Math.min(1, (e.clientX - pointer.x0) / 120));
  pointer.dy = Math.max(-1, Math.min(1, (pointer.y0 - e.clientY) / 120));
});
canvas.addEventListener('pointerup', () => { pointer = null; });
canvas.addEventListener('pointercancel', () => { pointer = null; });
canvas.addEventListener('wheel', (e) => {
  if (screen !== 'fly') return;
  state.throttle = Math.max(0, Math.min(1, state.throttle - Math.sign(e.deltaY) * 0.06));
}, { passive: true });
canvas.addEventListener('dblclick', () => { dropQueued = true; });

if (shot) {
  stageShot(shot);
} else {
  requestAnimationFrame(frame);
}
