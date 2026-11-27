// Third-person player: WASD, mouse orbit, live equippable pistol (G/RMB to draw & aim, LMB to shoot),
// solid NPC collisions, muzzle flash, and cinematic cutscene camera framing.
import * as THREE from 'three';
import type { Collider } from '../world/props';
import { makeCharacter, makePistol, type CharacterRig } from './models';
import { blocked, lerpAngle } from './npc';

export interface CircleObstacle {
  x: number;
  z: number;
  r: number;
}

export class Player {
  group = new THREE.Group();
  rig: CharacterRig;
  pistol: THREE.Group;
  muzzleFlash: THREE.Mesh;
  yaw = 0;           // camera yaw
  pitch = 0.28;      // camera pitch
  dist = 7.0;
  keys = new Set<string>();
  /** Persistent gun-in-hand toggle (G or Q). */
  gunDrawn = false;
  /** Right-click ADS hold. */
  rmbAiming = false;
  phase = 0;
  speedWalk = 4.4;
  speedRun = 8.6;
  locked = false;
  velocity = new THREE.Vector3();
  snapped = false;
  driving = false;
  /** Callback fired when the player pulls the trigger (LMB while gun is out). */
  onShoot: (() => void) | null = null;
  private lastShotAt = 0;
  private flashUntil = 0;
  /** When set, locks player movement and frames an over-the-shoulder cutscene shot. */
  cutsceneTarget: THREE.Vector3 | null = null;
  private lookAtCur = new THREE.Vector3();

  constructor(
    public camera: THREE.PerspectiveCamera,
    canvas: HTMLCanvasElement,
    colour: THREE.ColorRepresentation = 0x2b2b33,
    hat: 'cap' | 'cowboy' | 'none' = 'none',
  ) {
    this.rig = makeCharacter(colour, { hat, seed: 3 });
    this.group.add(this.rig.root);

    this.pistol = makePistol();
    this.pistol.scale.setScalar(1.35);
    this.pistol.position.set(0.48, 1.44, 0.58);
    this.pistol.visible = false;

    this.muzzleFlash = new THREE.Mesh(
      new THREE.SphereGeometry(0.18, 8, 8),
      new THREE.MeshBasicMaterial({ color: 0xffe866 }),
    );
    this.muzzleFlash.position.set(0, 0.06, 0.48);
    this.muzzleFlash.visible = false;
    this.pistol.add(this.muzzleFlash);
    this.group.add(this.pistol);

    window.addEventListener('keydown', (e) => { if (!isTyping()) this.keys.add(e.code); });
    window.addEventListener('keyup', (e) => this.keys.delete(e.code));
    window.addEventListener('blur', () => { this.keys.clear(); this.rmbAiming = false; });

    canvas.addEventListener('contextmenu', (e) => e.preventDefault());
    canvas.addEventListener('mousedown', (e) => {
      if (document.body.classList.contains('menu-open') || this.cutsceneTarget) return;
      if (!this.locked) {
        canvas.requestPointerLock();
        if (e.button === 2) { this.rmbAiming = true; this.syncWeapon(); }
        return;
      }
      if (e.button === 2) {
        this.rmbAiming = true;
        this.syncWeapon();
      } else if (e.button === 0 && this.aiming && !this.driving) {
        const now = performance.now();
        if (now - this.lastShotAt >= 320) {
          this.lastShotAt = now;
          this.triggerMuzzleRecoil();
          this.onShoot?.();
        }
      }
    });
    window.addEventListener('mouseup', (e) => {
      if (e.button === 2) {
        this.rmbAiming = false;
        this.syncWeapon();
      }
    });

    document.addEventListener('pointerlockchange', () => {
      this.locked = document.pointerLockElement === canvas;
      document.body.classList.toggle('locked', this.locked);
      if (!this.locked) this.rmbAiming = false;
      this.syncWeapon();
    });
    document.addEventListener('mousemove', (e) => {
      if (!this.locked || this.cutsceneTarget) return;
      const sens = this.rmbAiming ? 0.0017 : 0.0025;
      this.yaw -= e.movementX * sens;
      this.pitch = THREE.MathUtils.clamp(this.pitch + e.movementY * 0.0019, -0.28, 1.05);
    });
    document.addEventListener('wheel', (e) => {
      if (this.cutsceneTarget) return;
      this.dist = THREE.MathUtils.clamp(this.dist + e.deltaY * 0.01, 3.5, 14);
    }, { passive: true });
  }

  get pos() { return this.group.position; }

  get aiming(): boolean { return (this.gunDrawn || this.rmbAiming) && !this.driving; }

  toggleGun(force?: boolean) {
    this.gunDrawn = force !== undefined ? force : !this.gunDrawn;
    this.syncWeapon();
  }

  setAiming(on: boolean) {
    this.gunDrawn = on;
    this.syncWeapon();
  }

  private syncWeapon() {
    this.pistol.visible = (this.gunDrawn || this.rmbAiming) && !this.driving;
  }

  triggerMuzzleRecoil() {
    this.muzzleFlash.visible = true;
    this.flashUntil = performance.now() + 85;
    this.pitch = THREE.MathUtils.clamp(this.pitch - 0.032, -0.28, 1.05);
  }

  /** World position of the gun barrel tip (for bullet tracers). */
  barrelWorldPos(): THREE.Vector3 {
    const v = new THREE.Vector3();
    this.muzzleFlash.getWorldPosition(v);
    return v;
  }

  update(dt: number, colliders: Collider[], obstacles: CircleObstacle[] = []) {
    if (this.muzzleFlash.visible && performance.now() > this.flashUntil) {
      this.muzzleFlash.visible = false;
    }

    const inCutscene = !!this.cutsceneTarget;
    const fwd = new THREE.Vector3(-Math.sin(this.yaw), 0, -Math.cos(this.yaw));
    const right = new THREE.Vector3(-fwd.z, 0, fwd.x);
    const move = new THREE.Vector3();
    if (!inCutscene && !isTyping() && !document.body.classList.contains('menu-open')) {
      if (this.keys.has('KeyW') || this.keys.has('ArrowUp')) move.add(fwd);
      if (this.keys.has('KeyS') || this.keys.has('ArrowDown')) move.sub(fwd);
      if (this.keys.has('KeyA') || this.keys.has('ArrowLeft')) move.sub(right);
      if (this.keys.has('KeyD') || this.keys.has('ArrowRight')) move.add(right);
    }
    const sprint = (this.keys.has('ShiftLeft') || this.keys.has('ShiftRight')) && !this.rmbAiming;
    const speed = (sprint ? this.speedRun : this.speedWalk) * (this.rmbAiming ? 0.72 : 1);
    const moving = move.lengthSq() > 0 && !this.driving && !inCutscene;
    const p = this.group.position;

    if (moving) {
      move.normalize().multiplyScalar(speed * dt);
      let nx = p.x + move.x, nz = p.z + move.z;
      if (blocked(nx, nz, colliders, 0.58)) {
        if (!blocked(nx, p.z, colliders, 0.58)) nz = p.z;
        else if (!blocked(p.x, nz, colliders, 0.58)) nx = p.x;
        else { nx = p.x; nz = p.z; }
      }
      p.x = THREE.MathUtils.clamp(nx, -200, 220);
      p.z = THREE.MathUtils.clamp(nz, -200, 120);
      if (!this.aiming) {
        const yaw = Math.atan2(move.x, move.z);
        this.group.rotation.y = lerpAngle(this.group.rotation.y, yaw, Math.min(1, dt * 11));
      }
    }

    // Solid circle-circle collision against all living NPCs, locals, and the parked car.
    if (!this.driving) {
      const playerR = 0.58;
      for (const o of obstacles) {
        const dx = p.x - o.x, dz = p.z - o.z;
        const d = Math.hypot(dx, dz);
        const minD = playerR + o.r;
        if (d < minD) {
          const ux = d > 0.0001 ? dx / d : 1;
          const uz = d > 0.0001 ? dz / d : 0;
          const candX = o.x + ux * minD;
          const candZ = o.z + uz * minD;
          if (!blocked(candX, candZ, colliders, 0.55)) {
            p.x = candX;
            p.z = candZ;
          }
        }
      }
    }

    if (this.cutsceneTarget) {
      const tx = this.cutsceneTarget.x, tz = this.cutsceneTarget.z;
      const dx = tx - p.x, dz = tz - p.z;
      const distToNpc = Math.hypot(dx, dz);
      if (distToNpc < 1.85 && distToNpc > 0.01) {
        const backX = tx - (dx / distToNpc) * 2.15;
        const backZ = tz - (dz / distToNpc) * 2.15;
        if (!blocked(backX, backZ, colliders, 0.55)) {
          p.x = THREE.MathUtils.lerp(p.x, backX, Math.min(1, dt * 8));
          p.z = THREE.MathUtils.lerp(p.z, backZ, Math.min(1, dt * 8));
        }
      }
      const faceYaw = Math.atan2(dx, dz);
      this.group.rotation.y = lerpAngle(this.group.rotation.y, faceYaw, Math.min(1, dt * 10));
    } else if (this.aiming) {
      // Face crosshair direction so shooting feels snappy and accurate!
      this.group.rotation.y = lerpAngle(this.group.rotation.y, this.yaw + Math.PI, Math.min(1, dt * 16));
    }

    // Animation
    if (this.rig.mixer) {
      this.rig.mixer.update(dt);
      const want = moving ? (sprint ? 'run' : 'walk') : 'idle';
      for (const k of ['idle', 'walk', 'run'] as const) {
        const a = this.rig.clips[k]; if (!a) continue;
        if (k === want && !a.isRunning()) a.reset().fadeIn(0.15).play();
        if (k !== want && a.isRunning()) a.fadeOut(0.15);
      }
    } else {
      this.phase += dt * (moving ? (sprint ? 15 : 10) : 2.2);
      this.rig.animateProcedural(this.phase, moving, sprint, this.aiming, false, false);
    }

    // Camera: cutscene over-the-shoulder, tight ADS shoulder cam when aiming gun, or free orbit.
    let wantPos: THREE.Vector3;
    let wantLook: THREE.Vector3;
    const targetFov = inCutscene ? 44 : this.rmbAiming ? 48 : 60;
    if (Math.abs(this.camera.fov - targetFov) > 0.05) {
      this.camera.fov = THREE.MathUtils.lerp(this.camera.fov, targetFov, Math.min(1, dt * 8));
      this.camera.updateProjectionMatrix();
    }

    if (this.cutsceneTarget) {
      const npcP = this.cutsceneTarget;
      const toNpc = new THREE.Vector3(npcP.x - p.x, 0, npcP.z - p.z);
      if (toNpc.lengthSq() < 0.001) toNpc.set(0, 0, 1);
      toNpc.normalize();
      const side = new THREE.Vector3(-toNpc.z, 0, toNpc.x);
      wantPos = new THREE.Vector3(
        p.x - toNpc.x * 2.25 + side.x * 1.15,
        p.y + 1.82,
        p.z - toNpc.z * 2.25 + side.z * 1.15,
      );
      if (blocked(wantPos.x, wantPos.z, colliders, 0.35)) {
        const alt = new THREE.Vector3(
          p.x - toNpc.x * 2.25 - side.x * 1.15,
          p.y + 1.82,
          p.z - toNpc.z * 2.25 - side.z * 1.15,
        );
        if (!blocked(alt.x, alt.z, colliders, 0.35)) wantPos = alt;
      }
      wantLook = new THREE.Vector3(
        THREE.MathUtils.lerp(p.x, npcP.x, 0.78),
        1.32,
        THREE.MathUtils.lerp(p.z, npcP.z, 0.78),
      );
    } else if (this.aiming) {
      // Over-the-right-shoulder gun aiming camera so the crosshair lines up cleanly downrange!
      const shoulderOffset = right.clone().multiplyScalar(0.68);
      const anchor = p.clone().add(new THREE.Vector3(0, 1.65, 0)).add(shoulderOffset);
      const aimDist = this.rmbAiming ? 3.2 : 4.5;
      const off = new THREE.Vector3(
        Math.sin(this.yaw) * Math.cos(this.pitch),
        Math.sin(this.pitch),
        Math.cos(this.yaw) * Math.cos(this.pitch),
      ).multiplyScalar(aimDist);
      wantPos = anchor.clone().add(off);
      wantPos.y = Math.max(0.95, wantPos.y);
      const aimDir = new THREE.Vector3(
        -Math.sin(this.yaw) * Math.cos(this.pitch),
        -Math.sin(this.pitch),
        -Math.cos(this.yaw) * Math.cos(this.pitch),
      );
      wantLook = anchor.clone().add(aimDir.multiplyScalar(25));
    } else {
      wantLook = p.clone().add(new THREE.Vector3(0, 1.65, 0));
      const d = this.driving ? this.dist * 1.6 : this.dist;
      const off = new THREE.Vector3(
        Math.sin(this.yaw) * Math.cos(this.pitch),
        Math.sin(this.pitch),
        Math.cos(this.yaw) * Math.cos(this.pitch),
      ).multiplyScalar(d);
      wantPos = wantLook.clone().add(off);
      for (let k = 1; k >= 0.2; k -= 0.1) {
        const cand = wantLook.clone().add(off.clone().multiplyScalar(k));
        if (!blocked(cand.x, cand.z, colliders, 0.3)) { wantPos = cand; break; }
      }
      wantPos.y = Math.max(0.85, wantPos.y);
    }

    if (!this.snapped) {
      this.camera.position.copy(wantPos);
      this.lookAtCur.copy(wantLook);
      this.snapped = true;
    } else {
      const camLerp = Math.min(1, dt * (inCutscene ? 6.5 : this.aiming ? 16 : 10));
      this.camera.position.lerp(wantPos, camLerp);
      this.lookAtCur.lerp(wantLook, camLerp);
    }
    this.camera.lookAt(this.lookAtCur);
  }
}

export function isTyping(): boolean {
  const a = document.activeElement;
  return !!a && (a.tagName === 'INPUT' || a.tagName === 'TEXTAREA');
}
