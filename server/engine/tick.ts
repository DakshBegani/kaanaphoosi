// The agent tick: who acts, what they may do, Gemini (or rules) decides, code validates and applies.
import { applyEmotionDeltas, bump, driftEmotions, strongestEmotion } from './emotions';
import { fallbackBeliefs, fallbackDecision } from './fallback';
import { allowedActions, claimFromText, guardVerdict, hearClaim, mutateClaim, validateDecision, type AllowedAction } from './guardrails';
import { randInt } from './rng';
import type { Decision, LogEntry, NPC, Overheard, WorldState } from './types';
import { addClaim, believedClaims, clusterById, dist, getBelief, npcById, npcsIn } from './world';

export interface AgentPayload {
  id: string; name: string; role: string; district: string; era: string;
  traits: NPC['traits']; emotions: NPC['emotions']; opinion_of_player: number;
  trusts: Record<string, number>;
  beliefs: { claim_id: string; text: string; told_by: string[]; status: string }[];
  heard_last_tick: { claim_id: string; text: string; told_by: string[] }[];
  nearby: string[];
  player_here: boolean;
  allowed_actions: AllowedAction[];
}

export interface TickPayload { world: string; tick: number; hour: number; agents: AgentPayload[] }

export type Decider = (payload: TickPayload) => Promise<{ decisions: Partial<Decision>[]; source: 'gemini' | 'rules' }>;

export interface TickResult {
  tick: number;
  source: 'gemini' | 'rules';
  decisions: (Decision & { npc_name: string; target_name: string | null; valid: boolean; invalid_reason?: string; new_claim_id: string | null; applied_emotions: Partial<NPC['emotions']> })[];
  overheard: Overheard[];
  active: string[];
  exposed: string[];
  raw: unknown;
}

const MAX_AGENTS = 8;

/** Pick who acts this tick: fresh claim in the last 2 ticks, or any emotion >= 3. Max 8, most agitated first. */
export function activeAgents(world: WorldState): NPC[] {
  const scored = world.npcs.filter((n) => n.alive).map((n) => {
    const fresh = n.beliefs.some((b) => b.last_heard >= world.tick - 2 && b.status !== 'disbelieved');
    const hot = Math.max(...Object.values(n.emotions));
    const active = fresh || hot >= 3;
    return { n, active, score: hot * 2 + (fresh ? 3 : 0) + n.traits.gossip };
  }).filter((s) => s.active);
  scored.sort((a, b) => b.score - a.score);
  return scored.slice(0, MAX_AGENTS).map((s) => s.n);
}

export function buildPayload(world: WorldState, agents: NPC[], allowed: Map<string, AllowedAction[]>): TickPayload {
  return {
    world: world.world,
    tick: world.tick,
    hour: world.hour,
    agents: agents.map((n) => {
      const beliefs = n.beliefs.filter((b) => b.status !== 'disbelieved').sort((a, b) => b.last_heard - a.last_heard).slice(0, 3);
      return {
        id: n.id, name: n.name, role: n.role, district: clusterById(world, n.cluster).name, era: eraLabel(n.cluster),
        traits: n.traits, emotions: n.emotions, opinion_of_player: n.opinion_of_player, trusts: n.trusts,
        beliefs: beliefs.map((b) => ({ claim_id: b.claim_id, text: world.claims[b.claim_id]?.text ?? '', told_by: b.sources.map((s) => nameOf(world, s)), status: b.status })),
        heard_last_tick: n.beliefs.filter((b) => b.last_heard === world.tick - 1 && b.status === 'heard').map((b) => ({ claim_id: b.claim_id, text: world.claims[b.claim_id]?.text ?? '', told_by: b.sources.map((s) => nameOf(world, s)) })),
        nearby: npcsIn(world, n.cluster).filter((o) => o.id !== n.id).map((o) => `${o.id} (${o.name}, ${o.role})`),
        player_here: world.player.cluster === n.cluster,
        allowed_actions: allowed.get(n.id) ?? [{ action: 'stay_quiet' }],
      };
    }),
  };
}

function eraLabel(cluster: string): string {
  return cluster === 'valentine' ? '1899 frontier' : cluster === 'ocean_beach' ? '1986 neon Vice City' : '1992 Los Santos streets';
}

export function nameOf(world: WorldState, id: string): string {
  if (id === 'player') return world.player.name;
  if (id === 'witness') return 'saw it myself';
  if (id === 'seed' || id === 'truth') return 'word around town';
  return npcById(world, id)?.name ?? id;
}

/** Run one full tick. `decide` is the Gemini call (or a rules decider). */
export async function runTick(world: WorldState, decide: Decider): Promise<TickResult> {
  world.tick += 1;
  world.hour = (world.hour + 1) % 24;
  world.banners = [];

  // 1. Emotions drift toward baseline; memory decays; travellers go home.
  for (const n of world.npcs) {
    if (!n.alive) continue;
    driftEmotions(n);
    n.beliefs = n.beliefs.filter((b) => b.pinned || world.tick - b.last_heard <= n.traits.memory * 2);
    if (n.travel_return_tick !== null && world.tick >= n.travel_return_tick) {
      n.travel_return_tick = null;
      n.cluster = n.home_cluster;
      const c = clusterById(world, n.cluster);
      n.position = { x: c.x + 4, z: c.z + 4 };
    }
  }

  // 2. Active agents and their allowed actions.
  const agents = activeAgents(world);
  const allowed = new Map<string, AllowedAction[]>();
  for (const a of agents) allowed.set(a.id, allowedActions(world, a));
  const payload = buildPayload(world, agents, allowed);

  // 3. Decide (Gemini or rules).
  let source: 'gemini' | 'rules' = 'rules';
  let raw: Partial<Decision>[] = [];
  let rawResponse: unknown = null;
  if (agents.length) {
    try {
      const res = await decide(payload);
      raw = res.decisions ?? [];
      source = res.source;
      rawResponse = res;
    } catch (err) {
      raw = [];
      source = 'rules';
      rawResponse = { error: String(err) };
    }
  }
  world.last_tick_source = source;

  // 4. Validate each decision; fall back per agent.
  const result: TickResult = { tick: world.tick, source, decisions: [], overheard: [], active: agents.map((a) => a.id), exposed: [], raw: rawResponse };
  const finalDecisions: { npc: NPC; d: Decision; valid: boolean; reason?: string }[] = [];
  for (const npc of agents) {
    const al = allowed.get(npc.id)!;
    const r = raw.find((x) => x.npc_id === npc.id);
    let d: Decision; let valid = true; let reason: string | undefined;
    if (source === 'gemini' && r) {
      const v = validateDecision(world, npc, r, al);
      if (v.ok) d = v.decision;
      else { d = fallbackDecision(world, npc, al); valid = false; reason = v.reason; }
      if (!d.belief_updates.length) d.belief_updates = r.belief_updates?.filter((u) => u && getBelief(npc, u.claim_id)) ?? [];
    } else {
      d = fallbackDecision(world, npc, al);
      d.belief_updates = fallbackBeliefs(world, npc);
      valid = source === 'rules';
      reason = source === 'gemini' ? 'no decision returned' : undefined;
    }
    finalDecisions.push({ npc, d, valid, reason });
  }

  // 5. Apply.
  for (const { npc, d, valid, reason } of finalDecisions) {
    const applied = applyDecision(world, npc, d, result);
    const target = d.target ? npcById(world, d.target) : undefined;
    npc.last_line = d.line;
    npc.last_thought = d.thought;
    npc.mood = strongestEmotion(npc).name;
    result.decisions.push({ ...d, npc_name: npc.name, target_name: target?.name ?? null, valid, invalid_reason: reason, new_claim_id: applied.new_claim_id, applied_emotions: applied.emotions });
    const entry: LogEntry = { tick: world.tick, npc_id: npc.id, npc_name: npc.name, action: d.action, target: d.target, line: d.line, thought: d.thought, claim_id: applied.new_claim_id ?? d.claim_id, source: valid ? source : 'rules' };
    world.log.push(entry);
  }

  // 6. Belief updates for claims heard last tick (Gemini verdicts pass the guardrail).
  for (const { npc, d } of finalDecisions) {
    for (const u of d.belief_updates) {
      const b = getBelief(npc, u.claim_id);
      if (!b || b.saw) continue;
      b.status = guardVerdict(npc, b, u.verdict);
      b.reason = u.reason;
      if (u.verdict !== 'believe') bump(npc, 'suspicion', 1);
    }
  }

  // 7. Police wanted levels and chase.
  for (const cop of world.npcs.filter((n) => n.is_police && n.alive)) {
    const reports = believedClaims(world, cop).filter((c) => (c.about_player || c.event_id) && c.severity >= 2);
    cop.wanted_level = Math.min(5, reports.length);
    cop.chasing_player = cop.wanted_level >= 3 && cop.cluster === world.player.cluster;
  }

  // 8. Exposure check: a true claim reaching the district leader who believes it.
  checkExposure(world, result);
  return result;
}

function applyDecision(world: WorldState, npc: NPC, d: Decision, result: TickResult): { new_claim_id: string | null; emotions: Partial<NPC['emotions']> } {
  const emotions = applyEmotionDeltas(npc, d.emotion_deltas);
  let new_claim_id: string | null = null;
  const target = d.target ? npcById(world, d.target) : undefined;
  const claim = d.claim_id ? world.claims[d.claim_id] : undefined;

  switch (d.action) {
    case 'tell':
    case 'warn': {
      if (!target || !claim) break;
      const distortion = d.action === 'warn' ? 0 : (d.distortion ?? 0);
      const child = d.new_claim && d.new_claim.trim() && d.new_claim.trim() !== claim.text
        ? claimFromText(world, claim, npc, d.new_claim.trim(), distortion)
        : mutateClaim(world, claim, npc, distortion);
      const nc = addClaim(world, child);
      new_claim_id = nc.id;
      hearClaim(world, target, nc, npc.id);
      bump(target, 'excitement', 1);
      if (d.action === 'warn') bump(target, 'suspicion', 1);
      if (nc.severity >= 4) bump(target, 'fear', 1);
      // Bridge travel: telling someone in another district means walking there.
      if (target.cluster !== npc.cluster) {
        npc.cluster = target.cluster;
        npc.position = { x: target.position.x + 2, z: target.position.z + 2 };
        npc.travel_return_tick = world.tick + 2;
      }
      // Overhearing: player within 12 units of the teller hears a fragment.
      if (world.player.cluster === npc.cluster && dist(world.player.position, npc.position) <= 12 && d.line) {
        result.overheard.push({ npc_id: npc.id, target: target.id, fragment: fragmentOf(world, d.line), position: { ...npc.position } });
      }
      break;
    }
    case 'call_police': {
      if (!target || !claim) break;
      if (target.id === npc.id) {
        const b = getBelief(npc, claim.id);
        if (b && b.status !== 'disbelieved') b.status = 'believed';
      } else {
        const child = mutateClaim(world, claim, npc, 0);
        const nc = addClaim(world, child);
        new_claim_id = nc.id;
        const { belief } = hearClaim(world, target, nc, npc.id);
        // Police take a report seriously: a direct report from a witness counts as a second source.
        if (getBelief(npc, claim.id)?.saw && belief.status === 'heard') belief.status = 'believed';
        bump(target, 'suspicion', 1);
      }
      break;
    }
    case 'confront_player': {
      npc.opinion_of_player = Math.max(-5, npc.opinion_of_player - 1);
      bump(npc, 'anger', 1);
      break;
    }
    case 'blackmail_player': {
      npc.opinion_of_player = Math.max(-5, npc.opinion_of_player - 1);
      bump(npc, 'excitement', 1);
      break;
    }
    case 'investigate': {
      if (!target) break;
      // Learn the target's freshest claim (as a retelling with no extra distortion) and grow more suspicious.
      const tb = target.beliefs.filter((b) => b.status !== 'disbelieved' && !getBelief(npc, b.claim_id)).sort((a, b) => b.last_heard - a.last_heard)[0];
      if (tb) {
        const tc = world.claims[tb.claim_id];
        const nc = addClaim(world, mutateClaim(world, tc, target, 0));
        new_claim_id = nc.id;
        hearClaim(world, npc, nc, target.id);
      }
      bump(npc, 'suspicion', 1);
      break;
    }
    case 'stay_quiet':
    default:
      break;
  }
  return { new_claim_id, emotions };
}

/** Cut 4-10 words from a line and add "..." so the player only catches a fragment. */
export function fragmentOf(world: WorldState, line: string): string {
  const words = line.split(/\s+/).filter(Boolean);
  const cut = randInt(world, 4, 10);
  const keep = Math.max(2, words.length - cut);
  if (keep >= words.length) return words.join(' ') + '...';
  const start = randInt(world, 0, words.length - keep);
  return (start > 0 ? '...' : '') + words.slice(start, start + keep).join(' ') + '...';
}

export function checkExposure(world: WorldState, result?: TickResult): string[] {
  const exposed: string[] = [];
  for (const [sid, meta] of Object.entries(world.secret_meta)) {
    if (world.exposed[sid]) continue;
    const leader = npcById(world, meta.leader);
    if (!leader) continue;
    const hit = leader.beliefs.find((b) => {
      const c = world.claims[b.claim_id];
      return c && c.secret === sid && c.names_traitor && b.status === 'believed';
    });
    if (hit) {
      world.exposed[sid] = { tick: world.tick, leader: leader.id, claim_id: hit.claim_id };
      const traitor = npcById(world, meta.traitor);
      const banner = `Exposed! ${leader.name} now knows: ${world.claims[hit.claim_id].text}`;
      world.banners.push(banner);
      exposed.push(sid);
      if (traitor) { bump(leader, 'anger', 2); leader.trusts[traitor.id] = 0; }
      world.log.push({ tick: world.tick, npc_id: leader.id, npc_name: leader.name, action: 'system', target: meta.traitor, line: banner, thought: 'Traitor exposed', claim_id: hit.claim_id, source: 'code' });
    }
  }
  if (result) result.exposed.push(...exposed);
  return exposed;
}
