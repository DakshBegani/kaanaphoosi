// Rules-only mode: a Utility AI baseline. Same perception, beliefs and allowed actions as agents mode;
// only the decision-maker differs. Lines are fixed templates, so the toggle shows what Gemini adds.
import { distortionCap, edgeUsed, tellableBeliefs, trustIn, type AllowedAction } from './guardrails';
import { rand } from './rng';
import { clamp, type Decision, type NPC, type WorldState } from './types';
import { eraOf, npcById } from './world';

const LINES: Record<string, Record<'1899' | '1986' | '1992', string>> = {
  call_police: { '1899': 'Sheriff, I have something to report.', '1986': 'Officer, I need to report something.', '1992': 'Yo, officer, I got something to report.' },
  confront_player: { '1899': 'You. I know what you did.', '1986': 'Hey, pal. I know what you did.', '1992': 'Ey, I know what you did.' },
  blackmail_player: { '1899': 'I know what you did. It will cost you.', '1986': 'I know what you did. Pay up and I forget.', '1992': 'I know what you did. Pay me and I forget.' },
  investigate: { '1899': 'What do you know about all this?', '1986': 'So what do you know about all this?', '1992': 'What you know about all this?' },
  tell: { '1899': 'Listen here. {claim}', '1986': 'Listen to this. {claim}', '1992': 'Check it. {claim}' },
  warn: { '1899': 'Watch yourself. {claim}', '1986': 'Watch your back. {claim}', '1992': 'Watch your back, homie. {claim}' },
};

function reportable(world: WorldState, npc: NPC, copId: string): { claim_id: string; severity: number } | null {
  const cop = npcById(world, copId);
  for (const b of tellableBeliefs(npc)) {
    const c = world.claims[b.claim_id];
    if (!c || c.severity < 2 || !c.event_id) continue;
    if (cop && cop.id !== npc.id && edgeUsed(world, c.root_id, npc.id, cop.id)) continue; // already reported this story
    if (cop && cop.id === npc.id) {
      // Police "file" a report once per story: only a fresh, not-yet-believed version counts.
      if (b.tick_heard < world.tick - 1) continue;
      if (npc.beliefs.some((o) => o.root_id === c.root_id && o.status === 'believed' && o.claim_id !== c.id)) continue;
    }
    return { claim_id: c.id, severity: c.severity };
  }
  return null;
}

interface Scored { action: Decision['action']; target: string | null; claim_id: string | null; utility: number; why: string }

/** Score every allowed action with normalised utility curves and pick the argmax (plus seeded noise). */
export function fallbackDecision(world: WorldState, npc: NPC, allowed: AllowedAction[]): Decision {
  const t = npc.traits;
  const e = npc.emotions;
  const era = eraOf(npc.cluster);
  const options: Scored[] = [];
  const has = (a: string) => allowed.find((x) => x.action === a);

  const cop = has('call_police');
  if (cop) {
    const r = reportable(world, npc, cop.targets![0]);
    if (r) options.push({ action: 'call_police', target: cop.targets![0], claim_id: r.claim_id, utility: (t.vigilance + e.anger) / 10 + (r.severity >= 3 ? 0.2 : 0), why: 'vigilance+anger' });
  }
  if (has('confront_player')) options.push({ action: 'confront_player', target: null, claim_id: null, utility: (t.temperament + e.anger) / 10 - 0.15 * (e.fear / 5), why: 'temperament+anger-fear' });
  const tell = has('tell');
  if (tell?.claims) {
    for (const [cid, targets] of Object.entries(tell.claims)) {
      const root = world.claims[cid]?.root_id;
      for (const v of targets) {
        const trust = trustIn(world, npc, v);
        const tn = npcById(world, v)!;
        // News value: telling someone (or a whole district) that has not heard the story yet.
        const heard = tn.beliefs.some((b) => b.root_id === root);
        const districtHeard = world.npcs.some((n) => n.cluster === tn.cluster && n.beliefs.some((b) => b.root_id === root));
        const novelty = (heard ? 0 : 0.1) + (districtHeard ? 0 : 0.15);
        // Criminal-minded NPCs do not gossip to the police about anything that is not a plain crime report.
        const copPenalty = tn.is_police && t.criminality >= 3 && !world.claims[cid]?.event_id ? 0.3 : 0;
        options.push({ action: 'tell', target: v, claim_id: cid, utility: ((t.gossip + e.excitement) / 10) * (0.5 + 0.5 * (trust / 5)) + novelty - copPenalty, why: heard ? 'gossip+excitement x trust' : 'gossip x trust + news value' });
      }
    }
  }
  const warn = has('warn');
  if (warn) {
    for (const v of warn.targets!) {
      const claim = tellableBeliefs(npc).find((b) => world.claims[b.claim_id]?.threatens.includes(v) && !edgeUsed(world, b.root_id, npc.id, v));
      if (claim) options.push({ action: 'warn', target: v, claim_id: claim.claim_id, utility: (t.loyalty / 5) * (trustIn(world, npc, v) / 5), why: 'loyalty x trust' });
    }
  }
  if (has('blackmail_player')) {
    const b = npc.beliefs.filter((b) => world.claims[b.claim_id]?.accused_id === 'player').sort((a, b) => b.strength - a.strength)[0];
    if (b) options.push({ action: 'blackmail_player', target: null, claim_id: b.claim_id, utility: (t.criminality / 5) * b.strength, why: 'criminality x belief' });
  }
  const inv = has('investigate');
  if (inv) {
    // Ask whoever holds the freshest story.
    const target = inv.targets!.map((id) => npcById(world, id)!).sort((a, b) => Math.max(0, ...b.beliefs.map((x) => x.last_heard)) - Math.max(0, ...a.beliefs.map((x) => x.last_heard)))[0];
    options.push({ action: 'investigate', target: target.id, claim_id: null, utility: (e.suspicion + (5 - t.credulity)) / 10, why: 'suspicion+skepticism' });
  }
  options.push({ action: 'stay_quiet', target: null, claim_id: null, utility: 0.35 + 0.1 * (e.fear / 5), why: 'baseline' });

  let best = options[0];
  let bestScore = -1;
  for (const o of options) {
    const score = o.utility + rand(world) * 0.05;
    if (score > bestScore) { bestScore = score; best = o; }
  }

  const d: Decision = { npc_id: npc.id, action: best.action, target: best.target, claim_id: best.claim_id, new_claim: null, accused_id: null, distortion: null, line: '', thought: `Rules: ${best.why} = ${best.utility.toFixed(2)}`, belief_updates: [], emotion_deltas: {} };
  const claim = best.claim_id ? world.claims[best.claim_id] : undefined;
  if (best.action === 'tell') d.distortion = clamp(t.gossip - t.observability, 0, distortionCap(npc));
  if (best.action !== 'stay_quiet') d.line = (LINES[best.action]?.[era] ?? '').replace('{claim}', claim?.text ?? '');
  return d;
}

/** Rules-mode belief judgement for claims heard last tick: credulity + trust >= 6 believes, else doubts. */
export function fallbackBeliefs(world: WorldState, npc: NPC): Decision['belief_updates'] {
  const out: Decision['belief_updates'] = [];
  for (const b of npc.beliefs) {
    if (b.judged || b.saw || b.last_heard !== world.tick - 1) continue;
    const teller = b.sources[b.sources.length - 1];
    out.push({ claim_id: b.claim_id, verdict: npc.traits.credulity + trustIn(world, npc, teller) >= 6 ? 'believe' : 'doubt', reason: 'Rules: credulity + trust' });
  }
  return out;
}
