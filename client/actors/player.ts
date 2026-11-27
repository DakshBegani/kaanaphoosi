// Third-person player: WASD relative to the camera, mouse orbit (pointer lock), Shift to sprint.
import * as THREE from 'three';
import type { Collider } from '../world/props';
import { makeCharacter, makePistol, type CharacterRig } from './models';
import { blocked, lerpAngle } from './npc';

export class Player {
  group = new THREE.Group();
  rig: CharacterRig;
  pistol: THREE.Group;
  yaw = 0;           // camera yaw
  pitch = 0.35;      // camera pitch
  dist = 7.5;
  keys = new Set<string>();
  aiming = false;
  phase = 0;
  speedWalk = 4.2;
  speedRun = 8.5;
  locked = false;
  velocity = new THREE.Vector3();
  snapped = false;
  driving = false;

  constructor(public camera: THREE.PerspectiveCamera, canvas: HTMLCanvasElement, colour: THREE.ColorRepresentation = 0x2b2b33, hat: 'cap' | 'cowboy' | 'none' = 'none') {
    this.rig = makeCharacter(colour, { hat, seed: 3 });
    this.group.add(this.rig.root);
    this.pistol = makePistol();
    this.pistol.position.set(0.45, 1.35, 0.45);
    this.pistol.visible = false;
    this.group.add(this.pistol);

    window.addEventListener('keydown', (e) => { if (!isTyping()) this.keys.add(e.code); });
    window.addEventListener('keyup', (e) => this.keys.delete(e.code));
    window.addEventListener('blur', () => this.keys.clear());
    canvas.addEventListener('click', () => { if (!this.locked && !document.body.classList.contains('menu-open')) canvas.requestPointerLock(); });
    document.addEventListener('pointerlockchange', () => { this.locked = document.pointerLockElement === canvas; document.body.classList.toggle('locked', this.locked); });
    document.addEventListener('mousemove', (e) => {
      if (!this.locked) return;
      this.yaw -= e.movementX * 0.0025;
      this.pitch = THREE.MathUtils.clamp(this.pitch + e.movementY * 0.002, -0.2, 1.2);
    });
    document.addEventListener('wheel', (e) => { this.dist = THREE.MathUtils.clamp(this.dist + e.deltaY * 0.01, 3.5, 14); }, { passive: true });
  }

  get pos() { return this.group.position; }

  setAiming(on: boolean) { this.aiming = on; this.pistol.visible = on; }

  update(dt: number, colliders: Collider[]) {
    const fwd = new THREE.Vector3(-Math.sin(this.yaw), 0, -Math.cos(this.yaw));
    const right = new THREE.Vector3(fwd.z, 0, -fwd.x);
    const move = new THREE.Vector3();
    if (this.keys.has('KeyW') || this.keys.has('ArrowUp')) move.add(fwd);
    if (this.keys.has('KeyS') || this.keys.has('ArrowDown')) move.sub(fwd);
    if (this.keys.has('KeyA') || this.keys.has('ArrowLeft')) move.sub(right);
    if (this.keys.has('KeyD') || this.keys.has('ArrowRight')) move.add(right);
    const sprint = this.keys.has('ShiftLeft') || this.keys.has('ShiftRight');
    const speed = (sprint ? this.speedRun : this.speedWalk) * (this.aiming ? 0.6 : 1);
    const moving = move.lengthSq() > 0 && !this.driving;
    if (moving) {
      move.normalize().multiplyScalar(speed * dt);
      const p = this.group.position;
      const nx = p.x + move.x, nz = p.z + move.z;
      if (!blocked(nx, nz, colliders, 0.55)) { p.x = nx; p.z = nz; }
      else if (!blocked(nx, p.z, colliders, 0.55)) p.x = nx;
      else if (!blocked(p.x, nz, colliders, 0.55)) p.z = nz;
      p.x = THREE.MathUtils.clamp(p.x, -200, 220);
      p.z = THREE.MathUtils.clamp(p.z, -200, 120);
      const yaw = Math.atan2(move.x, move.z);
      this.group.rotation.y = lerpAngle(this.group.rotation.y, yaw, Math.min(1, dt * 10));
    }
    if (this.aiming) this.group.rotation.y = lerpAngle(this.group.rotation.y, this.yaw + Math.PI, Math.min(1, dt * 10));

    // animation
    if (this.rig.mixer) {
      this.rig.mixer.update(dt);
      const want = moving ? (sprint ? 'run' : 'walk') : 'idle';
      for (const k of ['idle', 'walk', 'run'] as const) {
        const a = this.rig.clips[k]; if (!a) continue;
        if (k === want && !a.isRunning()) a.reset().fadeIn(0.15).play();
        if (k !== want && a.isRunning()) a.fadeOut(0.15);
      }
    } else {
      this.phase += dt * (moving ? (sprint ? 16 : 11) : 2);
      this.rig.root.position.y = moving ? Math.abs(Math.sin(this.phase)) * (sprint ? 0.18 : 0.1) : Math.sin(this.phase) * 0.02;
    }

    // camera: orbit behind the player, lower when aiming
    const target = this.group.position.clone().add(new THREE.Vector3(0, 1.7, 0));
    const d = this.aiming ? this.dist * 0.55 : this.driving ? this.dist * 1.6 : this.dist;
    const off = new THREE.Vector3(Math.sin(this.yaw) * Math.cos(this.pitch), Math.sin(this.pitch), Math.cos(this.yaw) * Math.cos(this.pitch)).multiplyScalar(d);
    let want = target.clone().add(off);
    // Pull the camera in when a building would sit between it and the player.
    for (let k = 1; k >= 0.2; k -= 0.1) {
      const p = target.clone().add(off.clone().multiplyScalar(k));
      if (!blocked(p.x, p.z, colliders, 0.3)) { want = p; break; }
    }
    want.y = Math.max(0.8, want.y);
    if (!this.snapped) { this.camera.position.copy(want); this.snapped = true; }
    else this.camera.position.lerp(want, Math.min(1, dt * 10));
    this.camera.lookAt(target);
  }
}

export function isTyping(): boolean {
  const a = document.activeElement;
  return !!a && (a.tagName === 'INPUT' || a.tagName === 'TEXTAREA');
}
