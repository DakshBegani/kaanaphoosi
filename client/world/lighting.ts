// Lighting: one sun with soft shadows, hemisphere fill, fog. Colours blend by district and in-game hour.
import * as THREE from 'three';

interface Palette { sky: number; fog: number; sun: number; ground: number; fogNear: number; fogFar: number }

const PALETTES: Record<string, Palette> = {
  grove_street: { sky: 0xffb070, fog: 0xe8a060, sun: 0xffc080, ground: 0x6b5a30, fogNear: 60, fogFar: 230 },   // orange haze
  ocean_beach: { sky: 0xff6fb0, fog: 0xc070d0, sun: 0xffa0d0, ground: 0x6050a0, fogNear: 70, fogFar: 240 },    // neon dusk
  valentine: { sky: 0x9aa0a8, fog: 0xa0a4a8, sun: 0xd0d4d8, ground: 0x4a4a40, fogNear: 50, fogFar: 200 },      // overcast
  road: { sky: 0xc0b0a0, fog: 0xb0a898, sun: 0xffe0c0, ground: 0x505040, fogNear: 60, fogFar: 230 },
};

export class Lighting {
  sun: THREE.DirectionalLight;
  hemi: THREE.HemisphereLight;
  ambient: THREE.AmbientLight;
  private cur: Palette = { ...PALETTES.road };
  private target: Palette = { ...PALETTES.road };
  hour = 18;

  constructor(private scene: THREE.Scene) {
    scene.fog = new THREE.Fog(this.cur.fog, this.cur.fogNear, this.cur.fogFar);
    scene.background = new THREE.Color(this.cur.sky);
    this.hemi = new THREE.HemisphereLight(this.cur.sky, this.cur.ground, 0.6);
    this.ambient = new THREE.AmbientLight(0xffffff, 0.25);
    this.sun = new THREE.DirectionalLight(this.cur.sun, 1.6);
    this.sun.castShadow = true;
    this.sun.shadow.mapSize.set(2048, 2048);
    this.sun.shadow.camera.near = 10;
    this.sun.shadow.camera.far = 220;
    this.sun.shadow.camera.left = -70; this.sun.shadow.camera.right = 70;
    this.sun.shadow.camera.top = 70; this.sun.shadow.camera.bottom = -70;
    this.sun.shadow.bias = -0.0005;
    this.sun.shadow.radius = 3;
    scene.add(this.hemi, this.ambient, this.sun, this.sun.target);
  }

  setDistrict(id: string | null) { this.target = PALETTES[id ?? 'road'] ?? PALETTES.road; }

  /** Call every frame. Follows the player so the shadow map stays sharp where it matters. */
  update(dt: number, follow: THREE.Vector3) {
    const k = Math.min(1, dt * 1.2);
    const lerpC = (a: number, b: number) => new THREE.Color(a).lerp(new THREE.Color(b), k).getHex();
    this.cur = {
      sky: lerpC(this.cur.sky, this.target.sky), fog: lerpC(this.cur.fog, this.target.fog), sun: lerpC(this.cur.sun, this.target.sun), ground: lerpC(this.cur.ground, this.target.ground),
      fogNear: THREE.MathUtils.lerp(this.cur.fogNear, this.target.fogNear, k), fogFar: THREE.MathUtils.lerp(this.cur.fogFar, this.target.fogFar, k),
    };
    // Day/night: hour 0-23 -> sun elevation and a night tint.
    const t = ((this.hour - 6) / 24) * Math.PI * 2;           // 6h = sunrise
    const elev = Math.sin(t);                                   // -1..1
    const day = THREE.MathUtils.clamp((elev + 0.55) / 1.1, 0.3, 1);
    const night = new THREE.Color(0x1a2040);
    const sky = new THREE.Color(this.cur.sky).lerp(night, 1 - day);
    const fog = new THREE.Color(this.cur.fog).lerp(night, 1 - day);
    (this.scene.fog as THREE.Fog).color.copy(fog);
    (this.scene.fog as THREE.Fog).near = this.cur.fogNear;
    (this.scene.fog as THREE.Fog).far = this.cur.fogFar * (0.6 + 0.4 * day);
    (this.scene.background as THREE.Color).copy(sky);
    this.hemi.color.copy(sky);
    this.hemi.groundColor.setHex(this.cur.ground);
    this.hemi.intensity = 0.45 + 0.5 * day;
    this.ambient.intensity = 0.25 + 0.25 * day;
    this.sun.color.setHex(this.cur.sun);
    this.sun.intensity = 0.5 + 1.6 * day;
    const az = Math.cos(t) * 80;
    this.sun.position.set(follow.x + az, follow.y + 40 + 60 * Math.max(0.15, elev), follow.z + 50);
    this.sun.target.position.copy(follow);
    this.sun.target.updateMatrixWorld();
  }
}
