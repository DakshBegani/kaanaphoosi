// Low-poly prop builder. Everything is pushed into one geometry list per material and merged
// into a single static mesh per district, so the whole world is a handful of draw calls.
import * as THREE from 'three';
import { mergeGeometries } from 'three/examples/jsm/utils/BufferGeometryUtils.js';

export interface Collider { minX: number; maxX: number; minZ: number; maxZ: number }

export class PropBatch {
  lit: THREE.BufferGeometry[] = [];
  glow: THREE.BufferGeometry[] = [];
  colliders: Collider[] = [];

  private paint(g: THREE.BufferGeometry, color: THREE.ColorRepresentation): THREE.BufferGeometry {
    const c = new THREE.Color(color);
    const n = g.attributes.position.count;
    const arr = new Float32Array(n * 3);
    for (let i = 0; i < n; i++) { arr[i * 3] = c.r; arr[i * 3 + 1] = c.g; arr[i * 3 + 2] = c.b; }
    g.setAttribute('color', new THREE.BufferAttribute(arr, 3));
    return g;
  }

  add(g: THREE.BufferGeometry, color: THREE.ColorRepresentation, x: number, y: number, z: number, rotY = 0, glow = false): this {
    g.rotateY(rotY);
    g.translate(x, y, z);
    this.paint(g, color);
    (glow ? this.glow : this.lit).push(g);
    return this;
  }

  box(w: number, h: number, d: number, color: THREE.ColorRepresentation, x: number, y: number, z: number, rotY = 0, glow = false): this {
    return this.add(new THREE.BoxGeometry(w, h, d), color, x, y + h / 2, z, rotY, glow);
  }

  cyl(rTop: number, rBot: number, h: number, color: THREE.ColorRepresentation, x: number, y: number, z: number, seg = 8, glow = false): this {
    return this.add(new THREE.CylinderGeometry(rTop, rBot, h, seg), color, x, y + h / 2, z, 0, glow);
  }

  cone(r: number, h: number, color: THREE.ColorRepresentation, x: number, y: number, z: number, seg = 4, rotY = Math.PI / 4): this {
    return this.add(new THREE.ConeGeometry(r, h, seg), color, x, y + h / 2, z, rotY);
  }

  collide(x: number, z: number, w: number, d: number): this {
    this.colliders.push({ minX: x - w / 2, maxX: x + w / 2, minZ: z - d / 2, maxZ: z + d / 2 });
    return this;
  }

  // ---- composite props -----------------------------------------------------------------------
  house(x: number, z: number, w: number, d: number, h: number, wall: THREE.ColorRepresentation, roof: THREE.ColorRepresentation, rotY = 0): this {
    this.box(w, h, d, wall, x, 0, z, rotY);
    this.add(new THREE.ConeGeometry(Math.max(w, d) * 0.72, h * 0.5, 4), roof, x, h + h * 0.25, z, rotY + Math.PI / 4);
    // door and windows
    const dx = Math.sin(rotY), dz = Math.cos(rotY);
    this.box(1.2, 2.2, 0.2, 0x3a2a1a, x + dx * (d / 2 + 0.05), 0, z + dz * (d / 2 + 0.05), rotY);
    this.box(1.0, 1.0, 0.15, 0x9fd3ff, x + dx * (d / 2 + 0.05) + dz * (w * 0.3), 1.5, z + dz * (d / 2 + 0.05) - dx * (w * 0.3), rotY, true);
    this.box(1.0, 1.0, 0.15, 0x9fd3ff, x + dx * (d / 2 + 0.05) - dz * (w * 0.3), 1.5, z + dz * (d / 2 + 0.05) + dx * (w * 0.3), rotY, true);
    return this.collide(x, z, w + 0.4, d + 0.4);
  }

  flatBuilding(x: number, z: number, w: number, d: number, h: number, wall: THREE.ColorRepresentation, trim: THREE.ColorRepresentation): this {
    this.box(w, h, d, wall, x, 0, z);
    this.box(w + 0.4, 0.4, d + 0.4, trim, x, h, z);
    for (let f = 1; f < Math.floor(h / 3); f++) this.box(w + 0.2, 0.25, d + 0.2, trim, x, f * 3, z);
    const cols = Math.max(1, Math.floor(w / 3));
    for (let i = 0; i < cols; i++) for (let f = 0; f < Math.floor(h / 3); f++) {
      this.box(1.2, 1.4, 0.15, 0xbfe9ff, x - w / 2 + (i + 0.5) * (w / cols), f * 3 + 1.2, z + d / 2 + 0.05, 0, true);
    }
    return this.collide(x, z, w + 0.4, d + 0.4);
  }

  palm(x: number, z: number, h = 7): this {
    this.cyl(0.18, 0.3, h, 0x8a6a3c, x, 0, z, 6);
    for (let i = 0; i < 6; i++) {
      const a = (i / 6) * Math.PI * 2;
      const g = new THREE.BoxGeometry(3.2, 0.12, 0.9);
      g.translate(1.5, 0, 0);
      g.rotateZ(-0.45);
      g.rotateY(a);
      this.add(g, 0x2f8f3a, x, h, z);
    }
    return this.collide(x, z, 0.8, 0.8);
  }

  tree(x: number, z: number, h = 5, leaf: THREE.ColorRepresentation = 0x4a6b2a): this {
    this.cyl(0.2, 0.35, h * 0.5, 0x5a4028, x, 0, z, 6);
    this.cone(h * 0.45, h * 0.8, leaf, x, h * 0.4, z, 7, 0);
    return this.collide(x, z, 0.8, 0.8);
  }

  car(x: number, z: number, body: THREE.ColorRepresentation, rotY = 0, low = false): this {
    const h = low ? 0.7 : 0.9;
    this.box(4.4, h, 2.0, body, x, 0.35, z, rotY);
    this.box(2.2, 0.7, 1.8, 0x222233, x, 0.35 + h, z, rotY);
    for (const [ox, oz] of [[-1.4, -1.0], [1.4, -1.0], [-1.4, 1.0], [1.4, 1.0]]) {
      const g = new THREE.CylinderGeometry(0.4, 0.4, 0.3, 10);
      g.rotateX(Math.PI / 2);
      g.translate(ox, 0, oz);
      g.rotateY(rotY);
      this.add(g, 0x111111, x, 0.4, z);
    }
    return this.collide(x, z, 4.6, 2.4);
  }

  lamp(x: number, z: number, h: number, glow: THREE.ColorRepresentation, oldStyle = false): this {
    this.cyl(0.08, 0.12, h, oldStyle ? 0x4a3a2a : 0x555a60, x, 0, z, 6);
    if (oldStyle) this.box(0.5, 0.6, 0.5, glow, x - 0.25, h - 0.3, z, 0, true);
    else this.box(1.2, 0.2, 0.3, glow, x + 0.5, h, z, 0, true);
    return this;
  }

  neonSign(x: number, y: number, z: number, w: number, color: THREE.ColorRepresentation, rotY = 0): this {
    this.box(w, 0.6, 0.15, color, x, y, z, rotY, true);
    this.box(w * 0.8, 0.1, 0.1, 0xffffff, x, y + 0.25, z, rotY, true);
    return this;
  }

  fence(x1: number, z1: number, x2: number, z2: number, color: THREE.ColorRepresentation = 0x7a5a3a): this {
    const len = Math.hypot(x2 - x1, z2 - z1);
    const a = Math.atan2(x2 - x1, z2 - z1);
    const n = Math.max(1, Math.round(len / 2.5));
    for (let i = 0; i <= n; i++) {
      const t = i / n;
      this.box(0.15, 1.1, 0.15, color, x1 + (x2 - x1) * t, 0, z1 + (z2 - z1) * t);
    }
    this.box(0.08, 0.1, len, color, (x1 + x2) / 2, 0.9, (z1 + z2) / 2, a);
    return this;
  }

  horse(x: number, z: number, color: THREE.ColorRepresentation, rotY = 0): this {
    const g = new PropBatch();
    g.box(2.0, 0.9, 0.8, color, 0, 1.0, 0);
    g.box(0.5, 0.9, 0.4, color, 0.9, 1.6, 0);
    g.box(0.7, 0.4, 0.4, color, 1.3, 2.2, 0);
    for (const [ox, oz] of [[-0.7, -0.25], [0.7, -0.25], [-0.7, 0.25], [0.7, 0.25]]) g.box(0.22, 1.0, 0.22, 0x332211, ox, 0, oz);
    for (const geo of g.lit) { geo.rotateY(rotY); geo.translate(x, 0, z); this.lit.push(geo); }
    return this.collide(x, z, 2.2, 1.2);
  }

  build(): { lit: THREE.Mesh | null; glow: THREE.Mesh | null } {
    const litG = this.lit.length ? mergeGeometries(this.lit, false) : null;
    const glowG = this.glow.length ? mergeGeometries(this.glow, false) : null;
    const lit = litG ? new THREE.Mesh(litG, new THREE.MeshStandardMaterial({ vertexColors: true, roughness: 0.72, metalness: 0.06 })) : null;
    const glow = glowG ? new THREE.Mesh(glowG, new THREE.MeshBasicMaterial({ vertexColors: true })) : null;
    if (lit) { lit.castShadow = true; lit.receiveShadow = true; }
    return { lit, glow };
  }
}
