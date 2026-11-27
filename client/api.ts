// Thin client for the game API plus a tiny event bus for state changes.
import type { WorldState } from '../server/engine/types';

export interface Positions { player: { x: number; z: number; cluster: string }; npcs: Record<string, { x: number; z: number }> }

async function post<T>(path: string, body: unknown): Promise<T> {
  const r = await fetch(path, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body ?? {}) });
  if (!r.ok) throw new Error(`${path}: ${r.status} ${await r.text()}`);
  return r.json() as Promise<T>;
}

export type FullState = WorldState & { last_api: unknown; last_tick: unknown; usage: UsageInfo };
export interface UsageInfo { calls: number; cache_hits: number; errors: number; timeouts: number; fallbacks: number; prompt_tokens: number; output_tokens: number; thought_tokens: number; cost_usd: number; mock: boolean; model_fast: string; model_smart: string; smart_enabled: boolean; by_model: Record<string, number> }

export const api = {
  world: (opts: { mode?: 'agents' | 'rules'; seed?: number; character?: string | null } = {}) => post<FullState>('/api/world', opts),
  state: () => fetch('/api/state').then((r) => r.json() as Promise<FullState>),
  event: (text: string, positions: Positions, occluded: string[] = []) => post<EventResponse>('/api/event', { text, positions, occluded }),
  tick: (positions: Positions) => post<TickResponse>('/api/tick', { positions }),
  act: (npc_id: string, action: string, extra: Record<string, unknown>, positions: Positions) => post<ActResponse>('/api/act', { npc_id, action, ...extra, positions }),
  talk: (npc_id: string, message: string, positions: Positions, situation?: 'approach' | 'police_stop' | 'confront') => post<ActResponse>('/api/talk', { npc_id, message, positions, situation }),
  lines: (npc_id: string, situation: string, n: number, salt: number, positions: Positions) => post<{ lines: string[]; source: string }>('/api/lines', { npc_id, situation, n, salt, positions }),
  settings: (s: { mode?: 'agents' | 'rules'; engine?: Record<string, number> }) => post<FullState>('/api/settings', s),
  usage: () => fetch('/api/usage').then((r) => r.json() as Promise<UsageInfo & { log: unknown[] }>),
};

export interface EventResponse {
  event: { id: string; action: string; severity: number };
  facts: { action: string; victim_id: string | null; severity: number; facts: string[] };
  source: string;
  reactions: { npc_id: string; name: string; perception: number; certainty: number; saw_player: boolean; facts: string[] }[];
  cash_delta: number;
  state: FullState;
}
export interface TickDecision {
  npc_id: string; npc_name: string; action: string; target: string | null; target_name: string | null; line: string; thought: string;
  valid: boolean; invalid_reason?: string; new_claim_id: string | null; new_claim_text: string | null; model?: string; distortion: number | null;
}
export interface TickResponse {
  tick: number; source: 'gemini' | 'rules'; decisions: TickDecision[];
  overheard: { npc_id: string; target: string | null; fragment: string; position: { x: number; z: number } }[];
  active: string[]; exposed: string[]; state: FullState;
}
export interface ActResponse {
  ok: boolean; npc_id: string; action: string; outcome: string; reply: string; mood: string; convinced?: number | null; convinced_raw?: number | null;
  revealed?: string; max_reveal?: string; player_claim?: string | null; learned_claim?: { text: string } | null; player_options?: string[]; source: string; exposed: string[];
  witnesses?: string[]; state: FullState;
}

/** Simple typed event bus. */
type Handler<T> = (v: T) => void;
export class Bus<T> {
  private hs: Handler<T>[] = [];
  on(h: Handler<T>) { this.hs.push(h); return () => { this.hs = this.hs.filter((x) => x !== h); }; }
  emit(v: T) { for (const h of this.hs) h(v); }
}
