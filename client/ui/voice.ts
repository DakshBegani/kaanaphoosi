// Spatial NPC voice engine. The server streams raw 16-bit PCM from Gemini TTS (prewarmed the moment a
// line is written), and this player schedules chunks into Web Audio as they arrive, so speech starts
// within about a second. Lines are queued so everybody gets heard, and each line's `onStart` fires when
// its audio actually begins, so bubbles and voices stay in sync. Web Speech is the fallback.

export interface SpeakOptions {
  speakerId: string;
  speakerName?: string;
  era?: '1899' | '1986' | '1992';
  /** Distance from player in 3D units (0 = cutscene / full volume) */
  distance?: number;
  /** cutscene > urgent > ambient. Higher priority interrupts lower. */
  priority?: 'cutscene' | 'urgent' | 'ambient';
}

interface QueueItem { text: string; opts: SpeakOptions; onStart?: () => void; queuedAt: number }
interface Pcm { rate: number; data: Float32Array }

const FEMALE_NAMES = new Set(['valeria', 'gina', 'elena', 'roxie', 'denise', 'keisha', 'rochelle', 'clara', 'abigail', 'maeve']);

export function isFemaleSpeaker(speakerId: string, speakerName = ''): boolean {
  const n = speakerName.toLowerCase().split(' ')[0];
  return FEMALE_NAMES.has(n) || FEMALE_NAMES.has(speakerId.toLowerCase());
}

const PRIO = { ambient: 0, urgent: 1, cutscene: 2 };
/** Longest we wait for the first audio chunk before showing the text and falling back (ms). */
const MAX_FIRST_CHUNK_WAIT = 4000;
/** Ambient lines older than this are shown without audio so bubbles never lag far behind the world. */
const MAX_QUEUE_AGE = 14000;
/** Samples buffered before the first chunk is scheduled (0.15 s at 24 kHz keeps playback gapless). */
const MIN_FIRST_SAMPLES = 3600;

export class VoiceEngine {
  enabled = true;
  private ctx: AudioContext | null = null;
  private current: QueueItem | null = null;
  private queue: QueueItem[] = [];
  private pcmCache = new Map<string, Pcm>();
  private inflight = new Map<string, Promise<Pcm | null>>();
  private sources: AudioBufferSourceNode[] = [];
  private abort: AbortController | null = null;
  private serverTtsAvailable = true;
  private generation = 0;

  stop() {
    this.generation += 1;
    this.queue = [];
    for (const s of this.sources) { try { s.stop(); } catch { /* already stopped */ } }
    this.sources = [];
    this.abort?.abort();
    this.abort = null;
    if ('speechSynthesis' in window) window.speechSynthesis.cancel();
    this.current = null;
  }

  get busy(): boolean { return !!this.current; }

  private audio(): AudioContext | null {
    if (!this.ctx) {
      try { this.ctx = new (window.AudioContext || (window as unknown as { webkitAudioContext: typeof AudioContext }).webkitAudioContext)(); } catch { return null; }
    }
    if (this.ctx.state === 'suspended') this.ctx.resume().catch(() => undefined);
    return this.ctx;
  }

  private cleanText(raw: string): string {
    return raw.replace(/[🚨💀🔫💵🏃💬🔍⚡•“”"*_]/g, '').replace(/\(.*?\)/g, '').replace(/\s+/g, ' ').trim();
  }

  private key(text: string, opts: SpeakOptions): string {
    return `${opts.speakerId}|${isFemaleSpeaker(opts.speakerId, opts.speakerName) ? 'f' : 'm'}|${text}`;
  }

  /** Pull the whole line into memory now so it plays instantly when its turn comes. */
  async prefetch(text: string, opts: SpeakOptions): Promise<boolean> {
    if (!this.enabled || !this.serverTtsAvailable) return false;
    const clean = this.cleanText(text);
    if (!clean) return false;
    const key = this.key(clean, opts);
    if (this.pcmCache.has(key)) return true;
    let p = this.inflight.get(key);
    if (!p) {
      p = this.fetchAll(clean, opts).finally(() => this.inflight.delete(key));
      this.inflight.set(key, p);
    }
    return !!(await p);
  }

  /**
   * Queue a line. `onStart` runs when the audio actually starts (or immediately if the line will not be
   * voiced), so callers show the speech bubble from inside it and text and voice line up.
   */
  speak(rawText: string, opts: SpeakOptions, onStart?: () => void): void {
    const text = this.cleanText(rawText);
    const prio = opts.priority ?? 'ambient';
    const dist = opts.distance ?? 0;
    const maxDist = prio === 'cutscene' ? 999 : 34;
    if (!this.enabled || !text || text.length < 2 || dist > maxDist) { onStart?.(); return; }

    const item: QueueItem = { text, opts, onStart, queuedAt: performance.now() };
    const curPrio = this.current ? PRIO[this.current.opts.priority ?? 'ambient'] : -1;
    if (this.current && PRIO[prio] > curPrio) {
      this.stop();                       // interrupt lower-priority speech
      this.queue.unshift(item);
    } else if (prio !== 'ambient') {
      this.queue = this.queue.filter((q) => (q.opts.priority ?? 'ambient') !== 'ambient');
      this.queue.push(item);
    } else {
      this.queue.push(item);
    }
    void this.playNext();
  }

  private async playNext(): Promise<void> {
    if (this.current || !this.queue.length) return;
    const item = this.queue.shift()!;
    const prio = item.opts.priority ?? 'ambient';
    if (prio === 'ambient' && performance.now() - item.queuedAt > MAX_QUEUE_AGE) { item.onStart?.(); return this.playNext(); }
    this.current = item;
    const gen = this.generation;
    const dist = item.opts.distance ?? 0;
    const volume = prio === 'cutscene' ? 1.0 : Math.max(0.2, Math.min(0.95, 1 - dist / 34));
    const finish = () => { if (this.current === item) { this.current = null; this.sources = []; void this.playNext(); } };

    let started = false;
    const start = () => { if (!started) { started = true; item.onStart?.(); } };
    const ok = this.serverTtsAvailable ? await this.playStream(item, volume, gen, start) : false;
    if (gen !== this.generation) { start(); return; }
    if (ok) { finish(); return; }
    start();
    const female = isFemaleSpeaker(item.opts.speakerId, item.opts.speakerName);
    if (!this.speakWebSpeech(item.text, item.opts.speakerId, female, volume, finish)) finish();
  }

  /** Play from the in-memory cache, or stream chunk by chunk from /api/tts. Resolves when playback ends. */
  private async playStream(item: QueueItem, volume: number, gen: number, onFirst: () => void): Promise<boolean> {
    const ctx = this.audio();
    if (!ctx) return false;
    const key = this.key(item.text, item.opts);
    const gain = ctx.createGain();
    gain.gain.value = volume;
    gain.connect(ctx.destination);
    let nextTime = 0;
    const schedule = (pcm: Pcm) => {
      if (!pcm.data.length) return;
      const buf = ctx.createBuffer(1, pcm.data.length, pcm.rate);
      buf.getChannelData(0).set(pcm.data);
      const src = ctx.createBufferSource();
      src.buffer = buf;
      src.connect(gain);
      const at = Math.max(ctx.currentTime + 0.03, nextTime);
      src.start(at);
      nextTime = at + buf.duration;
      this.sources.push(src);
    };
    const waitEnd = () => new Promise<void>((res) => {
      const tick = () => { if (gen !== this.generation || ctx.currentTime >= nextTime) res(); else window.setTimeout(tick, 60); };
      tick();
    });

    const cached = this.pcmCache.get(key) ?? (this.inflight.has(key) ? await this.inflight.get(key)! : null);
    if (gen !== this.generation) return true;
    if (cached) { schedule(cached); onFirst(); await waitEnd(); return true; }

    // Stream it.
    const ctrl = new AbortController();
    this.abort = ctrl;
    const firstTimer = window.setTimeout(() => { if (!gotFirst) ctrl.abort(); }, MAX_FIRST_CHUNK_WAIT);
    let gotFirst = false;
    const all: Float32Array[] = [];
    let rate = 24000;
    try {
      const r = await fetch('/api/tts', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ text: item.text, speaker_id: item.opts.speakerId, female: isFemaleSpeaker(item.opts.speakerId, item.opts.speakerName) }), signal: ctrl.signal });
      if (r.status === 404) this.serverTtsAvailable = false;
      if (!r.ok || !r.body) return false;
      rate = Number(r.headers.get('x-sample-rate')) || 24000;
      const reader = r.body.getReader();
      let carry = new Uint8Array(0);
      let pending: Float32Array[] = [];
      let pendingLen = 0;
      const flush = () => {
        if (!pendingLen) return;
        const data = concat(pending, pendingLen);
        pending = []; pendingLen = 0;
        schedule({ rate, data });
        all.push(data);
        if (!gotFirst) { gotFirst = true; window.clearTimeout(firstTimer); onFirst(); }
      };
      for (;;) {
        const { value, done } = await reader.read();
        if (gen !== this.generation) { ctrl.abort(); return true; }
        if (value && value.length) {
          const merged = new Uint8Array(carry.length + value.length);
          merged.set(carry); merged.set(value, carry.length);
          const even = merged.length - (merged.length % 2);
          const f = toFloat(merged.subarray(0, even));
          carry = merged.subarray(even);
          pending.push(f); pendingLen += f.length;
          if (pendingLen >= (gotFirst ? 2400 : MIN_FIRST_SAMPLES)) flush();
        }
        if (done) { flush(); break; }
      }
      if (!gotFirst) return false;
      this.pcmCache.set(key, { rate, data: concat(all, all.reduce((n, a) => n + a.length, 0)) });
      await waitEnd();
      return true;
    } catch {
      return gotFirst;
    } finally {
      window.clearTimeout(firstTimer);
      if (this.abort === ctrl) this.abort = null;
    }
  }

  private async fetchAll(text: string, opts: SpeakOptions): Promise<Pcm | null> {
    try {
      const r = await fetch('/api/tts', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ text, speaker_id: opts.speakerId, female: isFemaleSpeaker(opts.speakerId, opts.speakerName) }) });
      if (r.status === 404) { this.serverTtsAvailable = false; return null; }
      if (!r.ok) return null;
      const rate = Number(r.headers.get('x-sample-rate')) || 24000;
      const bytes = new Uint8Array(await r.arrayBuffer());
      if (bytes.length < 2) return null;
      const pcm = { rate, data: toFloat(bytes.subarray(0, bytes.length - (bytes.length % 2))) };
      this.pcmCache.set(this.key(text, opts), pcm);
      return pcm;
    } catch {
      return null;
    }
  }

  private speakWebSpeech(text: string, speakerId: string, female: boolean, volume: number, onEnd: () => void): boolean {
    if (!('speechSynthesis' in window)) return false;
    const synth = window.speechSynthesis;
    const u = new SpeechSynthesisUtterance(text);
    u.volume = volume;
    const profile = webVoiceProfile(speakerId, female);
    u.pitch = profile.pitch;
    u.rate = profile.rate;
    const voices = synth.getVoices();
    if (voices.length) {
      const enVoices = voices.filter((v) => v.lang.startsWith('en'));
      const pool = enVoices.length ? enVoices : voices;
      const preferred = female
        ? pool.find((v) => /samantha|victoria|karen|moira|tessa|fiona|zira|female/i.test(v.name))
        : pool.find((v) => /daniel|alex|fred|aaron|rishi|oliver|thomas|david|male/i.test(v.name));
      u.voice = preferred ?? pool[hashStr(speakerId) % pool.length];
    }
    u.onend = onEnd;
    u.onerror = onEnd;
    synth.speak(u);
    return true;
  }
}

function toFloat(bytes: Uint8Array): Float32Array {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const out = new Float32Array(bytes.byteLength / 2);
  for (let i = 0; i < out.length; i++) out[i] = view.getInt16(i * 2, true) / 32768;
  return out;
}

function concat(parts: Float32Array[], total: number): Float32Array {
  const out = new Float32Array(total);
  let o = 0;
  for (const p of parts) { out.set(p, o); o += p.length; }
  return out;
}

function webVoiceProfile(id: string, female: boolean): { pitch: number; rate: number } {
  switch (id) {
    case 'ken': return { pitch: 1.22, rate: 1.22 };
    case 'lance': return { pitch: 1.08, rate: 1.12 };
    case 'tommy': return { pitch: 0.84, rate: 1.02 };
    case 'ruiz': return { pitch: 0.92, rate: 1.08 };
    case 'cj': return { pitch: 0.98, rate: 1.06 };
    case 'sweet': return { pitch: 0.82, rate: 0.98 };
    case 'big_smoke': return { pitch: 0.76, rate: 0.92 };
    case 'tenpenny': return { pitch: 0.85, rate: 1.05 };
    case 'arthur': return { pitch: 0.78, rate: 0.9 };
    case 'dutch': return { pitch: 0.75, rate: 0.92 };
    case 'micah': return { pitch: 1.06, rate: 1.06 };
    case 'malloy': return { pitch: 0.82, rate: 0.96 };
    default: {
      const h = hashStr(id);
      return female ? { pitch: 1.12 + (h % 5) * 0.05, rate: 1.02 + (h % 4) * 0.04 } : { pitch: 0.82 + (h % 6) * 0.05, rate: 0.96 + (h % 5) * 0.04 };
    }
  }
}

function hashStr(s: string): number {
  let h = 0;
  for (let i = 0; i < s.length; i++) h = (h * 31 + s.charCodeAt(i)) >>> 0;
  return h;
}
