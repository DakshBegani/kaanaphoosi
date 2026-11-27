// All Gemini calls live here: schemas, JSON mode, timeout, usage counter, cache and model routing.
// Agent decisions are one isolated call per agent (no cross-agent leakage), run in parallel.
import { GoogleGenAI, type Schema } from '@google/genai';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { AgentPayload, DecideResult, TickPayload } from './engine/tick';
import type { Decision, RevealLevel } from './engine/types';
import type { EventFacts } from './engine/witness';

export const MODEL_SMART = process.env.MODEL_SMART || 'gemini-4-carbon';
export const MODEL_FAST = process.env.MODEL_FAST || 'gemini-3.8-flash';
/** The smart model is opt-in (SMART_ENABLED=1) so demos and tests never burn Carbon tokens by accident. */
export const SMART_ENABLED = process.env.SMART_ENABLED === '1';
export const TIMEOUT_MS = Number(process.env.GEMINI_TIMEOUT_MS || 8000);
/** Conversation calls may take longer than an agent tick: the player is watching a 'thinking' indicator, not a frozen world. */
export const TALK_TIMEOUT_MS = Number(process.env.GEMINI_TALK_TIMEOUT_MS || 14000);
const CACHE_DIR = process.env.GEMINI_CACHE_DIR || join(process.cwd(), 'cache');

export function isMock(): boolean {
  return process.env.MOCK_GEMINI === '1' || !process.env.GEMINI_API_KEY;
}

// ---- usage / cost counter -------------------------------------------------------------------
// Prices are USD per 1M tokens; estimates, override with env if needed.
const PRICE: Record<string, { in: number; out: number }> = {
  smart: { in: Number(process.env.PRICE_SMART_IN ?? 2.0), out: Number(process.env.PRICE_SMART_OUT ?? 12.0) },
  fast: { in: Number(process.env.PRICE_FAST_IN ?? 0.3), out: Number(process.env.PRICE_FAST_OUT ?? 2.5) },
};

export interface Usage {
  calls: number; cache_hits: number; errors: number; timeouts: number; fallbacks: number;
  prompt_tokens: number; output_tokens: number; thought_tokens: number; total_tokens: number; cost_usd: number;
  by_call: Record<string, { calls: number; prompt_tokens: number; output_tokens: number; avg_ms: number; cost_usd: number }>;
  by_model: Record<string, number>;
  mock: boolean; model_smart: string; model_fast: string; smart_enabled: boolean;
}
export const usage: Usage = {
  calls: 0, cache_hits: 0, errors: 0, timeouts: 0, fallbacks: 0,
  prompt_tokens: 0, output_tokens: 0, thought_tokens: 0, total_tokens: 0, cost_usd: 0, by_call: {}, by_model: {},
  mock: isMock(), model_smart: MODEL_SMART, model_fast: MODEL_FAST, smart_enabled: SMART_ENABLED,
};

interface UsageMeta { promptTokenCount?: number; candidatesTokenCount?: number; totalTokenCount?: number; thoughtsTokenCount?: number }

function record(call: string, tier: 'smart' | 'fast', model: string, meta: UsageMeta | undefined, ms: number) {
  const pin = meta?.promptTokenCount ?? 0;
  const pout = (meta?.candidatesTokenCount ?? 0) + (meta?.thoughtsTokenCount ?? 0);
  const cost = (pin * PRICE[tier].in + pout * PRICE[tier].out) / 1e6;
  usage.calls += 1;
  usage.prompt_tokens += pin;
  usage.output_tokens += meta?.candidatesTokenCount ?? 0;
  usage.thought_tokens += meta?.thoughtsTokenCount ?? 0;
  usage.total_tokens += meta?.totalTokenCount ?? pin + pout;
  usage.cost_usd += cost;
  usage.by_model[model] = (usage.by_model[model] ?? 0) + 1;
  const b = (usage.by_call[call] ??= { calls: 0, prompt_tokens: 0, output_tokens: 0, avg_ms: 0, cost_usd: 0 });
  b.avg_ms = Math.round((b.avg_ms * b.calls + ms) / (b.calls + 1));
  b.calls += 1; b.prompt_tokens += pin; b.output_tokens += pout; b.cost_usd += cost;
}

// ---- cache -----------------------------------------------------------------------------------
const memCache = new Map<string, unknown>();
function cacheKey(parts: unknown[]): string {
  return createHash('sha1').update(JSON.stringify(parts)).digest('hex');
}
function cacheGet<T>(key: string): T | undefined {
  if (memCache.has(key)) return memCache.get(key) as T;
  try {
    const f = join(CACHE_DIR, `${key}.json`);
    if (existsSync(f)) { const v = JSON.parse(readFileSync(f, 'utf8')); memCache.set(key, v); return v; }
  } catch { /* ignore */ }
  return undefined;
}
function cacheSet(key: string, value: unknown) {
  memCache.set(key, value);
  try { mkdirSync(CACHE_DIR, { recursive: true }); writeFileSync(join(CACHE_DIR, `${key}.json`), JSON.stringify(value)); } catch { /* ignore */ }
}
export function clearMemCache() { memCache.clear(); }

// ---- core call -------------------------------------------------------------------------------
let client: GoogleGenAI | null = null;
function ai(): GoogleGenAI {
  if (!client) client = new GoogleGenAI({ apiKey: process.env.GEMINI_API_KEY });
  return client;
}

export interface CallLog { call: string; model: string; ms: number; cached: boolean; ok: boolean; error?: string; at: number }
export const callLog: CallLog[] = [];
export let lastRaw: { call: string; model: string; request: unknown; response: unknown }[] = [];
export function resetLastRaw() { lastRaw = []; }

async function callJson<T>(opts: {
  call: string; tier: 'smart' | 'fast'; system: string; user: string; schema: Schema; temperature: number; cacheParts: unknown[]; timeoutMs?: number;
}): Promise<{ data: T; model: string } | null> {
  if (isMock()) return null;
  const tier = opts.tier === 'smart' && !SMART_ENABLED ? 'fast' : opts.tier;
  const model = tier === 'smart' ? MODEL_SMART : MODEL_FAST;
  const key = cacheKey([opts.call, model, opts.cacheParts]);
  const cached = cacheGet<T>(key);
  if (cached !== undefined) {
    usage.cache_hits += 1;
    callLog.push({ call: opts.call, model, ms: 0, cached: true, ok: true, at: Date.now() });
    lastRaw.push({ call: opts.call, model: `${model} (cached)`, request: { system: opts.system, user: opts.user }, response: cached });
    return { data: cached, model: `${model} (cached)` };
  }
  const t0 = Date.now();
  let timer: NodeJS.Timeout | undefined;
  try {
    const p = ai().models.generateContent({
      model,
      contents: opts.user,
      config: {
        systemInstruction: opts.system,
        temperature: opts.temperature,
        responseMimeType: 'application/json',
        responseSchema: opts.schema,
        thinkingConfig: tier === 'fast' ? { thinkingBudget: 0 } : undefined,
      },
    });
    const timeout = new Promise<never>((_, rej) => { timer = setTimeout(() => rej(new Error('timeout')), opts.timeoutMs ?? TIMEOUT_MS); });
    const res = await Promise.race([p, timeout]);
    const ms = Date.now() - t0;
    record(opts.call, tier, model, res.usageMetadata as UsageMeta | undefined, ms);
    const parsed = JSON.parse(res.text ?? '') as T;
    cacheSet(key, parsed);
    callLog.push({ call: opts.call, model, ms, cached: false, ok: true, at: Date.now() });
    lastRaw.push({ call: opts.call, model, request: { system: opts.system, user: opts.user }, response: parsed });
    return { data: parsed, model };
  } catch (err) {
    const ms = Date.now() - t0;
    const msg = err instanceof Error ? err.message : String(err);
    if (msg === 'timeout') usage.timeouts += 1; else usage.errors += 1;
    usage.fallbacks += 1;
    callLog.push({ call: opts.call, model, ms, cached: false, ok: false, error: msg.slice(0, 200), at: Date.now() });
    lastRaw.push({ call: opts.call, model, request: { system: opts.system, user: opts.user }, response: { error: msg.slice(0, 500) } });
    console.error(`[gemini] ${opts.call} (${model}) failed after ${ms}ms: ${msg.slice(0, 200)}`);
    return null;
  } finally {
    if (timer) clearTimeout(timer);
  }
}

const S = (type: string, extra: Record<string, unknown> = {}): Schema => ({ type: type as never, ...extra }) as Schema;

// ---- CALL 1: read event ----------------------------------------------------------------------
const EVENT_SCHEMA: Schema = S('OBJECT', {
  properties: {
    action: S('STRING'),
    victim_id: S('STRING', { nullable: true }),
    severity: S('INTEGER'),
    facts: S('ARRAY', { items: S('STRING') }),
  },
  required: ['action', 'severity', 'facts'],
});
const EVENT_SYSTEM = `You convert a player's action in a game into structured facts for an NPC simulation.
Return only facts a bystander could see or hear: people, clothing, vehicles, objects, direction of escape.
Never invent facts that the action does not state or clearly imply.
severity: 1 = rude, 2 = petty theft, 3 = robbery, 4 = violent assault, 5 = murder.`;

export async function readEvent(ctx: { seed: number; tick: number; district: string; people: { id: string; name: string; role: string }[]; text: string }): Promise<EventFacts | null> {
  const user = `Cluster: ${ctx.district}. People present: ${ctx.people.map((p) => `${p.name} (${p.role}, id ${p.id})`).join(', ')}. Player action: "${ctx.text}"\nvictim_id must be one of the ids above or null. action: a short past-tense phrase like "robbed Ken Rosenberg's law office".`;
  const r = await callJson<EventFacts>({ call: 'read_event', tier: 'fast', system: EVENT_SYSTEM, user, schema: EVENT_SCHEMA, temperature: 0.2, cacheParts: [ctx.seed, ctx.tick, user] });
  if (!r || typeof r.data.action !== 'string' || !Array.isArray(r.data.facts)) return null;
  const d = r.data;
  return { action: d.action, victim_id: d.victim_id ?? null, severity: Math.max(1, Math.min(5, Math.round(d.severity || 1))), facts: d.facts.map(String).slice(0, 6) };
}

// ---- CALL 2: agent decision (one call per agent) --------------------------------------------
const DECISION_SCHEMA: Schema = S('OBJECT', {
  properties: {
    npc_id: S('STRING'),
    action: S('STRING', { enum: ['tell', 'call_police', 'warn', 'confront_player', 'blackmail_player', 'investigate', 'stay_quiet'] }),
    target: S('STRING', { nullable: true }),
    claim_id: S('STRING', { nullable: true }),
    new_claim: S('STRING', { nullable: true }),
    accused_id: S('STRING', { nullable: true }),
    distortion: S('INTEGER', { nullable: true }),
    line: S('STRING'),
    thought: S('STRING'),
    belief_updates: S('ARRAY', {
      items: S('OBJECT', {
        properties: { claim_id: S('STRING'), verdict: S('STRING', { enum: ['believe', 'doubt', 'disbelieve'] }), reason: S('STRING') },
        required: ['claim_id', 'verdict'],
      }),
    }),
    emotion_deltas: S('OBJECT', { properties: { fear: S('INTEGER'), anger: S('INTEGER'), excitement: S('INTEGER'), suspicion: S('INTEGER') } }),
  },
  required: ['npc_id', 'action', 'line', 'thought'],
});
const TICK_SYSTEM = `You control one NPC in a gossip simulation set in "Rockstar Crossroads", a crossover of three districts from three eras. The NPC is an agent with fixed traits (1-5) and current emotions (0-5).
Choose exactly ONE action from allowed_actions and act in character. If the action lists targets, target must be exactly one of those ids (an id like "tommy", never a name or description). For tell, claim_id must be one of the claim ids listed under allowed_actions.claims whose target list contains your target.
Base the choice on traits, emotions, trust and what the agent believes. Strong emotions should show.
line: what the NPC says aloud, max 22 words, in the voice of their personality and era (1899 frontier talk in Valentine, 80s slang in Vice City, early-90s street talk on Grove Street). Empty for stay_quiet.
thought: the private reason for the choice, max 12 words. The player will see it.
If the action passes on a claim: new_claim is the claim as the listener hears it (max 15 words), distortion (0-4) is how far it drifts from what the agent believes, and accused_id is who the new_claim blames (an npc id, "player", or null if it names nobody). Exaggerate more when gossip and excitement are high and observability is low.
belief_updates: for each claim in heard_last_tick, believe / doubt / disbelieve, with a short reason. Conflicting versions should raise suspicion.
emotion_deltas: small changes (-2 to +2) caused by this tick.
Never invent events, people or secrets that are not in the input.`;

export async function decideAgent(agent: AgentPayload, meta: { world: string; tick: number; hour: number; seed: number }): Promise<{ decision: Partial<Decision>; model: string } | null> {
  const tier: 'smart' | 'fast' = agent.salience >= 3 ? 'smart' : 'fast';
  const user = JSON.stringify({ world: meta.world, tick: meta.tick, hour: meta.hour, agent });
  const r = await callJson<Partial<Decision>>({ call: 'agent_decision', tier, system: TICK_SYSTEM, user, schema: DECISION_SCHEMA, temperature: 0.8, cacheParts: [meta.seed, meta.tick, user] });
  if (!r || typeof r.data !== 'object' || !r.data) return null;
  return { decision: { ...r.data, npc_id: agent.id }, model: r.model };
}

/** Decide for all active agents in parallel. Agents whose call fails get no decision (the tick falls back for them). */
export async function agentTick(payload: TickPayload, seed: number): Promise<DecideResult> {
  resetLastRaw();
  const results = await Promise.all(payload.agents.map((a) => decideAgent(a, { world: payload.world, tick: payload.tick, hour: payload.hour, seed })));
  const decisions: Partial<Decision>[] = [];
  const models: Record<string, string> = {};
  results.forEach((r, i) => { if (r) { decisions.push(r.decision); models[payload.agents[i].id] = r.model; } });
  return { decisions, source: 'gemini', models };
}

// ---- CALL 3: talk & persuade -----------------------------------------------------------------
const TALK_SCHEMA: Schema = S('OBJECT', {
  properties: {
    reply: S('STRING'),
    mood: S('STRING', { enum: ['friendly', 'nervous', 'angry', 'scared', 'smug', 'suspicious'] }),
    convinced: S('INTEGER', { nullable: true }),
    player_claim: S('STRING', { nullable: true }),
    accused_id: S('STRING', { nullable: true }),
    revealed: S('STRING', { enum: ['none', 'source', 'truth'] }),
    player_options: S('ARRAY', { items: S('STRING') }),
  },
  required: ['reply', 'mood', 'revealed', 'player_options'],
});

/**
 * Prompt projection: the context only ever contains what the NPC is allowed to reveal.
 * max_reveal none -> no secrets, no sources; source -> who told them; truth -> the secret text.
 */
export interface TalkContext {
  seed: number; tick: number; name: string; role: string; district: string; era: string; traitWords: string; moodWords: string;
  opinion: number; beliefs: string[]; situation: string; revealText: string; maxReveal: RevealLevel; message: string;
  npcIds: string[];
  recentLines: string[];
  people: string[];
  /** when the NPC opens the conversation (no player message), how it came about */
  opening?: string;
}
export interface TalkResult { reply: string; mood: string; convinced: number | null; player_claim: string | null; accused_id?: string | null; revealed: RevealLevel; player_options?: string[] }

const VOICE_RULES = `Sound like a real person, not a chatbot: contractions, interruptions, half-sentences, specific details from what you believe, a touch of humour or menace that fits you. No stock phrases, no narration, no stage directions, no emojis. Never start with "Listen" or "Whoa". Every reply must use fresh wording.`;

export async function talk(ctx: TalkContext): Promise<TalkResult | null> {
  const revealRule = ctx.maxReveal === 'none'
    ? 'You have nothing secret to reveal; revealed must be "none".'
    : `You may reveal at most: ${ctx.revealText}. Set revealed to "${ctx.maxReveal}" only if you actually say it, else "none".`;
  const system = `You are ${ctx.name}, a ${ctx.role} in ${ctx.district} (${ctx.era}). Traits: ${ctx.traitWords}.
Mood: ${ctx.moodWords}. Opinion of the player: ${ctx.opinion} on a -5 to +5 scale.
What you believe: ${ctx.beliefs.length ? ctx.beliefs.join(' | ') : 'nothing of note'}. What just happened: ${ctx.situation}.
${revealRule} Never invent other secrets.
If the player makes a claim or an excuse, judge how convincing it is to YOU, given your traits and what you know: convinced 0-5, copy the claim into player_claim, and set accused_id to the npc id the claim blames (one of ${ctx.npcIds.join(', ')}) or null. A claim that contradicts something you saw yourself scores 0-1. If the player makes no claim, convinced is null.
${VOICE_RULES} The only people who exist in this world are: ${ctx.people.join(', ')} and the player. Never mention anyone else by name.
${ctx.recentLines.length ? `Things you already said (do NOT repeat these or their phrasing): ${ctx.recentLines.map((l) => `"${l}"`).join(' / ')}` : ''}
player_options: exactly 3 short things the player could say next (max 12 words each), written in the player's own voice, each a different tactic that fits what YOU just said (for example: deny, blame a named person, ask a question, bargain, change the subject). They must reference the actual topic of your reply.
Reply in character and in your era's voice, max 40 words.`;
  const user = ctx.message ? `The player says: "${ctx.message}"` : (ctx.opening ?? 'The player walks up to you. Open the conversation in a way that fits your mood and what you believe.');
  const r = await callJson<TalkResult>({ call: 'talk', tier: 'fast', system, user, schema: TALK_SCHEMA, temperature: 0.7, cacheParts: [ctx.seed, ctx.tick, system, user], timeoutMs: TALK_TIMEOUT_MS });
  if (!r || typeof r.data.reply !== 'string') return null;
  const opts = Array.isArray(r.data.player_options) ? r.data.player_options.filter((o) => typeof o === 'string' && o.trim()).slice(0, 3) : [];
  return { ...r.data, player_options: opts };
}

// ---- CALL 3b: short in-world lines (barks, reactions, greetings) in batches of variants ---------
const LINES_SCHEMA: Schema = S('OBJECT', { properties: { lines: S('ARRAY', { items: S('STRING') }) }, required: ['lines'] });

export async function lines(ctx: { seed: number; salt: number; name: string; role: string; district: string; era: string; traitWords: string; moodWords: string; beliefs: string[]; situation: string; recentLines: string[]; people: string[]; n: number }): Promise<string[] | null> {
  const system = `You write what ${ctx.name}, a ${ctx.role} in ${ctx.district} (${ctx.era}), says out loud. Traits: ${ctx.traitWords}. Mood: ${ctx.moodWords}.
What they believe: ${ctx.beliefs.length ? ctx.beliefs.join(' | ') : 'nothing of note'}.
${VOICE_RULES} The only people who exist in this world are: ${ctx.people.join(', ')} and the player. Never mention anyone else by name.
${ctx.recentLines.length ? `Already said, never reuse: ${ctx.recentLines.map((l) => `"${l}"`).join(' / ')}` : ''}
Return ${ctx.n} different lines (max 18 words each), each with a clearly different wording and attitude, in the era's voice.`;
  const user = `Situation: ${ctx.situation}`;
  const r = await callJson<{ lines: string[] }>({ call: 'lines', tier: 'fast', system, user, schema: LINES_SCHEMA, temperature: 1.0, cacheParts: [ctx.seed, ctx.salt, system, user], timeoutMs: TALK_TIMEOUT_MS });
  if (!r || !Array.isArray(r.data.lines)) return null;
  return r.data.lines.filter((l) => typeof l === 'string' && l.trim()).map((l) => l.trim()).slice(0, ctx.n);
}

// ---- CALL 4 (stretch): NPC portraits with Gemini's image model, cached to disk ----------------
export const MODEL_IMAGE = process.env.MODEL_IMAGE || 'gemini-3.1-flash-image';

export async function portrait(opts: { id: string; name: string; role: string; era: string; colour: string; outFile: string }): Promise<{ ok: boolean; cached: boolean; error?: string }> {
  if (existsSync(opts.outFile)) return { ok: true, cached: true };
  if (isMock()) return { ok: false, cached: false, error: 'mock mode' };
  const prompt = `A stylised, original low-poly video-game character portrait, head and shoulders, flat colours, soft rim light, dark background. ` +
    `An invented character: a ${opts.role} from a ${opts.era} setting, wearing clothes in the colour ${opts.colour}. ` +
    `Do not depict any real person or any existing copyrighted game character. No text, no logos, no watermark. Square composition.`;
  const t0 = Date.now();
  try {
    const res = await ai().models.generateContent({ model: MODEL_IMAGE, contents: prompt, config: { responseModalities: ['IMAGE'] as never } });
    const ms = Date.now() - t0;
    const parts = res.candidates?.[0]?.content?.parts ?? [];
    const img = parts.find((p) => p.inlineData?.data);
    if (!img?.inlineData?.data) throw new Error('no image in response');
    mkdirSync(join(opts.outFile, '..'), { recursive: true });
    writeFileSync(opts.outFile, Buffer.from(img.inlineData.data, 'base64'));
    usage.calls += 1;
    usage.by_model[MODEL_IMAGE] = (usage.by_model[MODEL_IMAGE] ?? 0) + 1;
    usage.cost_usd += Number(process.env.PRICE_IMAGE ?? 0.04);
    callLog.push({ call: 'portrait', model: MODEL_IMAGE, ms, cached: false, ok: true, at: Date.now() });
    return { ok: true, cached: false };
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    usage.errors += 1;
    callLog.push({ call: 'portrait', model: MODEL_IMAGE, ms: Date.now() - t0, cached: false, ok: false, error: msg.slice(0, 200), at: Date.now() });
    return { ok: false, cached: false, error: msg.slice(0, 300) };
  }
}
