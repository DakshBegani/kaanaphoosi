// Build a WorldState from a preset and provide small shared helpers.
import { baselineEmotions } from './emotions';
import { rand } from './rng';
import type { Belief, Claim, Cluster, NPC, Preset, SecretMeta, WorldState } from './types';

const COLOURS = ['#2e7d32', '#6a1b9a', '#f9a825', '#1565c0', '#ef6c00', '#00838f', '#ad1457', '#4e342e', '#558b2f', '#283593', '#c62828', '#37474f'];

/** Who each secret is really about. Falls back to inference if a preset adds new secrets. */
const SECRET_META: Record<string, Omit<SecretMeta, 'cluster'>> = {
  sec_smoke: { traitor: 'big_smoke', leader: 'sweet', threatens: ['sweet', 'cj'] },
  sec_lance: { traitor: 'lance', leader: 'tommy', threatens: ['tommy'] },
  sec_micah: { traitor: 'micah', leader: 'dutch', threatens: ['dutch', 'arthur'] },
};

/** Seed claims need a source so interrogation can trace them. The traitor planted the deflection. */
const SEED_SOURCES: Record<string, string> = { c_seed_1: 'big_smoke', c_seed_2: 'lance', c_seed_3: 'micah' };

export function clusterById(world: WorldState, id: string): Cluster {
  const c = world.clusters.find((c) => c.id === id);
  if (!c) throw new Error(`unknown cluster ${id}`);
  return c;
}

export function npcById(world: WorldState, id: string): NPC | undefined {
  return world.npcs.find((n) => n.id === id);
}

export function nextId(world: WorldState, prefix: string): string {
  world.next_id += 1;
  return `${prefix}${world.next_id}`;
}

export function npcsIn(world: WorldState, cluster: string, alive = true): NPC[] {
  return world.npcs.filter((n) => n.cluster === cluster && (!alive || n.alive));
}

export function policeOf(world: WorldState, cluster: string): NPC | undefined {
  return world.npcs.find((n) => n.is_police && n.home_cluster === cluster && n.alive);
}

export function dist(a: { x: number; z: number }, b: { x: number; z: number }): number {
  return Math.hypot(a.x - b.x, a.z - b.z);
}

export function eraOf(cluster: string): '1899' | '1986' | '1992' {
  if (cluster === 'valentine') return '1899';
  if (cluster === 'ocean_beach') return '1986';
  return '1992';
}

export function addClaim(world: WorldState, c: Omit<Claim, 'id'> & { id?: string }): Claim {
  const claim: Claim = { ...c, id: c.id ?? nextId(world, 'c') };
  world.claims[claim.id] = claim;
  return claim;
}

export function getBelief(npc: NPC, claimId: string): Belief | undefined {
  return npc.beliefs.find((b) => b.claim_id === claimId);
}

export function believedClaims(world: WorldState, npc: NPC): Claim[] {
  return npc.beliefs.filter((b) => b.status === 'believed').map((b) => world.claims[b.claim_id]).filter(Boolean);
}

export function buildWorld(preset: Preset, opts: { seed?: number; mode?: 'agents' | 'rules' } = {}): WorldState {
  const seed = opts.seed ?? preset.seed;
  const world: WorldState = {
    world: preset.world,
    seed,
    rng_state: seed >>> 0,
    tick: 0,
    hour: 18,
    mode: opts.mode ?? (process.env.MOCK_GEMINI === '1' ? 'rules' : 'agents'),
    engine: { ...preset.engine },
    player: {
      name: preset.player.name,
      cash: preset.player.cash,
      cluster: preset.player.start_cluster,
      position: { x: 0, z: 0 },
      character: null,
      known: [],
    },
    clusters: preset.clusters.map((c) => ({ ...c })),
    npcs: [],
    claims: {},
    events: [],
    log: [],
    secrets: preset.secrets.map((s) => ({ ...s })),
    secret_meta: {},
    exposed: {},
    demo_event: preset.demo_event,
    next_id: 0,
    last_tick_source: null,
    banners: [],
  };
  const start = clusterById(world, preset.player.start_cluster);
  world.player.position = { x: start.x, z: start.z + 8 };

  preset.npcs.forEach((p, i) => {
    const c = clusterById(world, p.cluster);
    const angle = rand(world) * Math.PI * 2;
    const r = 6 + rand(world) * 14;
    const npc: NPC = {
      id: p.id,
      name: p.name,
      role: p.role,
      cluster: p.cluster,
      home_cluster: p.cluster,
      bridge_to: p.bridge_to ?? [],
      traits: { ...p.traits },
      emotions: baselineEmotions(p.traits),
      opinion_of_player: 0,
      trusts: { ...p.trusts },
      secrets: [...p.secrets],
      beliefs: [],
      position: { x: c.x + Math.cos(angle) * r, z: c.z + Math.sin(angle) * r },
      alive: true,
      colour: COLOURS[i % COLOURS.length],
      is_police: p.role === 'police',
      wanted_level: 0,
      chasing_player: false,
      travel_return_tick: null,
      bribed: false,
      threatened: false,
      silent_on: [],
      convinced_level: 0,
      saw_player_at: [],
      last_line: '',
      last_thought: '',
      mood: 'calm',
    };
    world.npcs.push(npc);
  });

  for (const s of preset.secrets) {
    const meta = SECRET_META[s.id] ?? inferSecretMeta(world, s.id);
    const traitor = npcById(world, meta.traitor);
    world.secret_meta[s.id] = { ...meta, cluster: traitor?.home_cluster ?? world.clusters[0].id };
  }

  // Seed claims: pre-existing rumours. Pinned so they survive memory decay.
  for (const sc of preset.seed_claims) {
    const meta = world.secret_meta[sc.secret];
    const claim = addClaim(world, {
      id: sc.id,
      text: sc.text,
      parent: null,
      teller: SEED_SOURCES[sc.id] ?? 'seed',
      tick: 0,
      distortion: sc.distortion,
      secret: sc.secret,
      event_id: null,
      about_player: false,
      names_traitor: false,
      severity: 3,
      threatens: meta ? meta.threatens : [],
      facts: [],
    });
    for (const holder of sc.held_by) {
      const npc = npcById(world, holder);
      if (!npc) continue;
      npc.beliefs.push({
        claim_id: claim.id,
        status: 'believed',
        sources: [claim.teller],
        tick_heard: 0,
        last_heard: 0,
        saw: false,
        pinned: true,
      });
    }
  }
  return world;
}

function inferSecretMeta(world: WorldState, secretId: string): Omit<SecretMeta, 'cluster'> {
  const holders = world.npcs.filter((n) => n.secrets.includes(secretId) && !n.is_police);
  const traitor = holders.sort((a, b) => a.traits.loyalty - b.traits.loyalty)[0];
  const cluster = traitor?.home_cluster ?? world.clusters[0].id;
  const leader = world.npcs.find((n) => n.home_cluster === cluster && /leader|boss/.test(n.role));
  return {
    traitor: traitor?.id ?? 'unknown',
    leader: leader?.id ?? 'unknown',
    threatens: leader ? [leader.id] : [],
  };
}

/** Public view of the world: strips nothing yet but is the one place to redact later. */
export function publicState(world: WorldState): WorldState {
  return world;
}
