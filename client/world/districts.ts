// The three districts of Rockstar Crossroads, built procedurally from low-poly props.
import * as THREE from 'three';
import { PropBatch, type Collider } from './props';

export interface DistrictDef { id: string; name: string; x: number; z: number }
export interface Hotspot { id: string; label: string; x: number; z: number; radius: number; cluster: string }

export interface WorldBuild { group: THREE.Group; colliders: Collider[]; hotspots: Hotspot[] }

export const DISTRICT_RADIUS = 45;

/** Safe spawn point (on the street) per district, relative to its centre. */
export const SPAWN_OFFSET: Record<string, { x: number; z: number }> = {
  grove_street: { x: 0, z: 13 },
  ocean_beach: { x: 14, z: 10 },
  valentine: { x: 0, z: 18 },
};

const GROUND_COLOURS: Record<string, number> = { grove_street: 0x7da34d, ocean_beach: 0xf2dfad, valentine: 0x947958 };

export function buildWorld(districts: DistrictDef[]): WorldBuild {
  const group = new THREE.Group();
  const colliders: Collider[] = [];
  const hotspots: Hotspot[] = [];

  // Base ground: lush sunlit meadow plane, then per-district patches and roads.
  const ground = new THREE.Mesh(new THREE.PlaneGeometry(700, 700), new THREE.MeshStandardMaterial({ color: 0x678f4b, roughness: 0.9 }));
  ground.rotation.x = -Math.PI / 2;
  ground.receiveShadow = true;
  group.add(ground);

  const flat = new PropBatch();
  for (const d of districts) {
    flat.add(new THREE.CircleGeometry(DISTRICT_RADIUS + 6, 24).rotateX(-Math.PI / 2), GROUND_COLOURS[d.id] ?? 0x777777, d.x, 0.02, d.z);
  }
  // Roads connecting the districts (through the crossroads at the origin).
  const road = (x1: number, z1: number, x2: number, z2: number, w: number, c: number) => {
    const len = Math.hypot(x2 - x1, z2 - z1);
    const a = Math.atan2(x2 - x1, z2 - z1);
    flat.add(new THREE.PlaneGeometry(w, len).rotateX(-Math.PI / 2), c, (x1 + x2) / 2, 0.04, (z1 + z2) / 2, a);
    // dashed centre line
    const n = Math.floor(len / 6);
    for (let i = 0; i < n; i++) {
      const t = (i + 0.5) / n;
      flat.add(new THREE.PlaneGeometry(0.3, 2.5).rotateX(-Math.PI / 2), 0xd8d2a0, x1 + (x2 - x1) * t, 0.05, z1 + (z2 - z1) * t, a);
    }
  };
  const g = districts.find((d) => d.id === 'grove_street')!;
  const o = districts.find((d) => d.id === 'ocean_beach')!;
  const v = districts.find((d) => d.id === 'valentine')!;
  road(g.x + 10, g.z, o.x - 10, o.z, 8, 0x454850);
  road(0, 0, v.x, v.z + 20, 8, 0x5a4a3a);
  const fm = flat.build();
  if (fm.lit) { fm.lit.castShadow = false; group.add(fm.lit); }

  const grove = buildGrove(g); group.add(grove.group); colliders.push(...grove.colliders); hotspots.push(...grove.hotspots);
  const ocean = buildOcean(o); group.add(ocean.group); colliders.push(...ocean.colliders); hotspots.push(...ocean.hotspots);
  const val = buildValentine(v); group.add(val.group); colliders.push(...val.colliders); hotspots.push(...val.hotspots);

  // Crossroads signpost
  const sign = new PropBatch();
  sign.cyl(0.12, 0.15, 4, 0x6a4a2a, 0, 0, 0, 6);
  sign.box(3, 0.5, 0.15, 0xe0d8b0, 0, 3.4, 0, Math.PI / 2);
  sign.box(3, 0.5, 0.15, 0xe0d8b0, 0, 2.8, 0, 0);
  const sm = sign.build();
  if (sm.lit) group.add(sm.lit);

  return { group, colliders, hotspots };
}

function finish(p: PropBatch, cx: number, cz: number): { group: THREE.Group; colliders: Collider[] } {
  const grp = new THREE.Group();
  const m = p.build();
  if (m.lit) grp.add(m.lit);
  if (m.glow) grp.add(m.glow);
  return { group: grp, colliders: p.colliders };
}

// ---- Grove Street, Los Santos (1992) ------------------------------------------------------------
function buildGrove(d: DistrictDef) {
  const p = new PropBatch();
  const { x: cx, z: cz } = d;
  // cul-de-sac road loop
  p.add(new THREE.RingGeometry(10, 16, 32).rotateX(-Math.PI / 2), 0x3f4247, cx, 0.06, cz);
  p.add(new THREE.CircleGeometry(10, 24).rotateX(-Math.PI / 2), 0x5e7a38, cx, 0.05, cz);
  // small houses around the loop
  const houseCols = [0xd8c8a8, 0xb8c8d8, 0xd8b8a8, 0xc8d8b8, 0xe8d8c0, 0xc0b8d8, 0xd0c0a0];
  for (let i = 0; i < 7; i++) {
    const a = Math.PI * 0.15 + (i / 7) * Math.PI * 1.7;
    const r = 26;
    const hx = cx + Math.cos(a) * r, hz = cz + Math.sin(a) * r;
    p.house(hx, hz, 9, 8, 4, houseCols[i], 0x5a3a2a, -a - Math.PI / 2);
    p.fence(hx - 6, hz + 5, hx + 6, hz + 5, 0xd8d8d8);
  }
  // graffiti walls
  p.box(14, 3, 0.6, 0x8a8a80, cx - 30, 0, cz - 20, 0.3);
  for (let i = 0; i < 6; i++) p.box(1.6, 1.2, 0.2, [0x3bb34a, 0xd82a7a, 0x3a8ad8, 0xf0c030][i % 4], cx - 30 - 5 + i * 2, 0.8 + (i % 2) * 0.6, cz - 20 + 0.4 - (i - 3) * 0.6 * 0.3, 0.3);
  p.collide(cx - 30, cz - 20, 14, 1);
  // corner bar with neon
  p.flatBuilding(cx + 24, cz - 28, 12, 10, 5, 0x6a4a3a, 0x2a1a1a);
  p.neonSign(cx + 24, 4.2, cz - 22.9, 6, 0x2ad8ff);
  // palms and lowriders
  for (const [px, pz] of [[cx - 12, cz + 14], [cx + 12, cz + 14], [cx - 20, cz - 8], [cx + 20, cz + 2], [cx + 2, cz - 30], [cx - 34, cz + 10]]) p.palm(px, pz, 7 + ((px + pz) % 3));
  p.car(cx - 8, cz + 13, 0x2fa84f, 0.2, true);
  p.car(cx + 7, cz - 13, 0x8a2fd8, -2.8, true);
  p.car(cx + 30, cz + 8, 0x222222, 1.2, true);
  // basketball hoop
  p.cyl(0.08, 0.08, 3.5, 0x999999, cx + 2, 0, cz - 4, 6);
  p.box(1.4, 1.0, 0.1, 0xeeeeee, cx + 2, 3, cz - 4.2);
  // street lamps
  for (const [lx, lz] of [[cx - 16, cz + 2], [cx + 16, cz + 2], [cx, cz - 18]]) p.lamp(lx, lz, 5, 0xffd080);
  const r = finish(p, cx, cz);
  return { ...r, hotspots: [{ id: 'grove_bar', label: 'Corner bar', x: cx + 24, z: cz - 22, radius: 4, cluster: d.id }] as Hotspot[] };
}

// ---- Ocean Beach, Vice City (1986) --------------------------------------------------------------
function buildOcean(d: DistrictDef) {
  const p = new PropBatch();
  const { x: cx, z: cz } = d;
  // beach strip and sea to the east
  p.add(new THREE.PlaneGeometry(30, 110).rotateX(-Math.PI / 2), 0xf0e0b0, cx + 32, 0.03, cz);
  p.add(new THREE.PlaneGeometry(80, 140).rotateX(-Math.PI / 2), 0x2a9ad8, cx + 85, 0.02, cz);
  p.add(new THREE.PlaneGeometry(2, 110).rotateX(-Math.PI / 2), 0xd8f0ff, cx + 46, 0.035, cz);
  // ocean drive
  p.add(new THREE.PlaneGeometry(8, 100).rotateX(-Math.PI / 2), 0x4a4a55, cx + 14, 0.06, cz);
  // pastel art-deco buildings along the drive
  const pastels = [0xf7b6d2, 0xa8e6cf, 0xffe29a, 0xb5d8f6, 0xf6c6a8, 0xd6b8f0];
  const trims = [0xffffff, 0xfff5d0, 0xffffff, 0xe0f0ff, 0xffffff, 0xffffff];
  for (let i = 0; i < 6; i++) {
    const bz = cz - 36 + i * 14;
    const h = 7 + (i % 3) * 3;
    p.flatBuilding(cx - 2, bz, 10, 10, h, pastels[i], trims[i]);
    p.neonSign(cx - 2, h - 1.2, bz + 5.2, 6, [0xff4fd8, 0x4fffe0, 0xffe04f, 0x4f9fff, 0xff8f4f, 0xc04fff][i]);
  }
  // law office: open-front building with a desk and a briefcase (robbery target)
  const lx = cx - 22, lz = cz + 4;
  p.box(10, 0.3, 10, 0xd8d0c0, lx, 0, lz);                 // floor slab
  p.box(0.4, 4, 10, 0xe8e8f0, lx - 4.8, 0, lz);            // back wall
  p.box(10, 0.3, 10, 0xe8e8f0, lx, 4, lz);                 // roof
  p.box(10, 4, 0.4, 0xe8e8f0, lx, 0, lz - 4.8);            // side
  p.box(10, 4, 0.4, 0xe8e8f0, lx, 0, lz + 4.8);            // side
  p.neonSign(lx, 4.6, lz, 7, 0xffd24f, Math.PI / 2);
  p.box(2.6, 0.9, 1.2, 0x5a3a22, lx - 2.5, 0.3, lz);       // desk
  p.box(0.9, 0.6, 0.3, 0x3a2a1a, lx - 2.5, 1.2, lz);       // briefcase
  p.box(0.7, 1.0, 0.7, 0x883322, lx - 3.8, 0.3, lz);       // chair
  p.collide(lx - 4.8, lz, 0.6, 10); p.collide(lx, lz - 4.8, 10, 0.6); p.collide(lx, lz + 4.8, 10, 0.6); p.collide(lx - 2.5, lz, 2.8, 1.4);
  // (the red sports car outside is a live, drivable object added by the game, see actors/car.ts)
  // palms along the beach
  for (let i = 0; i < 8; i++) p.palm(cx + 22 + (i % 2) * 4, cz - 42 + i * 12, 8 + (i % 3));
  // beach umbrellas and lifeguard hut
  for (let i = 0; i < 4; i++) { p.cyl(0.05, 0.05, 2.2, 0xffffff, cx + 36, 0, cz - 30 + i * 18, 6); p.cone(1.6, 0.6, [0xff5f5f, 0xffd45f, 0x5fd4ff, 0xff9fd4][i], cx + 36, 2.2, cz - 30 + i * 18, 8, 0); }
  p.box(3, 3, 3, 0xffe9a8, cx + 40, 2, cz + 20); p.cyl(0.2, 0.2, 2, 0xaaaaaa, cx + 39, 0, cz + 19, 6); p.collide(cx + 40, cz + 20, 3, 3);
  // street lamps (neon-ish)
  for (let i = 0; i < 5; i++) p.lamp(cx + 9, cz - 40 + i * 20, 6, 0xff9fe0);
  const r = finish(p, cx, cz);
  return { ...r, hotspots: [{ id: 'briefcase', label: "Ken's briefcase", x: lx - 2.5, z: lz, radius: 3.5, cluster: d.id }, { id: 'red_car', label: 'Red sports car', x: lx + 8, z: lz - 2, radius: 3.5, cluster: d.id }] as Hotspot[] };
}

// ---- Valentine (1899) ---------------------------------------------------------------------------
function buildValentine(d: DistrictDef) {
  const p = new PropBatch();
  const { x: cx, z: cz } = d;
  // muddy main street
  p.add(new THREE.PlaneGeometry(12, 80).rotateX(-Math.PI / 2), 0x4e3f2c, cx, 0.06, cz);
  for (let i = 0; i < 14; i++) p.add(new THREE.CircleGeometry(0.8 + (i % 3) * 0.4, 8).rotateX(-Math.PI / 2), 0x3a2e20, cx - 4 + ((i * 7) % 9), 0.07, cz - 36 + i * 5.5);
  // saloon
  const sx = cx - 14, sz = cz - 10;
  p.box(14, 7, 10, 0x8a6a44, sx, 0, sz);
  p.box(14, 0.4, 3, 0x6a4a2a, sx, 3.2, sz + 6.3);            // porch roof
  for (let i = 0; i < 4; i++) p.box(0.3, 3.2, 0.3, 0x5a3a1a, sx - 6 + i * 4, 0, sz + 7.5);
  p.box(15, 2, 0.3, 0x5a3a1a, sx, 7, sz + 5.1);               // false front
  p.box(8, 0.8, 0.2, 0xe8d8a0, sx, 7.6, sz + 5.3);            // sign plank
  p.box(2.4, 2.6, 0.2, 0x2a1a0a, sx, 0, sz + 5.1);            // swing doors
  p.collide(sx, sz, 14.4, 10.4);
  // general store
  p.box(10, 5, 9, 0xa88a60, cx + 14, 0, cz - 14); p.box(10, 1.5, 0.3, 0x5a3a1a, cx + 14, 5, cz - 9.3); p.box(1.2, 2.2, 0.2, 0x2a1a0a, cx + 14, 0, cz - 9.4);
  p.box(0.4, 0.2, 2, 0x8a7a5a, cx + 14 - 3.4, 0.9, cz - 9.9); p.collide(cx + 14, cz - 14, 10.4, 9.4);
  // sheriff's office
  p.box(9, 4.5, 8, 0x7a6a5a, cx + 14, 0, cz + 6); p.cone(6.5, 2.5, 0x3a2a1a, cx + 14, 4.5, cz + 6); p.box(1.2, 2.2, 0.2, 0x2a1a0a, cx + 14, 0, cz + 10.1);
  p.box(1.6, 1.6, 0.2, 0x55606a, cx + 11, 1.6, cz + 10.1); p.collide(cx + 14, cz + 6, 9.4, 8.4);
  // small houses / barn
  p.house(cx - 16, cz + 12, 8, 7, 3.5, 0x9a7a5a, 0x4a3a2a, 0.2);
  p.house(cx - 22, cz + 26, 7, 6, 3.2, 0x8a6a4a, 0x3a2a1a, -0.3);
  p.box(12, 6, 9, 0x8a3a2a, cx + 20, 0, cz + 26, 0.4); p.cone(8.5, 3.5, 0x5a2a1a, cx + 20, 6, cz + 26, 4, 0.4 + Math.PI / 4); p.collide(cx + 20, cz + 26, 12.5, 9.5);
  // hitching posts and horses
  for (let i = 0; i < 3; i++) {
    const hx = cx - 7, hz = cz + 2 + i * 4;
    p.box(0.2, 1.1, 0.2, 0x3a2a1a, hx, 0, hz); p.box(0.2, 1.1, 0.2, 0x3a2a1a, hx, 0, hz + 2); p.box(0.12, 0.12, 2.2, 0x3a2a1a, hx, 1.0, hz + 1);
    p.horse(hx + 1.6, hz + 1, [0x5a3a1a, 0x1a1a1a, 0xaa8a6a][i], Math.PI / 2);
  }
  // water trough, barrels, crates
  p.box(2.4, 0.7, 1, 0x4a3a2a, cx + 7, 0, cz + 2); p.box(2.2, 0.1, 0.8, 0x3a6a8a, cx + 7, 0.6, cz + 2);
  for (let i = 0; i < 4; i++) p.cyl(0.5, 0.5, 1.1, 0x6a4a2a, cx + 8 + (i % 2) * 1.2, 0, cz - 4 - Math.floor(i / 2) * 1.2, 8);
  // lanterns, trees
  for (const [lx, lz] of [[cx - 7, cz - 18], [cx + 7, cz - 18], [cx - 7, cz + 16], [cx + 7, cz + 16], [cx - 7, cz - 2]]) p.lamp(lx, lz, 3.2, 0xffb060, true);
  for (const [tx, tz] of [[cx - 30, cz - 20], [cx + 30, cz - 24], [cx - 32, cz + 6], [cx + 32, cz + 10], [cx - 26, cz - 34], [cx + 26, cz + 36], [cx, cz + 42]]) p.tree(tx, tz, 5 + ((tx + tz) % 3));
  const r = finish(p, cx, cz);
  return { ...r, hotspots: [{ id: 'saloon', label: 'Saloon', x: sx, z: sz + 8, radius: 4, cluster: d.id }, { id: 'sheriff', label: "Sheriff's office", x: cx + 14, z: cz + 11, radius: 4, cluster: d.id }] as Hotspot[] };
}

/** Which district a point is in (or null on the road). */
export function districtAt(districts: DistrictDef[], x: number, z: number): DistrictDef | null {
  let best: DistrictDef | null = null;
  let bd = Infinity;
  for (const d of districts) {
    const dd = Math.hypot(d.x - x, d.z - z);
    if (dd < bd) { bd = dd; best = d; }
  }
  return bd <= DISTRICT_RADIUS + 6 ? best : null;
}
