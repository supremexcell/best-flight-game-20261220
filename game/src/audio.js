// AURORA POST: Sky Courier — synthesized sound, no audio files.
//
// A small WebAudio rig: a sawtooth engine through a lowpass, a
// filtered noise loop for wind, and short composed cues for rings,
// mail drops, warnings and the medal fanfare. Everything is
// created lazily on the first user gesture so headless renders and
// autoplay policies stay silent and happy.

export class CourierAudio {
  constructor() {
    this.ctx = null;
    this.muted = false;
    this.engineOsc = null;
    this.engineGain = null;
    this.windGain = null;
    this.warnAt = 0;
  }

  ensure() {
    if (this.ctx || typeof window === 'undefined') return;
    const AC = window.AudioContext || window.webkitAudioContext;
    if (!AC) return;
    const ctx = new AC();
    this.ctx = ctx;

    const master = ctx.createGain();
    master.gain.value = 0.5;
    master.connect(ctx.destination);
    this.master = master;

    // Engine: sawtooth + sub sine through one lowpass.
    const lp = ctx.createBiquadFilter();
    lp.type = 'lowpass';
    lp.frequency.value = 420;
    lp.connect(master);
    const osc = ctx.createOscillator();
    osc.type = 'sawtooth';
    osc.frequency.value = 82;
    const sub = ctx.createOscillator();
    sub.type = 'sine';
    sub.frequency.value = 41;
    const eg = ctx.createGain();
    eg.gain.value = 0;
    osc.connect(lp); sub.connect(lp); lp.connect(eg); eg.connect(master);
    osc.start(); sub.start();
    this.engineOsc = osc; this.engineSub = sub; this.engineGain = eg; this.engineFilter = lp;

    // Wind: looping white noise through a bandpass.
    const len = ctx.sampleRate * 2;
    const buf = ctx.createBuffer(1, len, ctx.sampleRate);
    const data = buf.getChannelData(0);
    let last = 0;
    for (let i = 0; i < len; i++) {
      const white = Math.random() * 2 - 1;
      last = last * 0.82 + white * 0.18;
      data[i] = last * 2.4;
    }
    const src = ctx.createBufferSource();
    src.buffer = buf;
    src.loop = true;
    const bp = ctx.createBiquadFilter();
    bp.type = 'bandpass';
    bp.frequency.value = 640;
    bp.Q.value = 0.6;
    const wg = ctx.createGain();
    wg.gain.value = 0;
    src.connect(bp); bp.connect(wg); wg.connect(master);
    src.start();
    this.windGain = wg;
  }

  setMuted(m) {
    this.muted = m;
    if (this.master) this.master.gain.value = m ? 0 : 0.5;
  }

  // Called every frame while flying.
  update(state) {
    if (!this.ctx || this.muted) return;
    const t = this.ctx.currentTime;
    const rpm = state.engineOut ? 0.12 : 0.35 + state.throttle * 0.85;
    this.engineOsc.frequency.setTargetAtTime(58 + rpm * 96, t, 0.08);
    this.engineSub.frequency.setTargetAtTime(29 + rpm * 48, t, 0.08);
    this.engineFilter.frequency.setTargetAtTime(300 + rpm * 700, t, 0.1);
    this.engineGain.gain.setTargetAtTime(state.status === 'flying' ? 0.16 : 0.04, t, 0.12);
    this.windGain.gain.setTargetAtTime(Math.min(0.2, state.speed / 900), t, 0.15);
  }

  tone(freq, dur, type = 'sine', gain = 0.2, when = 0, slideTo = null) {
    if (!this.ctx || this.muted) return;
    const ctx = this.ctx;
    const t0 = ctx.currentTime + when;
    const osc = ctx.createOscillator();
    osc.type = type;
    osc.frequency.setValueAtTime(freq, t0);
    if (slideTo) osc.frequency.exponentialRampToValueAtTime(slideTo, t0 + dur);
    const g = ctx.createGain();
    g.gain.setValueAtTime(0, t0);
    g.gain.linearRampToValueAtTime(gain, t0 + 0.015);
    g.gain.exponentialRampToValueAtTime(0.001, t0 + dur);
    osc.connect(g); g.connect(this.master);
    osc.start(t0); osc.stop(t0 + dur + 0.05);
  }

  ring() { this.tone(880, 0.16, 'sine', 0.22); this.tone(1318, 0.24, 'sine', 0.18, 0.07); }
  clip() { this.tone(160, 0.2, 'square', 0.16, 0, 90); }
  release() { this.tone(520, 0.28, 'sine', 0.14, 0, 210); }
  scored(perfect) {
    this.tone(perfect ? 1046 : 784, 0.18, 'triangle', 0.2);
    if (perfect) this.tone(1568, 0.3, 'triangle', 0.16, 0.09);
  }
  thud(hard) { this.tone(hard ? 70 : 95, 0.3, 'sine', 0.3, 0, 45); }
  crash() { this.tone(220, 0.7, 'sawtooth', 0.25, 0, 38); this.thud(true); }
  warn() {
    if (!this.ctx) return;
    const now = this.ctx.currentTime;
    if (now - this.warnAt < 0.9) return;
    this.warnAt = now;
    this.tone(1180, 0.09, 'square', 0.07);
    this.tone(1180, 0.09, 'square', 0.07, 0.14);
  }
  fanfare(medal) {
    const base = medal === 'S' ? 659 : 523;
    const notes = [base, base * 1.25, base * 1.5, base * 2];
    notes.forEach((f, i) => this.tone(f, 0.34, 'triangle', 0.2, i * 0.13));
    if (medal === 'S') this.tone(base * 2.5, 0.6, 'triangle', 0.16, 0.55);
  }
  click() { this.tone(660, 0.06, 'triangle', 0.12); }
}
