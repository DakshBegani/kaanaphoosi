// Character models. Tries the Quaternius GLB pack in /assets/characters; falls back to a stylized
// articulated low-poly character rig (with swinging arms/legs, jacket, eyes, hair/hat) so every character looks alive.
import * as THREE from 'three';
import { GLTFLoader } from 'three/examples/jsm/loaders/GLTFLoader.js';
import * as SkeletonUtils from 'three/examples/jsm/utils/SkeletonUtils.js';

export interface CharacterRig {
  root: THREE.Object3D;
  mixer: THREE.AnimationMixer | null;
  clips: Record<'idle' | 'walk' | 'run', THREE.AnimationAction | null>;
  procedural: boolean;
  limbs?: {
    armL: THREE.Object3D;
    armR: THREE.Object3D;
    legL: THREE.Object3D;
    legR: THREE.Object3D;
    head: THREE.Object3D;
  };
  animateProcedural(
    phase: number,
    moving: boolean,
    sprinting: boolean,
    aiming?: boolean,
    handsUp?: boolean,
    dead?: boolean,
  ): void;
  setColour(c: THREE.ColorRepresentation): void;
}

let template: { scene: THREE.Object3D; clips: THREE.AnimationClip[] } | null | undefined;

export async function loadCharacterTemplate(): Promise<boolean> {
  if (template !== undefined) return !!template;
  try {
    const gltf = await new GLTFLoader().loadAsync('/assets/characters/character.glb');
    template = { scene: gltf.scene, clips: gltf.animations };
    return true;
  } catch {
    template = null;
    return false;
  }
}

const SKIN = [0xf2c694, 0xe3af76, 0xc98a4b, 0x8f582a, 0xffdcb5];
const HAIR = [0x1e1815, 0x3b271a, 0x5a3c24, 0x15151b, 0x6e4f2f];

export function makeCharacter(
  colour: THREE.ColorRepresentation,
  opts: { hat?: 'cap' | 'cowboy' | 'none'; seed?: number; scale?: number; shades?: boolean } = {},
): CharacterRig {
  const seed = opts.seed ?? 0;
  if (template) {
    const root = SkeletonUtils.clone(template.scene);
    root.scale.setScalar(opts.scale ?? 1);
    root.traverse((o) => { if ((o as THREE.Mesh).isMesh) { o.castShadow = true; } });
    const mixer = new THREE.AnimationMixer(root);
    const find = (n: string) => template!.clips.find((c) => c.name.toLowerCase().includes(n));
    const act = (n: string) => { const c = find(n); return c ? mixer.clipAction(c) : null; };
    const clips = { idle: act('idle'), walk: act('walk'), run: act('run') };
    clips.idle?.play();
    return {
      root,
      mixer,
      clips,
      procedural: false,
      animateProcedural: () => {},
      setColour: (c) => tint(root, c),
    };
  }

  // Stylized articulated low-poly humanoid rig.
  const root = new THREE.Group();
  const jacketMat = new THREE.MeshStandardMaterial({ color: colour, roughness: 0.65, metalness: 0.05 });
  const shirtMat = new THREE.MeshStandardMaterial({ color: 0xf4f2ee, roughness: 0.75 });
  const pantsMat = new THREE.MeshStandardMaterial({ color: 0x242938, roughness: 0.82 });
  const shoeMat = new THREE.MeshStandardMaterial({ color: 0x18181e, roughness: 0.7 });
  const skinMat = new THREE.MeshStandardMaterial({ color: SKIN[seed % SKIN.length], roughness: 0.78 });
  const hairMat = new THREE.MeshStandardMaterial({ color: HAIR[seed % HAIR.length], roughness: 0.85 });

  // Torso + inner shirt stripe
  const torso = new THREE.Mesh(new THREE.BoxGeometry(0.72, 0.82, 0.42), jacketMat);
  torso.position.y = 1.18;
  torso.castShadow = true;
  const shirt = new THREE.Mesh(new THREE.BoxGeometry(0.24, 0.74, 0.44), shirtMat);
  shirt.position.set(0, 1.19, 0.01);
  root.add(torso, shirt);

  // Head group (pivots at neck)
  const headGrp = new THREE.Group();
  headGrp.position.y = 1.66;
  const head = new THREE.Mesh(new THREE.BoxGeometry(0.5, 0.52, 0.48), skinMat);
  head.position.y = 0.28;
  head.castShadow = true;
  headGrp.add(head);

  // Eyes / shades
  const eyeMat = new THREE.MeshBasicMaterial({ color: 0x141418 });
  if (opts.shades) {
    const glasses = new THREE.Mesh(new THREE.BoxGeometry(0.44, 0.11, 0.08), eyeMat);
    glasses.position.set(0, 0.31, 0.23);
    headGrp.add(glasses);
  } else {
    const eyeL = new THREE.Mesh(new THREE.BoxGeometry(0.07, 0.07, 0.05), eyeMat);
    const eyeR = eyeL.clone();
    eyeL.position.set(-0.11, 0.31, 0.23);
    eyeR.position.set(0.11, 0.31, 0.23);
    headGrp.add(eyeL, eyeR);
  }

  // Hair or Hat
  if (opts.hat === 'cap') {
    const capMat = new THREE.MeshStandardMaterial({ color: 0x1d3166, roughness: 0.65 });
    const cap = new THREE.Mesh(new THREE.BoxGeometry(0.54, 0.18, 0.52), capMat);
    cap.position.y = 0.56;
    const brim = new THREE.Mesh(new THREE.BoxGeometry(0.5, 0.05, 0.26), capMat);
    brim.position.set(0, 0.49, 0.34);
    const badge = new THREE.Mesh(new THREE.BoxGeometry(0.1, 0.1, 0.04), new THREE.MeshBasicMaterial({ color: 0xffd24f }));
    badge.position.set(0, 0.57, 0.27);
    headGrp.add(cap, brim, badge);
  } else if (opts.hat === 'cowboy') {
    const hatMat = new THREE.MeshStandardMaterial({ color: 0x523622, roughness: 0.78 });
    const crown = new THREE.Mesh(new THREE.CylinderGeometry(0.24, 0.28, 0.28, 10), hatMat);
    crown.position.y = 0.64;
    const brim = new THREE.Mesh(new THREE.CylinderGeometry(0.58, 0.58, 0.05, 14), hatMat);
    brim.position.y = 0.51;
    headGrp.add(crown, brim);
  } else {
    const hair = new THREE.Mesh(new THREE.BoxGeometry(0.54, 0.16, 0.52), hairMat);
    hair.position.set(0, 0.54, -0.01);
    headGrp.add(hair);
  }
  root.add(headGrp);

  // Arms (pivoted at shoulder y=1.52)
  const makeArm = (side: -1 | 1) => {
    const pivot = new THREE.Group();
    pivot.position.set(side * 0.47, 1.52, 0);
    const sleeve = new THREE.Mesh(new THREE.BoxGeometry(0.2, 0.56, 0.22), jacketMat);
    sleeve.position.y = -0.26;
    sleeve.castShadow = true;
    const hand = new THREE.Mesh(new THREE.BoxGeometry(0.16, 0.16, 0.16), skinMat);
    hand.position.y = -0.58;
    pivot.add(sleeve, hand);
    root.add(pivot);
    return pivot;
  };
  const armL = makeArm(-1);
  const armR = makeArm(1);

  // Legs (pivoted at hip y=0.78)
  const makeLeg = (side: -1 | 1) => {
    const pivot = new THREE.Group();
    pivot.position.set(side * 0.19, 0.78, 0);
    const leg = new THREE.Mesh(new THREE.BoxGeometry(0.26, 0.64, 0.28), pantsMat);
    leg.position.y = -0.32;
    leg.castShadow = true;
    const shoe = new THREE.Mesh(new THREE.BoxGeometry(0.27, 0.15, 0.36), shoeMat);
    shoe.position.set(0, -0.7, 0.04);
    pivot.add(leg, shoe);
    root.add(pivot);
    return pivot;
  };
  const legL = makeLeg(-1);
  const legR = makeLeg(1);

  if (opts.scale) root.scale.setScalar(opts.scale);

  const animateProcedural = (
    phase: number,
    moving: boolean,
    sprinting: boolean,
    aiming = false,
    handsUp = false,
    dead = false,
  ) => {
    if (dead) {
      root.rotation.x = -Math.PI / 2;
      root.rotation.z = 0.2;
      root.position.y = 0.24;
      legL.rotation.x = 0.1;
      legR.rotation.x = -0.15;
      armL.rotation.x = -0.6;
      armR.rotation.x = 0.4;
      return;
    }
    root.rotation.x = 0;
    if (moving) {
      const swing = Math.sin(phase) * (sprinting ? 0.72 : 0.46);
      legL.rotation.x = swing;
      legR.rotation.x = -swing;
      if (handsUp) {
        armL.rotation.x = -Math.PI * 0.88 + Math.sin(phase * 1.5) * 0.12;
        armR.rotation.x = -Math.PI * 0.88 - Math.sin(phase * 1.5) * 0.12;
      } else {
        armL.rotation.x = -swing * 0.85;
        armR.rotation.x = aiming ? -Math.PI * 0.48 : swing * 0.85;
      }
      root.position.y = Math.abs(Math.sin(phase)) * (sprinting ? 0.11 : 0.06);
      root.rotation.z = Math.sin(phase) * 0.025;
    } else {
      const breathe = Math.sin(phase) * 0.03;
      legL.rotation.x *= 0.82;
      legR.rotation.x *= 0.82;
      if (handsUp) {
        const tremble = Math.sin(phase * 6) * 0.05;
        armL.rotation.x = -Math.PI * 0.92 + tremble;
        armR.rotation.x = -Math.PI * 0.92 - tremble;
      } else {
        armL.rotation.x = breathe;
        armR.rotation.x = aiming ? -Math.PI * 0.48 : -breathe;
      }
      root.position.y = Math.sin(phase) * 0.015;
      root.rotation.z = 0;
    }
  };

  return {
    root,
    mixer: null,
    clips: { idle: null, walk: null, run: null },
    procedural: true,
    limbs: { armL, armR, legL, legR, head: headGrp },
    animateProcedural,
    setColour: (c) => jacketMat.color.set(c),
  };
}

function tint(root: THREE.Object3D, c: THREE.ColorRepresentation) {
  root.traverse((o) => {
    const m = o as THREE.Mesh;
    if (m.isMesh && m.material) {
      const mat = (Array.isArray(m.material) ? m.material[0] : m.material) as THREE.MeshStandardMaterial;
      if (mat.name?.toLowerCase().includes('cloth') || mat.name?.toLowerCase().includes('shirt') || !mat.name) { const cl = mat.clone(); cl.color.set(c); m.material = cl; }
    }
  });
}

/** Low-poly pistol (Kenney Blaster Kit stand-in). */
export function makePistol(): THREE.Group {
  const g = new THREE.Group();
  const dark = new THREE.MeshStandardMaterial({ color: 0x222228, roughness: 0.45, metalness: 0.5 });
  const barrel = new THREE.Mesh(new THREE.BoxGeometry(0.08, 0.1, 0.42), dark); barrel.position.set(0, 0.05, 0.18);
  const grip = new THREE.Mesh(new THREE.BoxGeometry(0.08, 0.22, 0.1), new THREE.MeshStandardMaterial({ color: 0x5a3a22 })); grip.position.set(0, -0.1, 0); grip.rotation.x = 0.2;
  g.add(barrel, grip);
  return g;
}
