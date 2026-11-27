// Allowed-action construction, decision validation, belief dynamics and claim mutation.
// Everything Gemini proposes passes through here before it touches the world.
import { rand, pick } from './rng';
import { ACTION_NAMES, BELIEVE_AT, clamp, clamp01, labelOf, type ActionName, type Belief, type Claim, type Decision, type NPC, type WorldState } from './types';
import { addClaim, beliefsOfRoot, getBelief, makeBelief, npcById, npcsIn, policeOf } from './world';

export interface AllowedAction {
  action: ActionName;
  targets?: string[];
  /** for tell: which claims may go to which targets (anti ping-pong edges already removed) */
  claims?: Record<string, string[]>;
}

const PLAYER_NAMES = ['the drifter', 'drifter', 'the player'];

export function edgeKey(rootId: string, from: string, to: string): string {
  return `${rootId}|${from}|${to}`;
}
export function edgeUsed(world: WorldState, rootId: string, a: string, b: string): boolean {
  return world.sent_log.includes(edgeKey(rootId, a, b)) || world.sent_log.includes(edgeKey(rootId, b, a));
}

/** Claims this NPC could pass on right now. */
export function tellableBeliefs(npc: NPC): Belief[] {
  return npc.beliefs.filter((b) => b.status !== 'disbelieved' && !npc.silent_on.includes(b.root_id))
    .sort((a, b) => b.last_heard - a.last_heard);
}

/** Build the list of actions the code permits this agent this tick. */
export function allowedActions(world: WorldState, npc: NPC): AllowedAction[] {
  const t = npc.traits;
  const e = npc.emotions;
  const out: AllowedAction[] = [];
  const here = npcsIn(world, npc.cluster).filter((n) => n.id !== npc.id);
  const playerHere = world.player.cluster === npc.cluster;

  // tell: gossip >= 2, reachable target, and the (root, u<->v) edge not yet used
  if (t.gossip >= 2) {
    const reach = here.map((n) => n.id);
    for (const b of npc.bridge_to) {
      if (rand(world) < world.engine.cross_cluster / 5) for (const n of npcsIn(world, b)) if (n.id !== npc.id) reach.push(n.id);
    }
    const claims: Record<string, string[]> = {};
    const targets = new Set<string>();
    for (const b of tellableBeliefs(npc)) {
      const ok = reach.filter((v) => !edgeUsed(world, b.root_id, npc.id, v));
      if (ok.length) { claims[b.claim_id] = ok; ok.forEach((v) => targets.add(v)); }
    }
    if (targets.size) out.push({ action: 'tell', targets: [...targets], claims });
  }
  // call_police
  if (t.vigilance >= 3 || e.anger >= 4) {
    const cop = policeOf(world, npc.cluster) ?? world.npcs.find((n) => n.is_police && n.cluster === npc.cluster && n.alive);
    const unreported = cop && tellableBeliefs(npc).some((b) => { const c = world.claims[b.claim_id]; return c && c.event_id && c.severity >= 2 && (cop.id === npc.id || !edgeUsed(world, c.root_id, npc.id, cop.id)); });
    if (cop && unreported) out.push({ action: 'call_police', targets: [cop.id] });
  }
  // warn: loyalty >= 3 and a held claim threatens someone trusted >= 3
  if (t.loyalty >= 3) {
    const targets = new Set<string>();
    for (const b of npc.beliefs) {
      if (b.status === 'disbelieved') continue;
      const c = world.claims[b.claim_id];
      if (!c) continue;
      for (const victim of c.threatens) {
        if (victim === npc.id || (npc.trusts[victim] ?? 0) < 3) continue;
        const v = npcById(world, victim);
        if (v && v.alive && (v.cluster === npc.cluster || npc.bridge_to.includes(v.cluster)) && !edgeUsed(world, c.root_id, npc.id, v.id)) targets.add(victim);
      }
    }
    if (targets.size) out.push({ action: 'warn', targets: [...targets] });
  }
  if (playerHere && (t.temperament >= 3 || e.anger >= 4)) out.push({ action: 'confront_player' });
  if (playerHere && t.criminality >= 4 && npc.beliefs.some((b) => b.status === 'believed' && world.claims[b.claim_id]?.accused_id === 'player')) {
    out.push({ action: 'blackmail_player' });
  }
  if ((e.suspicion >= 3 || t.credulity <= 2) && here.length) out.push({ action: 'investigate', targets: here.map((n) => n.id) });
  out.push({ action: 'stay_quiet' });
  return out;
}

/** Max extra distortion per hop: gossip - observability + floor(excitement/2), clamped 0-4. */
export function distortionCap(npc: NPC): number {
  return clamp(npc.traits.gossip - npc.traits.observability + Math.floor(npc.emotions.excitement / 2), 0, 4);
}

// ---- secret leak check -------------------------------------------------------------------------
/** Tokens that only appear in a secret's truth. An agent may only utter them if it holds something about that secret. */
const SECRET_TOKENS: Record<string, string[]> = {
  sec_smoke: ['rival gang', 'working with tenpenny', 'working with officer tenpenny', 'smoke is a rat', 'smoke is the rat', 'smoke sold'],
  sec_lance: ['old bosses', 'sell tommy out', 'selling tommy out', 'lance is a rat', 'lance is the rat', 'lance sold'],
  sec_micah: ['pinkerton', 'micah is a rat', 'micah is the rat', 'micah is informing', 'micah sold'],
};

export function leaksSecret(world: WorldState, npc: NPC, text: string): string | null {
  const lower = text.toLowerCase();
  for (const [sid, tokens] of Object.entries(SECRET_TOKENS)) {
    if (!tokens.some((tok) => lower.includes(tok))) continue;
    const knows = npc.secrets.includes(sid) || npc.beliefs.some((b) => world.claims[b.claim_id]?.secret === sid);
    if (!knows) return sid;
  }
  return null;
}

export interface ValidationResult { ok: boolean; reason?: string; decision: Decision }

/** Check a Gemini decision against the allowed list; repair what can be repaired, reject the rest. */
export function validateDecision(world: WorldState, npc: NPC, raw: Partial<Decision>, allowed: AllowedAction[]): ValidationResult {
  const action = raw.action as ActionName;
  if (!ACTION_NAMES.includes(action)) return fail('unknown action');
  const spec = allowed.find((a) => a.action === action);
  if (!spec) return fail(`action ${action} not allowed`);

  let target: string | null = normaliseId(world, raw.target ?? null);
  if (spec.targets) {
    if (!target || !spec.targets.includes(target)) {
      if (spec.targets.length === 1) target = spec.targets[0];
      else return fail(`target ${target} not reachable for ${action}`);
    }
    const tn = npcById(world, target!);
    if (!tn || !tn.alive) return fail('target does not exist');
  } else target = null;

  let claim_id: string | null = raw.claim_id ?? null;
  if (claim_id) { const m = claim_id.match(/c(?:_seed_)?\d+/); claim_id = m ? m[0] : claim_id; }
  if (claim_id && !getBelief(npc, claim_id)) claim_id = null;
  if (action === 'tell') {
    const legal = spec.claims ?? {};
    if (!claim_id || !legal[claim_id]?.includes(target!)) {
      claim_id = Object.keys(legal).find((cid) => legal[cid].includes(target!)) ?? null;
      if (!claim_id) return fail('no claim may go to that target (already exchanged)');
    }
  } else if (action === 'warn' || action === 'call_police') {
    if (!claim_id) {
      const fresh = tellableBeliefs(npc).filter((b) => action !== 'warn' || world.claims[b.root_id ? b.claim_id : '']?.threatens.includes(target!))[0] ?? tellableBeliefs(npc)[0];
      if (!fresh) return fail(`${action} with nothing to say`);
      claim_id = fresh.claim_id;
    }
  }
  if (claim_id && npc.silent_on.includes(world.claims[claim_id].root_id)) return fail('npc was silenced on this rumour');

  const line = typeof raw.line === 'string' ? truncateWords(raw.line, 22) : '';
  const new_claim = typeof raw.new_claim === 'string' && raw.new_claim.trim() ? truncateWords(raw.new_claim, 15) : null;
  const leak = leaksSecret(world, npc, `${line} ${new_claim ?? ''}`);
  if (leak) return fail(`leaked ${leak} the agent does not hold`);

  let accused_id: string | null = normaliseId(world, typeof raw.accused_id === 'string' ? raw.accused_id : null);
  if (accused_id && accused_id !== 'player' && !npcById(world, accused_id)) accused_id = null;
  // An agent can only accuse someone its own beliefs already accuse (no invented accusations).
  if (accused_id && claim_id && world.claims[claim_id].accused_id !== accused_id) {
    const known = npc.beliefs.some((b) => world.claims[b.claim_id]?.accused_id === accused_id && world.claims[b.claim_id]?.root_id === world.claims[claim_id!].root_id);
    if (!known) accused_id = null;
  }

  const distortion = raw.distortion == null ? null : clamp(raw.distortion, 0, distortionCap(npc));
  const decision: Decision = {
    npc_id: npc.id, action, target, claim_id, new_claim, accused_id, distortion,
    line: action === 'stay_quiet' ? '' : line,
    thought: typeof raw.thought === 'string' ? truncateWords(raw.thought, 12) : '',
    belief_updates: Array.isArray(raw.belief_updates) ? raw.belief_updates.filter((u) => u && getBelief(npc, u.claim_id)) : [],
    emotion_deltas: raw.emotion_deltas ?? {},
  };
  return { ok: true, decision };

  function fail(reason: string): ValidationResult {
    return { ok: false, reason, decision: { npc_id: npc.id, action: 'stay_quiet', target: null, claim_id: null, new_claim: null, accused_id: null, distortion: null, line: '', thought: '', belief_updates: [], emotion_deltas: {} } };
  }
}

export function truncateWords(s: string, max: number): string {
  const w = s.trim().split(/\s+/);
  return w.length <= max ? s.trim() : w.slice(0, max).join(' ') + '…';
}

/** Gemini sometimes writes "tommy (Tommy Vercetti, crime boss)" or a name; reduce to a known id. */
export function normaliseId(world: WorldState, raw: string | null): string | null {
  if (!raw) return null;
  const s = raw.trim().toLowerCase();
  if (!s) return null;
  if (s === 'player' || PLAYER_NAMES.includes(s)) return 'player';
  const ids = world.npcs.map((n) => n.id);
  if (ids.includes(s)) return s;
  const first = s.split(/[^a-z_]+/).filter(Boolean);
  for (const tok of first) if (ids.includes(tok)) return tok;
  for (const n of world.npcs) {
    const name = n.name.toLowerCase();
    if (s.includes(name) || s.includes(name.split(' ')[0]) || s.includes(n.id.replace('_', ' '))) return n.id;
  }
  return raw;
}

// ---- Friedkin-Johnsen belief dynamics -----------------------------------------------------------

/** Susceptibility: low credulity = stubborn. 0.15 .. 0.75 */
export function susceptibility(npc: NPC): number {
  return 0.15 + 0.15 * (npc.traits.credulity - 1);
}

export function trustIn(world: WorldState, npc: NPC, teller: string): number {
  if (teller === 'player') return (npc.opinion_of_player + 5) / 2;
  if (teller === 'witness' || teller === 'truth') return 5;
  return npc.trusts[teller] ?? 2;
}

/** Source credibility weight: trust/5 * (1 - 0.12 * distortion). 0.1 .. 1 */
export function sourceWeight(world: WorldState, npc: NPC, teller: string, distortion: number): number {
  return Math.max(0.1, (trustIn(world, npc, teller) / 5) * (1 - 0.12 * distortion));
}

/**
 * Hard guardrail from the design brief layered on the FJ curve: an NPC with credulity <= 2 only
 * crosses the believe line with two distinct tellers or first-hand sight.
 */
function applyGuardrail(npc: NPC, b: Belief): void {
  if (npc.traits.credulity <= 2 && !b.saw) {
    const distinct = b.sources.filter((s) => s !== 'witness').length;
    if (distinct < 2) b.strength = Math.min(b.strength, BELIEVE_AT - 0.01);
    else if (b.strength >= BELIEVE_AT - 0.1) b.strength = Math.max(b.strength, BELIEVE_AT);
  }
  b.strength = clamp01(b.strength);
  b.status = labelOf(b.strength);
}

/** Record that an NPC heard a claim. Returns the belief and whether it was new to them. */
export function hearClaim(world: WorldState, npc: NPC, claim: Claim, teller: string, saw = false, certainty = 0): { belief: Belief; isNew: boolean } {
  let belief = getBelief(npc, claim.id);
  const isNew = !belief;
  const lam = susceptibility(npc);
  const w = sourceWeight(world, npc, teller, claim.distortion);
  if (!belief) {
    // First impression: geometric mean of susceptibility and source credibility.
    const b0 = saw ? Math.max(BELIEVE_AT, 0.6 + 0.4 * certainty) : Math.sqrt(lam * w);
    belief = makeBelief(world, claim, b0, teller, saw, certainty);
    npc.beliefs.push(belief);
    // Conflicting versions of the same story raise suspicion (|D1 - D2| >= 2 or a different accused).
    for (const other of beliefsOfRoot(npc, claim.root_id)) {
      if (other.claim_id === claim.id) continue;
      const oc = world.claims[other.claim_id];
      if (!oc) continue;
      const dd = Math.abs(oc.distortion - claim.distortion);
      if (dd >= 2 || (oc.accused_id && claim.accused_id && oc.accused_id !== claim.accused_id)) {
        npc.emotions.suspicion = clamp(npc.emotions.suspicion + Math.min(2, Math.max(1, dd)), 0, 5);
      }
    }
  } else {
    const newSource = !belief.sources.includes(teller);
    if (newSource) {
      belief.sources.push(teller);
      belief.last_heard = world.tick; // only new distinct sources extend memory
      belief.judged = false;
      // FJ step then independent corroboration bonus.
      belief.strength = (1 - lam) * belief.strength + lam * w;
      belief.strength = Math.min(1, belief.strength + 0.25 * (trustIn(world, npc, teller) / 5));
    }
    if (saw) { belief.saw = true; belief.pinned = true; belief.witness_certainty = Math.max(belief.witness_certainty, certainty); belief.strength = Math.max(belief.strength, BELIEVE_AT, 0.6 + 0.4 * certainty); }
  }
  applyGuardrail(npc, belief);
  return { belief, isNew };
}

/** Apply a believe/doubt/disbelieve verdict (from Gemini or rules) as an FJ step with s in {1, .5, .1}. */
export function applyVerdict(npc: NPC, belief: Belief, verdict: 'believe' | 'doubt' | 'disbelieve', reason?: string): void {
  if (belief.saw) return; // first-hand sight is not up for debate
  const s = verdict === 'believe' ? 1 : verdict === 'doubt' ? 0.5 : 0.1;
  const lam = susceptibility(npc);
  belief.strength = (1 - lam) * belief.strength + lam * s;
  belief.judged = true;
  belief.reason = reason;
  applyGuardrail(npc, belief);
}

/** Memory TTL in ticks: 2*memory + min(4, 2*(distinct_sources - 1)). */
export function ttlOf(npc: NPC, b: Belief): number {
  return 2 * npc.traits.memory + Math.min(4, 2 * (b.sources.length - 1));
}

// ---- Claim mutation (used by rules mode and by witnesses) ---------------------------------------

/** Escalation ladders: index = distortion level. Facts drift toward exaggeration as they are retold. */
const FACT_LADDERS: Record<string, string[]> = {
  'one person, alone': ['one person, alone', 'a couple of guys', 'a crew of three or four', 'a whole gang', 'an army'],
  'black leather jacket': ['black leather jacket', 'dressed all in black', 'masked men in black', 'armed men in masks', 'armed men in masks, military style'],
  'escaped in a red sports car': ['escaped in a red sports car', 'drove off in a red car', 'fled in a fleet of cars', 'a convoy roared off', 'a convoy roared off, shooting'],
  'took a briefcase of cash': ['took a briefcase of cash', 'grabbed a bag of money', 'cleaned out the safe', 'took everything, every cent', 'took everything and burned the files'],
};

export const SECRET_LADDERS: Record<string, string[]> = {
  sec_smoke: [
    'Big Smoke is working with Officer Tenpenny and a rival gang',
    'Somebody close to Grove Street is talking to the cops',
    "One of the homies is on Tenpenny's payroll",
    'Ballas and the cops got somebody inside Grove Street',
    'Grove Street is finished, the cops already own it',
  ],
  sec_lance: [
    'Lance Vance plans to sell Tommy out to his old bosses',
    "Somebody in Tommy's crew is dealing behind his back",
    "Tommy's own people are cutting a deal with the old bosses",
    "Tommy's own crew is planning to kill him tonight",
    "Tommy is already dead, they just haven't found the body",
  ],
  sec_micah: [
    'Micah Bell is informing for the Pinkertons',
    'Someone in the gang is feeding the law',
    'A rat in the gang talks to the Pinkertons',
    'The Pinkertons know every move Dutch makes',
    'Dutch is about to be sold out and hanged',
  ],
};

function ladderFor(fact: string): string[] {
  return FACT_LADDERS[fact] ?? [fact, `something like ${fact}`, `${fact}, or so they say`, `${fact}, and it was worse than that`, `${fact}, and blood everywhere`];
}

export function mutateFact(fact: string, level: number): string {
  const l = ladderFor(fact);
  return l[Math.min(l.length - 1, Math.max(0, level))];
}

function factLevel(fact: string): { base: string; level: number } {
  for (const [base, ladder] of Object.entries(FACT_LADDERS)) {
    const idx = ladder.indexOf(fact);
    if (idx >= 0) return { base, level: idx };
  }
  return { base: fact, level: 0 };
}

export function composeEventText(subject: string, action: string, facts: string[]): string {
  const who = subject || 'Someone';
  return facts.length ? `${who} ${action}: ${facts.join('; ')}` : `${who} ${action}`;
}

/** Produce the retold version of a claim with `distortion` extra drift (monotone, capped at 4). */
export function mutateClaim(world: WorldState, parent: Claim, teller: NPC, distortion: number): Omit<Claim, 'id' | 'root_id'> & { root_id: string } {
  const d = clamp(distortion, 0, 4);
  const total = Math.min(4, parent.distortion + d);
  let text = parent.text;
  const facts = parent.facts.slice();
  let accused = parent.accused_id;
  if (parent.secret && SECRET_LADDERS[parent.secret]) {
    text = SECRET_LADDERS[parent.secret][total];
    if (total > 0) accused = null; // a distorted retelling loses the name
  } else if (parent.event_id) {
    const ev = world.events.find((e) => e.id === parent.event_id);
    if (facts.length && d > 0) {
      let i = Math.floor(rand(world) * facts.length);
      for (let k = 0; k < d; k++) {
        const { base, level } = factLevel(facts[i]);
        facts[i] = mutateFact(base, level + 1);
        i = (i + 1) % facts.length;
      }
    }
    // The player's name survives only if the teller identified them.
    const identifies = parent.accused_id === 'player' && teller.saw_player_at.includes(parent.event_id);
    accused = identifies ? 'player' : null;
    const subject = identifies ? world.player.name : d >= 2 ? pick(world, ['Somebody', 'Some folks', 'They say somebody']) : 'Someone';
    text = composeEventText(subject, ev?.action ?? 'did something', facts);
  } else if (d > 0) {
    text = `${parent.text}, and worse`;
  }
  return {
    root_id: parent.root_id, text, parent: parent.id, teller: teller.id, tick: world.tick, distortion: total,
    secret: parent.secret, accused_id: accused, event_id: parent.event_id,
    severity: Math.min(5, parent.severity + (d >= 3 ? 1 : 0)), threatens: parent.threatens.slice(), facts,
  };
}

/** Build a child claim from Gemini's own wording, keeping the structured fields grounded. */
export function claimFromText(world: WorldState, parent: Claim, teller: NPC, text: string, distortion: number, accused: string | null): Omit<Claim, 'id' | 'root_id'> & { root_id: string } {
  const lower = text.toLowerCase();
  const total = Math.min(4, parent.distortion + distortion);
  let accused_id: string | null = accused;
  if (!accused_id && parent.accused_id === 'player' && parent.event_id && (teller.saw_player_at.includes(parent.event_id) || PLAYER_NAMES.some((n) => lower.includes(n)))) accused_id = 'player';
  if (!accused_id && parent.accused_id && parent.accused_id !== 'player') {
    const name = npcById(world, parent.accused_id)?.name.toLowerCase();
    if (name && (lower.includes(name) || lower.includes(name.split(' ')[0]))) accused_id = parent.accused_id;
  }
  return {
    root_id: parent.root_id, text, parent: parent.id, teller: teller.id, tick: world.tick, distortion: total,
    secret: parent.secret, accused_id, event_id: parent.event_id, severity: parent.severity,
    threatens: parent.threatens.slice(), facts: parent.facts.slice(),
  };
}

export { addClaim };
