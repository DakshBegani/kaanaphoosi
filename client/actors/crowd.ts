// Ambient street locals (10 per district = 30 extra townsfolk) so streets feel crowded and alive.
// They witness shootings/crimes spatially, spread whispers rapidly down the block faster than the player can walk,
// throw their hands up if aimed at, collapse if shot, and stare/call out the player when the player walks past!
import * as THREE from 'three';
import { CSS2DObject } from 'three/examples/jsm/renderers/CSS2DRenderer.js';
import type { Cluster } from '../../server/engine/types';
import type { Collider } from '../world/props';
import { makeCharacter, type CharacterRig } from './models';
import { blocked, lerpAngle, pushOut, typewriter, type AgentCircle } from './npc';

export interface RumourKnowledge {
  crime: string;       // e.g. 'murder' | 'gunshot' | 'robbery'
  victimName?: string;
  heardAt: number;     // elapsed game time
  sawDirectly: boolean;
  hops: number;
}

const CROWD_DEFS: Record<string, { name: string; role: string; col: number }[]> = {
  ocean_beach: [
    { name: 'Rico', role: 'beach local', col: 0xff6b9d },
    { name: 'Valeria', role: 'club promoter', col: 0x38bdf8 },
    { name: 'Marco', role: 'motel clerk', col: 0xfbbf24 },
    { name: 'gina', role: 'roller skater', col: 0xa78bfa },
    { name: 'tito', role: 'cab driver', col: 0x34d399 },
    { name: 'Sonny Runner', role: 'courier', col: 0xf97316 },
    { name: 'Elena', role: 'art-deco resident', col: 0xf472b6 },
    { name: 'carlos', role: 'bartender', col: 0x2dd4bf },
    { name: 'Manny', role: 'dock worker', col: 0x60a5fa },
    { name: 'Roxie', role: 'neon tourist', col: 0xfacc15 },
  ],
  grove_street: [
    { name: 'T-Bone', role: 'cul-de-sac local', col: 0x22c55e },
    { name: 'Denise', role: 'grove resident', col: 0xa855f7 },
    { name: 'Dre', role: 'lowrider mechanic', col: 0xeab308 },
    { name: 'Malik', role: 'street baller', col: 0x16a34a },
    { name: 'Keisha', role: 'corner store clerk', col: 0xec4899 },
    { name: 'Lamar', role: 'block lookout', col: 0x15803d },
    { name: 'Hector', role: 'taco vendor', col: 0xf97316 },
    { name: 'Trey', role: 'barber', col: 0x3b82f6 },
    { name: 'Rashad', role: 'cassette seller', col: 0x84cc16 },
    { name: 'Rochelle', role: 'neighbor', col: 0xd946ef },
  ],
  valentine: [
    { name: 'Caleb', role: 'ranch hand', col: 0x92400e },
    { name: 'Clara', role: 'townswoman', col: 0xb45309 },
    { name: 'Jeb', role: 'blacksmith', col: 0x57534e },
    { name: 'Otis', role: 'saloon regular', col: 0x78350f },
    { name: 'harlan', role: 'stagecoach driver', col: 0x854d0e },
    { name: 'Abigail', role: 'storekeeper', col: 0x65a30d },
    { name: 'Silas', role: 'prospector', col: 0x7c2d12 },
    { name: 'Doc Emmett', role: 'town doctor', col: 0x334155 },
    { name: 'Beau', role: 'stable hand', col: 0xa16207 },
    { name: 'Maeve', role: 'homesteader', col: 0x9a3412 },
  ],
};

export class CrowdActor {
  id: string;
  name: string;
  role: string;
  cluster: string;
  era: '1899' | '1986' | '1992';
  group = new THREE.Group();
  rig: CharacterRig;
  ring: THREE.Mesh;
  label: CSS2DObject;
  bubble: CSS2DObject;
  bubbleEl: HTMLDivElement;
  home: THREE.Vector2;
  target = new THREE.Vector2();
  alive = true;
  handsUp = false;
  fleeUntil = 0;
  fleeFrom = new THREE.Vector2();
  holdUntil = 0;
  facePos: THREE.Vector3 | null = null;
  phase = Math.random() * Math.PI * 2;
  wait = 2 + Math.random() * 6;
  speed = 1.08;
  rumour: RumourKnowledge | null = null;
  lastCalloutAt = -999;
  private bubbleTimer = 0;

  constructor(
    id: string,
    name: string,
    role: string,
    cluster: string,
    era: '1899' | '1986' | '1992',
    colour: number,
    center: { x: number; z: number },
    colliders: Collider[],
    index: number,
  ) {
    this.id = id;
    this.name = name[0].toUpperCase() + name.slice(1);
    this.role = role;
    this.cluster = cluster;
    this.era = era;
    const hat = era === '1899' && index % 3 !== 1 ? 'cowboy' : 'none';
    const shades = era === '1986' && index % 3 === 0;
    this.rig = makeCharacter(colour, { hat, shades, seed: index + name.length, scale: 0.96 });
    this.group.add(this.rig.root);

    this.ring = new THREE.Mesh(
      new THREE.RingGeometry(0.46, 0.62, 22).rotateX(-Math.PI / 2),
      new THREE.MeshBasicMaterial({ color: 0x55ef9a, transparent: true, opacity: 0.32 }),
    );
    this.ring.position.y = 0.025;
    this.group.add(this.ring);

    const lab = document.createElement('div');
    lab.className = 'crowd-label';
    lab.textContent = this.name;
    this.label = new CSS2DObject(lab);
    this.label.position.set(0, 2.55, 0);
    this.group.add(this.label);

    this.bubbleEl = document.createElement('div');
    this.bubbleEl.className = 'bubble-stack';
    this.bubble = new CSS2DObject(this.bubbleEl);
    this.bubble.position.set(0, 3.15, 0);
    this.group.add(this.bubble);

    this.home = new THREE.Vector2(center.x, center.z);
    // Spread locals across the whole district (south, centre, north, street edges) so every end of town has eyes!
    const angle = (index / 10) * Math.PI * 2 + 0.3;
    const radius = 8 + (index % 4) * 8.5;
    let sx = center.x + Math.cos(angle) * radius;
    let sz = center.z + Math.sin(angle) * radius;
    for (let tryR = 0; tryR < 18 && blocked(sx, sz, colliders, 0.8); tryR++) {
      const a2 = angle + tryR * 0.55;
      sx = center.x + Math.cos(a2) * (radius + tryR * 1.2);
      sz = center.z + Math.sin(a2) * (radius + tryR * 1.2);
    }
    this.group.position.set(sx, 0, sz);
    this.pickTarget(colliders);
  }

  get pos(): THREE.Vector3 { return this.group.position; }

  pickTarget(colliders: Collider[]) {
    for (let i = 0; i < 8; i++) {
      const a = Math.random() * Math.PI * 2;
      const r = 5 + Math.random() * 24;
      const x = this.home.x + Math.cos(a) * r;
      const z = this.home.y + Math.sin(a) * r;
      if (!blocked(x, z, colliders, 0.8)) { this.target.set(x, z); break; }
    }
    this.wait = 4 + Math.random() * 7;
  }

  kill() {
    this.alive = false;
    this.handsUp = false;
    this.ring.visible = false;
    this.label.visible = false;
    this.clearBubbles();
    this.rig.animateProcedural(0, false, false, false, false, true);
  }

  panicFrom(x: number, z: number, sec = 5.5) {
    this.fleeFrom.set(x, z);
    this.fleeUntil = performance.now() + sec * 1000;
    (this.ring.material as THREE.MeshBasicMaterial).color.setHex(0xa86bff);
    (this.ring.material as THREE.MeshBasicMaterial).opacity = 0.78;
  }

  learnRumour(r: RumourKnowledge, whisperLine?: string, face?: THREE.Vector3) {
    if (!this.alive) return;
    if (this.rumour && this.rumour.crime === 'murder') return; // already knows the worst
    this.rumour = r;
    (this.ring.material as THREE.MeshBasicMaterial).color.setHex(r.crime === 'murder' ? 0xff4a3d : 0xffcf40);
    (this.ring.material as THREE.MeshBasicMaterial).opacity = 0.72;
    if (whisperLine) this.say(whisperLine, 5200, face);
  }

  say(line: string, ms = 5500, face?: THREE.Vector3) {
    if (!this.alive) return;
    this.clearBubbles();
    this.holdUntil = Math.max(this.holdUntil, performance.now() + Math.min(ms, 4500));
    if (face) this.facePos = face.clone();
    const el = document.createElement('div');
    el.className = 'speech crowd-speech';
    this.bubbleEl.appendChild(el);
    typewriter(el, line, 14);
    window.clearTimeout(this.bubbleTimer);
    this.bubbleTimer = window.setTimeout(() => this.clearBubbles(), ms);
  }

  clearBubbles() {
    window.clearTimeout(this.bubbleTimer);
    this.bubbleEl.innerHTML = '';
  }

  update(
    dt: number,
    elapsed: number,
    player: THREE.Vector3,
    colliders: Collider[],
    aimedAtMe: boolean,
    playerArmedNear: boolean,
    playerDriving: boolean,
    agents: AgentCircle[] = [],
  ) {
    if (this.alive) {
      const sep = pushOut(this.pos.x, this.pos.z, this.id, 0.52, agents, colliders);
      this.pos.x = sep.x; this.pos.z = sep.z;
    }
    if (!this.alive) {
      this.label.visible = false;
      this.bubble.visible = false;
      this.rig.animateProcedural(0, false, false, false, false, true);
      return;
    }

    const dp = this.pos.distanceTo(player);
    this.label.visible = dp < 28;
    this.bubble.visible = dp < 52;
    const now = performance.now();

    // 1. Gun aimed at me or brandished right next to me -> freeze with hands up!
    if (aimedAtMe || (playerArmedNear && dp < 6.5)) {
      if (!this.handsUp && elapsed - this.lastCalloutAt > 5) {
        this.lastCalloutAt = elapsed;
        this.say(handsUpLine(this.era), 4000, player);
      }
      this.handsUp = true;
      const yaw = Math.atan2(player.x - this.pos.x, player.z - this.pos.z);
      this.group.rotation.y = lerpAngle(this.group.rotation.y, yaw, Math.min(1, dt * 10));
      this.phase += dt * 3;
      this.rig.animateProcedural(this.phase, false, false, false, true, false);
      return;
    }
    this.handsUp = false;

    // 2. Walk-by recognition! When the player walks to this end of town and this local heard the rumour,
    // they stop, stare right at the player, step back, and call out aloud automatically (zero E needed!).
    if (!playerDriving && this.rumour && dp < 8.8 && now >= this.fleeUntil) {
      const yaw = Math.atan2(player.x - this.pos.x, player.z - this.pos.z);
      this.group.rotation.y = lerpAngle(this.group.rotation.y, yaw, Math.min(1, dt * 9));
      // Subtle step backward if player gets close
      let backingUp = false;
      if (dp < 4.8 && dp > 0.1) {
        const bx = this.pos.x - ((player.x - this.pos.x) / dp) * 1.3 * dt;
        const bz = this.pos.z - ((player.z - this.pos.z) / dp) * 1.3 * dt;
        if (!blocked(bx, bz, colliders, 0.55)) {
          this.pos.x = bx;
          this.pos.z = bz;
          backingUp = true;
        }
      }
      if (elapsed - this.lastCalloutAt > 11) {
        this.lastCalloutAt = elapsed;
        this.say(recognitionLine(this.era, this.rumour), 6200, player);
      }
      this.phase += dt * (backingUp ? 8 : 2.5);
      this.rig.animateProcedural(this.phase, backingUp, false, false, false, false);
      return;
    }

    // 3. Fleeing right after a nearby gunshot!
    let moving = false;
    let sprinting = false;
    if (now < this.fleeUntil) {
      sprinting = true;
      const dx = this.pos.x - this.fleeFrom.x;
      const dz = this.pos.z - this.fleeFrom.y;
      const len = Math.hypot(dx, dz) || 1;
      const spd = 4.6;
      const nx = this.pos.x + (dx / len) * spd * dt;
      const nz = this.pos.z + (dz / len) * spd * dt;
      if (!blocked(nx, nz, colliders, 0.58)) { this.pos.x = nx; this.pos.z = nz; moving = true; }
      else if (!blocked(nx, this.pos.z, colliders, 0.58)) { this.pos.x = nx; moving = true; }
      else if (!blocked(this.pos.x, nz, colliders, 0.58)) { this.pos.z = nz; moving = true; }
      const yaw = Math.atan2(dx, dz);
      this.group.rotation.y = lerpAngle(this.group.rotation.y, yaw, Math.min(1, dt * 10));
    } else if (now < this.holdUntil) {
      if (this.facePos) {
        const yaw = Math.atan2(this.facePos.x - this.pos.x, this.facePos.z - this.pos.z);
        this.group.rotation.y = lerpAngle(this.group.rotation.y, yaw, Math.min(1, dt * 8));
      }
    } else {
      // Normal street stroll
      if (this.wait > 0) {
        this.wait -= dt;
      } else {
        const dx = this.target.x - this.pos.x;
        const dz = this.target.y - this.pos.z;
        const dist = Math.hypot(dx, dz);
        if (dist < 0.85) {
          this.pickTarget(colliders);
        } else {
          const step = this.speed * dt;
          let nx = this.pos.x + (dx / dist) * step;
          let nz = this.pos.z + (dz / dist) * step;
          // Don't walk through player
          if (!playerDriving) {
            const pdx = nx - player.x, pdz = nz - player.z;
            const pd = Math.hypot(pdx, pdz);
            if (pd < 1.18 && pd > 0.001) {
              nx = player.x + (pdx / pd) * 1.18;
              nz = player.z + (pdz / pd) * 1.18;
            }
          }
          if (!blocked(nx, nz, colliders, 0.55)) {
            this.pos.x = nx;
            this.pos.z = nz;
            moving = true;
          } else {
            this.pickTarget(colliders);
          }
          const yaw = Math.atan2(dx, dz);
          this.group.rotation.y = lerpAngle(this.group.rotation.y, yaw, Math.min(1, dt * 8));
        }
      }
    }

    this.phase += dt * (moving ? (sprinting ? 14 : 8.5) : 2.2);
    this.rig.animateProcedural(this.phase, moving, sprinting, false, false, false);
  }
}

export function spawnCrowd(clusters: Cluster[], colliders: Collider[]): CrowdActor[] {
  const out: CrowdActor[] = [];
  for (const c of clusters) {
    const era: '1899' | '1986' | '1992' = c.id === 'valentine' ? '1899' : c.id === 'ocean_beach' ? '1986' : '1992';
    const defs = CROWD_DEFS[c.id] ?? CROWD_DEFS.ocean_beach;
    defs.forEach((d, idx) => {
      out.push(new CrowdActor(`crowd_${c.id}_${idx}`, d.name, d.role, c.id, era, d.col, c, colliders, idx));
    });
  }
  return out;
}

function handsUpLine(era: '1899' | '1986' | '1992'): string {
  const pool = era === '1899'
    ? ["Whoa easy mister!! Don't shoot!", 'Hands are up! Take whatever you want!', 'Lord have mercy—put that iron down!']
    : era === '1986'
      ? ["Whoa, chill pal!! Don't shoot me!", 'Hands up, hands up! Be cool, man!', "Jesus, put the gun away—I didn't see nothing!"]
      : ["Yo chill, chill!! Don't shoot!", 'My hands are up homie, relax!', "Whoa man, put that strap down—I ain't seen nothing!"];
  return pool[Math.floor(Math.random() * pool.length)];
}

export function recognitionLine(era: '1899' | '1986' | '1992', r: RumourKnowledge): string {
  if (r.crime === 'murder') {
    const v = r.victimName ? r.victimName : 'somebody';
    const pool = era === '1899'
      ? [
          `Good God… look at him—that's the killer who gunned down ${v}!`,
          `Stay back, murderer!! Whole street knows you just shot ${v}!`,
          `Don't come near me! Folks say you shot ${v} in cold blood!`,
          `Somebody fetch the Sheriff—that's the shooter right there!`,
        ]
      : era === '1986'
        ? [
            `Holy sh*t… look at his clothes, he's the one who just shot ${v}!`,
            `Stay away from me!! Word came down the block you murdered ${v}!`,
            `Psst—don't look now, that's the maniac who gunned down ${v}!`,
            `Officer Ruiz!! Over here—that's the shooter!!`,
          ]
        : [
            `Yo hold up… ain't that the dude who just smoked ${v} down the block?!`,
            `Back up off me, killer! Whole hood's saying you just shot ${v}!`,
            `Damn, look—he's the one they said gunned ${v} down!`,
            `Yo somebody watch out, that's the shooter right there!`,
          ];
    return pool[Math.floor(Math.random() * pool.length)];
  }
  if (r.crime === 'gunshot') {
    const pool = era === '1899'
      ? ['Look out—folks say he was just firin’ iron down the street!', "Careful round him, heard he's packin' and shootin'!"]
      : era === '1986'
        ? ['Watch out, someone said that guy was just firing shots down the drive!', 'Keep moving… people say he has a piece on him!']
        : ['Watch yourself, word is he was just bussin’ shots back there!', 'Stay clear, homie was just letting off rounds!'];
    return pool[Math.floor(Math.random() * pool.length)];
  }
  const pool = era === '1899'
    ? ["Wait… ain't you the one folks say pulled that robbery back there?", 'Word travels fast, stranger—people say you robbed the place!']
    : era === '1986'
      ? ["Hold on… people down Ocean Drive say you're the one who hit Ken's office!", 'Psst—that matches the guy everyone says robbed the lawyer!']
      : ['Yo, word on the block is you hit that spot earlier!', "Ain't that the dude everybody's whispering about?"];
  return pool[Math.floor(Math.random() * pool.length)];
}

export function whisperRelayLine(era: '1899' | '1986' | '1992', r: RumourKnowledge): string {
  if (r.crime === 'murder') {
    const v = r.victimName ?? 'someone';
    if (era === '1899') return `Did you hear?! Some gunman just shot ${v} dead down the road!`;
    if (era === '1986') return `Psst—pass it on, a guy just gunned down ${v} back there!`;
    return `Yo word is somebody just smoked ${v} down the street!`;
  }
  if (r.crime === 'gunshot') {
    return era === '1899' ? 'Shots fired back yonder—watch yourself!' : 'Careful, somebody’s shooting down the block!';
  }
  return era === '1986' ? "Did you hear? Somebody just tore up Rosenberg's office!" : 'Word is somebody just pulled a brazen robbery!';
}
