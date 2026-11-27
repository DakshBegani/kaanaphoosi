// Lighting: bright sunlit world with soft shadows, warm fill light, sky dome clouds, and vibrant district palettes.
import * as THREE from 'three';

interface Palette { sky: number; fog: number; sun: number; ground: number; fogNear: number; fogFar: number }

const PALETTES: Record<string, Palette> = {
  grove_street: { sky: 0xffcc88, fog: 0xf7cfa0, sun: 0xfff1cf, ground: 0x8a9c5a, fogNear: 105, fogFar: 340 },  // warm golden California sun
  ocean_beach:  { sky: 0x7be0ff, fog: 0xc9eeff, sun: 0xfff6e5, ground: 0xe6d4be, fogNear: 115, fogFar: 360 },  // bright tropical Vice City sun
  valentine:    { sky: 0x9fd0ee, fog: 0xd4e2ec, sun: 0xfff7e8, ground: 0x948066, fogNear: 95,  fogFar: 320 },  // crisp bright frontier sky
  road:         { sky: 0x96d4f7, fog: 0xd4e8f4, sun: 0xfff5e0, ground: 0x889468, fogNear: 105, fogFar: 340 },
};

export class Lighting {
  sun: THREE.DirectionalLight;
  fill: THREE.DirectionalLight;
  hemi: THREE.HemisphereLight;
  ambient: THREE.AmbientLight;
  skyDecor = new THREE.Group();
  sunDisc: THREE.Mesh;
  private cur: Palette = { ...PALETTES.ocean_beach };
  private target: Palette = { ...PALETTES.ocean_beach };
  hour = 14;

  constructor(private scene: THREE.Scene) {
    scene.fog = new THREE.Fog(this.cur.fog, this.cur.fogNear, this.cur.fogFar);
    scene.background = new THREE.Color(this.cur.sky);

    this.hemi = new THREE.HemisphereLight(this.cur.sky, this.cur.ground, 1.15);
    this.ambient = new THREE.AmbientLight(0xfff8ef, 0.72);

    this.sun = new THREE.DirectionalLight(this.cur.sun, 2.3);
    this.sun.castShadow = true;
    this.sun.shadow.mapSize.set(2048, 2048);
    this.sun.shadow.camera.near = 10;
    this.sun.shadow.camera.far = 240;
    this.sun.shadow.camera.left = -75; this.sun.shadow.camera.right = 75;
    this.sun.shadow.camera.top = 75; this.sun.shadow.camera.bottom = -75;
    this.sun.shadow.bias = -0.0005;
    this.sun.shadow.radius = 3.5;

    // Warm counter-fill light so faces in cutscenes and building fronts are never dark.
    this.fill = new THREE.DirectionalLight(0xffdfcc, 0.68);

    // Stylized sun orb + low-poly clouds for depth and sky immersion.
    this.sunDisc = new THREE.Mesh(
      new THREE.SphereGeometry(9, 16, 16),
      new THREE.MeshBasicMaterial({ color: 0xfff7cc, fog: false }),
    );
    this.skyDecor.add(this.sunDisc);

    const cloudMat = new THREE.MeshBasicMaterial({ color: 0xffffff, transparent: true, opacity: 0.78, fog: false });
    for (let i = 0; i < 18; i++) {
      const cg = new THREE.Group();
      const a = (i / 18) * Math.PI * 2;
      const r = 130 + (i % 3) * 45;
      cg.position.set(Math.cos(a) * r, 58 + (i % 4) * 9, Math.sin(a) * r);
      const puffs = 3 + (i % 3);
      for (let p = 0; p < puffs; p++) {
        const m = new THREE.Mesh(new THREE.SphereGeometry(5 + ((i + p) % 3) * 2.2, 8, 7), cloudMat);
        m.scale.set(1.7, 0.65, 1.1);
        m.position.set((p - puffs / 2) * 5.5, (p % 2) * 1.4, (p % 3) * 1.5);
        cg.add(m);
      }
      cg.rotation.y = a;
      this.skyDecor.add(cg);
    }

    scene.add(this.hemi, this.ambient, this.sun, this.sun.target, this.fill, this.fill.target, this.skyDecor);
  }

  setDistrict(id: string | null) { this.target = PALETTES[id ?? 'road'] ?? PALETTES.road; }

  /** Call every frame. Follows the player so shadows and sky stay crisp everywhere. */
  update(dt: number, follow: THREE.Vector3) {
    const k = Math.min(1, dt * 1.6);
    const lerpC = (a: number, b: number) => new THREE.Color(a).lerp(new THREE.Color(b), k).getHex();
    this.cur = {
      sky: lerpC(this.cur.sky, this.target.sky),
      fog: lerpC(this.cur.fog, this.target.fog),
      sun: lerpC(this.cur.sun, this.target.sun),
      ground: lerpC(this.cur.ground, this.target.ground),
      fogNear: THREE.MathUtils.lerp(this.cur.fogNear, this.target.fogNear, k),
      fogFar: THREE.MathUtils.lerp(this.cur.fogFar, this.target.fogFar, k),
    };

    // Gentle golden-hour shift across ticks without ever turning dark or muddy.
    const t = ((this.hour - 6) / 24) * Math.PI * 2;
    const elev = Math.sin(t); // -1..1
    const day = THREE.MathUtils.clamp(0.76 + 0.24 * ((elev + 1) / 2), 0.76, 1.0);
    const duskTint = new THREE.Color(0xff9e7d);
    const sky = new THREE.Color(this.cur.sky).lerp(duskTint, (1 - day) * 0.65);
    const fog = new THREE.Color(this.cur.fog).lerp(duskTint, (1 - day) * 0.55);

    (this.scene.fog as THREE.Fog).color.copy(fog);
    (this.scene.fog as THREE.Fog).near = this.cur.fogNear;
    (this.scene.fog as THREE.Fog).far = this.cur.fogFar;
    (this.scene.background as THREE.Color).copy(sky);

    this.hemi.color.copy(sky);
    this.hemi.groundColor.setHex(this.cur.ground);
    this.hemi.intensity = 0.95 + 0.35 * day;
    this.ambient.intensity = 0.62 + 0.22 * day;
    this.sun.color.setHex(this.cur.sun);
    this.sun.intensity = 1.65 + 0.85 * day;

    const az = Math.cos(t) * 75;
    const sunHeight = 58 + 38 * Math.max(0.25, (elev + 1) / 2);
    this.sun.position.set(follow.x + az, follow.y + sunHeight, follow.z + 55);
    this.sun.target.position.copy(follow);
    this.sun.target.updateMatrixWorld();

    this.fill.position.set(follow.x - az * 0.7, follow.y + 28, follow.z - 45);
    this.fill.target.position.copy(follow);
    this.fill.target.updateMatrixWorld();

    this.skyDecor.position.set(follow.x * 0.85, 0, follow.z * 0.85);
    this.skyDecor.rotation.y += dt * 0.008;
    this.sunDisc.position.set(az * 1.9, sunHeight * 1.8, 115);
  }
}
