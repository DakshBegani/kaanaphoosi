// Rules-only mode. Deterministic, deliberately flat. Used when MOCK_GEMINI=1, on Gemini error/timeout,
// for any single invalid decision, and when the Agents/Rules toggle is set to Rules.
import { distortionCap, type AllowedAction } from './guardrails';
import { clamp, type Decision, type NPC, type WorldState } from './types';
import { eraOf, getBelief, npcById } from './world';

const LINES: Record<string, Record<'1899' | '1986' | '1992', string>> = {
  call_police: { '1899': 'Sheriff, I have something to report.', '1986': 'Officer, I need to report something.', '1992': 'Yo, officer, I got something to report.' },
  confront_player: { '1899': 'You. I know what you did.', '1986': 'Hey, pal. I know what you did.', '1992': 'Ey, I know what you did.' },
  tell: { '1899': 'Listen here. {claim}', '1986': 'Listen to this. {claim}', '1992': 'Check it. {claim}' },
  warn: { '1899': 'Watch yourself. {claim}', '1986': 'Watch your back. {claim}', '1992': 'Watch your back, homie. {claim}' },
};

function reportable(world: WorldState, npc: NPC, copId: string): string | null {
  const cop = npcById(world, copId);
  for (const b of npc.beliefs.sort((a, b) => b.last_heard - a.last_heard)) {
    if (b.status === 'disbelieved' || npc.silent_on.includes(b.claim_id)) continue;
    const c = world.claims[b.claim_id];
    if (!c || c.severity < 2 || !c.event_id) continue;
    if (cop && cop.id !== npc.id && getBelief(cop, c.id)?.sources.includes(npc.id)) continue; // already reported
    if (cop && cop.id === npc.id && b.tick_heard < world.tick - 1) continue; // police file fresh reports once
    return c.id;
  }
  return null;
}

/** Newest first; among equals, things that happened beat old rumours, and severe beats mild. */
function freshness(world: WorldState, b: { claim_id: string; last_heard: number }): number {
  const c = world.claims[b.claim_id];
  return b.last_heard * 100 + (c?.event_id ? 10 : 0) + (c?.severity ?? 0);
}

function tellable(world: WorldState, npc: NPC, targets: string[]): { claim_id: string; target: string } | null {
  const claims = npc.beliefs.filter((b) => b.status !== 'disbelieved' && !npc.silent_on.includes(b.claim_id))
    .sort((a, b) => freshness(world, b) - freshness(world, a));
  for (const b of claims) {
    const c = world.claims[b.claim_id];
    if (!c) continue;
    // Prefer someone who has not heard any version of this rumour yet.
    const fresh = targets.find((t) => {
      const tn = npcById(world, t)!;
      return !tn.beliefs.some((bb) => {
        const cc = world.claims[bb.claim_id];
        return cc && (cc.id === c.id || (c.event_id && cc.event_id === c.event_id) || (c.secret && cc.secret === c.secret));
      });
    });
    if (fresh) return { claim_id: c.id, target: fresh };
  }
  if (claims.length && targets.length) return { claim_id: claims[0].claim_id, target: targets[0] };
  return null;
}

export function fallbackDecision(world: WorldState, npc: NPC, allowed: AllowedAction[]): Decision {
  const t = npc.traits;
  const era = eraOf(npc.cluster);
  const base: Decision = { npc_id: npc.id, action: 'stay_quiet', target: null, claim_id: null, new_claim: null, distortion: null, line: '', thought: 'Rules: nothing to do', belief_updates: [], emotion_deltas: {} };
  const has = (a: string) => allowed.find((x) => x.action === a);

  const cop = has('call_police');
  if (t.vigilance >= 4 && cop) {
    const claim_id = reportable(world, npc, cop.targets![0]);
    if (claim_id) return { ...base, action: 'call_police', target: cop.targets![0], claim_id, line: LINES.call_police[era], thought: 'Rules: vigilance >= 4' };
  }
  if (t.temperament >= 4 && has('confront_player')) {
    return { ...base, action: 'confront_player', line: LINES.confront_player[era], thought: 'Rules: temperament >= 4' };
  }
  const tell = has('tell');
  if (t.gossip >= 4 && tell) {
    const pickd = tellable(world, npc, tell.targets!);
    if (pickd) {
      const distortion = clamp(t.gossip - t.observability, 0, distortionCap(npc));
      const claim = world.claims[pickd.claim_id];
      return { ...base, action: 'tell', target: pickd.target, claim_id: pickd.claim_id, distortion, line: LINES.tell[era].replace('{claim}', claim.text), thought: 'Rules: gossip >= 4' };
    }
  }
  return base;
}

/** Rules-mode belief judgement for claims heard last tick: credulity + trust >= 6. */
export function fallbackBeliefs(world: WorldState, npc: NPC): Decision['belief_updates'] {
  const out: Decision['belief_updates'] = [];
  for (const b of npc.beliefs) {
    if (b.last_heard !== world.tick - 1 || b.status !== 'heard') continue;
    const teller = b.sources[b.sources.length - 1];
    const trust = npc.trusts[teller] ?? 2;
    out.push({ claim_id: b.claim_id, verdict: npc.traits.credulity + trust >= 6 ? 'believe' : 'doubt', reason: 'Rules: credulity + trust' });
  }
  return out;
}
