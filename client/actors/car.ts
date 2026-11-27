// The drivable red sports car: arcade physics, enter/exit with F, collisions against buildings.
import * as THREE from 'three';
import type { Collider } from '../world/props';

export class Car {
  group = new THREE.Group();
  yaw = Math.PI / 2;
  speed = 0;
  driving = false;
  wheels: THREE.Mesh[] = [];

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
    const lights = new THREE.Mesh(new THREE.BoxGeometry(0.2, 0.25, 1.6), new THREE.MeshBasicMaterial({ color: 0xfff2c0 }));
    lights.position.set(2.2, 0.9, 0);
    this.group.add(lights);
    this.group.position.set(x, 0, z);
    this.group.rotation.y = this.yaw;
  }

  get pos() { return this.group.position; }

  /** Returns true if the car moved this frame. */
  update(dt: number, keys: Set<string>, colliders: Collider[]): boolean {
    if (!this.driving) { this.speed *= 0.9; return false; }
    const accel = keys.has('KeyW') || keys.has('ArrowUp') ? 14 : keys.has('KeyS') || keys.has('ArrowDown') ? -9 : 0;
    const brake = keys.has('Space');
    this.speed += accel * dt;
    this.speed *= brake ? 0.9 : 0.985;
    this.speed = THREE.MathUtils.clamp(this.speed, -8, 26);
    const steer = (keys.has('KeyA') || keys.has('ArrowLeft') ? 1 : 0) - (keys.has('KeyD') || keys.has('ArrowRight') ? 1 : 0);
    this.yaw += steer * dt * 1.8 * THREE.MathUtils.clamp(this.speed / 10, -1, 1);
    const dx = Math.cos(this.yaw) * this.speed * dt, dz = -Math.sin(this.yaw) * this.speed * dt;
    const p = this.group.position;
    const nx = p.x + dx, nz = p.z + dz;
    if (hits(nx, nz, colliders)) { this.speed = -this.speed * 0.3; }
    else { p.x = THREE.MathUtils.clamp(nx, -200, 220); p.z = THREE.MathUtils.clamp(nz, -200, 120); }
    this.group.rotation.y = this.yaw;
    for (const w of this.wheels) w.rotation.y += this.speed * dt * 0.8;
    return Math.abs(this.speed) > 0.1;
  }
}

function hits(x: number, z: number, colliders: Collider[]): boolean {
  const r = 1.6;
  for (const c of colliders) if (x + r > c.minX && x - r < c.maxX && z + r > c.minZ && z - r < c.maxZ) return true;
  return false;
}
