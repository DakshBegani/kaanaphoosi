// Synthesised sounds (no asset files): crowd murmur bed, bubble pop, siren blip, cash.
export class Sound {
  ctx: AudioContext | null = null;
  murmur: GainNode | null = null;
  enabled = true;

  private ensure(): AudioContext | null {
    if (!this.enabled) return null;
    if (!this.ctx) {
      try { this.ctx = new (window.AudioContext || (window as unknown as { webkitAudioContext: typeof AudioContext }).webkitAudioContext)(); } catch { return null; }
    }
    if (this.ctx.state === 'suspended') this.ctx.resume().catch(() => undefined);
    return this.ctx;
  }

  /** Low filtered noise that swells with how many NPCs are nearby. */
  startMurmur() {
    const c = this.ensure(); if (!c || this.murmur) return;
    const len = c.sampleRate * 2;
    const buf = c.createBuffer(1, len, c.sampleRate);
    const d = buf.getChannelData(0);
    let last = 0;
    for (let i = 0; i < len; i++) { const w = Math.random() * 2 - 1; last = (last + 0.02 * w) / 1.02; d[i] = last * 3.5; }
    const src = c.createBufferSource(); src.buffer = buf; src.loop = true;
    const lp = c.createBiquadFilter(); lp.type = 'bandpass'; lp.frequency.value = 420; lp.Q.value = 0.7;
    const lfo = c.createOscillator(); lfo.frequency.value = 0.13; const lfoG = c.createGain(); lfoG.gain.value = 120; lfo.connect(lfoG).connect(lp.frequency); lfo.start();
    this.murmur = c.createGain(); this.murmur.gain.value = 0;
    src.connect(lp).connect(this.murmur).connect(c.destination);
    src.start();
  }

  setMurmur(level: number) { if (this.murmur && this.ctx) this.murmur.gain.setTargetAtTime(Math.min(0.25, level), this.ctx.currentTime, 0.5); }

  pop() { this.blip(880, 0.08, 'sine', 0.12, 1320); }
  thought() { this.blip(520, 0.12, 'triangle', 0.06, 400); }
  alert() { this.blip(660, 0.25, 'square', 0.08, 880); setTimeout(() => this.blip(880, 0.25, 'square', 0.08, 660), 260); }
  cash() { this.blip(1200, 0.06, 'sine', 0.1, 1800); setTimeout(() => this.blip(1600, 0.08, 'sine', 0.1, 2400), 70); }
  bad() { this.blip(220, 0.3, 'sawtooth', 0.08, 110); }

  private blip(f0: number, dur: number, type: OscillatorType, vol: number, f1: number) {
    const c = this.ensure(); if (!c) return;
    const o = c.createOscillator(); o.type = type; o.frequency.setValueAtTime(f0, c.currentTime); o.frequency.exponentialRampToValueAtTime(f1, c.currentTime + dur);
    const g = c.createGain(); g.gain.setValueAtTime(vol, c.currentTime); g.gain.exponentialRampToValueAtTime(0.0001, c.currentTime + dur);
    o.connect(g).connect(c.destination); o.start(); o.stop(c.currentTime + dur + 0.02);
  }
}
