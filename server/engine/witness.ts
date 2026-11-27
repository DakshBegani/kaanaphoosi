// Perception: code-only, spatial. An NPC witnesses what it can see or hear from where it stands.
import { bump } from './emotions';
import { composeEventText, hearClaim, mutateFact } from './guardrails';
import { shuffle, rand } from './rng';
import type { Claim, GameEvent, NPC, Vec2, WorldState } from './types';
import { addClaim, dist, nextId, npcById, npcsIn } from './world';

export interface EventFacts { action: string; victim_id: string | null; severity: number; facts: string[] }

export interface WitnessResult {
  event: GameEvent;
  root: Claim;
  reactions: { npc_id: string; name: string; perception: number; certainty: number; saw_player: boolean; facts: string[]; claim_id: string; fear: number; anger: number }[];
  unaware: string[];
}

export const R_SIGHT = 22;

/**
 * Effective perception P in [0,1]:
 *   P = max( occ * (1 - d/R_sight)+ , 0.5 * (1 - d/R_hear)+ ),  R_hear = 30 if severity >= 3 else 12.
 */
export function perception(npc: NPC, at: Vec2, severity: number, occluded: boolean): number {
  const d = dist(npc.position, at);
  const rHear = severity >= 5 ? 68 : severity >= 3 ? 30 : 12;
  const see = occluded ? 0 : Math.max(0, 1 - d / R_SIGHT);
  const hear = 0.55 * Math.max(0, 1 - d / rHear);
  return Math.max(see, hear);
}

/**
 * Every NPC in the district with P > 0 witnesses the event. Certainty c = P * observability/5 and the
 * number of facts caught is k = max(1, round(N * c)). Low certainty means one vague, possibly wrong detail.
 */
export function witnessEvent(world: WorldState, cluster: string, ef: EventFacts, opts: { at?: Vec2; occluded?: string[]; only?: (n: NPC) => boolean } = {}): WitnessResult {
  const at = opts.at ?? world.player.position;
  const event: GameEvent = {
    id: nextId(world, 'e'), tick: world.tick, cluster, position: { ...at }, action: ef.action,
    victim_id: ef.victim_id, severity: ef.severity, facts: ef.facts, root_claim: '',
  };
  world.events.push(event);
  const victim = ef.victim_id ? npcById(world, ef.victim_id) : undefined;
  const threatens = victim ? [victim.id] : [];

  // The root claim is the truth: what actually happened.
  const root = addClaim(world, {
    text: composeEventText(world.player.name, ef.action, ef.facts), parent: null, teller: 'truth', tick: world.tick,
    distortion: 0, secret: null, accused_id: 'player', event_id: event.id, severity: ef.severity, threatens, facts: ef.facts,
  });
  event.root_claim = root.id;

  const reactions: WitnessResult['reactions'] = [];
  const unaware: string[] = [];
  for (const npc of npcsIn(world, cluster)) {
    if (opts.only && !opts.only(npc)) { unaware.push(npc.id); continue; }
    // The victim is at the scene by definition.
    const P = npc.id === ef.victim_id ? 1 : perception(npc, at, ef.severity, opts.occluded?.includes(npc.id) ?? false);
    if (P <= 0) { unaware.push(npc.id); continue; }
    const certainty = P * (npc.traits.observability / 5);
    const N = ef.facts.length;
    const k = Math.max(1, Math.round(N * certainty));
    let facts = shuffle(world, ef.facts).slice(0, Math.min(k, N));
    if (certainty < 0.3 && facts.length) facts = [mutateFact(facts[0], rand(world) < 0.5 ? 1 : 2)];
    const sawPlayer = certainty >= 0.5;
    const claim = addClaim(world, {
      text: composeEventText(sawPlayer ? world.player.name : 'Someone', ef.action, facts), parent: root.id, teller: 'witness',
      tick: world.tick, distortion: certainty < 0.3 ? 1 : 0, secret: null, accused_id: sawPlayer ? 'player' : null,
      event_id: event.id, severity: ef.severity, threatens, facts,
    });
    if (sawPlayer) npc.saw_player_at.push(event.id);
    hearClaim(world, npc, claim, 'witness', true, certainty);
    bump(npc, 'fear', 2);
    bump(npc, 'excitement', 1);
    if (npc.id === ef.victim_id) bump(npc, 'anger', 3);
    if (ef.severity >= 4) bump(npc, 'fear', 1);
    if (sawPlayer) npc.opinion_of_player = Math.max(-5, npc.opinion_of_player - Math.min(3, ef.severity));
    reactions.push({ npc_id: npc.id, name: npc.name, perception: +P.toFixed(2), certainty: +certainty.toFixed(2), saw_player: sawPlayer, facts, claim_id: claim.id, fear: npc.emotions.fear, anger: npc.emotions.anger });
    world.log.push({ tick: world.tick, npc_id: npc.id, npc_name: npc.name, action: 'event', target: null, line: '', thought: `Witnessed (certainty ${certainty.toFixed(2)}): ${claim.text}`, claim_id: claim.id, source: 'code' });
  }
  return { event, root, reactions, unaware };
}

/** Rules-only reading of an event text. Used in MOCK mode or when Call 1 fails. */
export function readEventFallback(world: WorldState, cluster: string, text: string): EventFacts {
  const lower = text.toLowerCase();
  const here = npcsIn(world, cluster);
  const victim = here.find((n) => lower.includes(n.name.toLowerCase()) || lower.includes(n.id) || lower.includes(n.name.split(' ')[0].toLowerCase()));
  const demo = world.demo_event;
  if (/rob|brief ?case|office|steal|stole/.test(lower) && cluster === demo.cluster) {
    const v = victim ?? here.find((n) => n.id === 'ken');
    return { action: demo.action, victim_id: v?.id ?? null, severity: 3, facts: demo.facts.slice() };
  }
  let severity = 1;
  if (/kill|murder|shot|stab/.test(lower)) severity = 5;
  else if (/beat|punch|assault|hit/.test(lower)) severity = 4;
  else if (/rob|mug|hold ?up/.test(lower)) severity = 3;
  else if (/steal|stole|pickpocket|took/.test(lower)) severity = 2;
  return { action: text.trim(), victim_id: victim?.id ?? null, severity, facts: ['one person, alone'] };
}
