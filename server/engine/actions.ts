// Player actions: rob (event), talk, bribe, threaten, silence, interrogate.
import { bump, moodWords, traitWords } from './emotions';
import { hearClaim, susceptibility } from './guardrails';
import { rand } from './rng';
import { checkExposure } from './tick';
import { BELIEVE_AT, labelOf, type Claim, type NPC, type RevealLevel, type WorldState } from './types';
import { readEventFallback, witnessEvent, type EventFacts, type WitnessResult } from './witness';
import { addClaim, clusterById, eraOf, getBelief, npcById, npcsIn, policeOf } from './world';
import type { TalkContext, TalkResult } from '../gemini';

export type ReadEventFn = (ctx: { seed: number; tick: number; district: string; people: { id: string; name: string; role: string }[]; text: string }) => Promise<EventFacts | null>;
export type TalkFn = (ctx: TalkContext) => Promise<TalkResult | null>;

export interface ActResult {
  ok: boolean;
  npc_id: string;
  action: string;
  outcome: string;
  reply: string;
  mood: string;
  convinced?: number | null;
  convinced_raw?: number | null;
  revealed?: RevealLevel;
  max_reveal?: RevealLevel;
  player_claim?: string | null;
  learned_claim?: Claim | null;
  player_options?: string[];
  source: 'gemini' | 'rules';
  exposed: string[];
}

export type OpeningKind = 'approach' | 'police_stop' | 'confront';

function remember(npc: NPC, line: string) {
  if (!line) return;
  npc.recent_lines = [...(npc.recent_lines ?? []), line].slice(-5);
}

/** How the NPC opens a conversation, built from real state so Gemini never has to invent the context. */
function openingText(world: WorldState, npc: NPC, kind: OpeningKind): string {
  const about = npc.beliefs.filter((b) => b.status !== 'disbelieved').map((b) => world.claims[b.claim_id]).filter((c) => c && c.accused_id === 'player');
  const saw = npc.saw_player_at.length > 0;
  const freshest = about.sort((a, b) => b.tick - a.tick)[0];
  if (kind === 'police_stop') {
    const basis = saw ? 'you watched the player do it with your own eyes' : freshest ? `you are acting on reports: "${freshest.text}" (told to you by ${npc.beliefs.find((b) => b.claim_id === freshest.id)?.sources.map((s) => npcById(world, s)?.name ?? s).join(', ')})` : 'you have a bad feeling about this stranger';
    return `You are the law here and you just stopped the player in the street. Wanted level ${npc.wanted_level} of 5. ${basis}. Open with what you want from them: ${saw ? 'you are arresting or drawing on them, no questions' : 'you demand an explanation and watch their reaction'}.`;
  }
  if (kind === 'confront') {
    return `You just walked up to the player to confront them${freshest ? ` about this: "${freshest.text}"` : ''}. Say what you came to say, in your own words, with your mood showing.`;
  }
  return `The player walks up to you${freshest ? `. You hold this against them: "${freshest.text}"` : ''}. Greet or challenge them the way someone with your traits and mood would, and hint at what is on your mind.`;
}

// ---- Rob / free-form event ----------------------------------------------------------------------
export async function playerEvent(world: WorldState, text: string, readEvent: ReadEventFn, opts: { occluded?: string[] } = {}): Promise<WitnessResult & { facts: EventFacts; source: 'gemini' | 'rules'; cash_delta: number }> {
  const cluster = world.player.cluster;
  const here = npcsIn(world, cluster);
  let facts: EventFacts | null = null;
  let source: 'gemini' | 'rules' = 'rules';
  try {
    facts = await readEvent({ seed: world.seed, tick: world.tick, district: clusterById(world, cluster).name, people: here.map((n) => ({ id: n.id, name: n.name, role: n.role })), text });
    if (facts) {
      source = 'gemini';
      if (facts.victim_id && !here.some((n) => n.id === facts!.victim_id)) facts.victim_id = null;
      // The scripted robbery always carries its canonical facts so the rumour ladder works.
      if (/rob|brief ?case|office/i.test(text) && cluster === world.demo_event.cluster) { facts.facts = world.demo_event.facts.slice(); facts.action = world.demo_event.action; facts.victim_id ??= 'ken'; facts.severity = Math.max(3, facts.severity); }
    }
  } catch { facts = null; }
  if (!facts) facts = readEventFallback(world, cluster, text);
  const res = witnessEvent(world, cluster, facts, { occluded: opts.occluded });
  let cash_delta = 0;
  if (/rob|brief ?case|steal|stole|took/i.test(facts.action) && facts.severity >= 2) {
    cash_delta = facts.severity >= 3 ? 1500 : 200;
    world.player.cash += cash_delta;
  }
  if (facts.severity >= 4) {
    const cop = policeOf(world, cluster);
    if (cop) {
      const report = addClaim(world, {
        root_id: res.root.root_id,
        text: `${res.reactions.some((r) => r.saw_player) ? world.player.name : 'A suspect'} ${facts.action}`,
        parent: res.root.id,
        teller: 'witness',
        tick: world.tick,
        distortion: 0,
        secret: null,
        accused_id: 'player',
        event_id: res.event.id,
        severity: facts.severity,
        threatens: [],
        facts: facts.facts,
      });
      const { belief } = hearClaim(world, cop, report, 'witness', true, 0.75);
      belief.strength = Math.max(belief.strength, BELIEVE_AT);
      belief.status = 'believed';
      cop.wanted_level = Math.min(5, Math.max(cop.wanted_level + (facts.severity >= 5 ? 3 : 2), 2));
      cop.chasing_player = true;
      bump(cop, 'suspicion', 2);
      bump(cop, 'anger', 2);
    }
  }
  world.log.push({ tick: world.tick, npc_id: 'player', npc_name: world.player.name, action: 'player', target: facts.victim_id, line: facts.action, thought: facts.facts.join('; '), claim_id: res.root.id, source });
  return { ...res, facts, source, cash_delta };
}

// ---- helpers ------------------------------------------------------------------------------------
function requireNpc(world: WorldState, id: string): NPC {
  const n = npcById(world, id);
  if (!n || !n.alive) throw new Error(`npc ${id} not available`);
  return n;
}

function claimsAboutPlayer(world: WorldState, npc: NPC): Claim[] {
  return npc.beliefs.map((b) => world.claims[b.claim_id]).filter((c) => c && c.accused_id === 'player');
}

function freshestClaim(world: WorldState, npc: NPC, claimId?: string | null): Claim | undefined {
  if (claimId && getBelief(npc, claimId)) return world.claims[claimId];
  const b = npc.beliefs.filter((b) => b.status !== 'disbelieved').sort((a, b) => b.last_heard - a.last_heard)[0];
  return b ? world.claims[b.claim_id] : undefined;
}

const leanedOn = (npc: NPC, level: number) => npc.bribed || npc.threatened || npc.convinced_level >= level;

/**
 * max_reveal, computed in code before any prompt is built:
 *   truth  if the NPC holds the secret and was bribed, threatened or convinced >= 4
 *   source if the NPC heard it from someone and was bribed, threatened or convinced >= 3
 *   none   otherwise
 */
export function maxReveal(world: WorldState, npc: NPC, claim: Claim | undefined): RevealLevel {
  if (!claim) return 'none';
  if (claim.secret && npc.secrets.includes(claim.secret) && leanedOn(npc, 4)) return 'truth';
  const b = getBelief(npc, claim.id);
  if (b && b.sources.some((s) => s !== 'witness' && s !== 'seed' && s !== 'truth') && leanedOn(npc, 3)) return 'source';
  return 'none';
}

function revealText(world: WorldState, npc: NPC, claim: Claim | undefined, level: RevealLevel): string {
  if (!claim) return 'nothing new';
  if (level === 'truth') {
    const s = world.secrets.find((s) => s.id === claim.secret);
    return s ? `the truth: "${s.truth}"` : 'nothing new';
  }
  if (level === 'source') {
    const b = getBelief(npc, claim.id)!;
    const src = b.sources.filter((s) => s !== 'witness').map((s) => npcById(world, s)?.name ?? s);
    return `who told you: ${src.join(' and ')}`;
  }
  return 'nothing new';
}

/** Build the Call 3 context with the prompt projection applied for `max`. */
function talkContext(world: WorldState, npc: NPC, situation: string, message: string, claim: Claim | undefined, max: RevealLevel): TalkContext {
  const beliefs = npc.beliefs.filter((b) => b.status !== 'disbelieved').sort((a, b) => b.last_heard - a.last_heard).slice(0, 3)
    .map((b) => {
      const c = world.claims[b.claim_id];
      const who = max === 'none' ? '' : `, told by ${b.sources.filter((s) => s !== 'witness').map((s) => npcById(world, s)?.name ?? s).join(' and ') || 'nobody'}`;
      return `${c?.text} (${b.status}${b.saw ? ', saw it myself' : who})`;
    });
  return {
    seed: world.seed, tick: world.tick, name: npc.name, role: npc.role, district: clusterById(world, npc.cluster).name, era: eraOf(npc.cluster),
    traitWords: traitWords(npc.traits), moodWords: moodWords(npc), opinion: npc.opinion_of_player,
    beliefs, situation, revealText: revealText(world, npc, claim, max), maxReveal: max, message,
    npcIds: world.npcs.filter((n) => n.alive).map((n) => n.id),
    recentLines: npc.recent_lines ?? [],
    people: world.npcs.filter((n) => n.alive && n.id !== npc.id).map((n) => `${n.name} (${n.role})`),
  };
}

const REVEAL_RANK: Record<RevealLevel, number> = { none: 0, source: 1, truth: 2 };

/** Run Call 3 (or the mock), enforce the reveal cap and the anti-sycophancy cap, apply any reveal. */
async function converse(world: WorldState, npc: NPC, situation: string, message: string, claim: Claim | undefined, talkFn: TalkFn, kind: string, opening?: string): Promise<ActResult> {
  const max = maxReveal(world, npc, claim);
  const ctx = talkContext(world, npc, situation, message, claim, max);
  if (opening) ctx.opening = opening;
  let r: TalkResult | null = null;
  let source: 'gemini' | 'rules' = 'rules';
  try { r = await talkFn(ctx); if (r) source = 'gemini'; } catch { r = null; }
  if (!r) r = mockTalk(world, npc, message, claim, max, kind);
  // Guardrail 1: never reveal more than the code allows (second layer behind the prompt projection).
  if (REVEAL_RANK[r.revealed] > REVEAL_RANK[max]) r = { ...r, reply: neutralLine(npc), revealed: max };
  // Guardrail 2: a direct witness cannot be talked out of what they saw: convinced <= round(5 * (1 - certainty)).
  const convinced_raw = r.convinced ?? null;
  if (r.convinced != null && r.player_claim && isExcuse(message)) {
    const seen = npc.beliefs.filter((b) => b.saw && world.claims[b.claim_id]?.accused_id === 'player');
    if (seen.length) {
      const cap = Math.round(5 * (1 - Math.max(...seen.map((b) => b.witness_certainty))));
      r = { ...r, convinced: Math.min(r.convinced, cap) };
    }
  }
  let learned: Claim | null = null;
  if (r.revealed === 'truth' && claim?.secret) learned = learnTruth(world, npc, claim);
  else if (r.revealed === 'source' && claim) {
    const b = getBelief(npc, claim.id)!;
    const srcId = b.sources.find((s) => s !== 'witness');
    if (srcId) {
      if (!world.player.known.includes(claim.id)) world.player.known.push(claim.id);
      learned = { ...claim, text: `${npc.name} heard "${claim.text}" from ${npcById(world, srcId)?.name ?? srcId}` };
    }
  }
  npc.mood = r.mood;
  npc.last_line = r.reply;
  remember(npc, r.reply);
  world.log.push({ tick: world.tick, npc_id: npc.id, npc_name: npc.name, action: 'player', target: 'player', line: r.reply, thought: `${kind}: ${situation}${r.convinced != null ? `, convinced ${r.convinced}` : ''}${r.revealed !== 'none' ? `, revealed ${r.revealed}` : ''}`, claim_id: claim?.id ?? null, source });
  return { ok: true, npc_id: npc.id, action: kind, outcome: situation, reply: r.reply, mood: r.mood, convinced: r.convinced ?? null, convinced_raw, revealed: r.revealed, max_reveal: max, player_claim: r.player_claim ?? null, learned_claim: learned, player_options: r.player_options ?? [], source, exposed: [] };
}

/** Short in-world lines for a situation (barks, reactions). Rules mode gets one plain line. */
export async function npcLines(world: WorldState, npcId: string, situation: string, n: number, salt: number, linesFn: (ctx: Parameters<typeof import('../gemini').lines>[0]) => Promise<string[] | null>): Promise<{ lines: string[]; source: 'gemini' | 'rules' }> {
  const npc = requireNpc(world, npcId);
  const ctx = talkContext(world, npc, situation, '', undefined, 'none');
  let out: string[] | null = null;
  try { out = await linesFn({ seed: world.seed, salt, name: npc.name, role: npc.role, district: ctx.district, era: ctx.era, traitWords: ctx.traitWords, moodWords: ctx.moodWords, beliefs: ctx.beliefs, situation, recentLines: npc.recent_lines ?? [], people: ctx.people, n }); } catch { out = null; }
  if (out && out.length) { remember(npc, out[0]); return { lines: out, source: 'gemini' }; }
  return { lines: [neutralLine(npc)], source: 'rules' };
}

function isExcuse(message: string): boolean {
  return /\b(i was|wasn't me|wasn't|didn't|not me|never|someone else|ask )\b/i.test(message);
}

function learnTruth(world: WorldState, npc: NPC, claim: Claim): Claim {
  const meta = world.secret_meta[claim.secret!];
  const secret = world.secrets.find((s) => s.id === claim.secret)!;
  let truth = Object.values(world.claims).find((c) => c.secret === claim.secret && c.accused_id === meta.traitor && c.distortion === 0 && c.teller === npc.id);
  if (!truth) {
    truth = addClaim(world, { root_id: claim.root_id, text: secret.truth, parent: claim.id, teller: npc.id, tick: world.tick, distortion: 0, secret: claim.secret, accused_id: meta.traitor, event_id: null, severity: 4, threatens: meta?.threatens ?? [], facts: [] });
  }
  if (!world.player.known.includes(truth.id)) world.player.known.push(truth.id);
  return truth;
}

function neutralLine(npc: NPC): string {
  const era = eraOf(npc.cluster);
  return era === '1899' ? "I ain't got nothing more to say on that." : era === '1986' ? "That's all I know, pal. Seriously." : "That's all I got, man. For real.";
}

/** The truth claim the player knows that this message refers to (by the traitor's name), if any. */
function truthClaimIn(world: WorldState, message: string): Claim | undefined {
  const lower = message.toLowerCase();
  return world.player.known.map((id) => world.claims[id]).find((c) => {
    if (!c || !c.secret || c.distortion !== 0 || !c.accused_id || c.accused_id === 'player') return false;
    const name = npcById(world, c.accused_id)?.name.toLowerCase() ?? '';
    return lower.includes(name) || lower.includes(name.split(' ')[0]);
  });
}

// ---- Mock Call 3 (rules-only persuasion judge) -------------------------------------------------
function mockTalk(world: WorldState, npc: NPC, message: string, claim: Claim | undefined, max: RevealLevel, kind: string): TalkResult {
  const era = eraOf(npc.cluster);
  const e = npc.emotions;
  const mood: TalkResult['mood'] = e.fear >= 3 ? 'scared' : e.anger >= 3 ? 'angry' : e.suspicion >= 3 ? 'suspicious' : npc.traits.temperament <= 2 ? 'nervous' : npc.opinion_of_player < 0 ? 'suspicious' : 'friendly';
  const lower = message.toLowerCase();
  let convinced: number | null = null;
  let player_claim: string | null = null;
  let accused_id: string | null = null;
  let reply = '';
  let revealed: RevealLevel = 'none';

  if (kind === 'interrogate') {
    if (max === 'truth') {
      const s = world.secrets.find((s) => s.id === claim!.secret)!;
      reply = era === '1899' ? `Fine. You want it straight? ${s.truth}. Now leave me be.` : `Alright, alright. ${s.truth}. You happy now?`;
      revealed = 'truth';
    } else if (max === 'source') {
      const b = getBelief(npc, claim!.id)!;
      const src = b.sources.filter((s) => s !== 'witness').map((s) => npcById(world, s)?.name ?? s).join(' and ');
      reply = era === '1899' ? `Weren't my words. I heard it from ${src}.` : era === '1986' ? `Hey, don't look at me. ${src} told me, okay?` : `Man, I heard that from ${src}. Ask them.`;
      revealed = 'source';
    } else {
      reply = neutralLine(npc);
    }
  } else if (kind === 'bribe' || kind === 'threaten') {
    reply = situationLine(npc, kind === 'bribe' ? (npc.bribed ? 'bribe accepted' : 'bribe refused') : npc.threatened ? 'threat worked' : npc.emotions.anger >= 3 ? 'threat failed' : 'threat ignored');
  } else {
    const isClaim = /\b(i was|wasn't me|wasn't|didn't|not me|ask |i heard|they say|is working|is informing|is a rat|is the rat|sold|selling|plans to|told me)\b/.test(lower) || lower.length > 20;
    if (isClaim && message.trim()) {
      player_claim = message.trim();
      const truth = truthClaimIn(world, message);
      const namesTrusted = Object.entries(npc.trusts).some(([id, t]) => t >= 3 && lower.includes((npcById(world, id)?.name.split(' ')[0] ?? '').toLowerCase()));
      if (truth) { convinced = Math.min(5, 3 + (npc.opinion_of_player >= 0 ? 1 : 0)); accused_id = truth.accused_id; }
      else convinced = Math.max(0, Math.min(5, npc.traits.credulity + (namesTrusted ? 1 : 0) + (npc.opinion_of_player > 0 ? 1 : 0) - (e.suspicion >= 3 ? 1 : 0)));
      if (convinced >= 3) reply = era === '1899' ? "Well... reckon that squares with what I know. Alright." : era === '1986' ? "Okay, okay. That checks out, I guess. Fine." : "Aight, that adds up. We cool.";
      else reply = era === '1899' ? "That's a tall tale, friend. I saw what I saw." : era === '1986' ? "You expect me to buy that? I saw you, pal." : "Man, I seen you. Don't play me.";
    } else {
      reply = era === '1899' ? "Howdy. Something on your mind?" : era === '1986' ? "Hey. What do you want?" : "Sup. What you need?";
    }
  }
  const player_options = kind === 'talk' ? ["Wasn't me. I just got here.", 'Who told you that?', "Let's say I know something. What's it worth?"] : [];
  return { reply, mood, convinced, player_claim, accused_id, revealed, player_options };
}

function situationLine(npc: NPC, situation: string): string {
  const era = eraOf(npc.cluster);
  const t: Record<string, Record<string, string>> = {
    'bribe accepted': { '1899': 'Well now. I believe my memory just went hazy.', '1986': "Pleasure doing business. I didn't see a thing.", '1992': "Aight, aight. I ain't seen nothing." },
    'bribe refused': { '1899': "Keep your money. I ain't for sale.", '1986': "Get that out of my face. I'm not for sale.", '1992': 'Nah, man. Keep your money.' },
    'threat worked': { '1899': "Easy, easy! Put it away. I'll keep my mouth shut.", '1986': 'Whoa, whoa! Okay! I never saw you, alright?', '1992': "Chill, chill! I ain't saying nothing, I swear." },
    'threat failed': { '1899': 'You pull that on me? Big mistake, friend.', '1986': "You point that at me? You're dead, you hear me?", '1992': 'Oh you wanna go? You just made a big mistake.' },
    'threat ignored': { '1899': "You ain't gonna shoot. Go on, get.", '1986': "You're not gonna shoot me. Beat it.", '1992': "You ain't gonna do nothing. Step off." },
  };
  return t[situation]?.[era] ?? neutralLine(npc);
}

// ---- Player actions -----------------------------------------------------------------------------
export async function talkTo(world: WorldState, npcId: string, message: string, talkFn: TalkFn, openingKind?: OpeningKind): Promise<ActResult> {
  const npc = requireNpc(world, npcId);
  const claim = freshestClaim(world, npc);
  if (!message.trim()) {
    // The NPC opens the conversation: no claim to judge, just an in-character opening with reply options.
    return converse(world, npc, openingKind === 'police_stop' ? 'you stopped the player' : openingKind === 'confront' ? 'you are confronting the player' : 'the player walks up to you', '', claim, talkFn, 'talk', openingText(world, npc, openingKind ?? 'approach'));
  }
  const truthShown = truthClaimIn(world, message);
  const situation = truthShown
    ? `the player talks to you and repeats, word for word, what ${npcById(world, truthShown.teller)?.name ?? 'someone'} confessed to them: "${truthShown.text}". That is hard evidence, weigh it seriously`
    : 'the player talks to you';
  const res = await converse(world, npc, situation, message, claim, talkFn, 'talk');
  if (res.convinced != null && res.player_claim) {
    const lam = susceptibility(npc);
    if (res.convinced >= 3) {
      // The player's claim joins their beliefs; if it is the truth the player learned, it stays symbol-grounded.
      const truth = truthClaimIn(world, message) ?? truthClaimIn(world, res.player_claim);
      const pc = addClaim(world, {
        root_id: truth?.root_id, text: truth ? truth.text : res.player_claim, parent: truth ? truth.id : null,
        teller: 'player', tick: world.tick, distortion: 0, secret: truth?.secret ?? null,
        accused_id: truth?.accused_id ?? null, event_id: null, severity: truth ? 4 : 1, threatens: truth?.threatens ?? [], facts: [],
      });
      const { belief } = hearClaim(world, npc, pc, 'player');
      belief.strength = Math.max(belief.strength, 0.5 + res.convinced / 10);
      belief.status = labelOf(belief.strength);
      belief.judged = true;
      belief.reason = `Convinced by the player (${res.convinced}/5)`;
      npc.opinion_of_player = Math.min(5, npc.opinion_of_player + 1);
      npc.convinced_level = Math.max(npc.convinced_level, res.convinced);
      // An excuse weakens what they heard about the player (never what they saw): FJ step toward s = 1 - convinced/5.
      if (!truth && isExcuse(message)) {
        for (const b of npc.beliefs) {
          const c = world.claims[b.claim_id];
          if (c?.accused_id === 'player' && !b.saw) { b.strength = (1 - lam) * b.strength + lam * (1 - res.convinced / 5); b.status = labelOf(b.strength); }
        }
      }
      // Convincing a police officer with a plausible alibi drops active pursuit/wanted heat.
      if (npc.is_police) {
        npc.wanted_level = Math.max(0, npc.wanted_level - 2);
        if (npc.wanted_level === 0) npc.chasing_player = false;
      }
      res.exposed = checkExposure(world);
    } else if (res.convinced <= 1 || (isExcuse(message) && npc.saw_player_at.length)) {
      // A lie the NPC can disprove (or an excuse to someone who watched the player do it).
      bump(npc, 'suspicion', 2);
      npc.opinion_of_player = Math.max(-5, npc.opinion_of_player - 2);
      if (npc.is_police) {
        npc.wanted_level = Math.min(5, Math.max(npc.wanted_level + 1, 3));
        npc.chasing_player = true;
      }
    }
  }
  return res;
}

export async function bribe(world: WorldState, npcId: string, amount: number | undefined, talkFn: TalkFn): Promise<ActResult> {
  const npc = requireNpc(world, npcId);
  const cost = Math.max(50, Math.round(amount ?? 200));
  if (world.player.cash < cost) {
    return { ok: false, npc_id: npc.id, action: 'bribe', outcome: 'not enough cash', reply: '', mood: npc.mood, source: 'rules', exposed: [] };
  }
  const claim = freshestClaim(world, npc);
  if (npc.traits.criminality >= 3) {
    world.player.cash -= cost;
    npc.bribed = true;
    npc.opinion_of_player = Math.min(5, npc.opinion_of_player + 1);
    bump(npc, 'excitement', 1);
    if (npc.is_police) {
      npc.wanted_level = 0;
      npc.chasing_player = false;
    }
    // Retract: drop what they held against the player and spread a "nothing happened" version next tick.
    const about = claimsAboutPlayer(world, npc);
    for (const c of about) {
      const b = getBelief(npc, c.id)!;
      b.strength = 0.1; b.status = 'disbelieved';
      if (!npc.silent_on.includes(c.root_id)) npc.silent_on.push(c.root_id);
    }
    if (about.length) {
      const ev = world.events.find((e) => e.id === about[0].event_id);
      const nothing = addClaim(world, { text: `Nothing really happened${ev ? ` at the ${ev.action.replace(/^robbed /, '')}` : ''}, people are exaggerating`, parent: about[0].id, teller: npc.id, tick: world.tick, distortion: 0, secret: null, accused_id: null, event_id: about[0].event_id, severity: 0, threatens: [], facts: [] });
      // The cover story gets its own root so the silence on the real story does not mute it.
      nothing.root_id = nothing.id;
      const { belief } = hearClaim(world, npc, nothing, npc.id);
      belief.root_id = nothing.id; belief.strength = 0.9; belief.status = 'believed'; belief.pinned = true; belief.judged = true;
    }
    return converse(world, npc, 'bribe accepted', '', claim, talkFn, 'bribe');
  }
  bump(npc, 'anger', 1);
  npc.opinion_of_player = Math.max(-5, npc.opinion_of_player - 1);
  if (npc.traits.vigilance >= 3) {
    const c = addClaim(world, { text: `${world.player.name} tried to bribe ${npc.name} with $${cost}`, parent: null, teller: 'witness', tick: world.tick, distortion: 0, secret: null, accused_id: 'player', event_id: null, severity: 2, threatens: [], facts: [`offered $${cost}`] });
    hearClaim(world, npc, c, 'witness', true, 1);
    bump(npc, 'suspicion', 1);
  }
  return converse(world, npc, 'bribe refused', '', claim, talkFn, 'bribe');
}

export async function threaten(world: WorldState, npcId: string, talkFn: TalkFn): Promise<ActResult> {
  const npc = requireNpc(world, npcId);
  const t = npc.traits;
  const claim = freshestClaim(world, npc);
  const works = npc.emotions.fear >= 4 || (t.temperament <= 2 && t.loyalty <= 3);
  if (works) {
    npc.threatened = true;
    bump(npc, 'fear', 2);
    npc.opinion_of_player = Math.max(-5, npc.opinion_of_player - 2);
    for (const c of claimsAboutPlayer(world, npc)) if (!npc.silent_on.includes(c.root_id)) npc.silent_on.push(c.root_id);
    return converse(world, npc, 'threat worked', '', claim, talkFn, 'threaten');
  }
  if (t.temperament >= 4) {
    bump(npc, 'anger', 2);
    npc.opinion_of_player = Math.max(-5, npc.opinion_of_player - 3);
    const c = addClaim(world, { text: `${world.player.name} pulled a gun on ${npc.name}`, parent: null, teller: 'witness', tick: world.tick, distortion: 0, secret: null, accused_id: 'player', event_id: null, severity: 4, threatens: [], facts: ['pulled a pistol'] });
    hearClaim(world, npc, c, 'witness', true, 1);
    const cop = policeOf(world, npc.cluster);
    if (cop && cop.id !== npc.id) {
      const { belief } = hearClaim(world, cop, c, npc.id);
      belief.strength = Math.max(belief.strength, BELIEVE_AT); belief.status = 'believed';
    }
    return converse(world, npc, 'threat failed', '', claim, talkFn, 'threaten');
  }
  bump(npc, 'fear', 1);
  bump(npc, 'anger', 1);
  return converse(world, npc, 'threat ignored', '', claim, talkFn, 'threaten');
}

export function silence(world: WorldState, npcId: string): { ok: boolean; witnesses: string[]; event_id: string | null } {
  const npc = requireNpc(world, npcId);
  npc.alive = false;
  npc.chasing_player = false;
  const cluster = npc.cluster;
  for (const n of npcsIn(world, cluster)) bump(n, 'fear', 3);
  const res = witnessEvent(
    world,
    cluster,
    { action: `gunned down ${npc.name} in the street`, victim_id: null, severity: 5, facts: ['gunshot echoed down the block', 'armed shooter in dark clothes', `${npc.name} was shot dead`] },
    { at: npc.position },
  );
  // Police in the district hear the gunshot / witness screams and immediately start pursuing to question or arrest!
  const cop = policeOf(world, cluster);
  if (cop && cop.alive) {
    const sawShooter = res.reactions.some((r) => r.saw_player);
    const report = addClaim(world, {
      root_id: res.root.root_id,
      text: `${sawShooter ? world.player.name : 'A suspect matching your build'} shot ${npc.name} dead`,
      parent: res.root.id,
      teller: 'witness',
      tick: world.tick,
      distortion: 0,
      secret: null,
      accused_id: 'player',
      event_id: res.event.id,
      severity: 5,
      threatens: [],
      facts: [`${npc.name} shot dead`, 'gunshot heard across the district'],
    });
    const { belief } = hearClaim(world, cop, report, 'witness', true, 0.8);
    belief.strength = Math.max(belief.strength, BELIEVE_AT);
    belief.status = 'believed';
    cop.wanted_level = Math.min(5, Math.max(cop.wanted_level + (sawShooter ? 3 : 2), 2));
    cop.chasing_player = true;
    bump(cop, 'suspicion', 3);
    bump(cop, 'anger', 2);
  }
  world.log.push({ tick: world.tick, npc_id: 'player', npc_name: world.player.name, action: 'player', target: npc.id, line: `shot ${npc.name}`, thought: '', claim_id: res.root.id, source: 'rules' });
  return { ok: true, witnesses: res.reactions.map((r) => r.npc_id), event_id: res.event.id };
}

export async function interrogate(world: WorldState, npcId: string, claimId: string | undefined, talkFn: TalkFn): Promise<ActResult> {
  const npc = requireNpc(world, npcId);
  // Prefer a secret-bearing claim when none is specified: that is what interrogation is for.
  let claim = claimId ? freshestClaim(world, npc, claimId) : undefined;
  if (!claim) {
    const secretBelief = npc.beliefs.filter((b) => world.claims[b.claim_id]?.secret).sort((a, b) => b.last_heard - a.last_heard)[0];
    claim = secretBelief ? world.claims[secretBelief.claim_id] : freshestClaim(world, npc);
  }
  if ((!claim || !claim.secret) && npc.secrets.length && leanedOn(npc, 4)) {
    // Holds a secret but no claim about it: a leaned-on traitor can still be made to talk.
    const sid = npc.secrets[0];
    const meta = world.secret_meta[sid];
    claim = addClaim(world, { root_id: `root_${sid}`, text: `${npc.name} knows something about ${npcById(world, meta?.leader ?? '')?.name ?? 'the gang'}`, parent: null, teller: npc.id, tick: world.tick, distortion: 2, secret: sid, accused_id: null, event_id: null, severity: 3, threatens: meta?.threatens ?? [], facts: [] });
    hearClaim(world, npc, claim, 'witness', true, 1);
  }
  const max = maxReveal(world, npc, claim);
  const leverage = npc.bribed ? 'you took the player\'s money and agreed to talk' : npc.threatened ? 'the player has a gun on you and you are too scared to hold back' : npc.convinced_level >= 3 ? 'the player has earned your trust' : 'you owe the player nothing';
  const situation = max === 'none'
    ? `the player interrogates you about "${claim?.text ?? 'what you know'}"; ${leverage}, so you give nothing away`
    : `the player interrogates you about "${claim?.text ?? 'what you know'}"; ${leverage}, so you come clean now and say it plainly in your own words`;
  const press = `Talk. What do you really know about ${claim?.text ? `"${claim.text}"` : 'this'}?`;
  const res = await converse(world, npc, situation, press, claim, talkFn, 'interrogate');
  if (rand(world) < 0.5) bump(npc, 'suspicion', 1);
  return res;
}
