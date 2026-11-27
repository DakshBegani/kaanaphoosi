// An NPC in the 3D world: articulated rig, floating portrait+name badge, mood ring, bubbles,
// fast police pursuit, hands-up reaction to player gun, walk-by recognition, and fallen bodies when shot.
import * as THREE from 'three';
import { CSS2DObject } from 'three/examples/jsm/renderers/CSS2DRenderer.js';
import type { NPC as NPCState } from '../../server/engine/types';
import type { Collider } from '../world/props';
import { makeCharacter, type CharacterRig } from './models';
import { recognitionLine, type RumourKnowledge } from './crowd';

export type NpcMode = 'wander' | 'travel' | 'chase' | 'approach' | 'idle';

const MOOD_COLOURS: Record<string, number> = {
  fear: 0xa86bff,
  anger: 0xff4a3d,
  excitement: 0xffcf40,
  suspicion: 0x3dc8ff,
  calm: 0x55ef9a,
};

export function portraitUrl(id: string): string {
  return `/assets/portraits/${id}.png`;
}

export class NpcActor {
  group = new THREE.Group();
  rig: CharacterRig;
  ring: THREE.Mesh;
  label: CSS2DObject;
  labelEl: HTMLDivElement;
  bubble: CSS2DObject;
  bubbleEl: HTMLDivElement;
  state: NPCState;
  era: '1899' | '1986' | '1992';
  home: THREE.Vector2;
  target = new THREE.Vector2();
  mode: NpcMode = 'wander';
  speed = 1.12;
  wait = 4;
  phase = Math.random() * Math.PI * 2;
  approachId: string | null = null;
  onArrive: (() => void) | null = null;
  travelPath: THREE.Vector2[] = [];
  alertEl: HTMLDivElement;

  /** Timestamp (performance.now()) until which this NPC stands still (speaking / listening). */
  holdUntil = 0;
  /** Optional world position to face while holding still. */
  facePos: THREE.Vector3 | null = null;
  /** True while locked in a player cutscene conversation. */
  inCutscene = false;
  /** True while Gemini is thinking for this NPC. */
  isThinking = false;
  /** True while player is aiming a gun directly at this NPC. */
  handsUp = false;
  /** Pending confrontation line when chasing the player to initiate a cutscene. */
  pendingConfront: { action: string; line: string; thought: string } | null = null;
  /** Cooldown timestamp (elapsed s) so police/walk-by reactions don't re-trigger back-to-back. */
  lastCalloutAt = -999;
  policeCooldownUntil = -999;
  private bubbleTimer = 0;

  constructor(state: NPCState, era: '1899' | '1986' | '1992', districtCenter: { x: number; z: number }) {
    this.state = state;
    this.era = era;
    const hat = state.is_police && era !== '1899' ? 'cap' : era === '1899' ? 'cowboy' : 'none';
    const shades = era === '1986' && (state.id === 'tommy' || state.id === 'lance' || state.is_police);
    this.rig = makeCharacter(state.colour, { hat, seed: state.name.length, shades });
    this.group.add(this.rig.root);

    this.ring = new THREE.Mesh(
      new THREE.RingGeometry(0.56, 0.78, 28).rotateX(-Math.PI / 2),
      new THREE.MeshBasicMaterial({ color: MOOD_COLOURS.calm, transparent: true, opacity: 0.85 }),
    );
    this.ring.position.y = 0.03;
    this.group.add(this.ring);

    const lab = document.createElement('div');
    lab.className = 'npc-label' + (state.is_police ? ' police' : '');
    const avatar = document.createElement('img');
    avatar.className = 'npc-avatar';
    avatar.src = portraitUrl(state.id);
    avatar.alt = state.name;
    avatar.decoding = 'async';
    avatar.onerror = () => { avatar.style.display = 'none'; };
    const txt = document.createElement('span');
    txt.textContent = state.name;
    lab.append(avatar, txt);
    this.labelEl = lab;
    this.label = new CSS2DObject(lab);
    this.label.position.set(0, 2.68, 0);
    this.group.add(this.label);

    this.bubbleEl = document.createElement('div');
    this.bubbleEl.className = 'bubble-stack';
    this.bubble = new CSS2DObject(this.bubbleEl);
    this.bubble.position.set(0, 3.35, 0);
    this.group.add(this.bubble);

    this.alertEl = document.createElement('div');
    this.alertEl.className = 'police-alert';
    this.alertEl.textContent = '🚨';
    this.alertEl.style.display = 'none';
    this.bubbleEl.appendChild(this.alertEl);

    this.group.position.set(state.position.x, 0, state.position.z);
    this.home = new THREE.Vector2(districtCenter.x, districtCenter.z);
    this.pickWanderTarget(true);
    this.sync(state);
  }

  get pos(): THREE.Vector3 { return this.group.position; }

  sync(state: NPCState) {
    this.state = state;
    const mood = strongest(state);
    const hex = MOOD_COLOURS[mood.name] ?? MOOD_COLOURS.calm;
    (this.ring.material as THREE.MeshBasicMaterial).color.setHex(hex);
    (this.ring.material as THREE.MeshBasicMaterial).opacity = state.alive ? 0.4 + 0.12 * mood.value : 0;
    this.ring.visible = state.alive;
    this.labelEl.style.setProperty('--mood', `#${hex.toString(16).padStart(6, '0')}`);
    // Keep fallen body visible on the street instead of vanishing!
    this.group.visible = true;
    if (!state.alive) {
      this.clearBubbles();
      this.label.visible = false;
      this.rig.animateProcedural(0, false, false, false, false, true);
      return;
    }
    const shouldChase = state.chasing_player || (state.is_police && state.wanted_level >= 1);
    if (shouldChase && this.mode !== 'approach') this.mode = 'chase';
    else if (!shouldChase && this.mode === 'chase' && !this.pendingConfront) this.mode = 'wander';
    this.alertEl.style.display = state.is_police && state.wanted_level >= 1 ? 'block' : 'none';
  }

  setHome(center: { x: number; z: number }) { this.home.set(center.x, center.z); }

  colliders: Collider[] = [];
  /** Set by the game: asks Gemini for a fresh in-character line for a situation (null = nothing to say). */
  requestLine: ((situation: string) => Promise<string | null>) | null = null;

  /** Say a line written for this situation; silent if none can be produced in time. */
  sayFrom(situation: string, thought?: string, opts: { police?: boolean; ms?: number; face?: THREE.Vector3; noFreeze?: boolean } = {}) {
    if (!this.requestLine) return;
    this.requestLine(situation).then((line) => { if (line && this.state.alive) this.say(line, thought, opts); }).catch(() => undefined);
  }

  pickWanderTarget(initial = false) {
    for (let i = 0; i < 10; i++) {
      const a = Math.random() * Math.PI * 2;
      const r = 4 + Math.random() * 15;
      const x = this.home.x + Math.cos(a) * r;
      const z = this.home.y + Math.sin(a) * r;
      if (!blocked(x, z, this.colliders, 0.85)) { this.target.set(x, z); break; }
    }
    this.wait = initial ? 3 + Math.random() * 6 : 6 + Math.random() * 8;
  }

  /** Walk to another district via the crossroads at the origin. */
  travelTo(center: { x: number; z: number }) {
    this.travelPath = [new THREE.Vector2(0, 0), new THREE.Vector2(center.x + 4, center.z + 4)];
    this.mode = 'travel';
    this.speed = 2.2;
    this.setHome(center);
  }

  /** Walk up to another NPC, then fire `onArrive` once face-to-face. */
  approach(id: string, onArrive?: () => void) {
    this.approachId = id;
    this.onArrive = onArrive ?? null;
    this.mode = 'approach';
    this.wait = 4.5;
  }

  /** Hold position and face `lookAt` for `ms` milliseconds (used for speaking & listening). */
  holdStill(ms: number, lookAt?: THREE.Vector3 | null) {
    this.holdUntil = Math.max(this.holdUntil, performance.now() + ms);
    if (lookAt) this.facePos = lookAt.clone();
  }

  update(
    dt: number,
    elapsed: number,
    player: THREE.Vector3,
    others: Map<string, NpcActor>,
    colliders: Collider[],
    playerDriving = false,
    aimedAtMe = false,
    playerArmedNear = false,
    activeWaveRumour: RumourKnowledge | null = null,
    agents: AgentCircle[] = [],
  ) {
    this.colliders = colliders;
    if (this.state.alive) {
      // Nobody stands inside anybody else: resolve overlaps with every other agent every frame.
      const sep = pushOut(this.group.position.x, this.group.position.z, this.state.id, 0.6, agents, colliders);
      this.group.position.x = sep.x; this.group.position.z = sep.z;
    }
    if (!this.state.alive) {
      this.label.visible = false;
      this.bubble.visible = false;
      this.rig.animateProcedural(0, false, false, false, false, true);
      return;
    }

    const now = performance.now();
    const dp = this.group.position.distanceTo(player);
    this.label.visible = !this.inCutscene && dp < 55;
    this.bubble.visible = !this.inCutscene && dp < 65;

    const p = this.group.position;
    const here = new THREE.Vector2(p.x, p.z);
    let moving = false;

    // 1. Player aiming gun at non-police NPC -> throw hands up and freeze!
    if (!this.inCutscene && !this.state.is_police && (aimedAtMe || (playerArmedNear && dp < 5.5 && this.state.traits.temperament <= 3))) {
      this.handsUp = true;
      const yaw = Math.atan2(player.x - p.x, player.z - p.z);
      this.group.rotation.y = lerpAngle(this.group.rotation.y, yaw, Math.min(1, dt * 10));
      if (aimedAtMe && elapsed - this.lastCalloutAt > 4.5) {
        this.lastCalloutAt = elapsed;
        this.sayFrom(`the player is pointing a pistol at you right now, ${this.state.traits.temperament >= 4 ? 'and you are not the type to back down' : 'and you are scared'}; react in one breath`, 'gun aimed at me', { ms: 4000, face: player });
      }
      this.phase += dt * 3;
      this.rig.animateProcedural(this.phase, false, false, false, true, false);
      return;
    }
    this.handsUp = false;

    // Police pursuing player NEVER stop for speaking bubbles — they sprint right up to question/arrest you!
    const policePursuing = this.state.is_police && (this.state.wanted_level >= 1 || this.state.chasing_player) && elapsed >= this.policeCooldownUntil;
    if (policePursuing && !this.inCutscene) {
      this.mode = 'chase';
      this.holdUntil = 0;
    }

    // 2. Walk-by recognition for non-police NPCs! When you walk near an NPC who believes a crime rumour about you,
    // they turn, stare at you, and call you out automatically without needing E!
    const suspectsPlayer = !this.state.is_police && (
      this.state.beliefs.some((b) => b.status !== 'disbelieved') &&
      (this.state.opinion_of_player < 0 || this.state.emotions.fear >= 2 || activeWaveRumour !== null)
    );
    if (!this.inCutscene && !policePursuing && !playerDriving && suspectsPlayer && dp < 8.2 && activeWaveRumour && elapsed - this.lastCalloutAt > 12) {
      this.lastCalloutAt = elapsed;
      this.say(recognitionLine(this.era, activeWaveRumour), `suspects ${ 'you' }`, { ms: 6500, face: player });
    }

    const frozenForTalk = this.inCutscene || this.isThinking || (!policePursuing && now < this.holdUntil);
    const playerNearbyPause = !policePursuing && !playerDriving && !this.inCutscene && dp < 4.2 && (this.mode === 'wander' || this.mode === 'idle');

    if (frozenForTalk || playerNearbyPause) {
      const look = this.inCutscene || playerNearbyPause ? player : this.facePos;
      if (look) {
        const yaw = Math.atan2(look.x - p.x, look.z - p.z);
        this.group.rotation.y = lerpAngle(this.group.rotation.y, yaw, Math.min(1, dt * 9));
      }
    } else {
      this.facePos = null;
      let goal: THREE.Vector2 | null = null;
      let stopAt = 0.7;

      if (this.mode === 'chase') {
        goal = new THREE.Vector2(player.x, player.z);
        stopAt = 2.4;
        // Police sprint fast (6.2 > player walk 4.4!) so walking away won't save you — they run right up to you!
        this.speed = this.state.is_police ? (this.state.wanted_level >= 3 ? 6.8 : 5.9) : 4.2;
        if (this.state.is_police && dp < 28 && elapsed - this.lastCalloutAt > 6.5) {
          this.lastCalloutAt = elapsed;
          this.sayFrom(`you are the law and you are running after the player to stop them (wanted level ${this.state.wanted_level} of 5); shout at them to stop, naming your authority in your era's way`, `wanted ${this.state.wanted_level}★`, { police: true, ms: 4200, noFreeze: true });
        }
      } else if (this.mode === 'approach' && this.approachId) {
        const o = others.get(this.approachId);
        if (o && o.state.alive) {
          goal = new THREE.Vector2(o.pos.x, o.pos.z);
          stopAt = 2.15;
          this.speed = 2.1;
          const distToTarget = here.distanceTo(goal);
          this.wait -= dt;
          if (distToTarget <= stopAt + 0.15 || this.wait <= 0) {
            const cb = this.onArrive;
            this.onArrive = null;
            this.mode = 'wander';
            this.approachId = null;
            this.speed = 1.12;
            this.pickWanderTarget();
            this.holdStill(8500, o.pos);
            o.holdStill(8500, this.pos);
            cb?.();
            goal = null;
          }
        } else {
          const cb = this.onArrive;
          this.onArrive = null;
          this.mode = 'wander';
          this.approachId = null;
          this.speed = 1.12;
          cb?.();
        }
      } else if (this.mode === 'travel') {
        goal = this.travelPath[0] ?? null;
        if (goal && here.distanceTo(goal) < 2) { this.travelPath.shift(); goal = this.travelPath[0] ?? null; }
        if (!goal) { this.mode = 'wander'; this.speed = 1.12; this.pickWanderTarget(); }
      } else {
        if (this.wait > 0) {
          this.wait -= dt;
          goal = null;
        } else {
          goal = this.target;
          this.speed = 1.12;
          if (here.distanceTo(goal) < 0.85) {
            goal = null;
            this.pickWanderTarget();
          }
        }
      }

      if (goal) {
        const d = goal.clone().sub(here);
        const dist = d.length();
        if (dist > stopAt) {
          d.normalize().multiplyScalar(this.speed * dt);
          let nx = p.x + d.x, nz = p.z + d.y;
          if (blocked(nx, nz, colliders, 0.58)) {
            if (!blocked(nx, p.z, colliders, 0.58)) { nz = p.z; }
            else if (!blocked(p.x, nz, colliders, 0.58)) { nx = p.x; }
            else { nx = p.x; nz = p.z; if (this.mode === 'wander') this.pickWanderTarget(); }
          }
          const sep = pushOut(nx, nz, this.state.id, 0.6, agents, colliders);
          p.x = sep.x;
          p.z = sep.z;
          moving = Math.hypot(p.x - here.x, p.z - here.y) > 0.002;
          const yaw = Math.atan2(d.x, d.y);
          this.group.rotation.y = lerpAngle(this.group.rotation.y, yaw, Math.min(1, dt * 10));
        } else if (this.mode === 'chase') {
          const yaw = Math.atan2(d.x, d.y);
          this.group.rotation.y = lerpAngle(this.group.rotation.y, yaw, Math.min(1, dt * 10));
        }
      }
    }

    // Animation
    if (this.rig.mixer) {
      this.rig.mixer.update(dt);
      const want = moving ? (this.speed > 2.5 ? 'run' : 'walk') : 'idle';
      for (const k of ['idle', 'walk', 'run'] as const) {
        const a = this.rig.clips[k];
        if (!a) continue;
        if (k === want && !a.isRunning()) a.reset().fadeIn(0.2).play();
        if (k !== want && a.isRunning()) a.fadeOut(0.2);
      }
    } else {
      const sprinting = this.speed > 3.5;
      this.phase += dt * (moving ? (sprinting ? 15 : 8.5) : 2.2);
      this.rig.animateProcedural(this.phase, moving, sprinting, this.state.is_police && policePursuing && this.state.wanted_level >= 3, false, false);
    }
  }

  /** Show a speech bubble with typewriter text; holds the NPC in place unless `noFreeze` (for sprinting cops!). */
  say(line: string, thought?: string, opts: { police?: boolean; ms?: number; face?: THREE.Vector3; noFreeze?: boolean } = {}) {
    this.clearBubbles();
    const ms = opts.ms ?? 9500;
    if ((line || thought) && !opts.noFreeze) {
      this.holdStill(Math.min(ms, 8000), opts.face);
    }
    if (line) {
      const el = document.createElement('div');
      el.className = 'speech';
      this.bubbleEl.appendChild(el);
      typewriter(el, line, 16);
    }
    if (thought) {
      const th = document.createElement('div');
      th.className = 'thought';
      th.textContent = `💭 ${thought}`;
      this.bubbleEl.appendChild(th);
    }
    this.alertEl.style.display = opts.police || (this.state.is_police && this.state.wanted_level >= 1) ? 'block' : 'none';
    this.bubbleEl.appendChild(this.alertEl);
    window.clearTimeout(this.bubbleTimer);
    this.bubbleTimer = window.setTimeout(() => this.clearBubbles(), ms);
  }

  thinking(on: boolean) {
    this.isThinking = on;
    const ex = this.bubbleEl.querySelector('.dots');
    if (on && !ex) {
      const d = document.createElement('div');
      d.className = 'speech dots';
      d.textContent = '•••';
      this.bubbleEl.prepend(d);
    }
    if (!on && ex) ex.remove();
  }

  clearBubbles() {
    window.clearTimeout(this.bubbleTimer);
    for (const c of Array.from(this.bubbleEl.children)) if (c !== this.alertEl) c.remove();
    if (!(this.state.is_police && this.state.wanted_level >= 1)) this.alertEl.style.display = 'none';
  }
}

export interface AgentCircle { id: string; x: number; z: number; r: number }

/** Push a point out of every other agent's circle (the player included), staying out of buildings. */
export function pushOut(x: number, z: number, selfId: string, selfR: number, agents: AgentCircle[], colliders: Collider[]): { x: number; z: number } {
  let rx = x, rz = z;
  for (const o of agents) {
    if (o.id === selfId) continue;
    const dx = rx - o.x, dz = rz - o.z;
    const d = Math.hypot(dx, dz);
    const minD = selfR + o.r;
    if (d < minD) {
      const ux = d > 0.0001 ? dx / d : Math.cos(hashAngle(selfId)), uz = d > 0.0001 ? dz / d : Math.sin(hashAngle(selfId));
      const cx = o.x + ux * minD, cz = o.z + uz * minD;
      if (!blocked(cx, cz, colliders, 0.5)) { rx = cx; rz = cz; }
    }
  }
  return { x: rx, z: rz };
}

function hashAngle(s: string): number {
  let h = 0;
  for (let i = 0; i < s.length; i++) h = (h * 31 + s.charCodeAt(i)) >>> 0;
  return (h % 360) * (Math.PI / 180);
}

function separatePoint(
  x: number,
  z: number,
  player: THREE.Vector3,
  others: Map<string, NpcActor>,
  selfId: string,
  playerDriving: boolean,
): { x: number; z: number } {
  let rx = x, rz = z;
  if (!playerDriving) {
    const dx = rx - player.x, dz = rz - player.z;
    const d = Math.hypot(dx, dz);
    const minD = 1.22;
    if (d < minD && d > 0.0001) {
      rx = player.x + (dx / d) * minD;
      rz = player.z + (dz / d) * minD;
    }
  }
  for (const [id, o] of others) {
    if (id === selfId || !o.state.alive) continue;
    const dx = rx - o.pos.x, dz = rz - o.pos.z;
    const d = Math.hypot(dx, dz);
    const minD = 1.15;
    if (d < minD && d > 0.0001) {
      rx = o.pos.x + (dx / d) * minD;
      rz = o.pos.z + (dz / d) * minD;
    }
  }
  return { x: rx, z: rz };
}

export function strongest(state: NPCState): { name: string; value: number } {
  let name = 'calm'; let value = 0;
  for (const [k, v] of Object.entries(state.emotions)) if (v > value) { name = k; value = v; }
  return value >= 1 ? { name, value } : { name: 'calm', value: 0 };
}

export function blocked(x: number, z: number, colliders: Collider[], r = 0.5): boolean {
  for (const c of colliders) if (x + r > c.minX && x - r < c.maxX && z + r > c.minZ && z - r < c.maxZ) return true;
  return false;
}

export function lerpAngle(a: number, b: number, t: number): number {
  let d = b - a;
  while (d > Math.PI) d -= Math.PI * 2;
  while (d < -Math.PI) d += Math.PI * 2;
  return a + d * t;
}

export function typewriter(el: HTMLElement, text: string, msPerChar: number) {
  let i = 0;
  el.textContent = '';
  const step = () => {
    if (!el.isConnected) return;
    i += 1;
    el.textContent = text.slice(0, i);
    if (i < text.length) window.setTimeout(step, msPerChar);
  };
  step();
}
