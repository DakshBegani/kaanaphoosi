// The drivable red sports car: W forward, S brake/reverse, A/D steer, Space handbrake, F to enter/exit.
// Forward is always the direction the headlights point; collisions slide instead of bouncing.
import * as THREE from 'three';
import type { Collider } from '../world/props';

export class Car {
  group = new THREE.Group();
  yaw = Math.PI / 2;
  speed = 0;
  driving = false;
  wheels: THREE.Mesh[] = [];
  readonly radius = 1.5;

  constructor(x: number, z: number) {
    const body = new THREE.Mesh(new THREE.BoxGeometry(4.4, 0.9, 2.0), new THREE.MeshStandardMaterial({ color: 0xe0202a, roughness: 0.4, metalness: 0.3 }));
    body.position.y = 0.8; body.castShadow = true;
    const cabin = new THREE.Mesh(new THREE.BoxGeometry(2.2, 0.7, 1.8), new THREE.MeshStandardMaterial({ color: 0x222233, roughness: 0.2, metalness: 0.5 }));
    cabin.position.set(-0.2, 1.6, 0); cabin.castShadow = true;
    this.group.add(body, cabin);
    for (const [ox, oz] of [[-1.4, -1.0], [1.4, -1.0], [-1.4, 1.0], [1.4, 1.0]]) {
      const w = new THREE.Mesh(new THREE.CylinderGeometry(0.42, 0.42, 0.3, 12), new THREE.MeshStandardMaterial({ color: 0x111111 }));
      w.rotation.x = Math.PI / 2; w.position.set(ox, 0.42, oz);
      this.group.add(w); this.wheels.push(w);
    }
    // Headlights at local +x: that is the front of the car.
    const lights = new THREE.Mesh(new THREE.BoxGeometry(0.2, 0.25, 1.6), new THREE.MeshBasicMaterial({ color: 0xfff2c0 }));
    lights.position.set(2.2, 0.9, 0);
    const tail = new THREE.Mesh(new THREE.BoxGeometry(0.15, 0.2, 1.6), new THREE.MeshBasicMaterial({ color: 0xff3030 }));
    tail.position.set(-2.2, 0.9, 0);
    this.group.add(lights, tail);
    this.group.position.set(x, 0, z);
    this.group.rotation.y = this.yaw;
  }

  get pos() { return this.group.position; }

  /** Unit vector the headlights point along, in world space (rotation about Y maps local +x to (cos, 0, -sin)). */
  get forward(): THREE.Vector3 { return new THREE.Vector3(Math.cos(this.yaw), 0, -Math.sin(this.yaw)); }

  /** Camera yaw that puts the chase camera directly behind the car. */
  get cameraYaw(): number { const f = this.forward; return Math.atan2(-f.x, -f.z); }

  /** Returns true if the car moved this frame. */
  update(dt: number, keys: Set<string>, colliders: Collider[]): boolean {
    if (!this.driving) { this.speed *= 0.9; return false; }
    const gas = keys.has('KeyW') || keys.has('ArrowUp');
    const rev = keys.has('KeyS') || keys.has('ArrowDown');
    const brake = keys.has('Space');
    if (gas) this.speed += 14 * dt;
    else if (rev) this.speed += (this.speed > 0.5 ? -22 : -9) * dt;   // brake first, then reverse
    this.speed *= brake ? 0.88 : 0.985;
    this.speed = THREE.MathUtils.clamp(this.speed, -7, 26);
    if (Math.abs(this.speed) < 0.05 && !gas && !rev) this.speed = 0;

    const steer = (keys.has('KeyA') || keys.has('ArrowLeft') ? 1 : 0) - (keys.has('KeyD') || keys.has('ArrowRight') ? 1 : 0);
    // Steering authority grows with speed and flips when reversing, like a real car.
    const authority = THREE.MathUtils.clamp(Math.abs(this.speed) / 8, 0, 1) * Math.sign(this.speed || 1);
    this.yaw += steer * dt * 1.9 * authority;

    const f = this.forward;
    const p = this.group.position;
    const dx = f.x * this.speed * dt, dz = f.z * this.speed * dt;
    const nx = p.x + dx, nz = p.z + dz;
    if (!hits(nx, nz, colliders, this.radius)) { p.x = nx; p.z = nz; }
    else if (!hits(nx, p.z, colliders, this.radius)) { p.x = nx; this.speed *= 0.6; }
    else if (!hits(p.x, nz, colliders, this.radius)) { p.z = nz; this.speed *= 0.6; }
    else this.speed *= 0.2;
    p.x = THREE.MathUtils.clamp(p.x, -200, 220);
    p.z = THREE.MathUtils.clamp(p.z, -200, 120);

    this.group.rotation.y = this.yaw;
    for (const w of this.wheels) w.rotation.y += this.speed * dt * 0.8;
    return Math.abs(this.speed) > 0.1;
  }

  /** Nudge the car out of any building it was parked inside. */
  unstick(colliders: Collider[]) {
    const p = this.group.position;
    if (!hits(p.x, p.z, colliders, this.radius)) return;
    for (let r = 1; r < 20; r += 1) for (let k = 0; k < 12; k++) {
      const a = (k / 12) * Math.PI * 2;
      const x = p.x + Math.cos(a) * r, z = p.z + Math.sin(a) * r;
      if (!hits(x, z, colliders, this.radius)) { p.set(x, 0, z); return; }
    }
  }
}

function hits(x: number, z: number, colliders: Collider[], r: number): boolean {
  for (const c of colliders) if (x + r > c.minX && x - r < c.maxX && z + r > c.minZ && z - r < c.maxZ) return true;
  return false;
}
