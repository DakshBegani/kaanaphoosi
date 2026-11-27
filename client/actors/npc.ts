// An NPC in the 3D world: capsule (or GLB) body, floating name, mood ring, bubbles, and a tiny brain for movement.
import * as THREE from 'three';
import { CSS2DObject } from 'three/examples/jsm/renderers/CSS2DRenderer.js';
import type { NPC as NPCState } from '../../server/engine/types';
import type { Collider } from '../world/props';
import { makeCharacter, type CharacterRig } from './models';

export type NpcMode = 'wander' | 'travel' | 'chase' | 'approach' | 'idle';

const MOOD_COLOURS: Record<string, number> = { fear: 0x9b5cff, anger: 0xff4a3d, excitement: 0xffc83d, suspicion: 0x3dc8ff, calm: 0x55ff99 };

export class NpcActor {
  group = new THREE.Group();
  rig: CharacterRig;
  ring: THREE.Mesh;
  label: CSS2DObject;
  bubble: CSS2DObject;
  bubbleEl: HTMLDivElement;
  state: NPCState;
  home: THREE.Vector2;
  target = new THREE.Vector2();
  mode: NpcMode = 'wander';
  speed = 1.6;
  wait = 0;
  phase = Math.random() * Math.PI * 2;
  approachId: string | null = null;
  travelPath: THREE.Vector2[] = [];
  alertEl: HTMLDivElement;

  constructor(state: NPCState, era: '1899' | '1986' | '1992', districtCenter: { x: number; z: number }) {
    this.state = state;
    const hat = state.is_police && era !== '1899' ? 'cap' : era === '1899' ? 'cowboy' : 'none';
    this.rig = makeCharacter(state.colour, { hat, seed: state.name.length });
    this.group.add(this.rig.root);
    this.ring = new THREE.Mesh(new THREE.RingGeometry(0.55, 0.75, 24).rotateX(-Math.PI / 2), new THREE.MeshBasicMaterial({ color: MOOD_COLOURS.calm, transparent: true, opacity: 0.85 }));
    this.ring.position.y = 0.03;
    this.group.add(this.ring);

    const lab = document.createElement('div');
    lab.className = 'npc-label' + (state.is_police ? ' police' : '');
    lab.textContent = state.name;
    this.label = new CSS2DObject(lab);
    this.label.position.set(0, 2.75, 0);
    this.group.add(this.label);

    this.bubbleEl = document.createElement('div');
    this.bubbleEl.className = 'bubble-stack';
    this.bubble = new CSS2DObject(this.bubbleEl);
    this.bubble.position.set(0, 3.3, 0);
    this.group.add(this.bubble);

    this.alertEl = document.createElement('div');
    this.alertEl.className = 'police-alert';
    this.alertEl.textContent = '!';
    this.alertEl.style.display = 'none';
    this.bubbleEl.appendChild(this.alertEl);

    this.group.position.set(state.position.x, 0, state.position.z);
    this.home = new THREE.Vector2(districtCenter.x, districtCenter.z);
    this.pickWanderTarget();
    this.sync(state);
  }

  get pos(): THREE.Vector3 { return this.group.position; }

  sync(state: NPCState) {
    this.state = state;
    const mood = strongest(state);
    (this.ring.material as THREE.MeshBasicMaterial).color.setHex(MOOD_COLOURS[mood.name] ?? MOOD_COLOURS.calm);
    (this.ring.material as THREE.MeshBasicMaterial).opacity = 0.35 + 0.13 * mood.value;
    this.group.visible = state.alive;
    if (state.chasing_player && this.mode !== 'approach') this.mode = 'chase';
    else if (!state.chasing_player && this.mode === 'chase') this.mode = 'wander';
  }

  setHome(center: { x: number; z: number }) { this.home.set(center.x, center.z); }

  colliders: Collider[] = [];

  pickWanderTarget() {
    for (let i = 0; i < 8; i++) {
      const a = Math.random() * Math.PI * 2;
      const r = 6 + Math.random() * 26;
      const x = this.home.x + Math.cos(a) * r, z = this.home.y + Math.sin(a) * r;
      if (!blocked(x, z, this.colliders, 0.8)) { this.target.set(x, z); break; }
    }
    this.wait = 1 + Math.random() * 4;
  }

  /** Walk to another district via the crossroads at the origin. */
  travelTo(center: { x: number; z: number }) {
    this.travelPath = [new THREE.Vector2(0, 0), new THREE.Vector2(center.x + 4, center.z + 4)];
    this.mode = 'travel';
    this.speed = 2.4;
    this.setHome(center);
  }

  approach(id: string) { this.approachId = id; this.mode = 'approach'; this.wait = 6; }

  update(dt: number, player: THREE.Vector3, others: Map<string, NpcActor>, colliders: Collider[]) {
    this.colliders = colliders;
    if (!this.state.alive) return;
    // Labels and bubbles only within earshot of the player.
    const dp = this.group.position.distanceTo(player);
    this.label.visible = dp < 55;
    this.bubble.visible = dp < 70;
    let moving = false;
    const p = this.group.position;
    const here = new THREE.Vector2(p.x, p.z);
    let goal: THREE.Vector2 | null = null;
    let stopAt = 0.6;

    if (this.mode === 'chase') { goal = new THREE.Vector2(player.x, player.z); stopAt = 2.2; this.speed = 2.6; }
    else if (this.mode === 'approach' && this.approachId) {
      const o = others.get(this.approachId);
      if (o) { goal = new THREE.Vector2(o.pos.x, o.pos.z); stopAt = 2.0; this.speed = 2.2; }
      this.wait -= dt;
      if (this.wait <= 0) { this.mode = 'wander'; this.approachId = null; this.speed = 1.6; this.pickWanderTarget(); }
    } else if (this.mode === 'travel') {
      goal = this.travelPath[0] ?? null;
      if (goal && here.distanceTo(goal) < 2) { this.travelPath.shift(); goal = this.travelPath[0] ?? null; }
      if (!goal) { this.mode = 'wander'; this.speed = 1.6; this.pickWanderTarget(); }
    } else {
      goal = this.target;
      if (here.distanceTo(goal) < 0.8) {
        this.wait -= dt;
        goal = null;
        if (this.wait <= 0) this.pickWanderTarget();
      }
    }

    if (goal) {
      const d = goal.clone().sub(here);
      const dist = d.length();
      if (dist > stopAt) {
        d.normalize().multiplyScalar(this.speed * dt);
        const nx = p.x + d.x, nz = p.z + d.y;
        if (blocked(nx, nz, colliders)) {
          // slide: try each axis, else pick another target
          if (!blocked(nx, p.z, colliders)) p.x = nx;
          else if (!blocked(p.x, nz, colliders)) p.z = nz;
          else if (this.mode === 'wander') this.pickWanderTarget();
        } else { p.x = nx; p.z = nz; }
        moving = true;
        const yaw = Math.atan2(d.x, d.y);
        this.group.rotation.y = lerpAngle(this.group.rotation.y, yaw, Math.min(1, dt * 8));
      } else if (this.mode === 'chase' || this.mode === 'approach') {
        const yaw = Math.atan2(d.x, d.y);
        this.group.rotation.y = lerpAngle(this.group.rotation.y, yaw, Math.min(1, dt * 8));
      }
    }

    // animation
    if (this.rig.mixer) {
      this.rig.mixer.update(dt);
      const want = moving ? (this.speed > 2 ? 'run' : 'walk') : 'idle';
      for (const k of ['idle', 'walk', 'run'] as const) {
        const a = this.rig.clips[k];
        if (!a) continue;
        if (k === want && !a.isRunning()) a.reset().fadeIn(0.2).play();
        if (k !== want && a.isRunning()) a.fadeOut(0.2);
      }
    } else {
      this.phase += dt * (moving ? 10 : 2);
      this.rig.root.position.y = moving ? Math.abs(Math.sin(this.phase)) * 0.12 : Math.sin(this.phase) * 0.02;
      this.rig.root.rotation.z = moving ? Math.sin(this.phase) * 0.05 : 0;
    }
  }

  /** Show a speech bubble with typewriter text; optional grey thought bubble underneath. */
  say(line: string, thought?: string, opts: { police?: boolean; ms?: number } = {}) {
    this.clearBubbles();
    if (line) {
      const el = document.createElement('div');
      el.className = 'speech';
      this.bubbleEl.appendChild(el);
      typewriter(el, line, 18);
    }
    if (thought) {
      const th = document.createElement('div');
      th.className = 'thought';
      th.textContent = thought;
      this.bubbleEl.appendChild(th);
    }
    this.alertEl.style.display = opts.police ? 'block' : 'none';
    this.bubbleEl.appendChild(this.alertEl);
    const ms = opts.ms ?? 9000;
    window.setTimeout(() => this.clearBubbles(), ms);
  }

  thinking(on: boolean) {
    const ex = this.bubbleEl.querySelector('.dots');
    if (on && !ex) { const d = document.createElement('div'); d.className = 'speech dots'; d.textContent = '...'; this.bubbleEl.prepend(d); }
    if (!on && ex) ex.remove();
  }

  clearBubbles() {
    for (const c of Array.from(this.bubbleEl.children)) if (c !== this.alertEl) c.remove();
    this.alertEl.style.display = 'none';
  }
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
