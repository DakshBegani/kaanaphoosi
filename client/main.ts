// Kaanaphoosi: Rockstar Crossroads. Entry point: start screen, 3D world, live gunplay & shooting,
// 30 street locals + fast rumour wave, time-aware/eyewitness-aware police stops, and open-source Kokoro TTS voice playback.
import * as THREE from 'three';
import { CSS2DRenderer } from 'three/examples/jsm/renderers/CSS2DRenderer.js';
import './style.css';
import { api, type FullState, type Positions, type TickResponse } from './api';
import { loadCharacterTemplate } from './actors/models';
import { NpcActor, blocked, portraitUrl, type AgentCircle } from './actors/npc';
import { CrowdActor, spawnCrowd, whisperRelayLine, type RumourKnowledge } from './actors/crowd';
import { Player, isTyping, type CircleObstacle } from './actors/player';
import { Car } from './actors/car';
import { Sound } from './ui/sound';
import { VoiceEngine } from './ui/voice';
import { Hud, type CutsceneTurn, type MinimapDot } from './ui/hud';
import { Panel } from './ui/panel';
import { buildWorld, districtAt, SPAWN_OFFSET, type Hotspot } from './world/districts';
import type { Collider } from './world/props';
import { Lighting } from './world/lighting';
import type { Cluster, NPC } from '../server/engine/types';

const TICK_SECONDS = 45;
const MICRO_TICK_DELAY = 1.2;

const ALL_PORTRAIT_IDS = [
  'cj', 'sweet', 'big_smoke', 'tenpenny',
  'tommy', 'lance', 'ken', 'ruiz',
  'arthur', 'dutch', 'micah', 'malloy',
];

function preloadPortraits() {
  for (const id of ALL_PORTRAIT_IDS) {
    const img = new Image();
    img.decoding = 'async';
    img.src = portraitUrl(id);
  }
}

interface HitCandidate {
  kind: 'npc' | 'crowd';
  id: string;
  name: string;
  pos: THREE.Vector3;
  npcActor?: NpcActor;
  crowdActor?: CrowdActor;
}

class Game {
  scene = new THREE.Scene();
  camera = new THREE.PerspectiveCamera(60, 1, 0.1, 450);
  renderer: THREE.WebGLRenderer;
  labels: CSS2DRenderer;
  hud: Hud;
  lighting: Lighting;
  player!: Player;
  npcs = new Map<string, NpcActor>();
  crowd: CrowdActor[] = [];
  districtRumours = new Map<string, RumourKnowledge>();
  /** Tracks cops who personally witnessed the player shoot/rob with their own eyes (no alibis allowed!). */
  policeEyewitness = new Map<string, { crime: string; victimName?: string; at: number }>();
  private nextRippleAt = 0;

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
  activeCutsceneNpc: NpcActor | null = null;
  aimedTarget: HitCandidate | null = null;
  aimHoldNpcId: string | null = null;
  aimHoldSec = 0;
  aimThreatenedIds = new Set<string>();
  panelOpen = false;
  panel: Panel;
  car!: Car;
  sound = new Sound();
  voice = new VoiceEngine();
  onStateChange: ((s: FullState) => void)[] = [];

  constructor(public root: HTMLElement, state: FullState, character: string | null) {
    this.renderer = new THREE.WebGLRenderer({ antialias: true, powerPreference: 'high-performance' });
    this.renderer.setPixelRatio(Math.min(window.devicePixelRatio, 2));
    this.renderer.outputColorSpace = THREE.SRGBColorSpace;
    this.renderer.shadowMap.enabled = true;
    this.renderer.shadowMap.type = THREE.PCFSoftShadowMap;
    this.renderer.toneMapping = THREE.ACESFilmicToneMapping;
    this.renderer.toneMappingExposure = 1.28;
    this.renderer.domElement.className = 'three';
    root.appendChild(this.renderer.domElement);

    this.labels = new CSS2DRenderer();
    this.labels.domElement.className = 'labels';
    root.appendChild(this.labels.domElement);

    this.hud = new Hud(root);
    this.panel = new Panel(root);
    this.panel.onState = (s) => this.applyState(s);
    this.panel.onReset = () => this.reset();
    this.panel.onClose = () => this.togglePanel(false);
    this.hud.panelBtn.onclick = () => this.togglePanel(!this.panelOpen);
    this.lighting = new Lighting(this.scene);

    const built = buildWorld(state.clusters);
    this.scene.add(built.group);
    this.colliders = built.colliders;
    this.hotspots = built.hotspots;

    this.spawnAllCrowd(state.clusters);

    const start = state.clusters.find((c) => c.id === state.player.cluster)!;
    const era = eraOf(state.player.cluster);
    const chosen = character ? state.npcs.find((n) => n.id === character) : null;
    this.player = new Player(this.camera, this.renderer.domElement, chosen?.colour ?? 0x2b2b33, era === '1899' ? 'cowboy' : 'none');
    const so = SPAWN_OFFSET[start.id] ?? { x: 0, z: 8 };
    this.player.pos.set(start.x + so.x, 0, start.z + so.z);
    this.player.yaw = Math.atan2(this.player.pos.x - start.x, this.player.pos.z - start.z);
    this.player.onShoot = () => this.firePistol();
    this.scene.add(this.player.group);

    const carSpot = this.hotspots.find((h) => h.id === 'red_car')!;
    this.car = new Car(carSpot.x, carSpot.z);
    this.car.unstick(this.colliders);
    this.scene.add(this.car.group);

    const startAudio = () => {
      this.sound.startMurmur();
      window.removeEventListener('keydown', startAudio);
      window.removeEventListener('click', startAudio);
    };
    window.addEventListener('keydown', startAudio);
    window.addEventListener('click', startAudio);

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

  private spawnAllCrowd(clusters: Cluster[]) {
    for (const c of this.crowd) this.scene.remove(c.group);
    this.crowd = spawnCrowd(clusters, this.colliders);
    for (const c of this.crowd) {
      // Wire voice callback when a street local yells or calls out the player!
      const origSay = c.say.bind(c);
      c.say = (line: string, ms?: number, face?: THREE.Vector3) => {
        origSay(line, ms, face);
        const d = c.pos.distanceTo(this.player?.pos ?? c.pos);
        if (d < 22) {
          this.voice.speak(line, {
            speakerId: c.id,
            speakerName: c.name,
            era: c.era,
            distance: d,
            priority: 'ambient',
          });
        }
      };
      this.scene.add(c.group);
    }
    this.districtRumours.clear();
    this.policeEyewitness.clear();
  }

  /** Voice a world line; `show` runs the moment the audio starts so the bubble and the voice line up. */
  private speakNpcWorld(a: NpcActor, line: string, urgent: boolean, show: () => void) {
    if (!line || line.length < 3) { show(); return; }
    const d = a.pos.distanceTo(this.player.pos);
    this.voice.speak(line, { speakerId: a.state.id, speakerName: a.state.name, era: a.era, distance: d, priority: urgent ? 'urgent' : 'ambient' }, show);
  }

  /** Gemini-written lines for recurring situations, fetched in batches of variants so nothing repeats. */
  private lineCache = new Map<string, string[]>();
  private linePending = new Map<string, Promise<string[]>>();
  async requestLine(npcId: string, situation: string): Promise<string | null> {
    const key = `${npcId}|${situation}`;
    const have = this.lineCache.get(key);
    if (have && have.length) return have.shift()!;
    let p = this.linePending.get(key);
    if (!p) {
      p = api.lines(npcId, situation, 4, Math.floor(Math.random() * 1e6), this.positions()).then((r) => r.lines).catch(() => []);
      this.linePending.set(key, p);
      p.finally(() => this.linePending.delete(key));
    }
    const lines = (await p).slice();
    const first = lines.shift() ?? null;
    this.lineCache.set(key, lines);
    return first;
  }

  togglePanel(open: boolean) {
    this.panelOpen = open;
    document.body.classList.toggle('panel-open', this.panelOpen);
    this.panel.toggle(this.panelOpen);
    if (this.panelOpen) document.exitPointerLock?.();
  }

  resize() {
    const w = this.root.clientWidth, h = this.root.clientHeight;
    this.renderer.setSize(w, h);
    this.labels.setSize(w, h);
    this.camera.aspect = w / h;
    this.camera.updateProjectionMatrix();
  }

  applyState(s: FullState, initial = false) {
    this.state = s;
    for (const n of s.npcs) {
      let a = this.npcs.get(n.id);
      const center = s.clusters.find((c) => c.id === n.cluster)!;
      if (!a) {
        a = new NpcActor(n, eraOf(n.home_cluster), center);
        // Hook spatial voice onto every NPC bubble!
        const actor = a;
        const origSay = actor.say.bind(actor);
        actor.say = (line: string, thought?: string, opts?: { police?: boolean; ms?: number; face?: THREE.Vector3; noFreeze?: boolean }) => {
          if (line && !this.hud.isCutsceneOpen) this.speakNpcWorld(actor, line, !!opts?.police || actor.state.is_police, () => origSay(line, thought, opts));
          else origSay(line, thought, opts);
        };
        actor.requestLine = (situation) => this.requestLine(actor.state.id, situation);
        this.unstick(a.group.position, center);
        this.npcs.set(n.id, a);
        this.scene.add(a.group);
      } else {
        const prevCluster = a.state.cluster;
        a.sync(n);
        if (prevCluster !== n.cluster && !initial) a.travelTo(center);
      }
    }
    for (const [id, a] of this.npcs) {
      if (!s.npcs.some((n) => n.id === id)) {
        this.scene.remove(a.group);
        this.npcs.delete(id);
      }
    }
    this.hud.setCash(s.player.cash);
    this.hud.setUsage(s.usage, s.mode);
    this.lighting.hour = s.hour;
    this.updateWanted();
    for (const b of s.banners ?? []) if (b.startsWith('Exposed!')) this.hud.showExposed(b);
    this.panel.update(s);
    for (const h of this.onStateChange) h(s);
  }

  async reset() {
    this.voice.stop();
    if (this.hud.isCutsceneOpen) this.hud.closeCutscene();
    const mode = this.state.mode;
    const s = await api.world({ mode, character: this.state.player.character });
    for (const a of this.npcs.values()) { this.scene.remove(a.group); }
    this.npcs.clear();
    this.aimThreatenedIds.clear();
    this.spawnAllCrowd(s.clusters);
    this.applyState(s, true);
    const start = s.clusters.find((c) => c.id === s.player.cluster)!;
    const so = SPAWN_OFFSET[start.id] ?? { x: 0, z: 8 };
    this.player.pos.set(start.x + so.x, 0, start.z + so.z);
    this.player.toggleGun(false);
    this.tickCountdown = TICK_SECONDS;
    this.microTickAt = null;
    this.hud.toast(`World reset (${mode} mode, seed ${s.seed})`);
  }

  unstick(p: THREE.Vector3, center: { x: number; z: number }) {
    if (!blocked(p.x, p.z, this.colliders, 0.85)) return;
    for (let r = 2; r < 40; r += 2) for (let k = 0; k < 12; k++) {
      const a = (k / 12) * Math.PI * 2;
      const x = center.x + Math.cos(a) * r, z = center.z + Math.sin(a) * r;
      if (!blocked(x, z, this.colliders, 0.85)) { p.set(x, 0, z); return; }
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

  // ---- Live Shooting, Bullet Tracer & Fast Street Rumour Wave ----------------------------------
  computeAimTarget(maxRange = 36): HitCandidate | null {
    const ray = new THREE.Raycaster();
    ray.setFromCamera(new THREE.Vector2(0, 0), this.camera);
    const ro = ray.ray.origin;
    const rd = ray.ray.direction;

    let best: HitCandidate | null = null;
    let bestT = maxRange;

    const testActor = (cand: HitCandidate, radius: number) => {
      const chest = new THREE.Vector3(cand.pos.x, cand.pos.y + 1.15, cand.pos.z);
      const toChest = chest.clone().sub(ro);
      const t = toChest.dot(rd);
      if (t < 1.2 || t > bestT) return;
      const closest = ro.clone().addScaledVector(rd, t);
      const horiz = Math.hypot(closest.x - chest.x, closest.z - chest.z);
      const vert = Math.abs(closest.y - chest.y);
      if (horiz <= radius && vert <= 1.15) {
        bestT = t;
        best = cand;
      }
    };

    for (const a of this.npcs.values()) {
      if (!a.state.alive) continue;
      testActor({ kind: 'npc', id: a.state.id, name: a.state.name, pos: a.pos, npcActor: a }, 0.68);
    }
    for (const c of this.crowd) {
      if (!c.alive) continue;
      testActor({ kind: 'crowd', id: c.id, name: c.name, pos: c.pos, crowdActor: c }, 0.65);
    }
    return best;
  }

  private spawnBulletTracer(to: THREE.Vector3) {
    const from = this.player.barrelWorldPos();
    const geo = new THREE.BufferGeometry().setFromPoints([from, to]);
    const mat = new THREE.LineBasicMaterial({ color: 0xffe46b, transparent: true, opacity: 0.95 });
    const line = new THREE.Line(geo, mat);
    this.scene.add(line);
    window.setTimeout(() => {
      this.scene.remove(line);
      geo.dispose();
      mat.dispose();
    }, 120);
  }

  /** Mark if a district police officer personally saw the crime with their own eyes! */
  private recordPoliceEyewitnessCheck(clusterId: string, crime: 'murder' | 'gunshot' | 'robbery', victimName?: string) {
    for (const a of this.npcs.values()) {
      if (!a.state.alive || !a.state.is_police || a.state.cluster !== clusterId) continue;
      const d = a.pos.distanceTo(this.player.pos);
      if (d <= 24) {
        this.policeEyewitness.set(a.state.id, { crime, victimName, at: this.elapsed });
      }
    }
  }

  private igniteRumourWave(clusterId: string, origin: THREE.Vector3, crime: 'murder' | 'gunshot' | 'robbery', victimName?: string) {
    const knowledge: RumourKnowledge = {
      crime,
      victimName,
      heardAt: this.elapsed,
      sawDirectly: true,
      hops: 0,
    };
    this.districtRumours.set(clusterId, knowledge);
    this.recordPoliceEyewitnessCheck(clusterId, crime, victimName);

    let screamed = false;
    for (const c of this.crowd) {
      if (!c.alive || c.cluster !== clusterId) continue;
      const d = c.pos.distanceTo(origin);
      if (d < 28) {
        c.learnRumour(knowledge);
        if (crime === 'murder' || crime === 'gunshot') {
          c.panicFrom(origin.x, origin.z, 5.0);
          if (!screamed && d < 22) {
            screamed = true;
            c.say(crime === 'murder' ? `Oh God!! He just shot ${victimName ?? 'somebody'} dead!!` : 'Gunshots!! Everybody run!!', 4200);
          }
        }
      }
    }
    this.nextRippleAt = this.elapsed + 0.95;
  }

  private stepRumourRipple() {
    if (this.elapsed < this.nextRippleAt) return;
    this.nextRippleAt = this.elapsed + 1.05;

    for (const [clusterId, baseRumour] of this.districtRumours) {
      if (this.elapsed - baseRumour.heardAt > 120) continue;
      const locals = this.crowd.filter((c) => c.alive && c.cluster === clusterId);
      const knowers = locals.filter((c) => c.rumour !== null);
      const unaware = locals.filter((c) => c.rumour === null);
      if (!knowers.length || !unaware.length) continue;

      let spreadCount = 0;
      for (const u of unaware) {
        let src: CrowdActor | null = null;
        let bestD = 28;
        for (const k of knowers) {
          const d = k.pos.distanceTo(u.pos);
          if (d < bestD) { bestD = d; src = k; }
        }
        if (src) {
          const hopped: RumourKnowledge = {
            ...baseRumour,
            sawDirectly: false,
            hops: (src.rumour?.hops ?? 0) + 1,
          };
          const showWhisper = spreadCount < 1;
          u.learnRumour(hopped, showWhisper ? whisperRelayLine(u.era, hopped) : undefined, src.pos);
          spreadCount += 1;
        }
      }
    }
  }

  async firePistol() {
    this.sound.gunshot();
    const target = this.computeAimTarget(36);
    const ray = new THREE.Raycaster();
    ray.setFromCamera(new THREE.Vector2(0, 0), this.camera);
    const endPoint = target
      ? target.pos.clone().add(new THREE.Vector3(0, 1.2, 0))
      : ray.ray.origin.clone().addScaledVector(ray.ray.direction, 32);
    this.spawnBulletTracer(endPoint);

    const clusterId = this.playerCluster()?.id ?? this.state.player.cluster;

    // Case 1: Shot a Street Local!
    if (target && target.kind === 'crowd' && target.crowdActor) {
      const victim = target.crowdActor;
      victim.kill();
      this.igniteRumourWave(clusterId, victim.pos, 'murder', victim.name);
      this.sound.siren();
      this.hud.toast(`💀 You shot ${victim.name} (${victim.role})! Witnesses are spreading the word down the street…`, 'bad');
      try {
        const r = await api.event(`gunned down ${victim.name} (${victim.role}) in cold blood on the street`, this.positions());
        this.applyState(r.state);
        this.scheduleMicroTick(true);
      } catch (err) {
        this.hud.toast(`Event error: ${(err as Error).message}`, 'bad');
      }
      return;
    }

    // Case 2: Shot a Main Named NPC (including a Police Officer if you shoot the cop himself!)
    if (target && target.kind === 'npc' && target.npcActor) {
      const a = target.npcActor;
      const victimName = a.state.name;
      const wasCop = a.state.is_police;
      this.igniteRumourWave(clusterId, a.pos, 'murder', victimName);
      if (!wasCop) this.sound.siren();
      try {
        const r = await api.act(a.state.id, 'silence', {}, this.positions());
        this.applyState(r.state);
        a.sync({ ...a.state, alive: false } as NPC);
        this.hud.toast(
          wasCop
            ? `💀 You gunned down ${victimName}! There is no law left in this district—everyone is terrified!`
            : `💀 ${victimName} shot down! ${r.witnesses?.length ? `${r.witnesses.length} cast witnesses + street locals heard the shot!` : 'Gunshot echoed down the block!'}`,
          'bad',
        );
        this.scheduleMicroTick(true);
      } catch (err) {
        this.hud.toast(`Shot failed: ${(err as Error).message}`, 'bad');
      }
      return;
    }

    // Case 3: Warning shot / missed shot in the street!
    this.igniteRumourWave(clusterId, this.player.pos, 'gunshot');
    for (const a of this.npcs.values()) {
      if (a.state.alive && !a.state.is_police && a.pos.distanceTo(this.player.pos) < 18) {
        a.say('Whoa!! Somebody is firing a gun!', 'heard gunshot nearby', { ms: 4000, face: this.player.pos });
      }
    }
    try {
      const r = await api.event('fired a pistol recklessly in the middle of the street', this.positions());
      this.applyState(r.state);
      this.scheduleMicroTick(true);
    } catch {
      // ignore
    }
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
    for (const d of r.decisions) if (d.line) { const a = this.npcs.get(d.npc_id); if (a) void this.voice.prefetch(d.line, { speakerId: d.npc_id, speakerName: a.state.name }); }
    let delay = 0;
    for (const d of r.decisions) {
      if (d.action === 'stay_quiet') continue;
      const a = this.npcs.get(d.npc_id);
      if (!a) continue;

      window.setTimeout(() => {
        if (!a.state.alive || a.inCutscene) return;

        if (d.action === 'confront_player' || d.action === 'blackmail_player') {
          a.pendingConfront = { action: d.action, line: d.line, thought: d.thought };
          a.mode = 'chase';
          window.setTimeout(() => {
            if (a.pendingConfront && !a.inCutscene) {
              a.say(d.line, d.thought, { ms: 10000, face: this.player.pos });
              a.pendingConfront = null;
              if (!a.state.chasing_player) a.mode = 'wander';
            }
          }, 8000);
          return;
        }

        if (d.target && d.target !== d.npc_id && this.npcs.has(d.target)) {
          const listener = this.npcs.get(d.target)!;
          listener.holdStill(4500, a.pos);
          a.approach(d.target, () => {
            if (a.inCutscene) return;
            a.say(d.line, d.thought, { police: d.action === 'call_police', ms: 10500, face: listener.pos });
            if (d.action === 'call_police') this.sound.alert();
          });
          return;
        }

        a.say(d.line, d.thought, { police: d.action === 'call_police', ms: 10500 });
        if (d.action === 'call_police') this.sound.alert();
      }, delay);
      delay += 1300;
    }

    for (const o of r.overheard) window.setTimeout(() => this.hud.fragment(`“${o.fragment}”`), 1400);
    const src = r.source === 'gemini' ? 'Gemini' : 'Rules';
    this.hud.toast(`Tick ${r.tick}: ${r.decisions.filter((d) => d.action !== 'stay_quiet').length} of ${r.decisions.length} agents acted (${src})`);
    for (const ex of r.exposed) this.hud.toast(`Traitor exposed: ${ex}`, 'good');
  }

  scheduleMicroTick(urgent = false) {
    if (!urgent && this.elapsed - this.lastMicroTick < 6) return;
    this.microTickAt = this.elapsed + MICRO_TICK_DELAY;
    this.lastMicroTick = this.elapsed;
  }

  // ---- Player Keys & Cutscene Conversations ---------------------------------------------------
  async onKey(e: KeyboardEvent) {
    if (this.hud.isCutsceneOpen || isTyping() || document.body.classList.contains('menu-open')) return;
    if (e.code === 'KeyG' || e.code === 'KeyQ') {
      this.player.toggleGun();
      this.hud.toast(this.player.gunDrawn ? '🔫 Pistol drawn — Left-Click to shoot, G to holster' : 'Pistol holstered');
    }
    if (e.code === 'KeyN') this.runTick();
    if (e.code === 'KeyF') this.toggleCar();
    if (e.code === 'KeyM') {
      const on = !this.sound.enabled;
      this.sound.enabled = on;
      this.voice.enabled = on;
      if (!on) {
        this.sound.setMurmur(0);
        this.voice.stop();
      }
      this.hud.toast(`Sound & Voices ${on ? 'on 🔊' : 'muted 🔇'}`);
    }
    if (e.code === 'KeyE' && this.nearNpc) {
      e.preventDefault();
      this.startCutscene(this.nearNpc);
    }
    if (e.code === 'KeyR' && this.nearHotspot?.id === 'briefcase') this.rob(this.nearHotspot);
    else if (e.code === 'KeyR' && this.nearHotspot) this.hud.toast('Nothing worth taking here.');
    if (e.code === 'Tab') {
      e.preventDefault();
      this.togglePanel(!this.panelOpen);
    }
  }

  toggleCar() {
    if (this.car.driving) {
      this.car.driving = false;
      this.player.driving = false;
      this.player.group.visible = true;
      const side = new THREE.Vector3(-Math.sin(this.car.yaw) * 2.3, 0, -Math.cos(this.car.yaw) * 2.3);
      this.player.pos.copy(this.car.pos).add(side);
      this.hud.toast('You get out of the car.');
      return;
    }
    if (this.car.pos.distanceTo(this.player.pos) > 4.5) return;
    this.car.driving = true;
    this.player.driving = true;
    this.player.toggleGun(false);
    this.player.group.visible = false;
    this.hud.toast('Driving: W/S accelerate, A/D steer, Space brake, F to get out.');
  }

  async rob(h: Hotspot) {
    const text = h.id === 'briefcase' ? "robbed Ken Rosenberg's law office, grabbed the briefcase of cash and sped off in the red sports car" : 'stole the red sports car';
    this.hud.toast(h.id === 'briefcase' ? 'You grab the briefcase…' : 'You take the car…');
    try {
      const r = await api.event(text, this.positions());
      this.applyState(r.state);
      const seen = r.reactions.filter((x) => x.saw_player).map((x) => x.name);
      const heard = r.reactions.filter((x) => !x.saw_player).map((x) => x.name);
      this.sound.cash();
      this.igniteRumourWave(h.cluster, this.player.pos, 'robbery');
      this.hud.toast(`+$${r.cash_delta} · severity ${r.facts.severity} · ${seen.length ? `seen by ${seen.join(', ')}` : 'nobody identified you'}${heard.length ? ` · ${heard.join(', ')} caught something` : ''}`, 'good');
      for (const x of r.reactions) this.npcs.get(x.npc_id)?.sayFrom(x.saw_player ? `you just watched the player rob Ken Rosenberg's law office in front of you; shout the first thing that comes out` : `you just heard a commotion from Ken Rosenberg's office down the street and caught a glimpse of something; blurt out a reaction`, undefined, { ms: 3500, face: this.player.pos });
      this.scheduleMicroTick(true);
    } catch (err) {
      this.hud.toast(`Rob failed: ${(err as Error).message}`, 'bad');
    }
  }

  /** Enter cinematic cutscene mode with full neural TTS voice playback! */
  startCutscene(
    a: NpcActor,
    confront?: { action: string; line: string; thought: string; policeStop?: boolean },
  ) {
    if (this.hud.isCutsceneOpen || !a.state.alive || this.car.driving) return;
    if (this.panelOpen) this.togglePanel(false);

    this.activeCutsceneNpc = a;
    a.inCutscene = true;
    a.clearBubbles();
    a.pendingConfront = null;
    this.player.rmbAiming = false;
    this.player.toggleGun(false);
    this.player.cutsceneTarget = a.pos;
    this.hud.setPrompt(null);
    this.hud.setWeapon(false, null);

    const npc = a.state;
    const isPoliceStop = !!confront?.policeStop || (npc.is_police && npc.wanted_level >= 1);
    if (isPoliceStop) this.sound.siren();
    else this.sound.pop();

    const waveRumour = this.districtRumours.get(npc.cluster);
    const eyeRecord = this.policeEyewitness.get(npc.id);
    const copSawYou = isPoliceStop && (!!eyeRecord || npc.saw_player_at.length > 0);
    const crimeTime = eyeRecord?.at ?? waveRumour?.heardAt ?? (this.elapsed - 60);
    const crimeAgeSec = Math.max(0, this.elapsed - crimeTime);

    const speakCutsceneLine = (speaker: NPC, line: string, show?: () => void) => {
      this.voice.speak(line, { speakerId: speaker.id, speakerName: speaker.name, era: eraOf(speaker.home_cluster), distance: 0, priority: 'cutscene' }, show);
    };

    const initial: CutsceneTurn = isPoliceStop
      ? { line: '', thought: copSawYou ? `${npc.name} saw you do it` : `Wanted ${npc.wanted_level}★ · acting on what people told them`, badge: `Wanted ${npc.wanted_level}★`, badgeKind: 'bad', policeStop: true, policeEyewitness: copSawYou, crimeAgeSec }
      : confront
        ? { line: '', thought: confront.thought || npc.last_thought || undefined, badge: confront.action === 'blackmail_player' ? 'Blackmailing You' : 'Confronting You', badgeKind: 'bad' }
        : { line: '', thought: undefined };

    // Gemini writes the opening from the NPC's real state; text appears exactly when the voice starts.
    const openingKind = isPoliceStop ? 'police_stop' : confront ? 'confront' : 'approach';
    window.setTimeout(async () => {
      if (!this.hud.isCutsceneOpen) return;
      this.hud.setCutsceneBusy(true, `${npc.name} is sizing you up…`);
      try {
        const r = await api.talk(npc.id, '', this.positions(), openingKind);
        this.applyState(r.state);
        const updated = this.state.npcs.find((n) => n.id === npc.id) ?? npc;
        if (!this.hud.isCutsceneOpen) return;
        speakCutsceneLine(updated, r.reply, () => {
          this.hud.setCutsceneBusy(false);
          this.hud.updateCutsceneTurn(updated, this.state, { ...initial, line: r.reply, options: r.player_options ?? [] });
        });
      } catch (err) {
        this.hud.setCutsceneBusy(false);
        this.hud.updateCutsceneTurn(npc, this.state, { ...initial, line: confront?.line || npc.last_line || '…' });
        this.hud.toast(`Opening failed: ${(err as Error).message}`, 'bad');
      }
    }, 30);

    this.hud.openCutscene(npc, this.state, initial, {
      onTalk: async (message: string) => {
        this.voice.stop();
        this.hud.setCutsceneBusy(true, `${a.state.name} is judging your story…`);
        try {
          const r = await api.talk(a.state.id, message, this.positions());
          this.applyState(r.state);
          const updated = this.state.npcs.find((n) => n.id === a.state.id) ?? a.state;
          const capNote = r.convinced != null && r.convinced_raw !== r.convinced ? ' · capped (eyewitness)' : '';
          const clearedPolice = updated.is_police && (r.convinced ?? 0) >= 3 && updated.wanted_level === 0;
          speakCutsceneLine(updated, r.reply, () => {
            this.hud.setCutsceneBusy(false);
            this.hud.updateCutsceneTurn(updated, this.state, {
              line: r.reply,
              options: r.player_options ?? [],
              thought: clearedPolice
                ? 'Bought your story. Heat cleared, you are free to go.'
                : r.convinced != null ? `Convinced ${r.convinced}/5${capNote} · ${r.source}` : r.source,
              badge: r.convinced != null ? `Convinced ${r.convinced}/5` : undefined,
              badgeKind: (r.convinced ?? 0) >= 3 ? 'good' : 'bad',
              policeStop: isPoliceStop && !clearedPolice,
              policeEyewitness: copSawYou && !clearedPolice,
              crimeAgeSec,
            });
          });
          if (clearedPolice) {
            this.policeEyewitness.delete(updated.id);
            a.policeCooldownUntil = this.elapsed + 22;
            this.hud.toast(`${updated.name} bought your story! Wanted level cleared.`, 'good');
          }
          for (const _ex of r.exposed) this.hud.toast('Traitor exposed!', 'good');
        } catch (err) {
          this.hud.setCutsceneBusy(false);
          this.hud.toast(`Talk failed: ${(err as Error).message}`, 'bad');
        }
      },
      onAction: async (action) => {
        this.voice.stop();
        if (action === 'pull_gun') {
          a.policeCooldownUntil = this.elapsed + 10;
          this.hud.closeCutscene();
          this.player.toggleGun(true);
          this.hud.toast(
            a.state.is_police
              ? `🔫 You drew on ${a.state.name}! Left-Click to shoot or sprint away!`
              : `🔫 Pistol drawn on ${a.state.name}! Left-Click to shoot, or hold aim to intimidate.`,
            'bad',
          );
          return;
        }
        if (action === 'flee') {
          a.policeCooldownUntil = this.elapsed + 8.5;
          this.hud.closeCutscene();
          a.sayFrom('the player just shoved past you and is sprinting away; yell after them', 'suspect bolted!', { police: true, ms: 5000, noFreeze: true });
          this.hud.toast('🏃 You broke free! Sprint (Shift) or grab the red sports car (F)!', 'bad');
          return;
        }

        this.hud.setCutsceneBusy(true, `${a.state.name} reacts…`);
        try {
          const r = await api.act(a.state.id, action, action === 'bribe' ? { amount: 200 } : {}, this.positions());
          this.applyState(r.state);
          const updated = this.state.npcs.find((n) => n.id === a.state.id) ?? a.state;
          const failed = /refused|failed|ignored|nothing/.test(`${r.outcome} ${r.max_reveal ?? ''}`);
          if (action === 'bribe' && !failed && updated.is_police) {
            this.policeEyewitness.delete(updated.id);
            a.policeCooldownUntil = this.elapsed + 25;
            this.hud.toast(`${updated.name} pocketed the $200 and looked the other way!`, 'good');
          }
          const thoughtInfo = action === 'interrogate'
            ? (r.learned_claim ? `Learned: "${r.learned_claim.text}"` : 'Holding back — try bribing, intimidating with your gun, or earning trust first.')
            : `${r.outcome} (${r.source})`;
          speakCutsceneLine(updated, r.reply, () => {
            this.hud.setCutsceneBusy(false);
            this.hud.updateCutsceneTurn(updated, this.state, {
              line: r.reply,
              options: r.player_options ?? [],
              thought: thoughtInfo,
              badge: action === 'interrogate' ? `Reveal: ${r.revealed ?? 'none'}` : r.outcome,
              badgeKind: failed ? 'bad' : 'good',
              policeStop: isPoliceStop && updated.wanted_level > 0,
              policeEyewitness: copSawYou && updated.wanted_level > 0,
              crimeAgeSec,
            });
          });
          if (r.learned_claim) this.hud.toast(`New clue: ${r.learned_claim.text}`, 'good');
          for (const _ex of r.exposed) this.hud.toast('Traitor exposed!', 'good');
        } catch (err) {
          this.hud.setCutsceneBusy(false);
          this.hud.toast(`Action failed: ${(err as Error).message}`, 'bad');
        }
      },
      onClose: () => {
        a.inCutscene = false;
        a.policeCooldownUntil = Math.max(a.policeCooldownUntil, this.elapsed + 7);
        a.holdStill(1400);
        this.player.cutsceneTarget = null;
        this.activeCutsceneNpc = null;
      },
    });
  }

  drawMinimap() {
    const dots = new Map<string, MinimapDot>();
    for (const [id, a] of this.npcs) {
      dots.set(id, { x: a.pos.x, z: a.pos.z, alive: a.state.alive, police: a.state.is_police, chasing: a.state.chasing_player || a.state.wanted_level >= 1 });
    }
    for (const c of this.crowd) {
      dots.set(c.id, { x: c.pos.x, z: c.pos.z, alive: c.alive, police: false, chasing: false, crowd: true, knowsRumour: c.rumour !== null });
    }
    this.hud.drawMinimap(this.state, { x: this.player.pos.x, z: this.player.pos.z, yaw: this.player.yaw }, dots);
  }

  frame() {
    const dt = Math.min(0.05, this.clock.getDelta());
    this.elapsed += dt;

    if (this.car.driving) {
      this.car.update(dt, this.player.keys, this.colliders);
      this.player.pos.copy(this.car.pos);
      this.player.yaw = this.car.cameraYaw;
    }

    const obstacles: CircleObstacle[] = [];
    const agents: AgentCircle[] = [];
    for (const a of this.npcs.values()) if (a.state.alive) { obstacles.push({ x: a.pos.x, z: a.pos.z, r: 0.6 }); agents.push({ id: a.state.id, x: a.pos.x, z: a.pos.z, r: 0.6 }); }
    for (const c of this.crowd) if (c.alive) { obstacles.push({ x: c.pos.x, z: c.pos.z, r: 0.52 }); agents.push({ id: c.id, x: c.pos.x, z: c.pos.z, r: 0.52 }); }
    if (!this.car.driving) { obstacles.push({ x: this.car.pos.x, z: this.car.pos.z, r: 1.55 }); agents.push({ id: 'car', x: this.car.pos.x, z: this.car.pos.z, r: 1.6 }); }
    agents.push({ id: 'player', x: this.player.pos.x, z: this.player.pos.z, r: this.car.driving ? 1.6 : 0.6 });

    this.player.update(dt, this.colliders, obstacles);

    if (this.player.aiming && !this.hud.isCutsceneOpen) {
      this.aimedTarget = this.computeAimTarget(26);
      if (
        this.aimedTarget?.kind === 'npc' &&
        this.aimedTarget.npcActor &&
        !this.aimedTarget.npcActor.state.is_police &&
        !this.aimThreatenedIds.has(this.aimedTarget.id) &&
        this.aimedTarget.pos.distanceTo(this.player.pos) < 12
      ) {
        if (this.aimHoldNpcId === this.aimedTarget.id) {
          this.aimHoldSec += dt;
          if (this.aimHoldSec >= 1.35) {
            const targetNpc = this.aimedTarget.npcActor;
            this.aimThreatenedIds.add(targetNpc.state.id);
            this.aimHoldSec = 0;
            api.act(targetNpc.state.id, 'threaten', {}, this.positions()).then((r) => {
              this.applyState(r.state);
              targetNpc.say(r.reply, r.outcome, { ms: 8000, face: this.player.pos });
              this.hud.toast(`${targetNpc.state.name}: ${r.outcome}`, /worked/.test(r.outcome) ? 'good' : 'bad');
              this.scheduleMicroTick();
            }).catch(() => {});
          }
        } else {
          this.aimHoldNpcId = this.aimedTarget.id;
          this.aimHoldSec = 0;
        }
      } else {
        this.aimHoldNpcId = null;
        this.aimHoldSec = 0;
      }
      this.hud.setWeapon(true, this.aimedTarget?.name ?? null, this.aimHoldSec / 1.35);
    } else {
      this.aimedTarget = null;
      this.aimHoldNpcId = null;
      this.aimHoldSec = 0;
      this.hud.setWeapon(false, null, 0);
    }

    this.stepRumourRipple();

    for (const loc of this.crowd) {
      loc.update(
        dt,
        this.elapsed,
        this.player.pos,
        this.colliders,
        this.aimedTarget?.id === loc.id,
        this.player.aiming,
        this.car.driving,
        agents,
      );
    }

    let crowdCount = 0;
    for (const a of this.npcs.values()) {
      const wave = this.districtRumours.get(a.state.cluster) ?? null;
      a.update(
        dt,
        this.elapsed,
        this.player.pos,
        this.npcs,
        this.colliders,
        this.car.driving,
        this.aimedTarget?.id === a.state.id,
        this.player.aiming,
        wave,
        agents,
      );
      if (a.state.alive && a.pos.distanceTo(this.player.pos) < 25) crowdCount += 1;

      if (!a.state.alive || this.hud.isCutsceneOpen || this.car.driving) continue;
      const distToPlayer = a.pos.distanceTo(this.player.pos);

      if (
        a.state.is_police &&
        (a.state.wanted_level >= 1 || a.state.chasing_player) &&
        this.elapsed >= a.policeCooldownUntil &&
        distToPlayer < 3.6
      ) {
        this.startCutscene(a, { action: 'police_stop', line: '', thought: '', policeStop: true });
        break;
      }

      if (a.pendingConfront && distToPlayer < 3.4) {
        this.startCutscene(a, a.pendingConfront);
        break;
      }
    }
    this.sound.setMurmur(0.03 + crowdCount * 0.03);

    const c = this.playerCluster();
    this.hud.setDistrict(c);
    this.lighting.setDistrict(c?.id ?? null);
    this.lighting.update(dt, this.player.pos);
    if ((c?.id ?? null) !== (this.state.player.cluster ?? null) && c) {
      this.state.player.cluster = c.id;
      this.updateWanted();
    }

    if (this.hud.isCutsceneOpen || this.player.rmbAiming) {
      this.nearNpc = null;
      this.hud.setPrompt(null);
    } else {
      let near: NpcActor | null = null; let nd = 3.6;
      for (const a of this.npcs.values()) {
        if (!a.state.alive) continue;
        const d = a.pos.distanceTo(this.player.pos);
        if (d < nd) { nd = d; near = a; }
      }
      this.nearNpc = near;
      let hs: Hotspot | null = null;
      for (const h of this.hotspots) {
        if (h.id !== 'red_car' && Math.hypot(h.x - this.player.pos.x, h.z - this.player.pos.z) < h.radius) hs = h;
      }
      this.nearHotspot = hs;
      const nearCar = !this.car.driving && this.car.pos.distanceTo(this.player.pos) < 4.5;
      if (near !== this.lastNear) {
        this.lastNear = near;
        if (near) this.panel.select(near.state.id);
      }
      if (this.car.driving) this.hud.setPrompt('F · Exit vehicle');
      else if (hs && hs.id === 'briefcase') this.hud.setPrompt(`R · Rob ${hs.label}`);
      else if (nearCar) this.hud.setPrompt('F · Drive the red sports car');
      else if (near) this.hud.setPrompt(`E · Speak`, near.state);
      else this.hud.setPrompt(null);
    }

    if (!this.tickBusy && !this.hud.isCutsceneOpen) {
      this.tickCountdown -= dt;
      if (this.microTickAt !== null && this.elapsed >= this.microTickAt) this.runTick();
      else if (this.tickCountdown <= 0) this.runTick();
      else this.hud.setTickTimer(this.microTickAt !== null ? this.microTickAt - this.elapsed : this.tickCountdown, false);
    }

    this.fpsAcc += dt; this.fpsN += 1;
    if (this.fpsAcc >= 0.5) {
      this.hud.setFps(this.fpsN / this.fpsAcc);
      document.title = `Kaanaphoosi · ${(this.fpsN / this.fpsAcc).toFixed(0)} fps`;
      this.fpsAcc = 0; this.fpsN = 0;
      this.drawMinimap();
    }

    this.renderer.render(this.scene, this.camera);
    this.labels.render(this.scene, this.camera);
  }
  lastNear: NpcActor | null = null;
}

/** Dynamic, varied, time-accurate & eyewitness-aware police stop lines! */
function policeInterrogationLine(
  cop: NPC,
  wave: RumourKnowledge | undefined,
  eye: { crime: string; victimName?: string; at: number } | undefined,
  sawFirstHand: boolean,
  ageSec: number,
): string {
  const era = eraOf(cop.home_cluster);
  const crime = eye?.crime ?? wave?.crime ?? 'robbery';
  const victim = eye?.victimName ?? wave?.victimName ?? 'somebody';
  const pickOne = (arr: string[]) => arr[Math.floor(Math.random() * arr.length)];

  // 1. Police officer personally SAW YOU commit the crime -> no questions, straight takedown!
  if (sawFirstHand) {
    if (crime === 'murder') {
      if (era === '1899') {
        return pickOne([
          `Drop that iron right now! I watched you gun down ${victim} with my own two eyes—you're hangin' for this!`,
          `Don't even breathe, killer! I just saw you shoot ${victim} dead right in front of my badge!`,
        ]);
      }
      if (era === '1986') {
        return pickOne([
          `DROP THE PIECE RIGHT NOW! I literally just watched you shoot ${victim} dead in my street—hands on your head!`,
          `On the ground, scumbag! Don't even open your mouth, I saw you pull the trigger on ${victim} myself!`,
        ]);
      }
      return pickOne([
        `On your knees right now, homie! I just watched you smoke ${victim} right in front of me!`,
        `Don't say a damn word! I saw you pull that strap on ${victim} with my own eyes!`,
      ]);
    }
    if (crime === 'gunshot') {
      return era === '1899'
        ? "Drop that weapon! I just watched you firin' wild in my street!"
        : "Hands where I can see 'em! I literally just watched you fire that pistol in public!";
    }
    return "Freeze right there! Caught you red-handed at the scene—don't move a muscle!";
  }

  // 2. Police officer did NOT see it — reacting to gunshots/screams/rumours with accurate real-time timing!
  if (ageSec < 35) {
    // Just happened seconds ago!
    if (crime === 'murder') {
      if (era === '1899') {
        return pickOne([
          `Hold up right there! A shot just rang out seconds ago and ${victim} is lyin' dead back yonder—why are you hurryin' away?!`,
          `Stop right where you stand, stranger! Folks are screaming ${victim} just got shot down the road—let me see your hands!`,
        ]);
      }
      if (era === '1986') {
        return pickOne([
          `Hold it right there, pal! A gunshot just echoed down the block seconds ago and ${victim} is dead—what are you doing running from that street?!`,
          `Whoa, stop walking! People back there are screaming someone in your outfit just gunned down ${victim}—empty your pockets and talk fast!`,
        ]);
      }
      return pickOne([
        `Hold up right there! Shots just went off seconds ago and ${victim} is laying on the pavement—why you walking away so fast?!`,
        `Stop moving, homie! Whole block's yelling somebody matching you just smoked ${victim} back there—start talking!`,
      ]);
    }
    if (crime === 'gunshot') {
      return pickOne([
        'Hold it! Gunshots just rang out right down this street seconds ago—keep your hands visible and tell me what happened!',
        "Whoa, stop right there! Somebody just let off rounds back there—you carrying iron on you?!",
      ]);
    }
    return "Hold it right there! Ken Rosenberg's alarm just went off seconds ago and you're walking right away from his block—explain yourself!";
  }

  if (ageSec < 120) {
    // A minute or two ago
    const what = crime === 'murder' ? `${victim} got shot dead` : crime === 'gunshot' ? 'shots were fired' : "Rosenberg's office got robbed";
    return pickOne([
      `Stop right there! Witnesses down the street say ${what} about a minute ago and described you—what were you doing over there?!`,
      `Hold on a minute. Word just reached me that ${what} moments ago, and two locals pointed your way. What's your story?`,
    ]);
  }

  // Older rumour (> 2 mins ago)
  const what = crime === 'murder' ? `the shooting of ${victim}` : 'that robbery earlier';
  return pickOne([
    `Step aside a second. Half the neighbourhood's been whispering your name about ${what}—where were you when it went down?`,
    `Hold up. Rumours keep circling back to you over ${what}. Give me one good reason not to haul you in right now.`,
  ]);
}

function openingGreeting(npc: NPC): string {
  const era = eraOf(npc.home_cluster);
  if (npc.opinion_of_player <= -2 || npc.emotions.anger >= 3) {
    if (era === '1899') return "You got a lot of nerve walkin' up to me right now, stranger. Speak quick.";
    if (era === '1986') return "Watch yourself, pal. Give me one good reason I shouldn't make a call right now.";
    return 'Man, back up off me—what you want?!';
  }
  if (npc.emotions.fear >= 3) {
    if (era === '1899') return 'Lord almighty, keep your voice down… folks are talkin’ all over town.';
    if (era === '1986') return "Whoa, easy, easy! My nerves are completely shot today—what's going on?";
    return 'Yo, keep it low, alright? Streets got eyes everywhere right now.';
  }
  if (era === '1899') return "Howdy, traveller. Word travels fast down this muddy street—what's on your mind?";
  if (era === '1986') return "Hey there, sunshine. Everybody in Ocean Beach has an angle—what's yours?";
  return "Sup, homie. Word's been moving round the cul-de-sac—whatchu need?";
}

function eraOf(cluster: string): '1899' | '1986' | '1992' {
  return cluster === 'valentine' ? '1899' : cluster === 'ocean_beach' ? '1986' : '1992';
}

// ---- Start Screen -----------------------------------------------------------------------------
async function startScreen(root: HTMLElement): Promise<{ character: string | null; mode: 'agents' | 'rules' }> {
  preloadPortraits();
  return new Promise((resolve) => {
    const s = document.createElement('div');
    s.className = 'start';
    s.innerHTML = `
      <div class="start-glow"></div>
      <div class="start-inner">
        <span class="start-badge">GEMINI 4 SPRINTS · LIVE AI GOSSIP SANDBOX</span>
        <h1>KAANAPHOOSI</h1>
        <p class="start-sub"><b>Rockstar Crossroads</b> — Three eras. 42 voiced suspects & locals. Every rumour mutates.<br><em>“GTA NPCs react to what they see. Ours talk about it, and lie about it.”</em></p>

        <div class="start-label">CHOOSE WHO YOU ENTER AS</div>
        <div class="chars"></div>

        <div class="cast-preview">
          <span>Main Cast:</span>
          <div class="cast-avatars">
            ${ALL_PORTRAIT_IDS.map((id) => `<img src="${portraitUrl(id)}" alt="${id}" title="${id.replace('_', ' ')}" />`).join('')}
          </div>
        </div>

        <div class="start-controls">
          <label class="rules-toggle"><input type="checkbox" id="rules"> <span>Start in Utility Rules mode (no Gemini calls)</span></label>
          <button class="btn start-go" id="go">Enter Rockstar Crossroads 🔊 →</button>
        </div>
        <div class="status">Open-Source Kokoro Neural Voices · Live Gunplay (<b>G</b> / <b>Right-Click</b>) · Dynamic Police Pursuits</div>
      </div>
    `;
    const chars = s.querySelector('.chars')!;
    const opts = [
      { id: null, name: 'The Drifter', role: 'Stranger in Every Era', era: 'Ocean Beach · 1986', colour: '#6366f1', img: null },
      { id: 'cj', name: 'CJ', role: 'Grove Street Insider', era: 'Los Santos · 1992', colour: '#2e7d32', img: portraitUrl('cj') },
      { id: 'tommy', name: 'Tommy Vercetti', role: 'Ocean Beach Boss', era: 'Vice City · 1986', colour: '#ef6c00', img: portraitUrl('tommy') },
      { id: 'arthur', name: 'Arthur Morgan', role: 'Outlaw with a Code', era: 'Valentine · 1899', colour: '#b47b38', img: portraitUrl('arthur') },
    ];
    let sel: string | null = null;
    for (const o of opts) {
      const b = document.createElement('button');
      b.type = 'button';
      b.className = 'char' + (o.id === null ? ' sel' : '');
      b.style.setProperty('--char-col', o.colour);
      const artHtml = o.img
        ? `<div class="char-art"><img src="${o.img}" alt="${o.name}" /></div>`
        : `<div class="char-art drifter-art"><span>?</span></div>`;
      b.innerHTML = `${artHtml}<b>${o.name}</b><span>${o.role}</span><small>${o.era}</small>`;
      b.onclick = () => {
        sel = o.id;
        chars.querySelectorAll('.char').forEach((c) => c.classList.remove('sel'));
        b.classList.add('sel');
      };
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
  preloadPortraits();
  const root = document.getElementById('app')!;
  const q = new URLSearchParams(location.search);
  const choice = q.get('autostart')
    ? { character: q.get('character') || null, mode: (q.get('rules') ? 'rules' : 'agents') as 'agents' | 'rules' }
    : await startScreen(root);
  const loading = document.createElement('div');
  loading.className = 'start';
  loading.innerHTML = '<div class="start-inner"><h1>KAANAPHOOSI</h1><div class="status">Building Grove Street, Ocean Beach & Valentine…</div></div>';
  root.appendChild(loading);
  await loadCharacterTemplate();
  const state = await api.world({ mode: choice.mode, character: choice.character });
  loading.remove();
  const game = new Game(root, state, choice.character);
  (window as unknown as { game: Game }).game = game;

  const script = (q.get('script') ?? '').split(',').filter(Boolean);
  for (const step of script) {
    if (step === 'rob') { const h = game.hotspots.find((x) => x.id === 'briefcase')!; game.player.pos.set(h.x + 2, 0, h.z + 1); await game.rob(h); }
    else if (step === 'tick') await game.runTick();
    else if (step.startsWith('goto:')) { const c = state.clusters.find((x) => x.id === step.slice(5)); if (c) { const so = SPAWN_OFFSET[c.id]; game.player.pos.set(c.x + so.x, 0, c.z + so.z); } }
    else if (step.startsWith('talk:')) { const [id, ...m] = step.slice(5).split(':'); const r = await api.talk(id, m.join(':'), game.positions()); game.applyState(r.state); game.npcs.get(id)?.say(r.reply, `convinced ${r.convinced}/5`); }
    else if (step.startsWith('wait:')) await new Promise((res) => setTimeout(res, Number(step.slice(5))));
    else if (step.startsWith('cutscene:')) { const a = game.npcs.get(step.slice(9)); if (a) { game.player.pos.copy(a.pos).add(new THREE.Vector3(2, 0, 0)); game.startCutscene(a); } }
    else if (step.startsWith('panel:')) { game.panel.tab = step.slice(6) as Panel['tab']; game.togglePanel(true); }
  }
}

main().catch((e) => { document.body.innerHTML = `<pre style="padding:20px;color:#f88">${String(e)}</pre>`; });
