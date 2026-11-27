// Core data model for the gossip engine. Plain data, JSON-serialisable, no classes.

export type TraitName =
  | 'vigilance' | 'temperament' | 'gossip' | 'observability'
  | 'criminality' | 'credulity' | 'loyalty' | 'memory';
export type Traits = Record<TraitName, number>;

export type EmotionName = 'fear' | 'anger' | 'excitement' | 'suspicion';
export type Emotions = Record<EmotionName, number>;

export type ActionName =
  | 'tell' | 'call_police' | 'warn' | 'confront_player'
  | 'blackmail_player' | 'investigate' | 'stay_quiet';

export type BeliefStatus = 'heard' | 'believed' | 'doubted' | 'disbelieved';

export interface Vec2 { x: number; z: number }

export interface Cluster { id: string; name: string; x: number; z: number }

export interface EngineSettings {
  npc_interaction: number;   // 1-5, how chatty NPCs are
  player_engagement: number; // 1-5, how much NPCs focus on the player
  cross_cluster: number;     // 1-5, chance/5 that bridge NPCs carry rumours across
}

/** A claim is one version of a rumour. Claims form a tree via `parent`. */
export interface Claim {
  id: string;
  text: string;
  parent: string | null;
  /** who produced this version: an npc id, 'witness' (saw it), 'player', or 'seed' */
  teller: string;
  tick: number;
  distortion: number;        // 0-4, drift from what the teller believed
  secret: string | null;     // secret id this claim is about, if any
  event_id: string | null;   // event this claim descends from, if any
  about_player: boolean;     // the claim accuses the player
  names_traitor: boolean;    // the claim names the traitor of its secret (a "true claim")
  severity: number;          // 0-5
  threatens: string[];       // npc ids endangered by what the claim says
  facts: string[];           // facts carried in this version
}

export interface Belief {
  claim_id: string;
  status: BeliefStatus;
  sources: string[];         // distinct tellers ('witness' when seen first-hand)
  tick_heard: number;
  last_heard: number;
  saw: boolean;
  pinned: boolean;           // never forgotten (seed claims, own secrets)
  reason?: string;
}

export interface NPC {
  id: string;
  name: string;
  role: string;
  cluster: string;           // current district
  home_cluster: string;
  bridge_to: string[];
  traits: Traits;
  emotions: Emotions;
  opinion_of_player: number; // -5..5
  trusts: Record<string, number>;
  secrets: string[];
  beliefs: Belief[];
  position: Vec2;
  alive: boolean;
  colour: string;            // clothing colour, used by the client
  is_police: boolean;
  wanted_level: number;      // police only, 0-5
  chasing_player: boolean;   // police at wanted >= 3
  travel_return_tick: number | null; // bridge NPC away from home until this tick
  // player interaction flags
  bribed: boolean;
  threatened: boolean;
  silent_on: string[];       // claim ids the NPC will not spread
  convinced_level: number;   // best "convinced" score the player achieved with them
  saw_player_at: string[];   // event ids where this NPC identified the player
  last_line: string;
  last_thought: string;
  mood: string;
}

export interface GameEvent {
  id: string;
  tick: number;
  cluster: string;
  action: string;
  victim_id: string | null;
  severity: number;
  facts: string[];
  root_claim: string;
}

export interface LogEntry {
  tick: number;
  npc_id: string;
  npc_name: string;
  action: ActionName | 'event' | 'player' | 'system';
  target: string | null;
  line: string;
  thought: string;
  claim_id: string | null;
  source: 'gemini' | 'rules' | 'code';
}

export interface Overheard {
  npc_id: string;
  target: string | null;
  fragment: string;
  position: Vec2;
}

export interface Decision {
  npc_id: string;
  action: ActionName;
  target: string | null;
  claim_id: string | null;
  new_claim: string | null;
  distortion: number | null;
  line: string;
  thought: string;
  belief_updates: { claim_id: string; verdict: 'believe' | 'doubt' | 'disbelieve'; reason?: string }[];
  emotion_deltas: Partial<Emotions>;
}

export interface Player {
  name: string;
  cash: number;
  cluster: string;
  position: Vec2;
  character: string | null; // 'cj' | 'tommy' | 'arthur' when playing as them
  known: string[];          // claim ids the player has learned (interrogation, overhearing)
}

export interface Secret { id: string; truth: string }

export interface SecretMeta {
  traitor: string;
  leader: string;
  threatens: string[];
  cluster: string;
}

export interface Preset {
  world: string;
  seed: number;
  engine: EngineSettings;
  player: { name: string; cash: number; start_cluster: string };
  clusters: Cluster[];
  npcs: Array<Pick<NPC, 'id' | 'name' | 'role' | 'cluster' | 'traits' | 'trusts' | 'secrets'> & { bridge_to?: string[] }>;
  secrets: Secret[];
  seed_claims: Array<{ id: string; secret: string; held_by: string[]; distortion: number; text: string }>;
  demo_event: { cluster: string; action: string; facts: string[] };
}

export interface WorldState {
  world: string;
  seed: number;
  rng_state: number;
  tick: number;
  hour: number;              // 0-23 in-game
  mode: 'agents' | 'rules';
  engine: EngineSettings;
  player: Player;
  clusters: Cluster[];
  npcs: NPC[];
  claims: Record<string, Claim>;
  events: GameEvent[];
  log: LogEntry[];
  secrets: Secret[];
  secret_meta: Record<string, SecretMeta>;
  exposed: Record<string, { tick: number; leader: string; claim_id: string }>;
  demo_event: Preset['demo_event'];
  next_id: number;
  last_tick_source: 'gemini' | 'rules' | null;
  banners: string[];         // one-shot messages for the client ("Exposed!")
}

export const TRAIT_NAMES: TraitName[] = [
  'vigilance', 'temperament', 'gossip', 'observability', 'criminality', 'credulity', 'loyalty', 'memory',
];
export const EMOTION_NAMES: EmotionName[] = ['fear', 'anger', 'excitement', 'suspicion'];
export const ACTION_NAMES: ActionName[] = [
  'tell', 'call_police', 'warn', 'confront_player', 'blackmail_player', 'investigate', 'stay_quiet',
];

export const clamp = (v: number, lo: number, hi: number) => Math.max(lo, Math.min(hi, Math.round(v)));
