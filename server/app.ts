// Express app: static client + JSON API. One world per server (demo scale).
import express, { type Request, type Response } from 'express';
import { readFileSync, existsSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { bribe, interrogate, npcLines, playerEvent, silence, talkTo, threaten, type OpeningKind } from './engine/actions';
import { fallbackDecision } from './engine/fallback';
import { allowedActions } from './engine/guardrails';
import { runTick, type Decider, type TickPayload } from './engine/tick';
import type { Preset, WorldState } from './engine/types';
import { buildWorld, npcById, publicState } from './engine/world';
import * as gemini from './gemini';
import { prewarmSpeech, streamSpeech, warmUpTts } from './tts';

const here = dirname(fileURLToPath(import.meta.url));

export function loadPreset(name = 'rockstar-crossroads'): Preset {
  const candidates = [
    join(process.cwd(), 'server/engine/presets', `${name}.json`),
    join(here, 'engine/presets', `${name}.json`),
    join(here, '../server/engine/presets', `${name}.json`),
  ];
  const f = candidates.find((p) => existsSync(p));
  if (!f) throw new Error(`preset ${name} not found`);
  return JSON.parse(readFileSync(f, 'utf8')) as Preset;
}

export interface Session {
  world: WorldState;
  lastApi: unknown;
  lastTick: unknown;
}

/** Rules decider: never calls Gemini. The tick still validates and applies through the same path. */
export const rulesDecider: Decider = async (payload: TickPayload) => ({ decisions: [], source: 'rules' });

export function deciderFor(world: WorldState): Decider {
  if (world.mode === 'rules' || gemini.isMock()) return rulesDecider;
  return (payload) => gemini.agentTick(payload, world.seed);
}

export function newSession(preset?: Preset, opts: { seed?: number; mode?: 'agents' | 'rules'; character?: string | null } = {}): Session {
  const p = preset ?? loadPreset();
  const world = buildWorld(p, opts);
  if (opts.character) {
    const chosen = npcById(world, opts.character);
    if (chosen) {
      world.player.name = chosen.name;
      world.player.character = chosen.id;
      world.player.cluster = chosen.home_cluster;
      world.player.position = { ...chosen.position };
      world.npcs = world.npcs.filter((n) => n.id !== chosen.id);
    }
  }
  return { world, lastApi: null, lastTick: null };
}

export function createApp(initial?: Session) {
  const app = express();
  app.use(express.json({ limit: '1mb' }));
  let session: Session = initial ?? newSession();
  warmUpTts();

  const state = () => ({ ...publicState(session.world), last_api: session.lastApi, last_tick: session.lastTick, usage: gemini.usage });

  const wrap = (fn: (req: Request, res: Response) => Promise<unknown> | unknown) => async (req: Request, res: Response) => {
    try {
      const out = await fn(req, res);
      if (out !== undefined) res.json(out);
    } catch (err) {
      console.error(err);
      res.status(400).json({ error: err instanceof Error ? err.message : String(err) });
    }
  };

  app.get('/api/health', (_req, res) => res.json({ ok: true, mock: gemini.isMock(), tick: session.world.tick }));

  app.post('/api/world', wrap((req) => {
    const body = req.body ?? {};
    const preset = body.preset && typeof body.preset === 'object' ? (body.preset as Preset) : loadPreset(body.preset_name);
    session = newSession(preset, { seed: body.seed, mode: body.mode, character: body.character ?? null });
    if (body.engine) Object.assign(session.world.engine, body.engine);
    gemini.clearMemCache();
    return state();
  }));

  app.get('/api/state', wrap(() => state()));

  app.post('/api/positions', wrap((req) => {
    syncPositions(session.world, req.body);
    return { ok: true };
  }));

  app.post('/api/event', wrap(async (req) => {
    const text = String(req.body?.text ?? session.world.demo_event.action);
    const w = session.world;
    syncPositions(w, req.body);
    if (req.body?.cluster) w.player.cluster = String(req.body.cluster);
    const r = await playerEvent(w, text, gemini.readEvent);
    session.lastApi = { call: 'read_event', source: r.source, facts: r.facts, raw: gemini.lastRaw };
    return { event: r.event, facts: r.facts, source: r.source, reactions: r.reactions, cash_delta: r.cash_delta, state: state() };
  }));

  app.post('/api/tick', wrap(async (req) => {
    const w = session.world;
    syncPositions(w, req.body);
    const result = await runTick(w, deciderFor(w));
    // Start synthesising every spoken line now, so audio is ready when the client shows the bubble.
    prewarmSpeech(result.decisions.filter((d) => d.line).map((d) => ({ text: d.line, speakerId: d.npc_id })));
    session.lastTick = result;
    session.lastApi = { call: 'agent_tick', source: result.source, request_agents: result.active, raw: gemini.lastRaw, result };
    return { ...result, state: state() };
  }));

  app.post('/api/act', wrap(async (req) => {
    const w = session.world;
    const { npc_id, action, amount, claim_id } = req.body ?? {};
    syncPositions(w, req.body);
    let r: unknown;
    switch (action) {
      case 'bribe': r = await bribe(w, npc_id, amount, gemini.talk); break;
      case 'threaten': r = await threaten(w, npc_id, gemini.talk); break;
      case 'silence': r = silence(w, npc_id); break;
      case 'interrogate': r = await interrogate(w, npc_id, claim_id, gemini.talk); break;
      case 'talk': r = await talkTo(w, npc_id, String(req.body?.message ?? ''), gemini.talk); break;
      default: throw new Error(`unknown action ${action}`);
    }
    session.lastApi = { call: action, raw: gemini.lastRaw, result: r };
    const reply = (r as { reply?: string }).reply;
    if (reply) prewarmSpeech([{ text: reply, speakerId: String(npc_id) }]);
    return { ...(r as object), state: state() };
  }));

  app.post('/api/talk', wrap(async (req) => {
    const w = session.world;
    syncPositions(w, req.body);
    const kind = ['approach', 'police_stop', 'confront'].includes(req.body?.situation) ? (req.body.situation as OpeningKind) : undefined;
    const r = await talkTo(w, String(req.body?.npc_id), String(req.body?.message ?? ''), gemini.talk, kind);
    if (r.reply) prewarmSpeech([{ text: r.reply, speakerId: String(req.body?.npc_id) }]);
    session.lastApi = { call: 'talk', raw: gemini.lastRaw, result: r };
    return { ...r, state: state() };
  }));

  app.post('/api/settings', wrap((req) => {
    const w = session.world;
    if (req.body?.mode === 'agents' || req.body?.mode === 'rules') w.mode = req.body.mode;
    if (req.body?.engine) {
      for (const k of ['npc_interaction', 'player_engagement', 'cross_cluster'] as const) {
        const v = Number(req.body.engine[k]);
        if (Number.isFinite(v)) w.engine[k] = Math.max(1, Math.min(5, Math.round(v)));
      }
    }
    return state();
  }));

  app.get('/api/usage', wrap(() => ({ ...gemini.usage, log: gemini.callLog.slice(-50) })));

  // Short in-world lines (barks, reactions) in batches of variants; audio is prewarmed for all of them.
  app.post('/api/lines', wrap(async (req) => {
    const w = session.world;
    syncPositions(w, req.body);
    const npc_id = String(req.body?.npc_id ?? '');
    const situation = String(req.body?.situation ?? '').slice(0, 400);
    const n = Math.max(1, Math.min(6, Number(req.body?.n ?? 4)));
    const salt = Number(req.body?.salt ?? 0) | 0;
    const r = await npcLines(w, npc_id, situation, n, salt, gemini.lines);
    prewarmSpeech(r.lines.map((text) => ({ text, speakerId: npc_id })));
    return r;
  }));

  // Voice: streams raw 16-bit mono PCM (sample rate in X-Sample-Rate) so the first syllable plays in < 1 s.
  app.post('/api/tts', async (req, res) => {
    const text = String(req.body?.text ?? '').trim();
    const speakerId = String(req.body?.speaker_id ?? 'drifter');
    const female = Boolean(req.body?.female);
    if (!text) { res.status(400).json({ error: 'empty text' }); return; }
    let started = false;
    try {
      const used = await streamSpeech({ text, speakerId, female }, {
        start: (rate) => {
          started = true;
          res.status(200);
          res.setHeader('Content-Type', 'audio/l16');
          res.setHeader('X-Sample-Rate', String(rate));
          res.setHeader('Cache-Control', 'no-store');
          res.flushHeaders();
        },
        write: (chunk) => { if (!res.writableEnded) res.write(chunk); },
        end: () => { if (!res.writableEnded) res.end(); },
      });
      if (!used && !started) res.status(503).json({ error: 'tts unavailable' });
      else if (!res.writableEnded) res.end();
    } catch (err) {
      if (!started) res.status(500).json({ error: (err as Error).message });
      else res.end();
    }
  });

  // Stretch: generate missing NPC portraits (one image call each, cached on disk, served from /assets/portraits).
  app.post('/api/portraits', wrap(async () => {
    const w = session.world;
    const dir = [join(process.cwd(), 'public/assets/portraits'), join(here, '../../public/assets/portraits')][0];
    const results: Record<string, unknown> = {};
    for (const n of w.npcs) {
      const era = n.home_cluster === 'valentine' ? '1899 American frontier town' : n.home_cluster === 'ocean_beach' ? '1986 neon beach city' : '1992 west-coast city street';
      results[n.id] = await gemini.portrait({ id: n.id, name: n.name, role: n.role, era, colour: n.colour, outFile: join(dir, `${n.id}.png`) });
    }
    return results;
  }));

  // Debug: what each NPC is allowed to do right now, and what the rules would pick.
  app.get('/api/debug/allowed', wrap(() => {
    const w = session.world;
    const snapshot = w.rng_state;
    const out = w.npcs.map((n) => { const al = allowedActions(w, n); return { id: n.id, allowed: al, rules_pick: fallbackDecision(w, n, al) }; });
    w.rng_state = snapshot;
    return out;
  }));

  // Static client (built by Vite) and public assets.
  const clientDir = [join(process.cwd(), 'dist/client'), join(here, '../client')].find((p) => existsSync(join(p, 'index.html')));
  const publicDir = [join(process.cwd(), 'public'), join(here, '../../public')].find((p) => existsSync(p));
  if (publicDir) app.use(express.static(publicDir));
  if (clientDir) {
    app.use(express.static(clientDir));
    app.get('*', (req, res, next) => (req.path.startsWith('/api') ? next() : res.sendFile(join(clientDir, 'index.html'))));
  }
  return app;
}

function syncPositions(world: WorldState, body: unknown) {
  const b = body as { positions?: { player?: { x: number; z: number; cluster?: string }; npcs?: Record<string, { x: number; z: number }> } } | undefined;
  const p = b?.positions;
  if (!p) return;
  if (p.player && Number.isFinite(p.player.x) && Number.isFinite(p.player.z)) {
    world.player.position = { x: p.player.x, z: p.player.z };
    if (p.player.cluster && world.clusters.some((c) => c.id === p.player!.cluster)) world.player.cluster = p.player.cluster;
  }
  if (p.npcs) {
    for (const [id, pos] of Object.entries(p.npcs)) {
      const n = npcById(world, id);
      if (n && Number.isFinite(pos.x) && Number.isFinite(pos.z)) n.position = { x: pos.x, z: pos.z };
    }
  }
}
