// Player actions: rob (event), talk, bribe, threaten, silence, interrogate.
import { bump, moodWords, traitWords } from './emotions';
import { hearClaim } from './guardrails';
import { rand } from './rng';
import { checkExposure } from './tick';
import type { Claim, NPC, WorldState } from './types';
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
  revealed?: 'none' | 'source' | 'truth';
  max_reveal?: 'none' | 'source' | 'truth';
  player_claim?: string | null;
  learned_claim?: Claim | null;
  source: 'gemini' | 'rules';
  exposed: string[];
}

// ---- Rob / free-form event ----------------------------------------------------------------------
export async function playerEvent(world: WorldState, text: string, readEvent: ReadEventFn): Promise<WitnessResult & { facts: EventFacts; source: 'gemini' | 'rules'; cash_delta: number }> {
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
      if (/rob|brief ?case|office/i.test(text) && cluster === world.demo_event.cluster && facts.facts.length < 2) facts.facts = world.demo_event.facts.slice();
    }
  } catch { facts = null; }
  if (!facts) facts = readEventFallback(world, cluster, text);
  const res = witnessEvent(world, cluster, facts);
  let cash_delta = 0;
  if (/rob|brief ?case|steal|stole|took/i.test(facts.action) && facts.severity >= 2) {
    cash_delta = facts.severity >= 3 ? 1500 : 200;
    world.player.cash += cash_delta;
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
  return npc.beliefs.map((b) => world.claims[b.claim_id]).filter((c) => c && c.about_player);
}

function freshestClaim(world: WorldState, npc: NPC, claimId?: string | null): Claim | undefined {
  if (claimId && getBelief(npc, claimId)) return world.claims[claimId];
  const b = npc.beliefs.filter((b) => b.status !== 'disbelieved').sort((a, b) => b.last_heard - a.last_heard)[0];
  return b ? world.claims[b.claim_id] : undefined;
}

/** What interrogation may reveal: truth if they hold the secret and have been leaned on; source if they only heard it. */
export function maxReveal(world: WorldState, npc: NPC, claim: Claim | undefined): 'none' | 'source' | 'truth' {
  if (!claim) return 'none';
  const leaned = npc.bribed || npc.threatened || npc.convinced_level >= 4;
  if (claim.secret && npc.secrets.includes(claim.secret) && leaned) return 'truth';
  const b = getBelief(npc, claim.id);
  if (b && b.sources.some((s) => s !== 'witness' && s !== 'seed' && s !== 'truth')) return 'source';
  return 'none';
}

function revealText(world: WorldState, npc: NPC, claim: Claim | undefined, level: 'none' | 'source' | 'truth'): string {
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

function talkContext(world: WorldState, npc: NPC, situation: string, message: string, claim: Claim | undefined, max: 'none' | 'source' | 'truth'): TalkContext {
  return {
    seed: world.seed, tick: world.tick, name: npc.name, role: npc.role, district: clusterById(world, npc.cluster).name, era: eraOf(npc.cluster),
    traitWords: traitWords(npc.traits), moodWords: moodWords(npc), opinion: npc.opinion_of_player,
    beliefs: npc.beliefs.filter((b) => b.status !== 'disbelieved').sort((a, b) => b.last_heard - a.last_heard).slice(0, 3).map((b) => `${world.claims[b.claim_id]?.text} (${b.status}${b.saw ? ', saw it myself' : ''})`),
    situation, revealText: revealText(world, npc, claim, max), maxReveal: max, message,
  };
}

const REVEAL_RANK = { none: 0, source: 1, truth: 2 };

/** Run Call 3 (or the mock), enforce the reveal cap, and apply the reveal. */
async function converse(world: WorldState, npc: NPC, situation: string, message: string, claim: Claim | undefined, talkFn: TalkFn, kind: string): Promise<ActResult> {
  const max = maxReveal(world, npc, claim);
  const ctx = talkContext(world, npc, situation, message, claim, max);
  let r: TalkResult | null = null;
  let source: 'gemini' | 'rules' = 'rules';
  try { r = await talkFn(ctx); if (r) source = 'gemini'; } catch { r = null; }
  if (!r) r = mockTalk(world, npc, situation, message, claim, max, kind);
  // Guardrail: never reveal more than the code allows.
  if (REVEAL_RANK[r.revealed] > REVEAL_RANK[max]) {
    r = { ...r, reply: neutralLine(npc), revealed: max === 'none' ? 'none' : max };
  }
  let learned: Claim | null = null;
  if (r.revealed === 'truth' && claim?.secret) learned = learnTruth(world, npc, claim);
  else if (r.revealed === 'source' && claim) {
    const b = getBelief(npc, claim.id)!;
    const srcId = b.sources.find((s) => s !== 'witness');
    if (srcId && !world.player.known.includes(claim.id)) world.player.known.push(claim.id);
    learned = srcId ? { ...claim, text: `${npc.name} heard "${claim.text}" from ${npcById(world, srcId)?.name ?? srcId}` } : null;
  }
  npc.mood = r.mood;
  npc.last_line = r.reply;
  world.log.push({ tick: world.tick, npc_id: npc.id, npc_name: npc.name, action: 'player', target: 'player', line: r.reply, thought: `${kind}: ${situation}${r.convinced != null ? `, convinced ${r.convinced}` : ''}`, claim_id: claim?.id ?? null, source });
  return { ok: true, npc_id: npc.id, action: kind, outcome: situation, reply: r.reply, mood: r.mood, convinced: r.convinced ?? null, revealed: r.revealed, max_reveal: max, player_claim: r.player_claim ?? null, learned_claim: learned, source, exposed: [] };
}

function learnTruth(world: WorldState, npc: NPC, claim: Claim): Claim {
  const meta = world.secret_meta[claim.secret!];
  const secret = world.secrets.find((s) => s.id === claim.secret)!;
  let truth = Object.values(world.claims).find((c) => c.secret === claim.secret && c.names_traitor && c.teller === npc.id);
  if (!truth) {
    truth = addClaim(world, { text: secret.truth, parent: claim.id, teller: npc.id, tick: world.tick, distortion: 0, secret: claim.secret, event_id: null, about_player: false, names_traitor: true, severity: 4, threatens: meta?.threatens ?? [], facts: [] });
  }
  if (!world.player.known.includes(truth.id)) world.player.known.push(truth.id);
  return truth;
}

function neutralLine(npc: NPC): string {
  const era = eraOf(npc.cluster);
  return era === '1899' ? "I ain't got nothing more to say on that." : era === '1986' ? "That's all I know, pal. Seriously." : "That's all I got, man. For real.";
}

// ---- Mock Call 3 (rules-only persuasion judge) -------------------------------------------------
function mockTalk(world: WorldState, npc: NPC, situation: string, message: string, claim: Claim | undefined, max: 'none' | 'source' | 'truth', kind: string): TalkResult {
  const era = eraOf(npc.cluster);
  const e = npc.emotions;
  const mood: TalkResult['mood'] = e.fear >= 3 ? 'scared' : e.anger >= 3 ? 'angry' : e.suspicion >= 3 ? 'suspicious' : npc.traits.temperament <= 2 ? 'nervous' : npc.opinion_of_player < 0 ? 'suspicious' : 'friendly';
  const lower = message.toLowerCase();
  let convinced: number | null = null;
  let player_claim: string | null = null;
  let reply = '';
  let revealed: TalkResult['revealed'] = 'none';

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
    reply = situationLine(npc, situation);
  } else {
    // talk: is the player making a claim or an alibi?
    const isClaim = /\b(i was|wasn't me|wasn't|didn't|not me|ask |i heard|they say|is working|is informing|is a rat|is the rat|sold|selling|plans to|told me)\b/.test(lower) || lower.length > 20;
    if (isClaim && message.trim()) {
      player_claim = message.trim();
      const sawPlayer = claimsAboutPlayer(world, npc).some((c) => c.event_id && npc.saw_player_at.includes(c.event_id));
      const truthClaim = world.player.known.map((id) => world.claims[id]).find((c) => c && c.names_traitor && lower.includes(npcById(world, world.secret_meta[c.secret!].traitor)?.name.split(' ')[0].toLowerCase() ?? '##'));
      const namesTrusted = Object.entries(npc.trusts).some(([id, t]) => t >= 3 && lower.includes((npcById(world, id)?.name.split(' ')[0] ?? '').toLowerCase()));
      if (truthClaim) convinced = Math.min(5, 3 + (npc.opinion_of_player >= 0 ? 1 : 0));
      else if (sawPlayer && /\b(i was|wasn't me|wasn't|didn't|not me)\b/.test(lower)) convinced = npc.traits.credulity >= 4 ? 1 : 0;
      else convinced = Math.min(5, npc.traits.credulity + (namesTrusted ? 1 : 0) + (npc.opinion_of_player > 0 ? 1 : 0) - (e.suspicion >= 3 ? 1 : 0));
      if (convinced >= 3) reply = era === '1899' ? "Well... reckon that squares with what I know. Alright." : era === '1986' ? "Okay, okay. That checks out, I guess. Fine." : "Aight, that adds up. We cool.";
      else reply = era === '1899' ? "That's a tall tale, friend. I saw what I saw." : era === '1986' ? "You expect me to buy that? I saw you, pal." : "Man, I seen you. Don't play me.";
    } else {
      reply = era === '1899' ? "Howdy. Something on your mind?" : era === '1986' ? "Hey. What do you want?" : "Sup. What you need?";
    }
  }
  return { reply, mood, convinced, player_claim, revealed };
}

function situationLine(npc: NPC, situation: string): string {
  const era = eraOf(npc.cluster);
  const t: Record<string, Record<string, string>> = {
    'bribe accepted': { '1899': "Well now. I believe my memory just went hazy.", '1986': "Pleasure doing business. I didn't see a thing.", '1992': "Aight, aight. I ain't seen nothing." },
    'bribe refused': { '1899': "Keep your money. I ain't for sale.", '1986': "Get that out of my face. I'm not for sale.", '1992': "Nah, man. Keep your money." },
    'threat worked': { '1899': "Easy, easy! Put it away. I'll keep my mouth shut.", '1986': "Whoa, whoa! Okay! I never saw you, alright?", '1992': "Chill, chill! I ain't saying nothing, I swear." },
    'threat failed': { '1899': "You pull that on me? Big mistake, friend.", '1986': "You point that at me? You're dead, you hear me?", '1992': "Oh you wanna go? You just made a big mistake." },
    'threat ignored': { '1899': "You ain't gonna shoot. Go on, get.", '1986': "You're not gonna shoot me. Beat it.", '1992': "You ain't gonna do nothing. Step off." },
  };
  return t[situation]?.[era] ?? neutralLine(npc);
}

// ---- Player actions -----------------------------------------------------------------------------
export async function talkTo(world: WorldState, npcId: string, message: string, talkFn: TalkFn): Promise<ActResult> {
  const npc = requireNpc(world, npcId);
  const claim = freshestClaim(world, npc);
  const res = await converse(world, npc, 'talk', message, claim, talkFn, 'talk');
  if (res.convinced != null && res.player_claim) {
    if (res.convinced >= 3) {
      // The player's claim joins their beliefs.
      const truthClaim = world.player.known.map((id) => world.claims[id]).find((c) => c && c.names_traitor && res.player_claim!.toLowerCase().includes(npcById(world, world.secret_meta[c.secret!].traitor)?.name.split(' ')[0].toLowerCase() ?? '##'));
      const pc = addClaim(world, {
        text: truthClaim ? truthClaim.text : res.player_claim,
        parent: truthClaim ? truthClaim.id : null,
        teller: 'player', tick: world.tick, distortion: 0,
        secret: truthClaim?.secret ?? null, event_id: null, about_player: false,
        names_traitor: !!truthClaim, severity: truthClaim ? 4 : 1, threatens: truthClaim?.threatens ?? [], facts: [],
      });
      const { belief } = hearClaim(world, npc, pc, 'player');
      belief.status = 'believed';
      belief.reason = `Convinced by the player (${res.convinced}/5)`;
      npc.opinion_of_player = Math.min(5, npc.opinion_of_player + 1);
      npc.convinced_level = Math.max(npc.convinced_level, res.convinced);
      // An alibi about the robbery casts doubt on what they believed about the player.
      if (!truthClaim) for (const b of npc.beliefs) { const c = world.claims[b.claim_id]; if (c?.about_player && !b.saw) b.status = 'doubted'; }
      res.exposed = checkExposure(world);
    } else if (res.convinced <= 1) {
      // A lie the NPC can disprove.
      bump(npc, 'suspicion', 2);
      npc.opinion_of_player = Math.max(-5, npc.opinion_of_player - 2);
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
    // Retract: drop what they held against the player and spread a "nothing happened" version next tick.
    const about = claimsAboutPlayer(world, npc);
    for (const c of about) {
      const b = getBelief(npc, c.id)!;
      b.status = 'disbelieved';
      if (!npc.silent_on.includes(c.id)) npc.silent_on.push(c.id);
    }
    if (about.length) {
      const ev = world.events.find((e) => e.id === about[0].event_id);
      const nothing = addClaim(world, { text: `Nothing really happened${ev ? ` at the ${ev.action.replace(/^robbed /, '')}` : ''}, people are exaggerating`, parent: about[0].id, teller: npc.id, tick: world.tick, distortion: 0, secret: null, event_id: about[0].event_id, about_player: false, names_traitor: false, severity: 0, threatens: [], facts: [] });
      const { belief } = hearClaim(world, npc, nothing, npc.id);
      belief.status = 'believed';
      belief.pinned = true;
    }
    return converse(world, npc, 'bribe accepted', '', claim, talkFn, 'bribe');
  }
  bump(npc, 'anger', 1);
  npc.opinion_of_player = Math.max(-5, npc.opinion_of_player - 1);
  if (npc.traits.vigilance >= 3) {
    const c = addClaim(world, { text: `${world.player.name} tried to bribe ${npc.name} with $${cost}`, parent: null, teller: 'witness', tick: world.tick, distortion: 0, secret: null, event_id: null, about_player: true, names_traitor: false, severity: 2, threatens: [], facts: [`offered $${cost}`] });
    hearClaim(world, npc, c, 'witness', true);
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
    for (const c of claimsAboutPlayer(world, npc)) if (!npc.silent_on.includes(c.id)) npc.silent_on.push(c.id);
    return converse(world, npc, 'threat worked', '', claim, talkFn, 'threaten');
  }
  if (t.temperament >= 4) {
    bump(npc, 'anger', 2);
    npc.opinion_of_player = Math.max(-5, npc.opinion_of_player - 3);
    const c = addClaim(world, { text: `${world.player.name} pulled a gun on ${npc.name}`, parent: null, teller: 'witness', tick: world.tick, distortion: 0, secret: null, event_id: null, about_player: true, names_traitor: false, severity: 4, threatens: [], facts: ['pulled a pistol'] });
    hearClaim(world, npc, c, 'witness', true);
    const cop = policeOf(world, npc.cluster);
    if (cop && cop.id !== npc.id) {
      const { belief } = hearClaim(world, cop, c, npc.id);
      belief.status = 'believed';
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
  const witnesses = npcsIn(world, cluster).filter((n) => n.traits.observability >= 3);
  // Everyone in the district is shaken; only the observant actually witness it.
  for (const n of npcsIn(world, cluster)) bump(n, 'fear', 3);
  let event_id: string | null = null;
  if (witnesses.length) {
    const nonWitnesses = npcsIn(world, cluster).filter((n) => n.traits.observability < 3);
    for (const n of nonWitnesses) n.cluster = `__away_${cluster}`;
    const res = witnessEvent(world, cluster, { action: `murdered ${npc.name}`, victim_id: null, severity: 5, facts: ['one person, alone', 'shot at close range', `${npc.name} is dead`] });
    for (const n of nonWitnesses) n.cluster = cluster;
    event_id = res.event.id;
  }
  world.log.push({ tick: world.tick, npc_id: 'player', npc_name: world.player.name, action: 'player', target: npc.id, line: `silenced ${npc.name}`, thought: '', claim_id: null, source: 'rules' });
  return { ok: true, witnesses: witnesses.map((w) => w.id), event_id };
}

export async function interrogate(world: WorldState, npcId: string, claimId: string | undefined, talkFn: TalkFn): Promise<ActResult> {
  const npc = requireNpc(world, npcId);
  // Prefer a secret-bearing claim when none is specified: that is what interrogation is for.
  let claim = claimId ? freshestClaim(world, npc, claimId) : undefined;
  if (!claim) {
    const secretBelief = npc.beliefs.filter((b) => world.claims[b.claim_id]?.secret).sort((a, b) => b.last_heard - a.last_heard)[0];
    claim = secretBelief ? world.claims[secretBelief.claim_id] : freshestClaim(world, npc);
  }
  if (!claim && npc.secrets.length && (npc.bribed || npc.threatened || npc.convinced_level >= 4)) {
    // Holds a secret but no claim about it yet: interrogation can still pry the truth out.
    const sid = npc.secrets[0];
    claim = addClaim(world, { text: `${npc.name} knows something about ${world.secret_meta[sid]?.leader ? npcById(world, world.secret_meta[sid].leader)?.name : 'the gang'}`, parent: null, teller: npc.id, tick: world.tick, distortion: 2, secret: sid, event_id: null, about_player: false, names_traitor: false, severity: 3, threatens: world.secret_meta[sid]?.threatens ?? [], facts: [] });
    hearClaim(world, npc, claim, npc.id, true);
  }
  const res = await converse(world, npc, `interrogated about "${claim?.text ?? 'what they know'}"`, '', claim, talkFn, 'interrogate');
  if (rand(world) < 0.5) bump(npc, 'suspicion', 1);
  return res;
}
