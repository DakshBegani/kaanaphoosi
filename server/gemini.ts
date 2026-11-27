// All Gemini calls live here: schemas, JSON mode, timeout, validation hooks, usage counter and cache.
import { GoogleGenAI, type Schema } from '@google/genai';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { TickPayload } from './engine/tick';
import type { Decision } from './engine/types';
import type { EventFacts } from './engine/witness';

export const MODEL_SMART = process.env.MODEL_SMART || 'gemini-4-carbon';
export const MODEL_FAST = process.env.MODEL_FAST || 'gemini-2.5-flash';
export const TIMEOUT_MS = 8000;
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
  prompt_tokens: number; output_tokens: number; total_tokens: number; cost_usd: number;
  by_call: Record<string, { calls: number; prompt_tokens: number; output_tokens: number; avg_ms: number; cost_usd: number }>;
  mock: boolean; model_smart: string; model_fast: string;
}
export const usage: Usage = {
  calls: 0, cache_hits: 0, errors: 0, timeouts: 0, fallbacks: 0,
  prompt_tokens: 0, output_tokens: 0, total_tokens: 0, cost_usd: 0, by_call: {},
  mock: isMock(), model_smart: MODEL_SMART, model_fast: MODEL_FAST,
};

function record(call: string, tier: 'smart' | 'fast', meta: { promptTokenCount?: number; candidatesTokenCount?: number; totalTokenCount?: number } | undefined, ms: number) {
  const pin = meta?.promptTokenCount ?? 0;
  const pout = meta?.candidatesTokenCount ?? 0;
  const cost = (pin * PRICE[tier].in + pout * PRICE[tier].out) / 1e6;
  usage.calls += 1;
  usage.prompt_tokens += pin;
  usage.output_tokens += pout;
  usage.total_tokens += meta?.totalTokenCount ?? pin + pout;
  usage.cost_usd += cost;
  const b = (usage.by_call[call] ??= { calls: 0, prompt_tokens: 0, output_tokens: 0, avg_ms: 0, cost_usd: 0 });
  b.avg_ms = (b.avg_ms * b.calls + ms) / (b.calls + 1);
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
export let lastRaw: { call: string; request: unknown; response: unknown } | null = null;

async function callJson<T>(opts: {
  call: string; tier: 'smart' | 'fast'; system: string; user: string; schema: Schema; temperature: number; cacheParts: unknown[];
}): Promise<T | null> {
  if (isMock()) return null;
  const key = cacheKey([opts.call, opts.tier, opts.cacheParts]);
  const cached = cacheGet<T>(key);
  if (cached !== undefined) {
    usage.cache_hits += 1;
    callLog.push({ call: opts.call, model: opts.tier === 'smart' ? MODEL_SMART : MODEL_FAST, ms: 0, cached: true, ok: true, at: Date.now() });
    lastRaw = { call: opts.call, request: { system: opts.system, user: opts.user }, response: cached };
    return cached;
  }
  const model = opts.tier === 'smart' ? MODEL_SMART : MODEL_FAST;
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
      },
    });
    const timeout = new Promise<never>((_, rej) => { timer = setTimeout(() => rej(new Error('timeout')), TIMEOUT_MS); });
    const res = await Promise.race([p, timeout]);
    const ms = Date.now() - t0;
    record(opts.call, opts.tier, res.usageMetadata, ms);
    const text = res.text ?? '';
    const parsed = JSON.parse(text) as T;
    cacheSet(key, parsed);
    callLog.push({ call: opts.call, model, ms, cached: false, ok: true, at: Date.now() });
    lastRaw = { call: opts.call, request: { system: opts.system, user: opts.user }, response: parsed };
    return parsed;
  } catch (err) {
    const ms = Date.now() - t0;
    const msg = err instanceof Error ? err.message : String(err);
    if (msg === 'timeout') usage.timeouts += 1; else usage.errors += 1;
    usage.fallbacks += 1;
    callLog.push({ call: opts.call, model, ms, cached: false, ok: false, error: msg, at: Date.now() });
    lastRaw = { call: opts.call, request: { system: opts.system, user: opts.user }, response: { error: msg } };
    console.error(`[gemini] ${opts.call} failed after ${ms}ms: ${msg}`);
    return null;
  } finally {
    if (timer) clearTimeout(timer);
  }
}

// ---- CALL 1: read event ----------------------------------------------------------------------
const EVENT_SCHEMA: Schema = {
  type: 'OBJECT' as never,
  properties: {
    action: { type: 'STRING' as never },
    victim_id: { type: 'STRING' as never, nullable: true },
    severity: { type: 'INTEGER' as never },
    facts: { type: 'ARRAY' as never, items: { type: 'STRING' as never } },
  },
  required: ['action', 'severity', 'facts'],
};
const EVENT_SYSTEM = `You convert a player's action in a game into structured facts for an NPC simulation.
Return only facts a bystander could see or hear: people, clothing, vehicles, objects, direction of escape.
Never invent facts that the action does not state or clearly imply.
severity: 1 = rude, 2 = petty theft, 3 = robbery, 4 = violent assault, 5 = murder.`;

export async function readEvent(ctx: { seed: number; tick: number; district: string; people: { id: string; name: string; role: string }[]; text: string }): Promise<EventFacts | null> {
  const user = `Cluster: ${ctx.district}. People present: ${ctx.people.map((p) => `${p.name} (${p.role}, id ${p.id})`).join(', ')}. Player action: "${ctx.text}"\nvictim_id must be one of the ids above or null.`;
  const r = await callJson<EventFacts>({ call: 'read_event', tier: 'fast', system: EVENT_SYSTEM, user, schema: EVENT_SCHEMA, temperature: 0.2, cacheParts: [ctx.seed, ctx.tick, user] });
  if (!r || typeof r.action !== 'string' || !Array.isArray(r.facts)) return null;
  return { action: r.action, victim_id: r.victim_id ?? null, severity: Math.max(1, Math.min(5, Math.round(r.severity || 1))), facts: r.facts.map(String).slice(0, 6) };
}

// ---- CALL 2: agent tick ----------------------------------------------------------------------
const TICK_SCHEMA: Schema = {
  type: 'OBJECT' as never,
  properties: {
    decisions: {
      type: 'ARRAY' as never,
      items: {
        type: 'OBJECT' as never,
        properties: {
          npc_id: { type: 'STRING' as never },
          action: { type: 'STRING' as never, enum: ['tell', 'call_police', 'warn', 'confront_player', 'blackmail_player', 'investigate', 'stay_quiet'] },
          target: { type: 'STRING' as never, nullable: true },
          claim_id: { type: 'STRING' as never, nullable: true },
          new_claim: { type: 'STRING' as never, nullable: true },
          distortion: { type: 'INTEGER' as never, nullable: true },
          line: { type: 'STRING' as never },
          thought: { type: 'STRING' as never },
          belief_updates: {
            type: 'ARRAY' as never,
            items: {
              type: 'OBJECT' as never,
              properties: {
                claim_id: { type: 'STRING' as never },
                verdict: { type: 'STRING' as never, enum: ['believe', 'doubt', 'disbelieve'] },
                reason: { type: 'STRING' as never },
              },
              required: ['claim_id', 'verdict'],
            },
          },
          emotion_deltas: {
            type: 'OBJECT' as never,
            properties: {
              fear: { type: 'INTEGER' as never }, anger: { type: 'INTEGER' as never },
              excitement: { type: 'INTEGER' as never }, suspicion: { type: 'INTEGER' as never },
            },
          },
        },
        required: ['npc_id', 'action', 'line', 'thought'],
      },
    },
  },
  required: ['decisions'],
};
const TICK_SYSTEM = `You control NPCs in a gossip simulation set in "Rockstar Crossroads", a crossover of three districts from three eras. Each NPC is an agent with fixed traits (1-5) and current emotions (0-5).
For each agent, choose exactly ONE action from its allowed_actions and act in character. If the action has a targets list, target must be one of them.
Base the choice on traits, emotions, trust and what the agent believes. Strong emotions should show.
line: what the NPC says aloud, max 22 words, in the voice of their personality and era (1899 frontier talk in Valentine, 80s slang in Vice City, early-90s street talk on Grove Street). Empty for stay_quiet.
thought: the private reason for the choice, max 12 words. The player will see it.
If the action passes on a claim: claim_id is the belief being passed on, new_claim is the claim as the listener hears it (max 15 words), and distortion (0-4) is how far it drifts from what the agent believes. Exaggerate more when gossip and excitement are high and observability is low.
belief_updates: for each claim in heard_last_tick, believe / doubt / disbelieve, with a short reason. Conflicting versions should raise suspicion.
emotion_deltas: small changes (-2 to +2) caused by this tick.
Never invent events, people or secrets that are not in the input. Return one decision per agent.`;

export async function agentTick(payload: TickPayload, seed: number): Promise<{ decisions: Partial<Decision>[]; source: 'gemini' | 'rules' }> {
  const user = JSON.stringify(payload);
  const r = await callJson<{ decisions: Partial<Decision>[] }>({ call: 'agent_tick', tier: 'smart', system: TICK_SYSTEM, user, schema: TICK_SCHEMA, temperature: 0.8, cacheParts: [seed, payload.tick, user] });
  if (!r || !Array.isArray(r.decisions)) return { decisions: [], source: 'rules' };
  return { decisions: r.decisions, source: 'gemini' };
}

// ---- CALL 3: talk & persuade -----------------------------------------------------------------
const TALK_SCHEMA: Schema = {
  type: 'OBJECT' as never,
  properties: {
    reply: { type: 'STRING' as never },
    mood: { type: 'STRING' as never, enum: ['friendly', 'nervous', 'angry', 'scared', 'smug', 'suspicious'] },
    convinced: { type: 'INTEGER' as never, nullable: true },
    player_claim: { type: 'STRING' as never, nullable: true },
    revealed: { type: 'STRING' as never, enum: ['none', 'source', 'truth'] },
  },
  required: ['reply', 'mood', 'revealed'],
};

export interface TalkContext {
  seed: number; tick: number; name: string; role: string; district: string; era: string; traitWords: string; moodWords: string;
  opinion: number; beliefs: string[]; situation: string; revealText: string; maxReveal: 'none' | 'source' | 'truth'; message: string;
}
export interface TalkResult { reply: string; mood: string; convinced: number | null; player_claim: string | null; revealed: 'none' | 'source' | 'truth' }

export async function talk(ctx: TalkContext): Promise<TalkResult | null> {
  const system = `You are ${ctx.name}, a ${ctx.role} in ${ctx.district} (${ctx.era}). Traits: ${ctx.traitWords}.
Mood: ${ctx.moodWords}. Opinion of the player: ${ctx.opinion} on a -5 to +5 scale.
What you believe: ${ctx.beliefs.length ? ctx.beliefs.join(' | ') : 'nothing of note'}. What just happened: ${ctx.situation}.
You may reveal at most: ${ctx.revealText}. Never invent other secrets. Set revealed to what you actually revealed (never above "${ctx.maxReveal}").
If the player makes a claim or an excuse, judge how convincing it is to YOU, given your traits and what you know: convinced 0-5, and copy the claim into player_claim. A claim that contradicts something you saw yourself scores 0-1.
Reply in character and in your era's voice, max 40 words.`;
  const user = ctx.message ? `The player says: "${ctx.message}"` : 'The player approaches you.';
  const r = await callJson<TalkResult>({ call: 'talk', tier: 'fast', system, user, schema: TALK_SCHEMA, temperature: 0.7, cacheParts: [ctx.seed, ctx.tick, system, user] });
  if (!r || typeof r.reply !== 'string') return null;
  return r;
}
