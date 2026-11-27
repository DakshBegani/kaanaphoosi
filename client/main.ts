// Kaanaphoosi: Rockstar Crossroads. Entry point: start screen, 3D world, game loop, API wiring.
import * as THREE from 'three';
import { CSS2DRenderer } from 'three/examples/jsm/renderers/CSS2DRenderer.js';
import './style.css';
import { api, type FullState, type Positions, type TickResponse } from './api';
import { loadCharacterTemplate } from './actors/models';
import { NpcActor, blocked } from './actors/npc';
import { Player, isTyping } from './actors/player';
import { Car } from './actors/car';
import { Sound } from './ui/sound';
import { Hud, radialMenu, textPrompt } from './ui/hud';
import { Panel } from './ui/panel';
import { buildWorld, districtAt, SPAWN_OFFSET, type Hotspot } from './world/districts';
import type { Collider } from './world/props';
import { Lighting } from './world/lighting';
import type { Cluster, NPC } from '../server/engine/types';

const TICK_SECONDS = 45;
const MICRO_TICK_DELAY = 1.5;   // seconds after a crime before the world reacts
const MICRO_TICK_DEBOUNCE = 10;

class Game {
  scene = new THREE.Scene();
  camera = new THREE.PerspectiveCamera(60, 1, 0.1, 400);
  renderer: THREE.WebGLRenderer;
  labels: CSS2DRenderer;
  hud: Hud;
  lighting: Lighting;
  player!: Player;
  npcs = new Map<string, NpcActor>();
  state!: FullState;
  colliders: Collider[] = [];
  hotspots: Hotspot[] = [];
  clock = new THREE.Clock();
  tickCountdown = TICK_SECONDS;
  tickBusy = false;
  microTickAt: number | null = null;
  lastMicroTick = -Infinity;
  elapsed = 0;
  fpsAcc = 0; fpsN = 0;
  nearNpc: NpcActor | null = null;
  nearHotspot: Hotspot | null = null;
  panelOpen = false;
  panel: Panel;
  car!: Car;
  sound = new Sound();
  onStateChange: ((s: FullState) => void)[] = [];

  constructor(public root: HTMLElement, state: FullState, character: string | null) {
    this.renderer = new THREE.WebGLRenderer({ antialias: true, powerPreference: 'high-performance' });
    this.renderer.setPixelRatio(Math.min(window.devicePixelRatio, 1.5));
    this.renderer.shadowMap.enabled = true;
    this.renderer.shadowMap.type = THREE.PCFSoftShadowMap;
    this.renderer.toneMapping = THREE.ACESFilmicToneMapping;
    this.renderer.toneMappingExposure = 1.05;
    this.renderer.domElement.className = 'three';
    root.appendChild(this.renderer.domElement);
    this.labels = new CSS2DRenderer();
    this.labels.domElement.className = 'labels';
    root.appendChild(this.labels.domElement);
    this.hud = new Hud(root);
    this.panel = new Panel(root);
    this.panel.onState = (s) => this.applyState(s);
    this.panel.onReset = () => this.reset();
    this.lighting = new Lighting(this.scene);

    const built = buildWorld(state.clusters);
    this.scene.add(built.group);
    this.colliders = built.colliders;
    this.hotspots = built.hotspots;

    const start = state.clusters.find((c) => c.id === state.player.cluster)!;
    const era = eraOf(state.player.cluster);
    const chosen = character ? state.npcs.find((n) => n.id === character) : null;
    this.player = new Player(this.camera, this.renderer.domElement, chosen?.colour ?? 0x2b2b33, era === '1899' ? 'cowboy' : 'none');
    const so = SPAWN_OFFSET[start.id] ?? { x: 0, z: 8 };
    this.player.pos.set(start.x + so.x, 0, start.z + so.z);
    this.player.yaw = Math.atan2(this.player.pos.x - start.x, this.player.pos.z - start.z);
    this.scene.add(this.player.group);

    const carSpot = this.hotspots.find((h) => h.id === 'red_car')!;
    this.car = new Car(carSpot.x, carSpot.z);
    this.scene.add(this.car.group);
    const startAudio = () => { this.sound.startMurmur(); window.removeEventListener('keydown', startAudio); window.removeEventListener('click', startAudio); };
    window.addEventListener('keydown', startAudio); window.addEventListener('click', startAudio);

    this.applyState(state, true);
    this.drawMinimap();
    this.hud.setDistrict(start);
    this.lighting.setDistrict(start.id);

    window.addEventListener('resize', () => this.resize());
    this.resize();
    this.hud.tickBtn.onclick = () => this.runTick();
    window.addEventListener('keydown', (e) => this.onKey(e));
    this.renderer.setAnimationLoop(() => this.frame());
  }

  resize() {
    const w = this.root.clientWidth, h = this.root.clientHeight;
    this.renderer.setSize(w, h);
    this.labels.setSize(w, h);
    this.camera.aspect = w / h;
    this.camera.updateProjectionMatrix();
  }

  // ---- state sync -----------------------------------------------------------------------------
  applyState(s: FullState, initial = false) {
    this.state = s;
    for (const n of s.npcs) {
      let a = this.npcs.get(n.id);
      const center = s.clusters.find((c) => c.id === n.cluster)!;
      if (!a) {
        a = new NpcActor(n, eraOf(n.home_cluster), center);
        this.unstick(a.group.position, center);
        this.npcs.set(n.id, a);
        this.scene.add(a.group);
      } else {
        const prevCluster = a.state.cluster;
        a.sync(n);
        if (prevCluster !== n.cluster && !initial) a.travelTo(center);
      }
    }
    for (const [id, a] of this.npcs) if (!s.npcs.some((n) => n.id === id)) { this.scene.remove(a.group); this.npcs.delete(id); }
    this.hud.setCash(s.player.cash);
    this.hud.setUsage(s.usage, s.mode);
    this.lighting.hour = s.hour;
    this.updateWanted();
    for (const b of s.banners ?? []) if (b.startsWith('Exposed!')) this.hud.showExposed(b);
    this.panel.update(s);
    for (const h of this.onStateChange) h(s);
  }

  async reset() {
    const mode = this.state.mode;
    const s = await api.world({ mode, character: this.state.player.character });
    for (const a of this.npcs.values()) { this.scene.remove(a.group); }
    this.npcs.clear();
    this.applyState(s, true);
    const start = s.clusters.find((c) => c.id === s.player.cluster)!;
    const so = SPAWN_OFFSET[start.id] ?? { x: 0, z: 8 };
    this.player.pos.set(start.x + so.x, 0, start.z + so.z);
    this.tickCountdown = TICK_SECONDS;
    this.microTickAt = null;
    this.hud.toast(`World reset (${mode} mode, seed ${s.seed})`);
  }

  /** Move a spawn point out of any building it landed in. */
  unstick(p: THREE.Vector3, center: { x: number; z: number }) {
    if (!blocked(p.x, p.z, this.colliders, 0.8)) return;
    for (let r = 2; r < 40; r += 2) for (let k = 0; k < 12; k++) {
      const a = (k / 12) * Math.PI * 2;
      const x = center.x + Math.cos(a) * r, z = center.z + Math.sin(a) * r;
      if (!blocked(x, z, this.colliders, 0.8)) { p.set(x, 0, z); return; }
    }
  }

  positions(): Positions {
    const npcs: Record<string, { x: number; z: number }> = {};
    for (const [id, a] of this.npcs) npcs[id] = { x: +a.pos.x.toFixed(2), z: +a.pos.z.toFixed(2) };
    return { player: { x: +this.player.pos.x.toFixed(2), z: +this.player.pos.z.toFixed(2), cluster: this.playerCluster()?.id ?? this.state.player.cluster }, npcs };
  }

  playerCluster(): Cluster | null { return districtAt(this.state.clusters, this.player.pos.x, this.player.pos.z) as Cluster | null; }

  updateWanted() {
    const c = this.playerCluster();
    const cop = c ? this.state.npcs.find((n) => n.is_police && n.home_cluster === c.id && n.alive) : null;
    this.hud.setWanted(cop?.wanted_level ?? 0, cop?.name ?? null);
  }

  // ---- ticks ----------------------------------------------------------------------------------
  async runTick() {
    if (this.tickBusy) return;
    this.tickBusy = true;
    this.microTickAt = null;
    this.hud.setTickTimer(0, true);
    const active = this.state.npcs.filter((n) => n.alive && (Math.max(...Object.values(n.emotions)) >= 3 || n.beliefs.some((b) => b.last_heard >= this.state.tick - 2)));
    for (const n of active) this.npcs.get(n.id)?.thinking(true);
    try {
      const r = await api.tick(this.positions());
      for (const a of this.npcs.values()) a.thinking(false);
      this.applyState(r.state);
      this.playTick(r);
    } catch (e) {
      for (const a of this.npcs.values()) a.thinking(false);
      this.hud.toast(`Tick failed: ${(e as Error).message}`, 'bad');
    } finally {
      this.tickBusy = false;
      this.tickCountdown = TICK_SECONDS;
    }
  }

  playTick(r: TickResponse) {
    let delay = 0;
    for (const d of r.decisions) {
      const a = this.npcs.get(d.npc_id);
      if (!a) continue;
      window.setTimeout(() => {
        if (d.target && d.target !== d.npc_id && this.npcs.has(d.target)) a.approach(d.target);
        if (d.action === 'confront_player' || d.action === 'blackmail_player') { a.mode = 'chase'; window.setTimeout(() => { if (a.mode === 'chase' && !a.state.chasing_player) a.mode = 'wander'; }, 7000); }
        a.say(d.line, d.thought, { police: d.action === 'call_police', ms: 12000 });
        if (d.action === 'call_police') this.sound.alert(); else if (d.line) this.sound.pop(); else if (d.thought) this.sound.thought();
      }, delay);
      delay += 700;
    }
    for (const o of r.overheard) window.setTimeout(() => this.hud.fragment(`“${o.fragment}”`), 1200);
    const src = r.source === 'gemini' ? 'Gemini' : 'Rules';
    this.hud.toast(`Tick ${r.tick}: ${r.decisions.filter((d) => d.action !== 'stay_quiet').length} of ${r.decisions.length} agents acted (${src})`);
    for (const ex of r.exposed) this.hud.toast(`Traitor exposed: ${ex}`, 'good');
  }

  scheduleMicroTick() {
    if (this.elapsed - this.lastMicroTick < MICRO_TICK_DEBOUNCE) return;
    this.microTickAt = this.elapsed + MICRO_TICK_DELAY;
    this.lastMicroTick = this.elapsed;
  }

  // ---- player actions -------------------------------------------------------------------------
  async onKey(e: KeyboardEvent) {
    if (isTyping() || document.body.classList.contains('menu-open')) return;
    if (e.code === 'KeyN') this.runTick();
    if (e.code === 'KeyF') this.toggleCar();
    if (e.code === 'KeyM') { this.sound.enabled = !this.sound.enabled; this.sound.setMurmur(0); this.hud.toast(`Sound ${this.sound.enabled ? 'on' : 'off'}`); }
    if (e.code === 'KeyE' && this.nearNpc) this.interact(this.nearNpc);
    if (e.code === 'KeyR' && this.nearHotspot?.id === 'briefcase') this.rob(this.nearHotspot);
    else if (e.code === 'KeyR' && this.nearHotspot) this.hud.toast('Nothing worth taking here.');
    if (e.code === 'Tab') { e.preventDefault(); this.panelOpen = !this.panelOpen; document.body.classList.toggle('panel-open', this.panelOpen); this.panel.toggle(this.panelOpen); if (this.panelOpen) document.exitPointerLock?.(); }
  }

  toggleCar() {
    if (this.car.driving) {
      this.car.driving = false;
      this.player.driving = false;
      this.player.group.visible = true;
      const side = new THREE.Vector3(-Math.sin(this.car.yaw) * 2.2, 0, -Math.cos(this.car.yaw) * 2.2);
      this.player.pos.copy(this.car.pos).add(side);
      this.hud.toast('You get out of the car.');
      return;
    }
    if (this.car.pos.distanceTo(this.player.pos) > 4.5) return;
    this.car.driving = true;
    this.player.driving = true;
    this.player.group.visible = false;
    this.hud.toast('Driving: W/S accelerate, A/D steer, Space brake, F to get out.');
  }

  async rob(h: Hotspot) {
    const text = h.id === 'briefcase' ? "robbed Ken Rosenberg's law office, grabbed the briefcase of cash and sped off in the red sports car" : 'stole the red sports car';
    this.hud.toast(h.id === 'briefcase' ? 'You grab the briefcase...' : 'You take the car...');
    try {
      const r = await api.event(text, this.positions());
      this.applyState(r.state);
      const seen = r.reactions.filter((x) => x.saw_player).map((x) => x.name);
      const heard = r.reactions.filter((x) => !x.saw_player).map((x) => x.name);
      this.sound.cash();
      this.hud.toast(`+$${r.cash_delta} · severity ${r.facts.severity} · ${seen.length ? `seen by ${seen.join(', ')}` : 'nobody identified you'}${heard.length ? ` · ${heard.join(', ')} caught something` : ''}`, 'good');
      for (const x of r.reactions) this.npcs.get(x.npc_id)?.say(x.saw_player ? '!!' : '?!', undefined, { ms: 2500 });
      this.scheduleMicroTick();
    } catch (err) { this.hud.toast(`Rob failed: ${(err as Error).message}`, 'bad'); }
  }

  async interact(a: NpcActor) {
    const npc = a.state;
    const choice = await radialMenu(npc, [
      { id: 'talk', label: 'Talk', key: '1' },
      { id: 'interrogate', label: 'Interrogate', key: '2' },
      { id: 'bribe', label: 'Bribe $200', key: '3' },
      { id: 'threaten', label: 'Threaten', key: '4', danger: true },
      { id: 'silence', label: 'Silence', key: '5', danger: true },
    ]);
    if (!choice) return;
    try {
      if (choice === 'talk') {
        const msg = await textPrompt(`Say something to ${npc.name}`, 'e.g. I was at the Malibu club all night, ask Lance');
        if (!msg) return;
        const r = await api.talk(npc.id, msg, this.positions());
        this.applyState(r.state);
        a.say(r.reply, r.convinced != null ? `convinced ${r.convinced}/5 · ${r.mood}` : r.mood, { ms: 14000 });
        if (r.convinced != null) this.hud.toast(`${npc.name} judged your claim: ${r.convinced}/5${r.convinced_raw !== r.convinced ? ` (Gemini said ${r.convinced_raw}, capped: they saw you)` : ''} (${r.source})`, r.convinced >= 3 ? 'good' : 'bad');
        for (const ex of r.exposed) this.hud.toast(`Traitor exposed!`, 'good');
      } else if (choice === 'silence') {
        this.player.setAiming(true);
        const r = await api.act(npc.id, 'silence', {}, this.positions());
        this.applyState(r.state);
        a.sync({ ...npc, alive: false } as NPC);
        this.hud.toast(`${npc.name} is gone. ${r.witnesses?.length ? `Witnessed by ${r.witnesses.length}.` : 'Nobody saw.'}`, 'bad');
        window.setTimeout(() => this.player.setAiming(false), 2500);
        this.scheduleMicroTick();
      } else {
        if (choice === 'threaten') this.player.setAiming(true);
        const r = await api.act(npc.id, choice, choice === 'bribe' ? { amount: 200 } : {}, this.positions());
        this.applyState(r.state);
        const extra = choice === 'interrogate' ? `${r.max_reveal === 'none' ? 'reveals nothing' : `revealed: ${r.revealed}`}` : r.outcome;
        a.say(r.reply, extra, { ms: 14000 });
        if (r.learned_claim) this.hud.toast(`You learned: ${r.learned_claim.text}`, 'good');
        else this.hud.toast(`${npc.name}: ${r.outcome}${r.ok === false ? '' : ''} (${r.source})`, /refused|failed|ignored/.test(r.outcome) ? 'bad' : '');
        if (choice === 'threaten') { window.setTimeout(() => this.player.setAiming(false), 2500); this.scheduleMicroTick(); }
      }
    } catch (err) { this.hud.toast(`Action failed: ${(err as Error).message}`, 'bad'); }
  }

  drawMinimap() {
    const dots = new Map<string, { x: number; z: number; alive: boolean; police: boolean; chasing: boolean }>();
    for (const [id, a] of this.npcs) dots.set(id, { x: a.pos.x, z: a.pos.z, alive: a.state.alive, police: a.state.is_police, chasing: a.state.chasing_player });
    this.hud.drawMinimap(this.state, { x: this.player.pos.x, z: this.player.pos.z, yaw: this.player.yaw }, dots);
  }

  // ---- frame ----------------------------------------------------------------------------------
  frame() {
    const dt = Math.min(0.05, this.clock.getDelta());
    this.elapsed += dt;
    if (this.car.driving) { this.car.update(dt, this.player.keys, this.colliders); this.player.pos.copy(this.car.pos); this.player.yaw = this.car.yaw - Math.PI / 2 + Math.PI; }
    this.player.update(dt, this.colliders);
    let crowd = 0;
    for (const a of this.npcs.values()) { a.update(dt, this.player.pos, this.npcs, this.colliders); if (a.state.alive && a.pos.distanceTo(this.player.pos) < 25) crowd += 1; }
    this.sound.setMurmur(0.03 + crowd * 0.035);

    const c = this.playerCluster();
    this.hud.setDistrict(c);
    this.lighting.setDistrict(c?.id ?? null);
    this.lighting.update(dt, this.player.pos);
    if ((c?.id ?? null) !== (this.state.player.cluster ?? null) && c) { this.state.player.cluster = c.id; this.updateWanted(); }

    // proximity prompts
    let near: NpcActor | null = null; let nd = 3.2;
    for (const a of this.npcs.values()) { if (!a.state.alive) continue; const d = a.pos.distanceTo(this.player.pos); if (d < nd) { nd = d; near = a; } }
    this.nearNpc = near;
    let hs: Hotspot | null = null;
    for (const h of this.hotspots) if (h.id !== 'red_car' && Math.hypot(h.x - this.player.pos.x, h.z - this.player.pos.z) < h.radius) hs = h;
    this.nearHotspot = hs;
    const nearCar = !this.car.driving && this.car.pos.distanceTo(this.player.pos) < 4.5;
    if (near !== this.lastNear) { this.lastNear = near; if (near) this.panel.select(near.state.id); }
    if (this.car.driving) this.hud.setPrompt('F · get out');
    else if (near) this.hud.setPrompt(`E · talk to ${near.state.name}`);
    else if (hs) this.hud.setPrompt(hs.id === 'briefcase' ? `R · rob ${hs.label}` : hs.label);
    else if (nearCar) this.hud.setPrompt('F · drive the red sports car');
    else this.hud.setPrompt(null);

    // ticks
    if (!this.tickBusy) {
      this.tickCountdown -= dt;
      if (this.microTickAt !== null && this.elapsed >= this.microTickAt) this.runTick();
      else if (this.tickCountdown <= 0) this.runTick();
      else this.hud.setTickTimer(this.microTickAt !== null ? this.microTickAt - this.elapsed : this.tickCountdown, false);
    }

    // minimap + fps (throttled)
    this.fpsAcc += dt; this.fpsN += 1;
    if (this.fpsAcc >= 0.5) {
      this.hud.setFps(this.fpsN / this.fpsAcc); document.title = `Kaanaphoosi · ${(this.fpsN / this.fpsAcc).toFixed(0)} fps`; this.fpsAcc = 0; this.fpsN = 0;
      this.drawMinimap();
    }

    this.renderer.render(this.scene, this.camera);
    this.labels.render(this.scene, this.camera);
    if (this.frames++ === 0) { const i = this.renderer.info.render; document.title = `Kaanaphoosi · ${i.calls} calls · ${i.triangles} tris`; }
  }
  frames = 0;
  lastNear: NpcActor | null = null;
}

function eraOf(cluster: string): '1899' | '1986' | '1992' {
  return cluster === 'valentine' ? '1899' : cluster === 'ocean_beach' ? '1986' : '1992';
}

// ---- start screen -----------------------------------------------------------------------------
async function startScreen(root: HTMLElement): Promise<{ character: string | null; mode: 'agents' | 'rules' }> {
  return new Promise((resolve) => {
    const s = document.createElement('div');
    s.className = 'start';
    s.innerHTML = `<h1>KAANAPHOOSI</h1><h2>Rockstar Crossroads · an AI gossip engine for game NPCs.<br>GTA NPCs react to what they see. Ours talk about it, and lie about it.</h2>
      <div class="chars"></div>
      <div class="row"><label><input type="checkbox" id="rules"> Start in Rules mode (no Gemini)</label></div>
      <div class="row"><button class="btn" id="go">Enter the crossroads</button></div>
      <div class="status">Powered by Gemini · every NPC decision is a real API call, validated by code</div>`;
    const chars = s.querySelector('.chars')!;
    const opts = [
      { id: null, name: 'The Drifter', role: 'a stranger in every town', colour: '#2b2b33' },
      { id: 'cj', name: 'CJ', role: 'Grove Street, 1992', colour: '#2e7d32' },
      { id: 'tommy', name: 'Tommy Vercetti', role: 'Ocean Beach, 1986', colour: '#ef6c00' },
      { id: 'arthur', name: 'Arthur Morgan', role: 'Valentine, 1899', colour: '#558b2f' },
    ];
    let sel: string | null = null;
    for (const o of opts) {
      const b = document.createElement('button');
      b.className = 'char' + (o.id === null ? ' sel' : '');
      b.innerHTML = `<i style="background:${o.colour}"></i><b>${o.name}</b><span>${o.role}</span>`;
      b.onclick = () => { sel = o.id; chars.querySelectorAll('.char').forEach((c) => c.classList.remove('sel')); b.classList.add('sel'); };
      chars.appendChild(b);
    }
    (s.querySelector('#go') as HTMLButtonElement).onclick = () => {
      const rules = (s.querySelector('#rules') as HTMLInputElement).checked;
      s.remove();
      resolve({ character: sel, mode: rules ? 'rules' : 'agents' });
    };
    root.appendChild(s);
  });
}

async function main() {
  const root = document.getElementById('app')!;
  const q = new URLSearchParams(location.search);
  const choice = q.get('autostart')
    ? { character: q.get('character') || null, mode: (q.get('rules') ? 'rules' : 'agents') as 'agents' | 'rules' }
    : await startScreen(root);
  const loading = document.createElement('div');
  loading.className = 'start';
  loading.innerHTML = '<h1>Loading…</h1><div class="status">building three districts</div>';
  root.appendChild(loading);
  await loadCharacterTemplate();
  const state = await api.world({ mode: choice.mode, character: choice.character });
  loading.remove();
  const game = new Game(root, state, choice.character);
  (window as unknown as { game: Game }).game = game;
  // ?script=rob,tick,tick lets demos and headless tests drive the game without input.
  const script = (q.get('script') ?? '').split(',').filter(Boolean);
  for (const step of script) {
    if (step === 'rob') { const h = game.hotspots.find((x) => x.id === 'briefcase')!; game.player.pos.set(h.x + 2, 0, h.z + 1); await game.rob(h); }
    else if (step === 'tick') await game.runTick();
    else if (step.startsWith('goto:')) { const c = state.clusters.find((x) => x.id === step.slice(5)); if (c) { const so = SPAWN_OFFSET[c.id]; game.player.pos.set(c.x + so.x, 0, c.z + so.z); } }
    else if (step.startsWith('talk:')) { const [id, ...m] = step.slice(5).split(':'); const r = await api.talk(id, m.join(':'), game.positions()); game.applyState(r.state); game.npcs.get(id)?.say(r.reply, `convinced ${r.convinced}/5`); }
    else if (step.startsWith('wait:')) await new Promise((res) => setTimeout(res, Number(step.slice(5))));
    else if (step.startsWith('panel:')) { game.panelOpen = true; document.body.classList.add('panel-open'); game.panel.tab = step.slice(6) as Panel['tab']; game.panel.toggle(true); }
  }
}

main().catch((e) => { document.body.innerHTML = `<pre style="padding:20px;color:#f88">${String(e)}</pre>`; });
