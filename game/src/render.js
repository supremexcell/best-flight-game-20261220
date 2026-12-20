// AURORA POST: Sky Courier — Canvas 2D pseudo-3D renderer.
//
// The world is drawn as a chase view: a mode-7 style ground made of
// perspective strips sampled from the same analytic terrain the
// flight model uses, billboarded scenery (trees, houses, windmills,
// clouds), projected gold rings and mail-drop targets, a big
// hand-drawn courier plane, and a full instrument HUD. Everything
// is sized from the canvas height so the frame stays legible from a
// phone thumbnail to a desktop window.

import { clamp, fbm2, fmt, hash2, lerp, wrapAngle } from './rng.js';
import { biomeAt, centreX, fieldPatch, terrainHeight } from './world.js';
import { STALL_SPEED, guidance, headingDeg, predictDrop, windAt } from './flight.js';

const SKIES = {
  dawn: {
    top: '#2e5aa8', mid: '#7fb2e5', bot: '#ffd9a0', fog: '#c8d6e2',
    sun: '#fff3b0', sunAz: 0.5, sunEl: 0.16, light: 1.0, night: 0,
    mtnFar: '#7d94b8', mtnNear: '#4d6b8f', cloud: '#ffffff', cloudShade: '#c9d8ee',
  },
  storm: {
    top: '#2c3542', mid: '#4c5a6b', bot: '#8a97a3', fog: '#77828d',
    sun: '#cfd6dd', sunAz: 0.9, sunEl: 0.3, light: 0.72, night: 0.15,
    mtnFar: '#55626f', mtnNear: '#39434f', cloud: '#5d6874', cloudShade: '#39424d',
  },
  night: {
    top: '#050a1e', mid: '#0d1b3d', bot: '#1d3358', fog: '#16263f',
    sun: '#e8eef7', sunAz: -0.7, sunEl: 0.42, light: 0.42, night: 1,
    mtnFar: '#16263f', mtnNear: '#0c1626', cloud: '#1b2c47', cloudShade: '#101d33',
  },
  sunset: {
    top: '#3a4a8f', mid: '#c96f4a', bot: '#ffc46b', fog: '#e8a06a',
    sun: '#ffe9a8', sunAz: -0.45, sunEl: 0.1, light: 0.94, night: 0.1,
    mtnFar: '#8a6a7d', mtnNear: '#5d4a63', cloud: '#ffd9b8', cloudShade: '#c98a6a',
  },
  dusk: {
    top: '#27356b', mid: '#7a5a8f', bot: '#f0a56b', fog: '#c98d76',
    sun: '#ffd9a0', sunAz: 0.35, sunEl: 0.12, light: 0.8, night: 0.35,
    mtnFar: '#6a5f83', mtnNear: '#463d5c', cloud: '#e8c4b0', cloudShade: '#a87f92',
  },
};

const FIELD_COLORS = ['#58a83c', '#7cb83a', '#c9b458', '#3f9448', '#a8b84a'];
const BIOME_COLORS = {
  0: '#1f6fb4', 1: '#e3cd8f', 3: '#22662e', 4: '#8a7a68', 5: '#eef3f7', 6: '#2b8fd4',
};

function hexRgb(hex) {
  return [parseInt(hex.slice(1, 3), 16), parseInt(hex.slice(3, 5), 16), parseInt(hex.slice(5, 7), 16)];
}
function mixRgb(a, b, t) {
  return [lerp(a[0], b[0], t), lerp(a[1], b[1], t), lerp(a[2], b[2], t)];
}
function css(rgb, alpha = 1) {
  return `rgba(${rgb[0] | 0},${rgb[1] | 0},${rgb[2] | 0},${alpha})`;
}

export class Renderer {
  constructor(canvas) {
    this.canvas = canvas;
    this.ctx = canvas.getContext('2d');
    this.W = 960; this.H = 600;
    this.particles = [];
    this.floaters = [];
    this.shake = 0;
    this.time = 0;
  }

  resize() {
    const dpr = Math.min(window.devicePixelRatio || 1, 1.5);
    this.W = window.innerWidth;
    this.H = window.innerHeight;
    this.canvas.width = Math.round(this.W * dpr);
    this.canvas.height = Math.round(this.H * dpr);
    this.ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
  }

  // ---- fx -------------------------------------------------------
  handleEvents(events, state) {
    for (const e of events) {
      if (e.type === 'ring') {
        const ring = state.objectives.find((o) => o.kind === 'ring' && o.id === e.id);
        if (ring) this.burst(ring.x, ring.y, ring.z, '#ffd23e', 26, 14);
        this.floaters.push({ text: '+1,000  RING!', color: '#ffd23e', t: 0, x: state.x, y: state.y + 14, z: state.z + 60 });
      } else if (e.type === 'ring-clip') {
        this.shake = Math.max(this.shake, 0.55);
        this.floaters.push({ text: 'RING CLIP!  HULL -10', color: '#ff7a5c', t: 0, x: state.x, y: state.y + 12, z: state.z + 50 });
      } else if (e.type === 'drop-scored') {
        this.floaters.push({ text: `${e.label}  +${fmt(e.points)}`, color: e.points >= 600 ? '#7dff8a' : '#cfe8ff', t: 0, x: state.x, y: state.y + 12, z: state.z + 60 });
        if (e.points >= 600) this.burst(state.x, state.y - 30, state.z + 120, '#7dff8a', 18, 10);
      } else if (e.type === 'terrain-scrape' || e.type === 'touch-and-go') {
        this.shake = Math.max(this.shake, 0.7);
      } else if (e.type === 'crash') {
        this.shake = 1;
        this.burst(state.x, state.y + 4, state.z + 20, '#ff9a3c', 40, 16);
        this.burst(state.x, state.y + 4, state.z + 20, '#5a5a5a', 24, 8);
      } else if (e.type === 'landed') {
        this.shake = Math.max(this.shake, 0.3);
      } else if (e.type === 'engine-out') {
        this.floaters.push({ text: 'ENGINE OUT — GLIDE!', color: '#ff5c5c', t: 0, x: state.x, y: state.y + 14, z: state.z + 60 });
      }
    }
  }

  burst(x, y, z, color, n, speed) {
    for (let i = 0; i < n; i++) {
      const a = (i / n) * Math.PI * 2 + (i % 5) * 0.37;
      this.particles.push({
        x, y, z,
        vx: Math.cos(a) * speed * (0.4 + (i % 7) / 9),
        vy: Math.sin(a) * speed * 0.7 + 3,
        vz: (i % 3 - 1) * speed * 0.3,
        life: 0, max: 0.7 + (i % 5) * 0.14, color, size: 2.4 + (i % 4),
      });
    }
  }

  stepFx(dt, state) {
    this.time += dt;
    this.shake = Math.max(0, this.shake - dt * 1.6);
    for (const p of this.particles) {
      p.life += dt;
      p.vy -= 6 * dt;
      p.x += p.vx * dt; p.y += p.vy * dt; p.z += p.vz * dt;
    }
    this.particles = this.particles.filter((p) => p.life < p.max);
    for (const f of this.floaters) f.t += dt;
    this.floaters = this.floaters.filter((f) => f.t < 1.9);
    // Exhaust puffs while the engine runs.
    if (state && state.status === 'flying' && !state.engineOut && (this.time * 20 | 0) !== ((this.time - dt) * 20 | 0)) {
      this.particles.push({
        x: state.x + Math.sin(state.heading) * -4, y: state.y - 2, z: state.z - Math.cos(state.heading) * 4,
        vx: 0, vy: -1, vz: -6, life: 0, max: 0.55, color: 'rgba(230,235,240,0.5)', size: 3,
      });
    }
  }

  // ---- projection -------------------------------------------------
  project(state, wx, wy, wz) {
    const { W, H } = this;
    const f = H * 0.98;
    const dx = wx - state.x;
    const dz = wz - state.z;
    const sinH = Math.sin(state.heading);
    const cosH = Math.cos(state.heading);
    const fz = dx * sinH + dz * cosH;
    const fx = dx * cosH - dz * sinH;
    if (fz < 12) return null;
    return {
      x: W / 2 + (fx / fz) * f,
      y: this.horizonY + ((state.y - wy) / fz) * f,
      scale: f / fz,
      fz,
    };
  }

  // ---- main scene ---------------------------------------------------
  drawScene(state, opts = {}) {
    const { ctx, W, H } = this;
    const world = state.world;
    const sky = SKIES[world.def.sky];
    const u = H / 480;
    this.horizonY = H * 0.405 + state.pitch * H * 0.52;
    const horizonY = this.horizonY;

    ctx.save();
    if (this.shake > 0) {
      const s = this.shake * 7 * u;
      ctx.translate(Math.sin(this.time * 61) * s, Math.cos(this.time * 53) * s);
    }
    // Bank the whole world a little so turns feel physical.
    ctx.translate(W / 2, horizonY);
    ctx.rotate(-state.roll * 0.24);
    ctx.translate(-W / 2, -horizonY);

    this.drawSky(state, sky, horizonY);
    this.drawMountains(state, sky, horizonY);
    this.drawGround(state, sky, horizonY);
    this.drawRunway(state, sky);
    this.drawObjects(state, sky);
    this.drawObjectives(state, sky);
    this.drawParticles(state);
    this.drawPlaneShadow(state);
    ctx.restore();

    this.drawPlane(state, sky, u);
    if (world.def.sky === 'storm') this.drawRain(u);
    if (opts.hud !== false) this.drawHud(state, sky, u);
    this.drawFloaters(state, u);
    // Vignette.
    const vg = ctx.createRadialGradient(W / 2, H / 2, H * 0.42, W / 2, H / 2, H * 0.95);
    vg.addColorStop(0, 'rgba(0,0,0,0)');
    vg.addColorStop(1, 'rgba(0,0,0,0.24)');
    ctx.fillStyle = vg;
    ctx.fillRect(0, 0, W, H);
  }

  drawSky(state, sky, horizonY) {
    const { ctx, W, H } = this;
    const grad = ctx.createLinearGradient(0, -H * 0.1, 0, horizonY + 4);
    grad.addColorStop(0, sky.top);
    grad.addColorStop(0.62, sky.mid);
    grad.addColorStop(1, sky.bot);
    ctx.fillStyle = grad;
    ctx.fillRect(-W * 0.2, -H * 0.2, W * 1.4, horizonY + H * 0.2 + 4);

    const f = H * 0.98;
    if (sky.night > 0.5) {
      // Stars, parallaxed by heading.
      ctx.fillStyle = '#dfe9ff';
      const off = (state.heading * f * 0.4) % W;
      for (let i = 0; i < 130; i++) {
        const sx = ((hash2(i, 7, 99) * W * 1.4 - off) % (W * 1.4) + W * 1.4) % (W * 1.4) - W * 0.2;
        const sy = hash2(i, 13, 99) * horizonY * 0.82;
        const tw = 0.5 + 0.5 * Math.sin(this.time * 2 + i * 1.7);
        ctx.globalAlpha = 0.35 + 0.55 * tw;
        ctx.fillRect(sx, sy, 1.8, 1.8);
      }
      ctx.globalAlpha = 1;
    }
    // Sun or moon.
    const sunX = W / 2 + wrapAngle(sky.sunAz - state.heading) * f;
    const sunY = horizonY - sky.sunEl * f * 0.55;
    if (sunX > -120 && sunX < W + 120) {
      const glow = ctx.createRadialGradient(sunX, sunY, 4, sunX, sunY, H * 0.34);
      glow.addColorStop(0, sky.night > 0.5 ? 'rgba(200,215,245,0.35)' : 'rgba(255,220,140,0.5)');
      glow.addColorStop(1, 'rgba(255,220,140,0)');
      ctx.fillStyle = glow;
      ctx.fillRect(sunX - H * 0.34, sunY - H * 0.34, H * 0.68, H * 0.68);
      ctx.fillStyle = sky.sun;
      ctx.beginPath();
      ctx.arc(sunX, sunY, (sky.night > 0.5 ? 17 : 26) * (H / 480), 0, Math.PI * 2);
      ctx.fill();
      if (sky.night > 0.5) {
        ctx.fillStyle = 'rgba(140,155,180,0.5)';
        ctx.beginPath(); ctx.arc(sunX - 5, sunY - 3, 4, 0, Math.PI * 2); ctx.fill();
        ctx.beginPath(); ctx.arc(sunX + 6, sunY + 5, 3, 0, Math.PI * 2); ctx.fill();
      }
    }
    // Storm lightning: a brief sky flash on a slow deterministic cycle.
    if (state.world.def.sky === 'storm') {
      const cyc = (this.time % 7.3);
      if (cyc < 0.09 || (cyc > 0.22 && cyc < 0.28)) {
        ctx.fillStyle = 'rgba(230,240,255,0.28)';
        ctx.fillRect(-W * 0.2, -H * 0.2, W * 1.4, horizonY + H * 0.2);
      }
    }
  }

  drawMountains(state, sky, horizonY) {
    const { ctx, W, H } = this;
    const f = H * 0.98;
    const layers = [
      { amp: H * 0.30, col: sky.mtnFar, k: 2.2, off: 31, base: 6 },
      { amp: H * 0.19, col: sky.mtnNear, k: 3.4, off: 87, base: 2 },
    ];
    for (const L of layers) {
      ctx.fillStyle = L.col;
      ctx.beginPath();
      ctx.moveTo(-W * 0.2, horizonY + L.base);
      for (let sx = -W * 0.2; sx <= W * 1.2; sx += 7) {
        const ang = state.heading + (sx - W / 2) / f;
        const ridge = fbm2(ang * L.k + L.off, L.off * 0.37, state.world.seed);
        const y = horizonY + L.base - Math.pow(ridge, 1.6) * L.amp;
        ctx.lineTo(sx, y);
      }
      ctx.lineTo(W * 1.2, horizonY + L.base);
      ctx.closePath();
      ctx.fill();
      // Snow caps on the far layer's high points.
      if (L.k === 2.2 && sky.night < 0.9) {
        ctx.fillStyle = 'rgba(240,246,252,0.85)';
        for (let sx = -W * 0.2; sx <= W * 1.2; sx += 7) {
          const ang = state.heading + (sx - W / 2) / f;
          const ridge = fbm2(ang * L.k + L.off, L.off * 0.37, state.world.seed);
          if (ridge > 0.78) {
            const y = horizonY + L.base - Math.pow(ridge, 1.6) * L.amp;
            ctx.fillRect(sx, y, 7, 5 + (ridge - 0.78) * 26);
          }
        }
      }
    }
  }

  groundColor(state, sky, wx, wz, h, dist) {
    const world = state.world;
    const biome = biomeAt(world, wx, wz, h);
    let rgb;
    if (biome === 2) rgb = hexRgb(FIELD_COLORS[fieldPatch(world, wx, wz)]);
    else rgb = hexRgb(BIOME_COLORS[biome]);
    if (biome === 0 || biome === 6) {
      // Water sparkle: slight banding by position.
      const sp = 0.9 + 0.18 * Math.sin(wx * 0.05 + wz * 0.03 + this.time * 1.4);
      rgb = [rgb[0] * sp, rgb[1] * sp, rgb[2] * sp];
    }
    // Height shading gives the flat strips a sense of relief.
    const relief = clamp(0.82 + (h - 40) * 0.0016, 0.7, 1.18);
    rgb = [rgb[0] * relief * sky.light, rgb[1] * relief * sky.light, rgb[2] * relief * sky.light];
    const fogT = clamp(dist / 6800, 0, 0.72);
    return css(mixRgb(rgb, hexRgb(sky.fog), fogT));
  }

  drawGround(state, sky, horizonY) {
    const { ctx, W, H } = this;
    const world = state.world;
    const f = H * 0.98;
    const groundBelow = terrainHeight(world, state.x, state.z);
    const camAlt = Math.max(10, state.y - groundBelow);
    const sinH = Math.sin(state.heading);
    const cosH = Math.cos(state.heading);
    const cols = 72;
    const colW = (W * 1.3) / cols;
    const rowStep = 2;
    for (let sy = H + 6; sy > horizonY + 1; sy -= rowStep) {
      const t = sy - horizonY;
      const dist = Math.min(9500, (f * camAlt) / Math.max(t, 1.5));
      for (let c = 0; c < cols; c++) {
        const sx = -W * 0.15 + c * colW;
        const lateral = ((sx + colW / 2 - W / 2) / f) * dist;
        const wx = state.x + sinH * dist + cosH * lateral;
        const wz = state.z + cosH * dist - sinH * lateral;
        const h = terrainHeight(world, wx, wz);
        ctx.fillStyle = this.groundColor(state, sky, wx, wz, h, dist);
        ctx.fillRect(sx, sy - rowStep, colW + 1, rowStep + 1.5);
      }
    }
  }

  drawRunway(state, sky) {
    const { ctx } = this;
    const world = state.world;
    const rw = world.runway;
    const corners = [
      [-24, -360], [24, -360], [24, 360], [-24, 360],
    ].map(([dx, dz]) => this.project(state, rw.x + dx, rw.elev, rw.z + dz));
    if (corners.some((c) => !c)) return;
    ctx.beginPath();
    corners.forEach((c, i) => (i === 0 ? ctx.moveTo(c.x, c.y) : ctx.lineTo(c.x, c.y)));
    ctx.closePath();
    ctx.fillStyle = sky.night > 0.4 ? '#2a2f38' : '#3d434d';
    ctx.fill();
    ctx.strokeStyle = 'rgba(255,255,255,0.75)';
    ctx.lineWidth = 2;
    ctx.stroke();
    // Centreline dashes and threshold bars.
    ctx.fillStyle = 'rgba(255,255,255,0.9)';
    for (let dz = -330; dz < 350; dz += 44) {
      const a = this.project(state, rw.x, rw.elev, rw.z + dz);
      const b = this.project(state, rw.x, rw.elev, rw.z + dz + 22);
      if (a && b) {
        ctx.beginPath();
        ctx.moveTo(a.x - 1.6 * a.scale * 0.4, a.y); ctx.lineTo(a.x + 1.6 * a.scale * 0.4, a.y);
        ctx.lineTo(b.x + 1.6 * b.scale * 0.4, b.y); ctx.lineTo(b.x - 1.6 * b.scale * 0.4, b.y);
        ctx.closePath(); ctx.fill();
      }
    }
    for (let i = -3; i <= 3; i++) {
      if (i === 0) continue;
      const a = this.project(state, rw.x + i * 6, rw.elev, rw.z - 348);
      const b = this.project(state, rw.x + i * 6, rw.elev, rw.z - 318);
      if (a && b) {
        ctx.lineWidth = Math.max(1.5, a.scale * 2.2);
        ctx.strokeStyle = 'rgba(255,255,255,0.92)';
        ctx.beginPath(); ctx.moveTo(a.x, a.y); ctx.lineTo(b.x, b.y); ctx.stroke();
      }
    }
    // Edge lights — the night mission's runway glow.
    const lit = sky.night > 0.12;
    for (let dz = -360; dz <= 360; dz += 60) {
      for (const side of [-26, 26]) {
        const p = this.project(state, rw.x + side, rw.elev + 1, rw.z + dz);
        if (!p) continue;
        const r = clamp(p.scale * 1.6, 1.2, 5);
        if (lit) {
          const g = ctx.createRadialGradient(p.x, p.y, 0, p.x, p.y, r * 4);
          g.addColorStop(0, 'rgba(255,230,150,0.85)');
          g.addColorStop(1, 'rgba(255,230,150,0)');
          ctx.fillStyle = g;
          ctx.beginPath(); ctx.arc(p.x, p.y, r * 4, 0, Math.PI * 2); ctx.fill();
        }
        ctx.fillStyle = lit ? '#ffe696' : '#cfd6dd';
        ctx.beginPath(); ctx.arc(p.x, p.y, r, 0, Math.PI * 2); ctx.fill();
      }
    }
    // PAPI glidepath lights beside the threshold.
    const distT = (rw.z - 360) - state.z;
    const glide = rw.elev + Math.max(0, distT) * 0.055;
    const err = state.y - glide;
    for (let i = 0; i < 4; i++) {
      const p = this.project(state, rw.x - 34 - i * 4, rw.elev + 1.5, rw.z - 350);
      if (!p) continue;
      const white = err > (i - 1.5) * 7;
      ctx.fillStyle = white ? '#ffffff' : '#ff4040';
      ctx.beginPath(); ctx.arc(p.x, p.y, clamp(p.scale * 1.8, 1.4, 5), 0, Math.PI * 2); ctx.fill();
    }
  }

  drawObjects(state, sky) {
    const { ctx, H } = this;
    const world = state.world;
    const items = [];
    for (const o of world.scatter) {
      const dz = o.z - state.z;
      if (dz < -120 || dz > 3400) continue;
      const p = this.project(state, o.x, o.y, o.z);
      if (p) items.push({ o, p });
    }
    items.sort((a, b) => b.p.fz - a.p.fz);
    for (const { o, p } of items) {
      const s = p.scale * o.s;
      if (s < 0.25) continue;
      const fogT = clamp(p.fz / 5200, 0, 0.75);
      ctx.globalAlpha = 1 - fogT * 0.55;
      if (o.kind === 'tree') {
        const hgt = 20 * s;
        ctx.fillStyle = sky.night > 0.5 ? '#0d2b16' : '#1d5c28';
        ctx.beginPath();
        ctx.moveTo(p.x, p.y - hgt);
        ctx.lineTo(p.x - hgt * 0.34, p.y);
        ctx.lineTo(p.x + hgt * 0.34, p.y);
        ctx.closePath(); ctx.fill();
        ctx.fillStyle = sky.night > 0.5 ? '#12351c' : '#2a7a38';
        ctx.beginPath();
        ctx.moveTo(p.x, p.y - hgt * 0.78);
        ctx.lineTo(p.x - hgt * 0.26, p.y - hgt * 0.3);
        ctx.lineTo(p.x + hgt * 0.26, p.y - hgt * 0.3);
        ctx.closePath(); ctx.fill();
      } else if (o.kind === 'house') {
        const w = 13 * s; const hgt = 8 * s;
        ctx.fillStyle = sky.night > 0.5 ? '#3a3f4d' : '#e8ddc8';
        ctx.fillRect(p.x - w / 2, p.y - hgt, w, hgt);
        ctx.fillStyle = sky.night > 0.5 ? '#572f2f' : '#b84a3a';
        ctx.beginPath();
        ctx.moveTo(p.x - w * 0.62, p.y - hgt);
        ctx.lineTo(p.x, p.y - hgt - w * 0.4);
        ctx.lineTo(p.x + w * 0.62, p.y - hgt);
        ctx.closePath(); ctx.fill();
        ctx.fillStyle = sky.night > 0.25 ? '#ffd970' : '#7a8a99';
        ctx.fillRect(p.x - w * 0.3, p.y - hgt * 0.72, w * 0.2, hgt * 0.34);
        ctx.fillRect(p.x + w * 0.12, p.y - hgt * 0.72, w * 0.2, hgt * 0.34);
      } else if (o.kind === 'windmill') {
        const hgt = 26 * s;
        ctx.strokeStyle = sky.night > 0.5 ? '#454c5c' : '#d8dee6';
        ctx.lineWidth = Math.max(1, s * 1.6);
        ctx.beginPath(); ctx.moveTo(p.x, p.y); ctx.lineTo(p.x, p.y - hgt); ctx.stroke();
        ctx.save();
        ctx.translate(p.x, p.y - hgt);
        ctx.rotate(this.time * 1.7 + o.rot);
        ctx.strokeStyle = sky.night > 0.5 ? '#6a7488' : '#f2f5f9';
        for (let b = 0; b < 3; b++) {
          ctx.rotate((Math.PI * 2) / 3);
          ctx.beginPath(); ctx.moveTo(0, 0); ctx.lineTo(0, -hgt * 0.52); ctx.stroke();
        }
        ctx.restore();
      } else {
        // Lighthouse tower with a rotating beam after dark.
        const hgt = 30 * s;
        ctx.fillStyle = '#e8ecf2';
        ctx.fillRect(p.x - 3.2 * s, p.y - hgt, 6.4 * s, hgt);
        ctx.fillStyle = '#c9403c';
        ctx.fillRect(p.x - 3.2 * s, p.y - hgt * 0.66, 6.4 * s, hgt * 0.16);
        ctx.fillRect(p.x - 3.2 * s, p.y - hgt * 0.3, 6.4 * s, hgt * 0.16);
        ctx.fillStyle = '#ffd970';
        ctx.beginPath(); ctx.arc(p.x, p.y - hgt - 2 * s, 2.6 * s, 0, Math.PI * 2); ctx.fill();
        if (sky.night > 0.3) {
          const a = this.time * 0.7 + o.rot;
          ctx.fillStyle = 'rgba(255,240,180,0.13)';
          ctx.beginPath();
          ctx.moveTo(p.x, p.y - hgt - 2 * s);
          ctx.lineTo(p.x + Math.cos(a) * 90 * s, p.y - hgt - 2 * s + Math.sin(a) * 22 * s);
          ctx.lineTo(p.x + Math.cos(a + 0.16) * 90 * s, p.y - hgt - 2 * s + Math.sin(a + 0.16) * 22 * s);
          ctx.closePath(); ctx.fill();
        }
      }
    }
    ctx.globalAlpha = 1;

    // Clouds as billboarded puffs, far to near.
    const clouds = [];
    for (const c of world.clouds) {
      const p = this.project(state, c.x, c.y, c.z);
      if (p && p.fz < 7000) clouds.push({ c, p });
    }
    clouds.sort((a, b) => b.p.fz - a.p.fz);
    for (const { c, p } of clouds) {
      const w = c.s * p.scale;
      if (w < 6) continue;
      const base = mixRgb(hexRgb(sky.cloud), hexRgb(sky.cloudShade), c.dark);
      ctx.fillStyle = css(base, 0.92);
      ctx.beginPath();
      ctx.ellipse(p.x, p.y, w * 0.55, w * 0.2, 0, 0, Math.PI * 2);
      ctx.ellipse(p.x - w * 0.3, p.y + w * 0.05, w * 0.34, w * 0.15, 0, 0, Math.PI * 2);
      ctx.ellipse(p.x + w * 0.32, p.y + w * 0.04, w * 0.36, w * 0.16, 0, 0, Math.PI * 2);
      ctx.ellipse(p.x + w * 0.05, p.y - w * 0.1, w * 0.34, w * 0.17, 0, 0, Math.PI * 2);
      ctx.fill();
      ctx.fillStyle = css(mixRgb(base, [0, 0, 0], 0.18), 0.5);
      ctx.beginPath();
      ctx.ellipse(p.x, p.y + w * 0.1, w * 0.5, w * 0.13, 0, 0, Math.PI * 2);
      ctx.fill();
    }

    // Birds: a loose skein circling ahead, purely decorative.
    ctx.strokeStyle = sky.night > 0.5 ? 'rgba(200,215,240,0.5)' : 'rgba(30,40,60,0.65)';
    ctx.lineWidth = Math.max(1.2, H / 480);
    for (let i = 0; i < 5; i++) {
      const a = this.time * 0.25 + i * 1.26;
      const bx = state.x + Math.sin(a) * 260 + i * 26;
      const bz = state.z + 620 + Math.cos(a) * 160;
      const p = this.project(state, bx, state.y + 26 + Math.sin(this.time + i) * 5, bz);
      if (!p) continue;
      const flap = Math.sin(this.time * 7 + i * 2.1) * 3.4 * p.scale;
      ctx.beginPath();
      ctx.moveTo(p.x - 7 * p.scale, p.y - flap);
      ctx.quadraticCurveTo(p.x - 2 * p.scale, p.y + 2 * p.scale, p.x, p.y);
      ctx.quadraticCurveTo(p.x + 2 * p.scale, p.y + 2 * p.scale, p.x + 7 * p.scale, p.y - flap);
      ctx.stroke();
    }
  }

  drawObjectives(state, sky) {
    const { ctx, H } = this;
    const u = H / 480;
    const active = state.objectives[state.objIndex] || null;
    // Far to near so nearer rings paint over farther ones.
    const objs = [...state.objectives].sort((a, b) => (b.z - state.z) - (a.z - state.z));
    for (const o of objs) {
      if (o.kind === 'ring') {
        const p = this.project(state, o.x, o.y, o.z);
        if (!p) continue;
        const isActive = o === active;
        const r = o.r * p.scale;
        if (r < 2) continue;
        const squash = clamp(Math.abs(Math.cos(state.heading)), 0.2, 1);
        if (isActive) {
          // Beacon pillar so the live ring reads from far away.
          const gp = this.project(state, o.x, terrainHeight(state.world, o.x, o.z), o.z);
          if (gp) {
            const grad = ctx.createLinearGradient(0, p.y, 0, gp.y);
            grad.addColorStop(0, 'rgba(255,210,62,0.4)');
            grad.addColorStop(1, 'rgba(255,210,62,0)');
            ctx.fillStyle = grad;
            ctx.fillRect(p.x - r * 0.12, p.y, r * 0.24, gp.y - p.y);
          }
          const pulse = 1 + Math.sin(this.time * 4) * 0.045;
          ctx.strokeStyle = 'rgba(255,210,62,0.3)';
          ctx.lineWidth = Math.max(3, r * 0.34);
          ctx.beginPath(); ctx.ellipse(p.x, p.y, r * pulse * squash, r * pulse, 0, 0, Math.PI * 2); ctx.stroke();
          ctx.strokeStyle = '#ffd23e';
          ctx.lineWidth = Math.max(2.5, r * 0.17);
          ctx.beginPath(); ctx.ellipse(p.x, p.y, r * pulse * squash, r * pulse, 0, 0, Math.PI * 2); ctx.stroke();
          ctx.strokeStyle = '#fff3b0';
          ctx.lineWidth = Math.max(1.2, r * 0.06);
          ctx.setLineDash([r * 0.3, r * 0.22]);
          ctx.lineDashOffset = -this.time * r * 0.8;
          ctx.beginPath(); ctx.ellipse(p.x, p.y, r * 0.86 * squash, r * 0.86, 0, 0, Math.PI * 2); ctx.stroke();
          ctx.setLineDash([]);
          if (r > 14) {
            ctx.fillStyle = '#ffd23e';
            ctx.font = `800 ${Math.round(15 * u)}px system-ui, sans-serif`;
            ctx.textAlign = 'center';
            ctx.fillText(`RING ${o.id + 1}`, p.x, p.y - r - 8 * u);
          }
        } else {
          ctx.strokeStyle = o.done ? 'rgba(110,230,140,0.55)' : 'rgba(255,210,62,0.4)';
          ctx.lineWidth = Math.max(1.6, r * 0.12);
          ctx.beginPath(); ctx.ellipse(p.x, p.y, r * squash, r, 0, 0, Math.PI * 2); ctx.stroke();
        }
      } else {
        const p = this.project(state, o.x, o.y, o.z);
        if (!p) continue;
        const isActive = o === active;
        const r = o.r * p.scale;
        if (r < 2) continue;
        ctx.strokeStyle = o.done ? 'rgba(150,160,170,0.5)' : isActive ? '#7dff8a' : 'rgba(125,255,138,0.45)';
        ctx.lineWidth = Math.max(2, r * 0.1);
        for (const k of [1, 0.62, 0.3]) {
          ctx.beginPath();
          ctx.ellipse(p.x, p.y, r * k, r * k * 0.34, 0, 0, Math.PI * 2);
          ctx.stroke();
        }
        if (isActive) {
          ctx.fillStyle = '#7dff8a';
          ctx.font = `800 ${Math.round(15 * u)}px system-ui, sans-serif`;
          ctx.textAlign = 'center';
          ctx.fillText('MAIL DROP', p.x, p.y - r * 0.5 - 8 * u);
          // Predicted impact marker.
          const impact = predictDrop(state);
          const ip = this.project(state, impact.x, terrainHeight(state.world, impact.x, impact.z), impact.z);
          if (ip) {
            const err = Math.hypot(impact.x - o.x, impact.z - o.z);
            ctx.strokeStyle = err <= 40 ? '#7dff8a' : '#ffd23e';
            ctx.lineWidth = 2.4 * u;
            const m = clamp(ip.scale * 9, 6, 26);
            ctx.beginPath();
            ctx.moveTo(ip.x - m, ip.y - m * 0.4); ctx.lineTo(ip.x + m, ip.y + m * 0.4);
            ctx.moveTo(ip.x + m, ip.y - m * 0.4); ctx.lineTo(ip.x - m, ip.y + m * 0.4);
            ctx.stroke();
          }
        }
      }
    }
    // Parcels in the air: crate under a little parachute.
    for (const parcel of state.parcels) {
      if (parcel.landed) continue;
      const p = this.project(state, parcel.x, parcel.y, parcel.z);
      if (!p) continue;
      const s = clamp(p.scale, 0.4, 3);
      ctx.fillStyle = '#e8e2d2';
      ctx.beginPath();
      ctx.arc(p.x, p.y - 8 * s, 8 * s, Math.PI, 0);
      ctx.fill();
      ctx.strokeStyle = 'rgba(40,40,40,0.6)';
      ctx.lineWidth = 1;
      ctx.beginPath();
      ctx.moveTo(p.x - 8 * s, p.y - 8 * s); ctx.lineTo(p.x, p.y);
      ctx.moveTo(p.x + 8 * s, p.y - 8 * s); ctx.lineTo(p.x, p.y);
      ctx.stroke();
      ctx.fillStyle = '#b07a3c';
      ctx.fillRect(p.x - 4 * s, p.y, 8 * s, 6 * s);
    }
    void sky;
  }

  drawParticles(state) {
    const { ctx } = this;
    for (const p of this.particles) {
      const pr = this.project(state, p.x, p.y, p.z);
      if (!pr) continue;
      const a = 1 - p.life / p.max;
      ctx.globalAlpha = a;
      ctx.fillStyle = p.color;
      ctx.beginPath();
      ctx.arc(pr.x, pr.y, Math.max(1, p.size * pr.scale * 0.6), 0, Math.PI * 2);
      ctx.fill();
    }
    ctx.globalAlpha = 1;
  }

  drawPlaneShadow(state) {
    const { ctx, W, H } = this;
    const ground = terrainHeight(state.world, state.x, state.z);
    const agl = Math.max(0, state.y - ground);
    const t = clamp(agl / 320, 0, 1);
    const y = lerp(H * 0.88, H * 0.62, t * 0.4) + agl * 0.02 * (H / 480);
    const w = lerp(120, 40, t) * (H / 480);
    ctx.fillStyle = `rgba(10,20,10,${0.34 - t * 0.2})`;
    ctx.beginPath();
    ctx.ellipse(W / 2 - state.roll * 46 * (H / 480), Math.min(y, H * 0.94), w, w * 0.16, 0, 0, Math.PI * 2);
    ctx.fill();
  }

  drawRain(u) {
    const { ctx, W, H } = this;
    ctx.strokeStyle = 'rgba(190,210,230,0.4)';
    ctx.lineWidth = 1.2 * u;
    ctx.beginPath();
    for (let i = 0; i < 90; i++) {
      const x = ((hash2(i, 31, 7) * W + this.time * 260) % (W + 60)) - 30;
      const y = ((hash2(i, 47, 7) * H + this.time * 620) % (H + 40)) - 20;
      ctx.moveTo(x, y);
      ctx.lineTo(x - 5 * u, y + 15 * u);
    }
    ctx.stroke();
  }

  // ---- the plane ------------------------------------------------------
  drawPlane(state, sky, u) {
    const { ctx, W, H } = this;
    const cx = W / 2;
    const cy = H * 0.615 - state.pitch * 26 * u + Math.sin(this.time * 2.1) * 1.6 * u;
    const P = u * 1.06;
    ctx.save();
    ctx.translate(cx, cy);
    ctx.rotate(state.roll * 0.88 + Math.sin(this.time * 37) * state.wobble * 0.05);
    ctx.scale(1, 1 - Math.abs(state.pitch) * 0.22);

    // Night headlamp cone reaching toward the ground ahead.
    if (sky.night > 0.3) {
      const grad = ctx.createLinearGradient(0, 0, 0, 210 * P);
      grad.addColorStop(0, 'rgba(255,244,190,0.30)');
      grad.addColorStop(1, 'rgba(255,244,190,0)');
      ctx.fillStyle = grad;
      ctx.beginPath();
      ctx.moveTo(-14 * P, 6 * P);
      ctx.lineTo(-120 * P, 210 * P);
      ctx.lineTo(120 * P, 210 * P);
      ctx.lineTo(14 * P, 6 * P);
      ctx.closePath(); ctx.fill();
    }

    // Propeller blur disc, peeking around the nose ahead of the canopy.
    ctx.save();
    ctx.translate(0, -26 * P);
    ctx.fillStyle = 'rgba(210,220,230,0.16)';
    ctx.beginPath(); ctx.ellipse(0, 0, 92 * P, 30 * P, 0, 0, Math.PI * 2); ctx.fill();
    ctx.strokeStyle = 'rgba(230,238,246,0.35)';
    ctx.lineWidth = 2 * P;
    ctx.beginPath(); ctx.ellipse(0, 0, 92 * P, 30 * P, 0, 0, Math.PI * 2); ctx.stroke();
    const pa = this.time * 34;
    ctx.strokeStyle = 'rgba(60,70,84,0.55)';
    ctx.lineWidth = 5 * P;
    ctx.beginPath();
    ctx.moveTo(Math.cos(pa) * 88 * P, Math.sin(pa) * 28 * P);
    ctx.lineTo(-Math.cos(pa) * 88 * P, -Math.sin(pa) * 28 * P);
    ctx.stroke();
    ctx.restore();

    // Tailplane.
    ctx.fillStyle = '#0f7d8c';
    ctx.beginPath();
    ctx.moveTo(-78 * P, 44 * P); ctx.lineTo(-16 * P, 34 * P); ctx.lineTo(16 * P, 34 * P); ctx.lineTo(78 * P, 44 * P);
    ctx.lineTo(70 * P, 56 * P); ctx.lineTo(-70 * P, 56 * P);
    ctx.closePath(); ctx.fill();
    ctx.fillStyle = '#e04b3a';
    ctx.fillRect(-78 * P, 44 * P, 12 * P, 10 * P);
    ctx.fillRect(66 * P, 44 * P, 12 * P, 10 * P);

    // Landing gear: struts and wheels below the wing line.
    ctx.strokeStyle = '#39424e';
    ctx.lineWidth = 5 * P;
    ctx.beginPath();
    ctx.moveTo(-34 * P, 26 * P); ctx.lineTo(-46 * P, 58 * P);
    ctx.moveTo(34 * P, 26 * P); ctx.lineTo(46 * P, 58 * P);
    ctx.stroke();
    ctx.fillStyle = '#20262e';
    ctx.beginPath(); ctx.ellipse(-48 * P, 63 * P, 9 * P, 11 * P, 0, 0, Math.PI * 2); ctx.fill();
    ctx.beginPath(); ctx.ellipse(48 * P, 63 * P, 9 * P, 11 * P, 0, 0, Math.PI * 2); ctx.fill();
    ctx.fillStyle = '#9fb2c4';
    ctx.beginPath(); ctx.arc(-48 * P, 63 * P, 3.4 * P, 0, Math.PI * 2); ctx.fill();
    ctx.beginPath(); ctx.arc(48 * P, 63 * P, 3.4 * P, 0, Math.PI * 2); ctx.fill();

    // High wing, drawn behind the fuselage so the body and canopy
    // overlap its centre from this rear chase view.
    const wingGrad = ctx.createLinearGradient(0, -44 * P, 0, -18 * P);
    wingGrad.addColorStop(0, '#fdf6e3');
    wingGrad.addColorStop(1, '#e8d9b0');
    ctx.fillStyle = wingGrad;
    ctx.beginPath();
    ctx.moveTo(-158 * P, -30 * P);
    ctx.lineTo(-30 * P, -38 * P);
    ctx.lineTo(30 * P, -38 * P);
    ctx.lineTo(158 * P, -30 * P);
    ctx.lineTo(158 * P, -18 * P);
    ctx.lineTo(-158 * P, -18 * P);
    ctx.closePath(); ctx.fill();
    ctx.strokeStyle = 'rgba(20,40,50,0.3)';
    ctx.lineWidth = 1.4 * P;
    ctx.stroke();
    ctx.fillStyle = '#e04b3a';
    ctx.fillRect(-158 * P, -30 * P, 20 * P, 12 * P);
    ctx.fillRect(138 * P, -30 * P, 20 * P, 12 * P);
    ctx.strokeStyle = 'rgba(20,40,50,0.28)';
    ctx.beginPath();
    ctx.moveTo(-110 * P, -33 * P); ctx.lineTo(-110 * P, -19 * P);
    ctx.moveTo(110 * P, -33 * P); ctx.lineTo(110 * P, -19 * P);
    ctx.moveTo(-58 * P, -36 * P); ctx.lineTo(-58 * P, -19 * P);
    ctx.moveTo(58 * P, -36 * P); ctx.lineTo(58 * P, -19 * P);
    ctx.stroke();

    // Fuselage: cream top, teal belly, red cheatline.
    const bodyGrad = ctx.createLinearGradient(0, -34 * P, 0, 52 * P);
    bodyGrad.addColorStop(0, '#fdf6e3');
    bodyGrad.addColorStop(0.55, '#f3e5c3');
    bodyGrad.addColorStop(0.78, '#17a2b8');
    bodyGrad.addColorStop(1, '#0f7d8c');
    ctx.fillStyle = bodyGrad;
    ctx.beginPath();
    ctx.moveTo(-30 * P, 30 * P);
    ctx.quadraticCurveTo(-38 * P, -6 * P, -24 * P, -28 * P);
    ctx.quadraticCurveTo(0, -40 * P, 24 * P, -28 * P);
    ctx.quadraticCurveTo(38 * P, -6 * P, 30 * P, 30 * P);
    ctx.quadraticCurveTo(16 * P, 50 * P, 0, 52 * P);
    ctx.quadraticCurveTo(-16 * P, 50 * P, -30 * P, 30 * P);
    ctx.closePath(); ctx.fill();
    ctx.strokeStyle = 'rgba(20,40,50,0.35)';
    ctx.lineWidth = 1.6 * P;
    ctx.stroke();
    ctx.fillStyle = '#e04b3a';
    ctx.fillRect(-31 * P, 8 * P, 62 * P, 6 * P);

    // Mail emblem on the rear fuselage.
    ctx.fillStyle = '#ffffff';
    ctx.fillRect(-13 * P, 20 * P, 26 * P, 17 * P);
    ctx.strokeStyle = '#0f7d8c';
    ctx.lineWidth = 1.6 * P;
    ctx.strokeRect(-13 * P, 20 * P, 26 * P, 17 * P);
    ctx.beginPath();
    ctx.moveTo(-13 * P, 20 * P); ctx.lineTo(0, 30 * P); ctx.lineTo(13 * P, 20 * P);
    ctx.stroke();

    // Vertical fin with registration.
    ctx.fillStyle = '#e04b3a';
    ctx.beginPath();
    ctx.moveTo(-7 * P, -30 * P);
    ctx.quadraticCurveTo(-4 * P, -74 * P, 6 * P, -78 * P);
    ctx.quadraticCurveTo(14 * P, -62 * P, 12 * P, -30 * P);
    ctx.closePath(); ctx.fill();
    ctx.fillStyle = '#fdf6e3';
    ctx.font = `800 ${Math.round(10 * P)}px system-ui, sans-serif`;
    ctx.textAlign = 'center';
    ctx.fillText('AP-20', 3 * P, -52 * P);

    // Canopy glass with the pilot's head inside.
    const glass = ctx.createLinearGradient(0, -58 * P, 0, -24 * P);
    glass.addColorStop(0, '#bfe6f7');
    glass.addColorStop(1, '#3d7ea6');
    ctx.fillStyle = glass;
    ctx.beginPath();
    ctx.moveTo(-22 * P, -26 * P);
    ctx.quadraticCurveTo(-18 * P, -56 * P, 0, -58 * P);
    ctx.quadraticCurveTo(18 * P, -56 * P, 22 * P, -26 * P);
    ctx.closePath(); ctx.fill();
    ctx.strokeStyle = 'rgba(15,45,60,0.55)';
    ctx.lineWidth = 2 * P;
    ctx.stroke();
    ctx.fillStyle = '#2c3e50';
    ctx.beginPath(); ctx.arc(0, -40 * P, 7 * P, 0, Math.PI * 2); ctx.fill();
    ctx.fillStyle = 'rgba(255,255,255,0.55)';
    ctx.beginPath();
    ctx.ellipse(-8 * P, -46 * P, 5 * P, 9 * P, 0.5, 0, Math.PI * 2);
    ctx.fill();

    // Wing struts over the fuselage sides.
    ctx.strokeStyle = '#39424e';
    ctx.lineWidth = 4 * P;
    ctx.beginPath();
    ctx.moveTo(-26 * P, 18 * P); ctx.lineTo(-96 * P, -22 * P);
    ctx.moveTo(26 * P, 18 * P); ctx.lineTo(96 * P, -22 * P);
    ctx.stroke();
    // Nav lights: red left, green right, white tail strobe.
    const blink = (this.time % 1.1) < 0.55;
    ctx.fillStyle = blink ? '#ff4040' : '#8c2a2a';
    ctx.beginPath(); ctx.arc(-160 * P, -24 * P, 3.6 * P, 0, Math.PI * 2); ctx.fill();
    ctx.fillStyle = blink ? '#38e06a' : '#1f7a3c';
    ctx.beginPath(); ctx.arc(160 * P, -24 * P, 3.6 * P, 0, Math.PI * 2); ctx.fill();
    if ((this.time % 1.1) < 0.08) {
      ctx.fillStyle = 'rgba(255,255,255,0.9)';
      ctx.beginPath(); ctx.arc(0, 54 * P, 4 * P, 0, Math.PI * 2); ctx.fill();
    }
    ctx.restore();
  }

  // ---- HUD -------------------------------------------------------------
  panel(x, y, w, h, u) {
    const { ctx } = this;
    ctx.fillStyle = 'rgba(8,16,28,0.72)';
    ctx.strokeStyle = 'rgba(150,200,235,0.55)';
    ctx.lineWidth = 1.6 * u;
    const r = 8 * u;
    ctx.beginPath();
    ctx.moveTo(x + r, y);
    ctx.lineTo(x + w - r, y); ctx.quadraticCurveTo(x + w, y, x + w, y + r);
    ctx.lineTo(x + w, y + h - r); ctx.quadraticCurveTo(x + w, y + h, x + w - r, y + h);
    ctx.lineTo(x + r, y + h); ctx.quadraticCurveTo(x, y + h, x, y + h - r);
    ctx.lineTo(x, y + r); ctx.quadraticCurveTo(x, y, x + r, y);
    ctx.closePath();
    ctx.fill(); ctx.stroke();
  }

  drawHud(state, sky, u) {
    const { ctx, W, H } = this;
    const world = state.world;
    const g = guidance(state);
    const ground = terrainHeight(world, state.x, state.z);
    const agl = Math.max(0, state.y - ground);
    const score = state.ringsHit * 1000 + state.dropPoints;

    // Mission + objective banner, top-left.
    this.panel(10 * u, 10 * u, 320 * u, 64 * u, u);
    ctx.textAlign = 'left';
    ctx.fillStyle = '#ffd23e';
    ctx.font = `800 ${Math.round(17 * u)}px system-ui, sans-serif`;
    ctx.fillText(world.def.name.toUpperCase(), 20 * u, 32 * u);
    ctx.fillStyle = '#eaf4ff';
    ctx.font = `700 ${Math.round(15.5 * u)}px system-ui, sans-serif`;
    let objText;
    if (g.kind === 'ring') {
      const ring = state.objectives[state.objIndex];
      objText = `RING ${ring.id + 1} OF ${world.def.rings} · ${fmt(g.dist)} m`;
    } else if (g.kind === 'drop') {
      objText = `MAIL DROP · ${fmt(g.dist)} m · SPACE to drop`;
    } else {
      objText = `RUNWAY OPEN · ${fmt(g.dist)} m`;
    }
    ctx.fillText(objText, 20 * u, 56 * u);

    // Score, top-right.
    this.panel(W - 196 * u, 10 * u, 186 * u, 64 * u, u);
    ctx.textAlign = 'right';
    ctx.fillStyle = '#9fc6e8';
    ctx.font = `700 ${Math.round(12 * u)}px system-ui, sans-serif`;
    ctx.fillText('SCORE', W - 20 * u, 30 * u);
    ctx.fillStyle = '#ffffff';
    ctx.font = `800 ${Math.round(27 * u)}px system-ui, sans-serif`;
    ctx.fillText(fmt(score), W - 20 * u, 60 * u);

    // Compass ribbon, top-centre.
    const cw = 300 * u;
    const cx0 = W / 2 - cw / 2;
    this.panel(cx0, 10 * u, cw, 40 * u, u);
    const hdg = headingDeg(state);
    ctx.save();
    ctx.beginPath(); ctx.rect(cx0 + 4 * u, 12 * u, cw - 8 * u, 36 * u); ctx.clip();
    ctx.textAlign = 'center';
    for (let d = -75; d <= 75; d += 15) {
      const deg = ((Math.round(hdg / 15) * 15 + d) % 360 + 360) % 360;
      const x = W / 2 + (wrapAngle(((deg - hdg) * Math.PI) / 180) * 180 / Math.PI) * 2.1 * u;
      const label = deg === 0 ? 'N' : deg === 90 ? 'E' : deg === 180 ? 'S' : deg === 270 ? 'W' : deg % 30 === 0 ? String(deg / 10) : '';
      ctx.fillStyle = deg % 90 === 0 ? '#ffd23e' : '#cfe4f7';
      ctx.font = `800 ${Math.round((deg % 90 === 0 ? 17 : 13) * u)}px system-ui, sans-serif`;
      if (label && x > cx0 + 14 * u && x < cx0 + cw - 14 * u) ctx.fillText(label, x, 34 * u);
      ctx.fillRect(x - 1 * u, 38 * u, 2 * u, 6 * u);
    }
    ctx.restore();
    ctx.fillStyle = '#ffd23e';
    ctx.beginPath();
    ctx.moveTo(W / 2 - 6 * u, 12 * u); ctx.lineTo(W / 2 + 6 * u, 12 * u); ctx.lineTo(W / 2, 20 * u);
    ctx.closePath(); ctx.fill();

    // Airspeed, left.
    this.panel(10 * u, H * 0.30, 118 * u, 118 * u, u);
    ctx.textAlign = 'left';
    ctx.fillStyle = '#9fc6e8';
    ctx.font = `700 ${Math.round(12 * u)}px system-ui, sans-serif`;
    ctx.fillText('AIRSPEED', 20 * u, H * 0.30 + 22 * u);
    ctx.fillStyle = state.stalled ? '#ff5c5c' : '#ffffff';
    ctx.font = `800 ${Math.round(36 * u)}px system-ui, sans-serif`;
    ctx.fillText(String(Math.round(state.speed)), 20 * u, H * 0.30 + 60 * u);
    ctx.font = `700 ${Math.round(13 * u)}px system-ui, sans-serif`;
    ctx.fillStyle = '#9fc6e8';
    ctx.fillText('KNOTS', 20 * u, H * 0.30 + 78 * u);
    // Speed bar with the stall band marked.
    const barX = 20 * u; const barY = H * 0.30 + 90 * u; const barW = 98 * u;
    ctx.fillStyle = 'rgba(255,92,92,0.5)';
    ctx.fillRect(barX, barY, barW * (STALL_SPEED / 220), 9 * u);
    ctx.fillStyle = '#38b6e0';
    ctx.fillRect(barX, barY, barW * clamp(state.speed / 220, 0, 1), 9 * u);
    ctx.strokeStyle = 'rgba(255,255,255,0.5)';
    ctx.strokeRect(barX, barY, barW, 9 * u);

    // Altimeter + vertical speed, right.
    this.panel(W - 150 * u, H * 0.30, 140 * u, 118 * u, u);
    ctx.textAlign = 'right';
    ctx.fillStyle = '#9fc6e8';
    ctx.font = `700 ${Math.round(12 * u)}px system-ui, sans-serif`;
    ctx.fillText('ALTITUDE', W - 20 * u, H * 0.30 + 22 * u);
    ctx.fillStyle = '#ffffff';
    ctx.font = `800 ${Math.round(30 * u)}px system-ui, sans-serif`;
    ctx.fillText(fmt(state.y * 3.28084), W - 20 * u, H * 0.30 + 56 * u);
    ctx.font = `700 ${Math.round(12.5 * u)}px system-ui, sans-serif`;
    ctx.fillStyle = '#9fc6e8';
    ctx.fillText(`FEET · AGL ${fmt(agl * 3.28084)}`, W - 20 * u, H * 0.30 + 74 * u);
    const fpm = Math.round(state.vy * 196.85);
    ctx.fillStyle = fpm >= 0 ? '#7dff8a' : '#ffb35c';
    ctx.font = `800 ${Math.round(16 * u)}px system-ui, sans-serif`;
    ctx.fillText(`${fpm >= 0 ? '▲' : '▼'} ${fmt(Math.abs(fpm))} fpm`, W - 20 * u, H * 0.30 + 98 * u);

    // Artificial horizon, bottom-left.
    const hx = 62 * u; const hy = H - 62 * u; const hr = 50 * u;
    this.panel(10 * u, H - 122 * u, 104 * u, 112 * u, u);
    ctx.save();
    ctx.beginPath(); ctx.arc(hx, hy - 6 * u, hr * 0.82, 0, Math.PI * 2); ctx.clip();
    ctx.translate(hx, hy - 6 * u);
    ctx.rotate(-state.roll);
    ctx.translate(0, state.pitch * hr * 1.5);
    ctx.fillStyle = '#2b7fc4';
    ctx.fillRect(-hr, -hr * 2, hr * 2, hr * 2);
    ctx.fillStyle = '#7a5a34';
    ctx.fillRect(-hr, 0, hr * 2, hr * 2);
    ctx.strokeStyle = 'rgba(255,255,255,0.8)';
    ctx.lineWidth = 1.6 * u;
    ctx.beginPath(); ctx.moveTo(-hr, 0); ctx.lineTo(hr, 0); ctx.stroke();
    ctx.beginPath();
    ctx.moveTo(-hr * 0.4, -hr * 0.34); ctx.lineTo(hr * 0.4, -hr * 0.34);
    ctx.moveTo(-hr * 0.4, hr * 0.34); ctx.lineTo(hr * 0.4, hr * 0.34);
    ctx.stroke();
    ctx.restore();
    ctx.strokeStyle = '#ffd23e';
    ctx.lineWidth = 2.6 * u;
    ctx.beginPath();
    ctx.moveTo(hx - 20 * u, hy - 6 * u); ctx.lineTo(hx - 6 * u, hy - 6 * u);
    ctx.moveTo(hx + 6 * u, hy - 6 * u); ctx.lineTo(hx + 20 * u, hy - 6 * u);
    ctx.stroke();
    ctx.fillStyle = '#ffd23e';
    ctx.beginPath(); ctx.arc(hx, hy - 6 * u, 2.4 * u, 0, Math.PI * 2); ctx.fill();
    ctx.fillStyle = '#9fc6e8';
    ctx.font = `700 ${Math.round(10.5 * u)}px system-ui, sans-serif`;
    ctx.textAlign = 'center';
    ctx.fillText('HORIZON', hx, H - 16 * u);

    // Fuel / hull / throttle, bottom-centre.
    const bw = 300 * u;
    const bx = W / 2 - bw / 2;
    const by = H - 86 * u;
    this.panel(bx, by, bw, 76 * u, u);
    const bars = [
      { label: 'FUEL', v: state.fuel / 100, col: state.fuel < 18 ? '#ff5c5c' : '#ffb35c', txt: `${Math.round(state.fuel)}%` },
      { label: 'HULL', v: 1 - state.damage / 100, col: state.damage > 55 ? '#ff5c5c' : '#7dff8a', txt: `${Math.round(100 - state.damage)}%` },
      { label: 'THROTTLE', v: state.throttle, col: '#38b6e0', txt: `${Math.round(state.throttle * 100)}%` },
    ];
    bars.forEach((b, i) => {
      const y = by + 12 * u + i * 21 * u;
      ctx.textAlign = 'left';
      ctx.fillStyle = '#9fc6e8';
      ctx.font = `700 ${Math.round(11 * u)}px system-ui, sans-serif`;
      ctx.fillText(b.label, bx + 12 * u, y + 10 * u);
      ctx.fillStyle = 'rgba(255,255,255,0.14)';
      ctx.fillRect(bx + 92 * u, y, 140 * u, 10 * u);
      ctx.fillStyle = b.col;
      ctx.fillRect(bx + 92 * u, y, 140 * u * clamp(b.v, 0, 1), 10 * u);
      ctx.fillStyle = '#ffffff';
      ctx.font = `800 ${Math.round(12 * u)}px system-ui, sans-serif`;
      ctx.fillText(b.txt, bx + 240 * u, y + 10 * u);
    });
    // Parcel pips.
    ctx.textAlign = 'left';
    ctx.fillStyle = '#9fc6e8';
    ctx.font = `700 ${Math.round(11 * u)}px system-ui, sans-serif`;
    ctx.fillText(`MAIL ${'▣'.repeat(state.parcelsLeft)}${'▢'.repeat(Math.max(0, world.def.drops + 1 - state.parcelsLeft))}`, bx + 12 * u, by - 8 * u);
    const wind = windAt(state);
    ctx.textAlign = 'right';
    ctx.fillText(`WIND ${wind.x >= 0 ? '→' : '←'} ${Math.abs(wind.x).toFixed(0)} m/s`, bx + bw - 12 * u, by - 8 * u);

    this.drawMinimap(state, u);

    // Guidance arrow toward the target when it is off-centre.
    const tp = this.project(state, g.tx, g.ty, g.tz);
    const offCentre = !tp || Math.abs(tp.x - W / 2) > W * 0.3 || Math.abs(tp.y - H * 0.45) > H * 0.3;
    if (offCentre && state.status === 'flying') {
      const ang = Math.atan2(g.altErr * 0.4, 1) * 0 + g.bearing;
      const ax = W / 2 + Math.sin(clamp(ang, -1.4, 1.4)) * W * 0.32;
      const ay = H * 0.42 - clamp(g.altErr / 220, -1, 1) * H * 0.16;
      ctx.save();
      ctx.translate(ax, ay);
      ctx.rotate(clamp(ang, -1.5, 1.5));
      ctx.fillStyle = g.kind === 'drop' ? '#7dff8a' : '#ffd23e';
      ctx.beginPath();
      ctx.moveTo(0, -16 * u); ctx.lineTo(11 * u, 10 * u); ctx.lineTo(0, 4 * u); ctx.lineTo(-11 * u, 10 * u);
      ctx.closePath(); ctx.fill();
      ctx.restore();
      ctx.fillStyle = '#ffffff';
      ctx.font = `800 ${Math.round(14 * u)}px system-ui, sans-serif`;
      ctx.textAlign = 'center';
      ctx.fillText(`${fmt(g.dist)} m`, ax, ay + 30 * u);
    }

    // Warnings.
    const warnings = [];
    if (state.stalled) warnings.push({ t: 'STALL — NOSE DOWN, ADD POWER', c: '#ff5c5c' });
    if (agl < 42 && state.vy < -1 && g.kind !== 'runway') warnings.push({ t: 'TERRAIN', c: '#ffb35c' });
    if (state.fuel < 18 && !state.engineOut) warnings.push({ t: 'LOW FUEL', c: '#ffb35c' });
    if (state.engineOut) warnings.push({ t: 'ENGINE OUT', c: '#ff5c5c' });
    if (state.damage > 60) warnings.push({ t: 'HULL CRITICAL', c: '#ff5c5c' });
    if (g.kind === 'drop') {
      const impact = predictDrop(state);
      if (Math.hypot(impact.x - g.tx, impact.z - g.tz) <= 40) warnings.push({ t: 'DROP NOW!', c: '#7dff8a' });
    }
    const flash = (this.time % 0.9) < 0.62;
    warnings.forEach((w, i) => {
      if (!flash && w.c === '#ff5c5c') return;
      const y = 64 * u + i * 30 * u;
      ctx.font = `800 ${Math.round(19 * u)}px system-ui, sans-serif`;
      const tw = ctx.measureText(w.t).width;
      ctx.fillStyle = 'rgba(10,10,14,0.62)';
      ctx.fillRect(W / 2 - tw / 2 - 12 * u, y - 20 * u, tw + 24 * u, 27 * u);
      ctx.fillStyle = w.c;
      ctx.textAlign = 'center';
      ctx.fillText(w.t, W / 2, y);
    });
    void sky;
  }

  drawMinimap(state, u) {
    const { ctx, W, H } = this;
    const world = state.world;
    const mw = 148 * u; const mh = 112 * u;
    const mx = W - mw - 10 * u; const my = H - mh - 10 * u;
    this.panel(mx, my, mw, mh, u);
    const xRange = 880;
    const mapX = (wx) => mx + ((wx - centreX(world, 0) + xRange) / (xRange * 2)) * mw;
    const mapZ = (wz) => my + mh - (wz / world.length) * mh;
    // Valley path.
    ctx.strokeStyle = 'rgba(120,180,230,0.5)';
    ctx.lineWidth = 1.4 * u;
    ctx.beginPath();
    for (let z = 0; z <= world.length; z += 260) {
      const x = mapX(centreX(world, z));
      const y = mapZ(z);
      if (z === 0) ctx.moveTo(x, y); else ctx.lineTo(x, y);
    }
    ctx.stroke();
    // Runway.
    ctx.fillStyle = '#eaf4ff';
    ctx.fillRect(mapX(world.runway.x) - 2 * u, mapZ(world.runway.z) - 7 * u, 4 * u, 14 * u);
    // Objectives.
    state.objectives.forEach((o, i) => {
      const x = mapX(o.x); const y = mapZ(o.z);
      if (o.kind === 'ring') {
        ctx.strokeStyle = o.done ? '#6ee68c' : i === state.objIndex ? '#ffd23e' : 'rgba(255,210,62,0.45)';
        ctx.lineWidth = i === state.objIndex ? 2.4 * u : 1.4 * u;
        ctx.beginPath(); ctx.arc(x, y, (i === state.objIndex ? 4.6 : 3.2) * u, 0, Math.PI * 2); ctx.stroke();
      } else {
        ctx.fillStyle = o.done ? '#8a97a3' : i === state.objIndex ? '#7dff8a' : 'rgba(125,255,138,0.5)';
        ctx.fillRect(x - 3 * u, y - 3 * u, 6 * u, 6 * u);
      }
    });
    // Plane.
    ctx.save();
    ctx.translate(mapX(state.x), mapZ(state.z));
    ctx.rotate(state.heading);
    ctx.fillStyle = '#ffffff';
    ctx.beginPath();
    ctx.moveTo(0, -6 * u); ctx.lineTo(4.4 * u, 5 * u); ctx.lineTo(0, 2.4 * u); ctx.lineTo(-4.4 * u, 5 * u);
    ctx.closePath(); ctx.fill();
    ctx.restore();
    ctx.fillStyle = '#9fc6e8';
    ctx.font = `700 ${Math.round(10 * u)}px system-ui, sans-serif`;
    ctx.textAlign = 'left';
    ctx.fillText('COURSE', mx + 8 * u, my + 14 * u);
  }

  drawFloaters(state, u) {
    const { ctx } = this;
    ctx.textAlign = 'center';
    for (const f of this.floaters) {
      const p = this.project(state, f.x, f.y + f.t * 9, f.z);
      if (!p) continue;
      const a = f.t < 0.15 ? f.t / 0.15 : 1 - Math.max(0, (f.t - 1.2) / 0.7);
      ctx.globalAlpha = clamp(a, 0, 1);
      ctx.font = `800 ${Math.round(21 * u)}px system-ui, sans-serif`;
      ctx.lineWidth = 4 * u;
      ctx.strokeStyle = 'rgba(8,14,22,0.85)';
      ctx.strokeText(f.text, p.x, p.y);
      ctx.fillStyle = f.color;
      ctx.fillText(f.text, p.x, p.y);
    }
    ctx.globalAlpha = 1;
  }

  // ---- screens ---------------------------------------------------------
  drawTitle(state, ui) {
    const { ctx, W, H } = this;
    const u = H / 480;
    this.drawScene(state, { hud: false });
    const grad = ctx.createLinearGradient(0, 0, 0, H * 0.42);
    grad.addColorStop(0, 'rgba(6,12,24,0.55)');
    grad.addColorStop(1, 'rgba(6,12,24,0)');
    ctx.fillStyle = grad;
    ctx.fillRect(0, 0, W, H * 0.42);
    ctx.textAlign = 'left';
    ctx.fillStyle = '#ffd23e';
    ctx.font = `900 ${Math.round(54 * u)}px system-ui, sans-serif`;
    ctx.lineWidth = 6 * u;
    ctx.strokeStyle = 'rgba(8,16,28,0.75)';
    ctx.strokeText('AURORA POST', 26 * u, 64 * u);
    ctx.fillText('AURORA POST', 26 * u, 64 * u);
    ctx.fillStyle = '#ffffff';
    ctx.font = `800 ${Math.round(21 * u)}px system-ui, sans-serif`;
    ctx.fillText('SKY COURIER', 28 * u, 92 * u);
    ctx.font = `600 ${Math.round(14.5 * u)}px system-ui, sans-serif`;
    ctx.fillStyle = '#d7e9fa';
    ctx.fillText('5 contracts · 53 gold rings · 12 mail drops · storm, night & island legs', 28 * u, 114 * u);
    ctx.fillText('Thread the rings, drop the mail, grease the landing.', 28 * u, 134 * u);

    // Mission cards.
    const cards = ui.missions;
    const gap = 8 * u;
    const cw = (W - 32 * u - gap * (cards.length - 1)) / cards.length;
    const ch = 128 * u;
    const cy = H - ch - 44 * u;
    cards.forEach((m, i) => {
      const x = 16 * u + i * (cw + gap);
      const selected = i === ui.selected;
      ctx.fillStyle = selected ? 'rgba(20,34,52,0.92)' : 'rgba(8,16,28,0.78)';
      ctx.strokeStyle = selected ? '#ffd23e' : 'rgba(150,200,235,0.45)';
      ctx.lineWidth = (selected ? 3 : 1.6) * u;
      ctx.beginPath();
      ctx.rect(x, cy, cw, ch);
      ctx.fill(); ctx.stroke();
      ctx.textAlign = 'left';
      ctx.fillStyle = '#ffd23e';
      ctx.font = `900 ${Math.round(20 * u)}px system-ui, sans-serif`;
      ctx.fillText(String(i + 1), x + 9 * u, cy + 25 * u);
      ctx.fillStyle = '#ffffff';
      ctx.font = `800 ${Math.round(13.5 * u)}px system-ui, sans-serif`;
      wrapText(ctx, m.name, x + 9 * u, cy + 44 * u, cw - 16 * u, 16 * u, 2);
      ctx.fillStyle = '#bcd8f2';
      ctx.font = `600 ${Math.round(11.5 * u)}px system-ui, sans-serif`;
      ctx.fillText(`${m.rings} rings · ${m.drops} drops`, x + 9 * u, cy + 80 * u);
      ctx.fillText(`${skyLabel(m.sky)} · par ${fmtTime(m.par)}`, x + 9 * u, cy + 96 * u);
      const best = ui.best[i];
      ctx.fillStyle = best ? '#ffd23e' : '#7d93ab';
      ctx.font = `800 ${Math.round(12 * u)}px system-ui, sans-serif`;
      ctx.fillText(best ? `MEDAL ${best}` : 'NOT FLOWN', x + 9 * u, cy + 114 * u);
    });
    ctx.textAlign = 'center';
    ctx.fillStyle = '#eaf4ff';
    ctx.font = `700 ${Math.round(13.5 * u)}px system-ui, sans-serif`;
    ctx.fillText('1–5 / ←→ choose contract · ENTER fly · WASD + arrows fly · SPACE drop mail · drag mouse to steer', W / 2, H - 16 * u);
  }

  drawBrief(state, u) {
    const { ctx, W, H } = this;
    const def = state.world.def;
    ctx.fillStyle = 'rgba(6,12,22,0.45)';
    ctx.fillRect(0, 0, W, H);
    const pw = 460 * u; const ph = 236 * u;
    const px = W / 2 - pw / 2; const py = H / 2 - ph / 2;
    this.panel(px, py, pw, ph, u);
    ctx.textAlign = 'center';
    ctx.fillStyle = '#ffd23e';
    ctx.font = `900 ${Math.round(26 * u)}px system-ui, sans-serif`;
    ctx.fillText(def.name.toUpperCase(), W / 2, py + 40 * u);
    ctx.fillStyle = '#d7e9fa';
    ctx.font = `600 ${Math.round(15 * u)}px system-ui, sans-serif`;
    ctx.fillText(def.sub, W / 2, py + 64 * u);
    ctx.textAlign = 'left';
    const lines = [
      `Thread ${def.rings} gold rings in order — clip one and the hull suffers.`,
      `Drop ${def.drops} mail parcels on the green targets (SPACE). The X marker`,
      'shows where the parcel will land; wind pushes it sideways.',
      'Then land northbound on the lit runway: slow, aligned, gentle.',
      `Fuel ${def.fuel}% · wind ${def.wind} m/s · par ${fmtTime(def.par)} · S medal ${fmt(def.medal.S)} pts`,
    ];
    ctx.font = `600 ${Math.round(13.5 * u)}px system-ui, sans-serif`;
    ctx.fillStyle = '#eaf4ff';
    lines.forEach((line, i) => ctx.fillText(line, px + 26 * u, py + 94 * u + i * 20 * u));
    ctx.textAlign = 'center';
    ctx.fillStyle = '#7dff8a';
    ctx.font = `800 ${Math.round(16 * u)}px system-ui, sans-serif`;
    ctx.fillText('ENTER — TAKE OFF', W / 2, py + ph - 18 * u);
  }

  drawDebrief(state, score, u) {
    const { ctx, W, H } = this;
    this.drawScene(state, { hud: false });
    ctx.fillStyle = 'rgba(6,12,22,0.42)';
    ctx.fillRect(0, 0, W, H);
    const pw = 480 * u; const ph = 330 * u;
    const px = W / 2 - pw / 2; const py = H / 2 - ph / 2;
    this.panel(px, py, pw, ph, u);
    // Medal disc.
    const mx = px + 74 * u; const my = py + 76 * u;
    const medalCol = score.medal === 'S' ? '#ffd23e' : score.medal === 'A' ? '#cfd8e3' : score.medal === 'B' ? '#e0a35c' : '#9fb2c4';
    const grad = ctx.createRadialGradient(mx - 10 * u, my - 12 * u, 6, mx, my, 46 * u);
    grad.addColorStop(0, '#ffffff');
    grad.addColorStop(0.35, medalCol);
    grad.addColorStop(1, shadeHex(medalCol, 0.62));
    ctx.fillStyle = grad;
    ctx.beginPath(); ctx.arc(mx, my, 44 * u, 0, Math.PI * 2); ctx.fill();
    ctx.strokeStyle = 'rgba(60,45,10,0.6)';
    ctx.lineWidth = 2.4 * u;
    ctx.stroke();
    ctx.fillStyle = '#3a2c08';
    ctx.font = `900 ${Math.round(52 * u)}px system-ui, sans-serif`;
    ctx.textAlign = 'center';
    ctx.fillText(score.medal, mx, my + 19 * u);
    ctx.fillStyle = '#ffd23e';
    ctx.font = `800 ${Math.round(13 * u)}px system-ui, sans-serif`;
    ctx.fillText('MEDAL', mx, my + 66 * u);
    const stars = score.medal === 'S' ? 3 : score.medal === 'A' ? 2 : 1;
    ctx.font = `${Math.round(20 * u)}px system-ui, sans-serif`;
    ctx.fillText('★'.repeat(stars) + '☆'.repeat(3 - stars), mx, my + 92 * u);

    ctx.textAlign = 'left';
    ctx.fillStyle = '#ffffff';
    ctx.font = `900 ${Math.round(24 * u)}px system-ui, sans-serif`;
    ctx.fillText('CONTRACT COMPLETE', px + 140 * u, py + 52 * u);
    ctx.fillStyle = '#bcd8f2';
    ctx.font = `600 ${Math.round(14 * u)}px system-ui, sans-serif`;
    ctx.fillText(`${state.world.def.name} · ${fmtTime(state.time)} · landing ${state.landing ? state.landing.grade : '—'}`, px + 140 * u, py + 74 * u);

    const rows = [
      [`Gold rings  ${state.ringsHit}/${state.world.def.rings}`, score.ringPts],
      [`Mail drops  ${state.dropsScored}/${state.world.def.drops}`, score.dropPts],
      ['Time bonus', score.timeBonus],
      [`Landing — ${state.landing ? state.landing.grade : ''}`, score.landingPts],
      [`Fuel remaining  ${Math.round(state.fuel)}%`, score.fuelPts],
      [`Hull damage  ${Math.round(state.damage)}%`, -score.damagePenalty],
    ];
    ctx.font = `600 ${Math.round(15 * u)}px system-ui, sans-serif`;
    rows.forEach(([label, pts], i) => {
      const y = py + 118 * u + i * 26 * u;
      ctx.textAlign = 'left';
      ctx.fillStyle = '#d7e9fa';
      ctx.fillText(label, px + 140 * u, y);
      ctx.textAlign = 'right';
      ctx.fillStyle = pts < 0 ? '#ff8a7a' : '#ffffff';
      ctx.font = `800 ${Math.round(15 * u)}px system-ui, sans-serif`;
      ctx.fillText(`${pts < 0 ? '−' : ''}${fmt(Math.abs(pts))}`, px + pw - 24 * u, y);
      ctx.font = `600 ${Math.round(15 * u)}px system-ui, sans-serif`;
    });
    ctx.strokeStyle = 'rgba(150,200,235,0.5)';
    ctx.beginPath();
    ctx.moveTo(px + 140 * u, py + 282 * u); ctx.lineTo(px + pw - 24 * u, py + 282 * u);
    ctx.stroke();
    ctx.textAlign = 'left';
    ctx.fillStyle = '#ffd23e';
    ctx.font = `900 ${Math.round(21 * u)}px system-ui, sans-serif`;
    ctx.fillText('TOTAL', px + 140 * u, py + 308 * u);
    ctx.textAlign = 'right';
    ctx.fillText(fmt(score.total), px + pw - 24 * u, py + 308 * u);
    ctx.textAlign = 'center';
    ctx.fillStyle = '#7dff8a';
    ctx.font = `800 ${Math.round(13.5 * u)}px system-ui, sans-serif`;
    ctx.fillText('ENTER next contract · R refly · ESC title', W / 2, py + ph + 24 * u);
  }

  drawCrash(state, u) {
    const { ctx, W, H } = this;
    this.drawScene(state, { hud: false });
    ctx.fillStyle = 'rgba(20,6,6,0.45)';
    ctx.fillRect(0, 0, W, H);
    const pw = 440 * u; const ph = 210 * u;
    const px = W / 2 - pw / 2; const py = H / 2 - ph / 2;
    this.panel(px, py, pw, ph, u);
    ctx.textAlign = 'center';
    ctx.fillStyle = '#ff5c5c';
    ctx.font = `900 ${Math.round(30 * u)}px system-ui, sans-serif`;
    ctx.fillText('FLIGHT ENDED', W / 2, py + 48 * u);
    ctx.fillStyle = '#ffffff';
    ctx.font = `700 ${Math.round(16 * u)}px system-ui, sans-serif`;
    ctx.fillText(state.crashReason, W / 2, py + 80 * u);
    ctx.fillStyle = '#bcd8f2';
    ctx.font = `600 ${Math.round(14 * u)}px system-ui, sans-serif`;
    ctx.fillText(`Rings ${state.ringsHit}/${state.world.def.rings} · mail ${state.dropsScored}/${state.world.def.drops} · ${fmtTime(state.time)}`, W / 2, py + 112 * u);
    ctx.fillText(`Hull ${Math.round(100 - state.damage)}% · fuel ${Math.round(state.fuel)}%`, W / 2, py + 134 * u);
    ctx.fillStyle = '#7dff8a';
    ctx.font = `800 ${Math.round(15 * u)}px system-ui, sans-serif`;
    ctx.fillText('R — refly this contract · ESC — title', W / 2, py + ph - 22 * u);
  }

  drawPause(u) {
    const { ctx, W, H } = this;
    ctx.fillStyle = 'rgba(6,12,22,0.62)';
    ctx.fillRect(0, 0, W, H);
    const pw = 430 * u; const ph = 270 * u;
    const px = W / 2 - pw / 2; const py = H / 2 - ph / 2;
    this.panel(px, py, pw, ph, u);
    ctx.textAlign = 'center';
    ctx.fillStyle = '#ffd23e';
    ctx.font = `900 ${Math.round(26 * u)}px system-ui, sans-serif`;
    ctx.fillText('PAUSED', W / 2, py + 42 * u);
    ctx.textAlign = 'left';
    ctx.fillStyle = '#eaf4ff';
    ctx.font = `600 ${Math.round(14 * u)}px system-ui, sans-serif`;
    const lines = [
      'W / S or Shift / Ctrl — throttle',
      'A D or ← → — bank & turn · ↑ ↓ — climb / dive',
      'SPACE — drop mail parcel',
      'Mouse drag — steer · wheel — throttle',
      'Watch the stall: below 54 kt the wing quits.',
      'Land northbound, under 98 kt, sink under 3 m/s.',
    ];
    lines.forEach((line, i) => ctx.fillText(line, px + 30 * u, py + 82 * u + i * 24 * u));
    ctx.textAlign = 'center';
    ctx.fillStyle = '#7dff8a';
    ctx.font = `800 ${Math.round(14 * u)}px system-ui, sans-serif`;
    ctx.fillText('P / ESC — resume · R — restart · M — mute', W / 2, py + ph - 20 * u);
  }
}

function wrapText(ctx, text, x, y, maxW, lineH, maxLines) {
  const words = text.split(' ');
  let line = '';
  let lines = 0;
  for (const word of words) {
    const test = line ? `${line} ${word}` : word;
    if (ctx.measureText(test).width > maxW && line) {
      ctx.fillText(line, x, y + lines * lineH);
      lines += 1;
      if (lines >= maxLines) return;
      line = word;
    } else line = test;
  }
  if (line && lines < maxLines) ctx.fillText(line, x, y + lines * lineH);
}

function skyLabel(sky) {
  return { dawn: 'Dawn', storm: 'Storm', night: 'Night', sunset: 'Sunset', dusk: 'Dusk' }[sky] || sky;
}

export function fmtTime(sec) {
  const m = Math.floor(sec / 60);
  const s = Math.floor(sec % 60);
  return `${m}:${String(s).padStart(2, '0')}`;
}

function shadeHex(hex, k) {
  const [r, g, b] = hexRgb(hex);
  return css([r * k, g * k, b * k]);
}
