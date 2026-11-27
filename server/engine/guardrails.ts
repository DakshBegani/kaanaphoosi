// Allowed-action construction, decision validation, belief guardrail and claim mutation.
import { rand, pick } from './rng';
import { ACTION_NAMES, clamp, type ActionName, type Belief, type Claim, type Decision, type NPC, type WorldState } from './types';
import { addClaim, getBelief, npcById, npcsIn, policeOf } from './world';

export interface AllowedAction { action: ActionName; targets?: string[] }

const PLAYER_NAMES = ['the drifter', 'drifter', 'the player'];

/** Build the list of actions the code permits this agent this tick. */
export function allowedActions(world: WorldState, npc: NPC): AllowedAction[] {
  const t = npc.traits;
  const e = npc.emotions;
  const out: AllowedAction[] = [];
  const here = npcsIn(world, npc.cluster).filter((n) => n.id !== npc.id);
  const playerHere = world.player.cluster === npc.cluster;

  // tell
  if (t.gossip >= 2) {
    const targets = here.map((n) => n.id);
    for (const b of npc.bridge_to) {
      if (rand(world) < world.engine.cross_cluster / 5) {
        for (const n of npcsIn(world, b)) if (n.id !== npc.id) targets.push(n.id);
      }
    }
    if (targets.length) out.push({ action: 'tell', targets });
  }
  // call_police
  if (t.vigilance >= 3 || e.anger >= 4) {
    const cop = policeOf(world, npc.cluster) ?? world.npcs.find((n) => n.is_police && n.cluster === npc.cluster);
    if (cop) out.push({ action: 'call_police', targets: [cop.id] });
  }
  // warn
  if (t.loyalty >= 3) {
    const targets = new Set<string>();
    for (const b of npc.beliefs) {
      if (b.status === 'disbelieved') continue;
      const c = world.claims[b.claim_id];
      if (!c) continue;
      for (const victim of c.threatens) {
        if (victim === npc.id) continue;
        if ((npc.trusts[victim] ?? 0) >= 3) {
          const v = npcById(world, victim);
          if (v && v.alive && (v.cluster === npc.cluster || npc.bridge_to.includes(v.cluster))) targets.add(victim);
        }
      }
    }
    if (targets.size) out.push({ action: 'warn', targets: [...targets] });
  }
  // confront_player
  if (playerHere && (t.temperament >= 3 || e.anger >= 4)) out.push({ action: 'confront_player' });
  // blackmail_player
  if (playerHere && t.criminality >= 4 && npc.beliefs.some((b) => b.status === 'believed' && world.claims[b.claim_id]?.about_player)) {
    out.push({ action: 'blackmail_player' });
  }
  // investigate
  if ((e.suspicion >= 3 || t.credulity <= 2) && here.length) {
    out.push({ action: 'investigate', targets: here.map((n) => n.id) });
  }
  out.push({ action: 'stay_quiet' });
  return out;
}

/** Max distortion an NPC can add when retelling. */
export function distortionCap(npc: NPC): number {
  return clamp(npc.traits.gossip - npc.traits.observability + 1, 0, 4);
}

export interface ValidationResult { ok: boolean; reason?: string; decision: Decision }

/** Check a Gemini decision against the allowed list; repair what can be repaired. */
export function validateDecision(world: WorldState, npc: NPC, raw: Partial<Decision>, allowed: AllowedAction[]): ValidationResult {
  const action = raw.action as ActionName;
  if (!ACTION_NAMES.includes(action)) return fail('unknown action');
  const spec = allowed.find((a) => a.action === action);
  if (!spec) return fail(`action ${action} not allowed`);

  let target: string | null = raw.target ?? null;
  if (spec.targets) {
    if (!target || !spec.targets.includes(target)) {
      // Repair: if there is exactly one legal target, use it; else reject.
      if (spec.targets.length === 1) target = spec.targets[0];
      else return fail(`target ${target} not reachable for ${action}`);
    }
    const tn = npcById(world, target!);
    if (!tn || !tn.alive) return fail('target does not exist');
  } else target = null;

  let claim_id: string | null = raw.claim_id ?? null;
  if (claim_id && !getBelief(npc, claim_id)) claim_id = null;
  if ((action === 'tell' || action === 'warn' || action === 'call_police') && !claim_id) {
    // Pick the freshest non-disbelieved claim the agent holds.
    const fresh = npc.beliefs.filter((b) => b.status !== 'disbelieved' && !npc.silent_on.includes(b.claim_id))
      .sort((a, b) => b.last_heard - a.last_heard)[0];
    if (!fresh) return fail(`${action} with nothing to say`);
    claim_id = fresh.claim_id;
  }
  if (claim_id && npc.silent_on.includes(claim_id)) return fail('npc was silenced on this claim');

  const distortion = raw.distortion == null ? null : clamp(raw.distortion, 0, distortionCap(npc));
  const line = typeof raw.line === 'string' ? truncateWords(raw.line, 22) : '';
  const thought = typeof raw.thought === 'string' ? truncateWords(raw.thought, 12) : '';
  const decision: Decision = {
    npc_id: npc.id,
    action,
    target,
    claim_id,
    new_claim: typeof raw.new_claim === 'string' && raw.new_claim.trim() ? truncateWords(raw.new_claim, 15) : null,
    distortion,
    line: action === 'stay_quiet' ? '' : line,
    thought,
    belief_updates: Array.isArray(raw.belief_updates) ? raw.belief_updates.filter((u) => u && getBelief(npc, u.claim_id)) : [],
    emotion_deltas: raw.emotion_deltas ?? {},
  };
  return { ok: true, decision };

  function fail(reason: string): ValidationResult {
    return { ok: false, reason, decision: { npc_id: npc.id, action: 'stay_quiet', target: null, claim_id: null, new_claim: null, distortion: null, line: '', thought: '', belief_updates: [], emotion_deltas: {} } };
  }
}

export function truncateWords(s: string, max: number): string {
  const w = s.trim().split(/\s+/);
  return w.length <= max ? s.trim() : w.slice(0, max).join(' ');
}

/**
 * Belief guardrail. An NPC with credulity <= 2 only believes with two distinct tellers or first-hand sight.
 * Otherwise the rules-mode belief test applies: credulity + trust(teller) >= 6.
 */
export function judgeBelief(npc: NPC, belief: Belief, teller: string): Belief['status'] {
  if (belief.saw) return 'believed';
  if (npc.traits.credulity <= 2) return belief.sources.length >= 2 ? 'believed' : 'heard';
  const trust = npc.trusts[teller] ?? 2;
  return npc.traits.credulity + trust >= 6 ? 'believed' : 'heard';
}

/** Gemini's verdict passes through the same guardrail. */
export function guardVerdict(npc: NPC, belief: Belief, verdict: 'believe' | 'doubt' | 'disbelieve'): Belief['status'] {
  if (verdict === 'believe') {
    if (npc.traits.credulity <= 2 && !belief.saw && belief.sources.length < 2) return 'doubted';
    return 'believed';
  }
  return verdict === 'doubt' ? 'doubted' : 'disbelieved';
}

/** Record that an NPC heard a claim. Returns the belief and whether it was new. */
export function hearClaim(world: WorldState, npc: NPC, claim: Claim, teller: string, saw = false): { belief: Belief; isNew: boolean } {
  let belief = getBelief(npc, claim.id);
  const isNew = !belief;
  if (!belief) {
    belief = { claim_id: claim.id, status: 'heard', sources: [], tick_heard: world.tick, last_heard: world.tick, saw, pinned: saw };
    npc.beliefs.push(belief);
  }
  if (!belief.sources.includes(teller)) belief.sources.push(teller);
  belief.last_heard = world.tick;
  if (saw) { belief.saw = true; belief.pinned = true; }
  if (belief.status !== 'disbelieved') belief.status = judgeBelief(npc, belief, teller);
  // Conflicting versions of the same event raise suspicion.
  if (isNew && claim.event_id) {
    const other = npc.beliefs.find((b) => b.claim_id !== claim.id && world.claims[b.claim_id]?.event_id === claim.event_id);
    if (other && world.claims[other.claim_id].text !== claim.text) npc.emotions.suspicion = clamp(npc.emotions.suspicion + 1, 0, 5);
  }
  return { belief, isNew };
}

// ---- Claim mutation (used by rules mode and by witnesses) -------------------------------------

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
    'One of the homies is on Tenpenny\'s payroll',
    'Ballas and the cops got somebody inside Grove Street',
    'Grove Street is finished, the cops already own it',
  ],
  sec_lance: [
    'Lance Vance plans to sell Tommy out to his old bosses',
    'Somebody in Tommy\'s crew is dealing behind his back',
    'Tommy\'s own people are cutting a deal with the old bosses',
    'Tommy\'s own crew is planning to kill him tonight',
    'Tommy is already dead, they just haven\'t found the body',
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

/** Current ladder level of a fact (0 if unknown). */
function factLevel(fact: string): { base: string; level: number } {
  for (const [base, ladder] of Object.entries(FACT_LADDERS)) {
    const idx = ladder.indexOf(fact);
    if (idx >= 0) return { base, level: idx };
  }
  return { base: fact, level: 0 };
}

export function composeEventText(world: WorldState, subject: string, action: string, facts: string[]): string {
  const who = subject || 'Someone';
  return facts.length ? `${who} ${action}: ${facts.join('; ')}` : `${who} ${action}`;
}

/** Produce the retold version of a claim with `distortion` extra drift. */
export function mutateClaim(world: WorldState, parent: Claim, teller: NPC, distortion: number): Omit<Claim, 'id'> {
  const d = clamp(distortion, 0, 4);
  const totalDistortion = Math.min(4, parent.distortion + d);
  let text = parent.text;
  let facts = parent.facts.slice();
  let names_traitor = parent.names_traitor;
  if (parent.secret && SECRET_LADDERS[parent.secret]) {
    text = SECRET_LADDERS[parent.secret][totalDistortion];
    names_traitor = totalDistortion === 0;
  } else if (parent.event_id) {
    const ev = world.events.find((e) => e.id === parent.event_id);
    // Spread the extra distortion over the facts, one level at a time, starting from a random fact.
    if (facts.length && d > 0) {
      let i = Math.floor(rand(world) * facts.length);
      for (let k = 0; k < d; k++) {
        const { base, level } = factLevel(facts[i]);
        facts[i] = mutateFact(base, level + 1);
        i = (i + 1) % facts.length;
      }
    }
    // Retold claims drop the player's identity unless the teller identified them.
    const subject = parent.about_player && teller.saw_player_at.includes(parent.event_id) ? world.player.name : (d >= 2 ? pick(world, ['Somebody', 'Some folks', 'They say somebody']) : 'Someone');
    text = composeEventText(world, subject, ev?.action ?? 'did something', facts);
  } else if (d > 0) {
    text = `${parent.text}, and worse`;
  }
  return {
    text,
    parent: parent.id,
    teller: teller.id,
    tick: world.tick,
    distortion: totalDistortion,
    secret: parent.secret,
    event_id: parent.event_id,
    about_player: parent.about_player && (teller.saw_player_at.includes(parent.event_id ?? '') || PLAYER_NAMES.some((n) => text.toLowerCase().includes(n))),
    names_traitor,
    severity: Math.min(5, parent.severity + (d >= 3 ? 1 : 0)),
    threatens: parent.threatens.slice(),
    facts,
  };
}

/** Build a child claim from Gemini's own wording. */
export function claimFromText(world: WorldState, parent: Claim, teller: NPC, text: string, distortion: number): Omit<Claim, 'id'> {
  const meta = parent.secret ? world.secret_meta[parent.secret] : null;
  const traitor = meta ? npcById(world, meta.traitor) : undefined;
  const lower = text.toLowerCase();
  return {
    text,
    parent: parent.id,
    teller: teller.id,
    tick: world.tick,
    distortion: Math.min(4, parent.distortion + distortion),
    secret: parent.secret,
    event_id: parent.event_id,
    about_player: parent.about_player && (PLAYER_NAMES.some((n) => lower.includes(n)) || (!!parent.event_id && teller.saw_player_at.includes(parent.event_id))),
    names_traitor: !!traitor && lower.includes(traitor.name.toLowerCase()) && distortion === 0,
    severity: parent.severity,
    threatens: parent.threatens.slice(),
    facts: parent.facts.slice(),
  };
}

export { addClaim };
