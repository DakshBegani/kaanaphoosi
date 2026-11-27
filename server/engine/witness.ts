// Perception: code-only. Turns a player action in a district into witness beliefs.
import { bump } from './emotions';
import { composeEventText, hearClaim, mutateFact } from './guardrails';
import { shuffle, rand } from './rng';
import type { Claim, GameEvent, WorldState } from './types';
import { addClaim, nextId, npcById, npcsIn } from './world';

export interface EventFacts { action: string; victim_id: string | null; severity: number; facts: string[] }

export interface WitnessResult {
  event: GameEvent;
  root: Claim;
  reactions: { npc_id: string; name: string; saw_player: boolean; facts: string[]; claim_id: string; fear: number; anger: number }[];
}

/**
 * Every NPC in the district witnesses the event and catches `observability` facts.
 * observability 1 = one vague, possibly wrong detail; 5 = all facts.
 */
export function witnessEvent(world: WorldState, cluster: string, ef: EventFacts): WitnessResult {
  const event: GameEvent = {
    id: nextId(world, 'e'),
    tick: world.tick,
    cluster,
    action: ef.action,
    victim_id: ef.victim_id,
    severity: ef.severity,
    facts: ef.facts,
    root_claim: '',
  };
  world.events.push(event);
  const victim = ef.victim_id ? npcById(world, ef.victim_id) : undefined;
  const threatens = victim ? [victim.id] : [];

  // The root claim is the truth: what actually happened.
  const root = addClaim(world, {
    text: composeEventText(world, world.player.name, ef.action, ef.facts),
    parent: null,
    teller: 'truth',
    tick: world.tick,
    distortion: 0,
    secret: null,
    event_id: event.id,
    about_player: true,
    names_traitor: false,
    severity: ef.severity,
    threatens,
    facts: ef.facts,
  });
  event.root_claim = root.id;

  const reactions: WitnessResult['reactions'] = [];
  for (const npc of npcsIn(world, cluster)) {
    const obs = npc.traits.observability;
    const sawPlayer = obs >= 3; // low observability cannot identify the player, even as the victim
    let facts: string[];
    if (obs >= 5) facts = ef.facts.slice();
    else {
      facts = shuffle(world, ef.facts).slice(0, Math.min(obs, ef.facts.length));
      if (obs === 1 && facts.length) {
        // One vague, possibly wrong detail.
        facts[0] = mutateFact(facts[0], rand(world) < 0.5 ? 1 : 2);
      }
    }
    const subject = sawPlayer ? world.player.name : 'Someone';
    const claim = addClaim(world, {
      text: composeEventText(world, subject, ef.action, facts),
      parent: root.id,
      teller: 'witness',
      tick: world.tick,
      distortion: obs === 1 ? 1 : 0,
      secret: null,
      event_id: event.id,
      about_player: sawPlayer,
      names_traitor: false,
      severity: ef.severity,
      threatens,
      facts,
    });
    if (sawPlayer) npc.saw_player_at.push(event.id);
    hearClaim(world, npc, claim, 'witness', true);
    bump(npc, 'fear', 2);
    bump(npc, 'excitement', 1);
    if (npc.id === ef.victim_id) bump(npc, 'anger', 3);
    if (ef.severity >= 4) bump(npc, 'fear', 1);
    npc.opinion_of_player = Math.max(-5, npc.opinion_of_player - (sawPlayer ? Math.min(3, ef.severity) : 0));
    if (npc.is_police && sawPlayer) npc.wanted_level = Math.min(5, npc.wanted_level + 1);
    reactions.push({ npc_id: npc.id, name: npc.name, saw_player: sawPlayer, facts, claim_id: claim.id, fear: npc.emotions.fear, anger: npc.emotions.anger });
    world.log.push({ tick: world.tick, npc_id: npc.id, npc_name: npc.name, action: 'event', target: null, line: '', thought: `Witnessed: ${claim.text}`, claim_id: claim.id, source: 'code' });
  }
  return { event, root, reactions };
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
