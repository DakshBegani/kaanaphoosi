// NPC voices. Default engine is Gemini TTS, streamed as raw 16-bit PCM so the first syllable reaches the
// client in under a second; every line is synthesised the moment it is written (prewarm) and cached on
// disk. Kokoro-82M (local neural) and macOS `say` remain available via TTS_ENGINE=kokoro|macos.
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, unlinkSync, writeFileSync } from 'node:fs';
import { execFile } from 'node:child_process';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { GoogleGenAI } from '@google/genai';

const TTS_CACHE_DIR = join(process.cwd(), 'cache', 'tts');
export const MODEL_TTS = process.env.MODEL_TTS || 'gemini-3.8-flash-tts';
export type Engine = 'gemini' | 'kokoro' | 'macos';

export function engine(): Engine {
  const e = (process.env.TTS_ENGINE || 'auto').toLowerCase();
  if (e === 'kokoro' || e === 'macos' || e === 'gemini') return e;
  if (process.env.GEMINI_API_KEY && process.env.MOCK_GEMINI !== '1') return 'gemini';
  return process.platform === 'darwin' ? 'macos' : 'kokoro';
}

interface VoiceSpec {
  geminiVoice: string;
  /** natural-language delivery instruction for Gemini TTS */
  style: string;
  kokoroVoice: string;
  speed: number;
  macVoice: string;
  macRate: number;
}

/** Distinct voices per cast member. Gemini prebuilt voices are all different so nobody sounds alike. */
const CAST_VOICES: Record<string, VoiceSpec> = {
  // Grove Street (1992)
  cj:        { geminiVoice: 'Orus',        style: 'a young, grounded early-90s Los Santos street voice, calm but ready', kokoroVoice: 'am_adam',    speed: 1.06, macVoice: 'Daniel',   macRate: 190 },
  sweet:     { geminiVoice: 'Charon',      style: 'a deep, commanding gang leader, slow and heavy with authority', kokoroVoice: 'am_onyx',    speed: 0.98, macVoice: 'Aaron',    macRate: 175 },
  big_smoke: { geminiVoice: 'Algenib',     style: 'a big, theatrical, chuckling man who savours every word', kokoroVoice: 'am_michael', speed: 0.93, macVoice: 'Fred',     macRate: 165 },
  tenpenny:  { geminiVoice: 'Alnilam',     style: 'a corrupt, sneering cop, mocking and dangerous, unhurried', kokoroVoice: 'am_fenrir',  speed: 1.04, macVoice: 'Daniel',   macRate: 185 },
  // Ocean Beach (1986)
  tommy:     { geminiVoice: 'Fenrir',      style: 'a gravelly, short-fused 1980s crime boss, loud and impatient', kokoroVoice: 'am_fenrir',  speed: 1.03, macVoice: 'Alex',     macRate: 185 },
  lance:     { geminiVoice: 'Puck',        style: 'a smooth, flashy, fast-talking 80s hustler, always selling', kokoroVoice: 'am_puck',    speed: 1.10, macVoice: 'Oliver',   macRate: 195 },
  ken:       { geminiVoice: 'Sadachbia',   style: 'a jittery, high-strung lawyer talking too fast, on the edge of panic', kokoroVoice: 'am_puck',    speed: 1.22, macVoice: 'Albert',   macRate: 220 },
  ruiz:      { geminiVoice: 'Iapetus',     style: 'a sharp, by-the-book beach city police officer, clipped and firm', kokoroVoice: 'am_adam',    speed: 1.08, macVoice: 'Carlos',   macRate: 192 },
  // Valentine (1899)
  arthur:    { geminiVoice: 'Gacrux',      style: 'a low, weathered 1899 outlaw drawl, dry and unhurried', kokoroVoice: 'am_michael', speed: 0.91, macVoice: 'Aaron',    macRate: 162 },
  dutch:     { geminiVoice: 'Sadaltager',  style: 'a booming, charismatic frontier gang leader giving a speech, warm then sharp', kokoroVoice: 'bm_george',  speed: 0.94, macVoice: 'Daniel',   macRate: 168 },
  micah:     { geminiVoice: 'Umbriel',     style: 'a raspy, sneering gunslinger, oily and amused, with a mean edge', kokoroVoice: 'am_echo',    speed: 1.08, macVoice: 'Fred',     macRate: 192 },
  malloy:    { geminiVoice: 'Rasalgethi',  style: 'a stern, tired frontier sheriff, slow and deliberate', kokoroVoice: 'bm_lewis',   speed: 0.97, macVoice: 'Arthur',   macRate: 175 },
};

const MALE_CROWD_VOICES: VoiceSpec[] = [
  { geminiVoice: 'Puck', style: 'an ordinary man in the street, casual', kokoroVoice: 'am_adam', speed: 1.08, macVoice: 'Daniel', macRate: 190 },
  { geminiVoice: 'Charon', style: 'an ordinary man in the street, gruff', kokoroVoice: 'am_michael', speed: 1.02, macVoice: 'Alex', macRate: 182 },
  { geminiVoice: 'Orus', style: 'an ordinary man in the street, wary', kokoroVoice: 'am_puck', speed: 1.12, macVoice: 'Oliver', macRate: 198 },
  { geminiVoice: 'Iapetus', style: 'an ordinary man in the street, chatty', kokoroVoice: 'bm_george', speed: 1.0, macVoice: 'Arthur', macRate: 178 },
];
const FEMALE_CROWD_VOICES: VoiceSpec[] = [
  { geminiVoice: 'Kore', style: 'an ordinary woman in the street, casual', kokoroVoice: 'af_bella', speed: 1.06, macVoice: 'Samantha', macRate: 190 },
  { geminiVoice: 'Aoede', style: 'an ordinary woman in the street, bright', kokoroVoice: 'af_nicole', speed: 1.04, macVoice: 'Victoria', macRate: 186 },
  { geminiVoice: 'Leda', style: 'an ordinary woman in the street, wary', kokoroVoice: 'af_sarah', speed: 1.08, macVoice: 'Karen', macRate: 194 },
];

function pickVoice(speakerId: string, female: boolean): VoiceSpec {
  if (CAST_VOICES[speakerId]) return CAST_VOICES[speakerId];
  let h = 0;
  for (let i = 0; i < speakerId.length; i++) h = (h * 31 + speakerId.charCodeAt(i)) >>> 0;
  const pool = female ? FEMALE_CROWD_VOICES : MALE_CROWD_VOICES;
  return pool[h % pool.length];
}

const clean = (t: string) => t.replace(/[🚨💀🔫💵🏃💬🔍⚡•“”"*_]/g, '').replace(/\s+/g, ' ').trim().slice(0, 300);

function cacheKey(spec: VoiceSpec, text: string, eng: Engine): string {
  const id = eng === 'gemini' ? `g|${spec.geminiVoice}|${spec.style}` : eng === 'kokoro' ? `k|${spec.kokoroVoice}|${spec.speed}` : `m|${spec.macVoice}|${spec.macRate}`;
  return createHash('sha1').update(`v2|${id}|${text}`).digest('hex');
}

// ---- streaming synthesis with an in-memory "in progress" table ----------------------------------
// A line requested by the client while its prewarm is still running simply tails the same stream.
interface Job { rate: number; chunks: Buffer[]; done: boolean; error: string | null; listeners: ((chunk: Buffer | null) => void)[] }
const jobs = new Map<string, Job>();

export interface PcmSink { start(rate: number): void; write(chunk: Buffer): void; end(): void }

/**
 * Stream raw 16-bit mono PCM for a line into `sink`. Returns the engine used, or null if nothing could be
 * produced (the client then falls back to the browser's own speech synthesis).
 */
export async function streamSpeech(opts: { text: string; speakerId: string; female?: boolean }, sink: PcmSink): Promise<'gemini' | 'kokoro' | 'macos' | 'cache' | null> {
  const text = clean(opts.text);
  if (!text) return null;
  const eng = engine();
  const spec = pickVoice(opts.speakerId || 'drifter', !!opts.female);
  mkdirSync(TTS_CACHE_DIR, { recursive: true });
  const key = cacheKey(spec, text, eng);
  const cacheFile = join(TTS_CACHE_DIR, `${key}.pcm`);
  const rateFile = join(TTS_CACHE_DIR, `${key}.rate`);
  if (existsSync(cacheFile)) {
    const rate = existsSync(rateFile) ? Number(readFileSync(rateFile, 'utf8')) || 24000 : 24000;
    sink.start(rate);
    sink.write(readFileSync(cacheFile));
    sink.end();
    return 'cache';
  }
  const job = startJob(key, text, spec, eng);
  await new Promise<void>((resolve) => {
    let started = false;
    const onChunk = (c: Buffer | null) => {
      if (!started) { sink.start(job.rate); started = true; }
      if (c) sink.write(c);
      else { sink.end(); resolve(); }
    };
    // replay what already exists, then follow
    if (job.chunks.length || job.done) { onChunk(Buffer.concat(job.chunks)); if (job.done) { if (!job.error) { sink.end(); } resolve(); return; } }
    job.listeners.push(onChunk);
  });
  if (job.error) return null;
  return eng;
}

/** Fire-and-forget synthesis so the audio is on disk (or in flight) before the client asks for it. */
export function prewarmSpeech(items: { text: string; speakerId: string; female?: boolean }[]): void {
  if (process.env.MOCK_GEMINI === '1') return;
  const eng = engine();
  for (const it of items) {
    const text = clean(it.text);
    if (!text) continue;
    const spec = pickVoice(it.speakerId || 'drifter', !!it.female);
    const key = cacheKey(spec, text, eng);
    if (existsSync(join(TTS_CACHE_DIR, `${key}.pcm`))) continue;
    mkdirSync(TTS_CACHE_DIR, { recursive: true });
    startJob(key, text, spec, eng);
  }
}

// At most a few synthesis streams run at once so prewarming never crowds out the text calls.
const MAX_CONCURRENT = Number(process.env.TTS_CONCURRENCY || 3);
let running = 0;
const waiting: (() => void)[] = [];
function acquire(): Promise<void> {
  if (running < MAX_CONCURRENT) { running += 1; return Promise.resolve(); }
  return new Promise((res) => waiting.push(() => { running += 1; res(); }));
}
function release() { running -= 1; const next = waiting.shift(); if (next) next(); }

function startJob(key: string, text: string, spec: VoiceSpec, eng: Engine): Job {
  const existing = jobs.get(key);
  if (existing) return existing;
  const job: Job = { rate: 24000, chunks: [], done: false, error: null, listeners: [] };
  jobs.set(key, job);
  const push = (c: Buffer) => { job.chunks.push(c); for (const l of job.listeners) l(c); };
  const finish = (err: string | null) => {
    job.done = true; job.error = err;
    if (!err && job.chunks.length) {
      try {
        writeFileSync(join(TTS_CACHE_DIR, `${key}.pcm`), Buffer.concat(job.chunks));
        writeFileSync(join(TTS_CACHE_DIR, `${key}.rate`), String(job.rate));
      } catch { /* ignore */ }
    }
    for (const l of job.listeners) l(null);
    job.listeners = [];
    setTimeout(() => jobs.delete(key), 60_000);
  };
  (async () => {
    await acquire();
    try {
      if (eng === 'gemini') await geminiStream(text, spec, push);
      else {
        const wav = eng === 'kokoro' ? await kokoroWav(text, spec) : await macSayWav(text, spec);
        if (!wav) throw new Error('no audio');
        const { rate, pcm } = parseWav(wav);
        job.rate = rate;
        push(pcm);
      }
      finish(null);
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      console.warn(`[tts] ${eng} failed: ${msg.slice(0, 160)}`);
      finish(msg);
    } finally {
      release();
    }
  })();
  return job;
}

// ---- Gemini TTS (streamed) -----------------------------------------------------------------------
let client: GoogleGenAI | null = null;
async function geminiStream(text: string, spec: VoiceSpec, push: (c: Buffer) => void): Promise<void> {
  if (!client) client = new GoogleGenAI({ apiKey: process.env.GEMINI_API_KEY });
  const stream = await client.models.generateContentStream({
    model: MODEL_TTS,
    contents: `Say this in ${spec.style}. Only speak the line itself, nothing else: ${text}`,
    config: { responseModalities: ['AUDIO'] as never, speechConfig: { voiceConfig: { prebuiltVoiceConfig: { voiceName: spec.geminiVoice } } } },
  });
  let got = false;
  for await (const chunk of stream) {
    const part = chunk.candidates?.[0]?.content?.parts?.find((p) => p.inlineData?.data);
    if (!part?.inlineData?.data) continue;
    got = true;
    push(Buffer.from(part.inlineData.data, 'base64'));
  }
  if (!got) throw new Error('no audio in response');
}

// ---- Kokoro-82M (local, slow on CPU) -----------------------------------------------------------------
type KokoroInstance = { generate: (text: string, opts: { voice: string; speed?: number }) => Promise<{ audio: Float32Array; sampling_rate: number; toWav?: () => ArrayBuffer }> };
let kokoroPromise: Promise<KokoroInstance | null> | null = null;
let genQueue: Promise<unknown> = Promise.resolve();

export function warmUpTts(): void {
  if (engine() === 'kokoro') getKokoro().catch(() => null);
  else console.log(`[tts] engine: ${engine()}${engine() === 'gemini' ? ` (${MODEL_TTS}, streamed)` : ''}`);
}

function getKokoro(): Promise<KokoroInstance | null> {
  if (kokoroPromise) return kokoroPromise;
  kokoroPromise = (async () => {
    try {
      const mod = await import('kokoro-js');
      const instance = (await mod.KokoroTTS.from_pretrained('onnx-community/Kokoro-82M-v1.0-ONNX', { dtype: 'q8', device: 'cpu' })) as unknown as KokoroInstance;
      console.log('[tts] Kokoro-82M ready');
      return instance;
    } catch (err) {
      console.warn('[tts] Kokoro-82M unavailable:', (err as Error).message);
      return null;
    }
  })();
  return kokoroPromise;
}

async function kokoroWav(text: string, spec: VoiceSpec): Promise<Buffer | null> {
  const k = await getKokoro();
  if (!k) return macSayWav(text, spec);
  return new Promise<Buffer>((resolve, reject) => {
    genQueue = genQueue.then(async () => {
      try {
        const out = await k.generate(text, { voice: spec.kokoroVoice, speed: spec.speed });
        resolve(typeof out.toWav === 'function' ? Buffer.from(out.toWav()) : encodeWav(out.audio, out.sampling_rate || 24000));
      } catch (e) { reject(e); }
    });
  });
}

/** Encode mono Float32 PCM [-1, 1] into a standard 16-bit RIFF WAV Buffer. */
function encodeWav(samples: Float32Array, sampleRate: number): Buffer {
  const numBytes = samples.length * 2;
  const buf = Buffer.alloc(44 + numBytes);
  buf.write('RIFF', 0); buf.writeUInt32LE(36 + numBytes, 4); buf.write('WAVE', 8); buf.write('fmt ', 12);
  buf.writeUInt32LE(16, 16); buf.writeUInt16LE(1, 20); buf.writeUInt16LE(1, 22); buf.writeUInt32LE(sampleRate, 24);
  buf.writeUInt32LE(sampleRate * 2, 28); buf.writeUInt16LE(2, 32); buf.writeUInt16LE(16, 34); buf.write('data', 36); buf.writeUInt32LE(numBytes, 40);
  for (let i = 0; i < samples.length; i++) { const s = Math.max(-1, Math.min(1, samples[i])); buf.writeInt16LE(s < 0 ? s * 0x8000 : s * 0x7fff, 44 + i * 2); }
  return buf;
}

/** Pull sample rate and the 16-bit mono data chunk out of a WAV file. */
function parseWav(wav: Buffer): { rate: number; pcm: Buffer } {
  let rate = 24000;
  let off = 12;
  while (off + 8 <= wav.length) {
    const id = wav.toString('ascii', off, off + 4);
    const size = wav.readUInt32LE(off + 4);
    if (id === 'fmt ') rate = wav.readUInt32LE(off + 12);
    if (id === 'data') return { rate, pcm: wav.subarray(off + 8, off + 8 + size) };
    off += 8 + size + (size % 2);
  }
  return { rate, pcm: wav.subarray(44) };
}

// ---- macOS `say` (instant, local only) ---------------------------------------------------------------
function macSayWav(text: string, spec: VoiceSpec): Promise<Buffer | null> {
  if (process.platform !== 'darwin' || !existsSync('/usr/bin/say')) return Promise.resolve(null);
  return new Promise((resolve) => {
    const tmp = join(tmpdir(), `kp_tts_${Date.now()}_${Math.random().toString(36).slice(2)}.wav`);
    const trySay = (voiceName: string | null) => {
      const args = [...(voiceName ? ['-v', voiceName] : []), '-r', String(spec.macRate), '-o', tmp, '--data-format=LEI16@22050', text];
      execFile('/usr/bin/say', args, { timeout: 4500 }, (err) => {
        if (err && voiceName) { trySay(null); return; }
        if (err || !existsSync(tmp)) { resolve(null); return; }
        try { const data = readFileSync(tmp); unlinkSync(tmp); resolve(data); } catch { resolve(null); }
      });
    };
    trySay(spec.macVoice);
  });
}
