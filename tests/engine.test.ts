// Phase 1 checkpoint: rob Ken's office, run 3 ticks in MOCK mode, the rumour reaches Grove Street.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createApp, loadPreset, newSession, rulesDecider } from '../server/app';
import { bribe, interrogate, playerEvent, talkTo, threaten } from '../server/engine/actions';
import { runTick } from '../server/engine/tick';
import { readEventFallback } from '../server/engine/witness';
import { npcById } from '../server/engine/world';

process.env.MOCK_GEMINI = '1';
const noGemini = async () => null;

/** Put the Ocean Beach cast at deliberate distances from the player (who stands at Ken's desk). */
function stageOceanBeach(world: ReturnType<typeof newSession>['world']) {
  const p = world.player.position;
  const place = (id: string, dx: number, dz: number) => { npcById(world, id)!.position = { x: p.x + dx, z: p.z + dz }; };
  place('ken', 2, 1);      // at the desk
  place('tommy', 4, 3);    // in the doorway
  place('lance', 9, 6);    // across the street
  place('ruiz', 20, 18);   // down the block, only hears the commotion
}

test('rob Ken\'s office, 3 ticks, rumour reaches Grove Street', async () => {
  const { world } = newSession(loadPreset(), { mode: 'rules' });
  assert.equal(world.npcs.length, 12);
  assert.equal(world.player.cluster, 'ocean_beach');
  stageOceanBeach(world);

  const ev = await playerEvent(world, "robbed Ken Rosenberg's law office", noGemini);
  assert.equal(ev.facts.severity, 3);
  assert.equal(ev.facts.victim_id, 'ken');
  assert.equal(ev.reactions.length, 4, `witnesses in range: ${ev.reactions.map((r) => `${r.name}@${r.perception}`).join(', ')}`);
  const ruizR = ev.reactions.find((r) => r.npc_id === 'ruiz')!;
  assert.ok(ruizR.perception < 0.3 && !ruizR.saw_player, 'Ruiz is too far to identify anyone');
  assert.ok(ev.reactions.find((r) => r.npc_id === 'tommy')!.saw_player, 'Tommy, in the doorway, identifies the player');
  assert.ok(ev.reactions.every((r) => r.perception > 0), 'only NPCs with perception > 0 witness');
  const ken = npcById(world, 'ken')!;
  assert.equal(ken.emotions.anger, 3, 'victim anger +3');
  assert.ok(ken.emotions.fear >= 2, 'witness fear +2');
  assert.equal(ken.saw_player_at.length, 0, 'observability 1: Ken cannot identify the player even as the victim');
  const kenR = ev.reactions.find((r) => r.npc_id === 'ken')!;
  assert.ok(kenR.certainty < 0.3, `Ken barely saw anything (certainty ${kenR.certainty})`);
  const kenClaim = world.claims[kenR.claim_id];
  assert.equal(kenClaim.facts.length, 1, 'low certainty catches one vague fact');
  const sharp = ev.reactions.filter((r) => r.saw_player);
  for (const r of sharp) assert.ok(world.claims[r.claim_id].text.includes(world.player.name), 'identifying witnesses name the player');
  assert.equal(world.player.cash, 2000);

  const groveIds = world.npcs.filter((n) => n.home_cluster === 'grove_street').map((n) => n.id);
  const groveHeard = () => world.npcs.filter((n) => groveIds.includes(n.id) && n.beliefs.some((b) => world.claims[b.claim_id]?.event_id === ev.event.id));

  const results = [];
  for (let i = 0; i < 3; i++) results.push(await runTick(world, rulesDecider));
  assert.equal(world.tick, 3);
  for (const r of results) {
    assert.equal(r.source, 'rules');
    assert.ok(r.decisions.length <= 8);
  }
  const all = results.flatMap((r) => r.decisions);
  assert.ok(all.some((d) => (d.npc_id === 'ken' || d.npc_id === 'ruiz') && d.action === 'call_police'), 'the robbery is reported to Ruiz');
  assert.ok(all.some((d) => d.npc_id === 'tommy' && d.action !== 'stay_quiet'), 'Tommy reacts');
  const heard = groveHeard();
  assert.ok(heard.length >= 1, `rumour reaches Grove Street (heard by ${heard.map((n) => n.name).join(', ')})`);
  // Someone physically carried it there (only Ken bridges to Grove Street).
  const cross = all.find((d) => d.action === 'tell' && groveIds.includes(d.target!));
  assert.ok(cross, 'a bridge NPC carries the rumour across districts');
  assert.equal(cross!.npc_id, 'ken');
  const crossClaim = world.claims[cross!.new_claim_id!];
  assert.ok(crossClaim.distortion >= 1, 'the retold claim is distorted');
  assert.equal(crossClaim.root_id, ev.root.root_id, 'claims share the event root');
  assert.ok(world.claims[crossClaim.parent!], 'claims form a tree');
  assert.ok(!crossClaim.text.includes(world.player.name), 'Ken did not identify the player, so the retelling does not name them');
  assert.equal(crossClaim.accused_id, null);
  // Anti ping-pong: no (root, u<->v) edge is used twice.
  const edges = world.sent_log.map((e) => { const [r, a, b] = e.split('|'); return `${r}|${[a, b].sort().join('|')}`; });
  assert.equal(new Set(edges).size, edges.length, 'no rumour bounces back along the same edge');
  // Witnessed claims are pinned.
  assert.ok(ken.beliefs.some((b) => b.claim_id === kenClaim.id));
  const ruiz = npcById(world, 'ruiz')!;
  assert.ok(ruiz.wanted_level >= 1, 'Ruiz wanted level >= 1');
});

test('seeded replay is identical', async () => {
  const run = async () => {
    const { world } = newSession(loadPreset(), { mode: 'rules' });
    await playerEvent(world, 'robbed the office', noGemini);
    const out = [];
    for (let i = 0; i < 3; i++) out.push(await runTick(world, rulesDecider));
    return JSON.stringify(out.map((r) => r.decisions.map((d) => [d.npc_id, d.action, d.target, d.new_claim_id])));
  };
  assert.equal(await run(), await run());
});

test('belief guardrail: credulity <= 2 needs two tellers', async () => {
  const { world } = newSession(loadPreset(), { mode: 'rules' });
  await playerEvent(world, 'robbed the office', noGemini);
  await runTick(world, rulesDecider);
  await runTick(world, rulesDecider);
  for (const n of world.npcs.filter((n) => n.traits.credulity <= 2)) {
    for (const b of n.beliefs) {
      if (b.saw || b.pinned) continue;
      if (b.status === 'believed') assert.ok(b.sources.length >= 2, `${n.name} only believes with two sources`);
    }
  }
});

test('emotions clamp and drift', async () => {
  const { world } = newSession(loadPreset(), { mode: 'rules' });
  const lance = npcById(world, 'lance')!;
  await playerEvent(world, 'robbed the office', noGemini);
  const fearAfter = lance.emotions.fear;
  await runTick(world, rulesDecider);
  assert.ok(lance.emotions.fear <= fearAfter, 'fear drifts back toward 0');
  for (const n of world.npcs) for (const v of Object.values(n.emotions)) assert.ok(v >= 0 && v <= 5);
});

test('player actions: bribe, threaten, talk, interrogate chain to Micah', async () => {
  const { world } = newSession(loadPreset(), { mode: 'rules' });
  world.player.cluster = 'valentine';
  // Dutch holds the seed claim but gives nothing until leaned on; a bribe (criminality 5) opens him up.
  let r = await interrogate(world, 'dutch', undefined, noGemini);
  assert.equal(r.max_reveal, 'none');
  r = await bribe(world, 'dutch', 100, noGemini);
  assert.equal(r.outcome, 'bribe accepted');
  r = await interrogate(world, 'dutch', undefined, noGemini);
  assert.equal(r.max_reveal, 'source');
  assert.equal(r.revealed, 'source');
  assert.match(r.reply, /Micah/);
  // Micah holds the secret but has not been leaned on: nothing.
  r = await interrogate(world, 'micah', undefined, noGemini);
  assert.equal(r.max_reveal, 'none');
  // Bribe Micah (criminality 5 accepts), then interrogate: truth.
  const cash = world.player.cash;
  r = await bribe(world, 'micah', 200, noGemini);
  assert.equal(r.outcome, 'bribe accepted');
  assert.equal(world.player.cash, cash - 200);
  r = await interrogate(world, 'micah', undefined, noGemini);
  assert.equal(r.max_reveal, 'truth');
  assert.equal(r.revealed, 'truth');
  assert.match(r.reply, /Pinkertons/);
  const truth = world.player.known.map((id) => world.claims[id]).find((c) => c.accused_id === 'micah');
  assert.ok(truth && truth.distortion === 0, 'the truth claim is grounded on Micah');
  // Tell Dutch. He believes the player, the traitor is exposed.
  r = await talkTo(world, 'dutch', 'Micah is the rat. He is informing for the Pinkertons.', noGemini);
  assert.ok((r.convinced ?? 0) >= 3, `Dutch convinced ${r.convinced}`);
  assert.ok(world.exposed['sec_micah'], 'Micah exposed');
  assert.ok(world.banners.some((b) => b.startsWith('Exposed!')));
  // Threat: Sheriff Malloy (temperament 3, loyalty 3) ignores; Arthur (temperament 4) retaliates.
  r = await threaten(world, 'arthur', noGemini);
  assert.equal(r.outcome, 'threat failed');
  const malloy = npcById(world, 'malloy')!;
  assert.ok(malloy.beliefs.some((b) => world.claims[b.claim_id].text.includes('pulled a gun')), 'Arthur reports the threat to the sheriff');
});

test('talk: Ken buys the Malibu alibi, Tommy does not', async () => {
  const { world } = newSession(loadPreset(), { mode: 'rules' });
  stageOceanBeach(world);
  await playerEvent(world, "robbed Ken Rosenberg's law office", noGemini);
  const ken = npcById(world, 'ken')!;
  const kenCert = ken.beliefs.find((b) => b.saw)!.witness_certainty;
  const kenAlibi = await talkTo(world, 'ken', 'I was at the Malibu club all night, ask Lance', noGemini);
  const tommyAlibi = await talkTo(world, 'tommy', 'I was at the Malibu club all night, ask Lance', noGemini);
  // Ken (credulity 5, saw almost nothing, trusts Lance) buys it; Tommy saw the player and does not.
  assert.ok((kenAlibi.convinced ?? 0) >= 3, `Ken convinced ${kenAlibi.convinced} (certainty ${kenCert})`);
  assert.ok(ken.beliefs.some((b) => world.claims[b.claim_id].teller === 'player' && b.status === 'believed'), 'alibi joins Ken\'s beliefs');
  const tommyCert = npcById(world, 'tommy')!.beliefs.find((b) => b.saw)!.witness_certainty;
  assert.ok((tommyAlibi.convinced ?? 5) <= Math.round(5 * (1 - tommyCert)), `Tommy saw the player (convinced ${tommyAlibi.convinced}, certainty ${tommyCert})`);
  assert.ok((tommyAlibi.convinced ?? 5) < 3, 'Tommy is not convinced');
  assert.ok(npcById(world, 'tommy')!.opinion_of_player < 0);
  assert.ok(npcById(world, 'tommy')!.emotions.suspicion >= 2);
  // Lance (observability 2) did not identify the player and is credulous (4): buys it.
  const lance = npcById(world, 'lance')!;
  if (!lance.saw_player_at.length) {
    const lanceAlibi = await talkTo(world, 'lance', 'I was at the Malibu club all night, ask Tommy', noGemini);
    assert.ok((lanceAlibi.convinced ?? 0) >= 3, `Lance convinced ${lanceAlibi.convinced}`);
  }
});

test('HTTP API round trip', async () => {
  const app = createApp(newSession(loadPreset(), { mode: 'rules' }));
  const server = app.listen(0);
  const port = (server.address() as { port: number }).port;
  const base = `http://127.0.0.1:${port}`;
  const post = (p: string, body: unknown) => fetch(base + p, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) }).then((r) => r.json());
  try {
    const w = await post('/api/world', {});
    assert.equal(w.npcs.length, 12);
    const ev = await post('/api/event', { text: "robbed Ken Rosenberg's law office" });
    assert.equal(ev.facts.severity, 3);
    const t1 = await post('/api/tick', { positions: { player: { x: 90, z: 0, cluster: 'ocean_beach' } } });
    assert.equal(t1.tick, 1);
    assert.ok(Array.isArray(t1.decisions));
    const talk = await post('/api/talk', { npc_id: 'ken', message: 'I was at the Malibu club all night, ask Lance' });
    assert.ok(typeof talk.reply === 'string');
    const act = await post('/api/act', { npc_id: 'lance', action: 'bribe', amount: 100 });
    assert.equal(act.outcome, 'bribe accepted');
    const usage = await fetch(base + '/api/usage').then((r) => r.json());
    assert.equal(usage.mock, true);
    assert.equal(usage.calls, 0, 'no Gemini calls in mock mode');
    const st = await post('/api/settings', { mode: 'agents', engine: { cross_cluster: 5 } });
    assert.equal(st.mode, 'agents');
    assert.equal(st.engine.cross_cluster, 5);
  } finally {
    server.close();
  }
});

test('event fallback severity', () => {
  const { world } = newSession(loadPreset(), { mode: 'rules' });
  assert.equal(readEventFallback(world, 'ocean_beach', 'insulted Lance').severity, 1);
  assert.equal(readEventFallback(world, 'valentine', 'punched Micah').severity, 4);
  assert.equal(readEventFallback(world, 'valentine', 'shot Micah').severity, 5);
});
