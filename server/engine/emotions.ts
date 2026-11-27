import { EMOTION_NAMES, clamp, type Emotions, type NPC, type Traits } from './types';

export function baselineEmotions(traits: Traits): Emotions {
  return { fear: 0, anger: 0, excitement: 0, suspicion: Math.round((5 - traits.credulity) / 2) };
}

/** Each emotion drifts one step back toward its baseline. */
export function driftEmotions(npc: NPC): void {
  const base = baselineEmotions(npc.traits);
  for (const e of EMOTION_NAMES) {
    const v = npc.emotions[e];
    if (v > base[e]) npc.emotions[e] = v - 1;
    else if (v < base[e]) npc.emotions[e] = v + 1;
  }
}

/** Apply proposed deltas, each clamped to +/-2, result clamped to 0-5. */
export function applyEmotionDeltas(npc: NPC, deltas: Partial<Emotions> | undefined): Partial<Emotions> {
  const applied: Partial<Emotions> = {};
  if (!deltas) return applied;
  for (const e of EMOTION_NAMES) {
    const raw = deltas[e];
    if (typeof raw !== 'number' || !Number.isFinite(raw)) continue;
    const d = clamp(raw, -2, 2);
    if (d === 0) continue;
    npc.emotions[e] = clamp(npc.emotions[e] + d, 0, 5);
    applied[e] = d;
  }
  return applied;
}

/** Direct bump from code (perception etc.), not subject to the +/-2 cap. */
export function bump(npc: NPC, e: keyof Emotions, by: number): void {
  npc.emotions[e] = clamp(npc.emotions[e] + by, 0, 5);
}

export function strongestEmotion(npc: NPC): { name: keyof Emotions; value: number } {
  let best: keyof Emotions = 'fear';
  for (const e of EMOTION_NAMES) if (npc.emotions[e] > npc.emotions[best]) best = e;
  return { name: best, value: npc.emotions[best] };
}

export function moodWords(npc: NPC): string {
  const words: string[] = [];
  const e = npc.emotions;
  if (e.fear >= 4) words.push('terrified'); else if (e.fear >= 2) words.push('nervous');
  if (e.anger >= 4) words.push('furious'); else if (e.anger >= 2) words.push('irritated');
  if (e.excitement >= 4) words.push('buzzing'); else if (e.excitement >= 2) words.push('excited');
  if (e.suspicion >= 4) words.push('deeply suspicious'); else if (e.suspicion >= 2) words.push('wary');
  return words.length ? words.join(', ') : 'calm';
}

export function traitWords(t: Traits): string {
  const w: string[] = [];
  if (t.temperament >= 4) w.push('hot-headed'); else if (t.temperament <= 2) w.push('timid');
  if (t.loyalty >= 4) w.push('fiercely loyal'); else if (t.loyalty <= 2) w.push('self-serving');
  if (t.credulity <= 2) w.push('hard to fool'); else if (t.credulity >= 4) w.push('gullible');
  if (t.gossip >= 4) w.push('loves to gossip'); else if (t.gossip <= 2) w.push('tight-lipped');
  if (t.vigilance >= 4) w.push('watchful');
  if (t.criminality >= 4) w.push('criminal-minded'); else if (t.criminality <= 2) w.push('law-abiding');
  if (t.observability <= 2) w.push('misses details'); else if (t.observability >= 4) w.push('sharp-eyed');
  return w.join(', ');
}
