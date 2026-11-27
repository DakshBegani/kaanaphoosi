// Seeded random (mulberry32). State lives in the world so replays are identical.
import type { WorldState } from './types';

export function mulberry32(state: number): { next: () => number; state: () => number } {
  let s = state >>> 0;
  return {
    next() {
      s = (s + 0x6d2b79f5) >>> 0;
      let t = s;
      t = Math.imul(t ^ (t >>> 15), t | 1);
      t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
      return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    },
    state: () => s,
  };
}

/** Draw a float in [0,1) from the world's RNG and advance its state. */
export function rand(world: WorldState): number {
  const r = mulberry32(world.rng_state);
  const v = r.next();
  world.rng_state = r.state();
  return v;
}

export function randInt(world: WorldState, lo: number, hi: number): number {
  return lo + Math.floor(rand(world) * (hi - lo + 1));
}

export function pick<T>(world: WorldState, arr: T[]): T {
  return arr[Math.floor(rand(world) * arr.length)];
}

export function shuffle<T>(world: WorldState, arr: T[]): T[] {
  const a = arr.slice();
  for (let i = a.length - 1; i > 0; i--) {
    const j = Math.floor(rand(world) * (i + 1));
    [a[i], a[j]] = [a[j], a[i]];
  }
  return a;
}

/** Stable string hash (FNV-1a) used for cache keys and seeds. */
export function hashString(s: string): number {
  let h = 0x811c9dc5;
  for (let i = 0; i < s.length; i++) {
    h ^= s.charCodeAt(i);
    h = Math.imul(h, 0x01000193);
  }
  return h >>> 0;
}
