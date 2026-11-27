// Character models. Tries the Quaternius GLB pack in /assets/characters; falls back to capsules so the
// demo never breaks. Drop files at public/assets/characters/character.glb (clips named idle/walk/run).
import * as THREE from 'three';
import { GLTFLoader } from 'three/examples/jsm/loaders/GLTFLoader.js';
import * as SkeletonUtils from 'three/examples/jsm/utils/SkeletonUtils.js';

export interface CharacterRig {
  root: THREE.Object3D;
  mixer: THREE.AnimationMixer | null;
  clips: Record<'idle' | 'walk' | 'run', THREE.AnimationAction | null>;
  /** procedural fallback bob */
  procedural: boolean;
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

const SKIN = [0xf1c27d, 0xe0ac69, 0xc68642, 0x8d5524, 0xffdbac];

export function makeCharacter(colour: THREE.ColorRepresentation, opts: { hat?: 'cap' | 'cowboy' | 'none'; seed?: number; scale?: number } = {}): CharacterRig {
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
    return { root, mixer, clips, procedural: false, setColour: (c) => tint(root, c) };
  }
  // Procedural capsule character.
  const root = new THREE.Group();
  const bodyMat = new THREE.MeshStandardMaterial({ color: colour, roughness: 0.8 });
  const body = new THREE.Mesh(new THREE.CapsuleGeometry(0.42, 0.9, 4, 10), bodyMat);
  body.position.y = 1.05;
  body.castShadow = true;
  const head = new THREE.Mesh(new THREE.SphereGeometry(0.32, 12, 10), new THREE.MeshStandardMaterial({ color: SKIN[seed % SKIN.length], roughness: 0.9 }));
  head.position.y = 1.95;
  head.castShadow = true;
  const legs = new THREE.Mesh(new THREE.BoxGeometry(0.7, 0.5, 0.5), new THREE.MeshStandardMaterial({ color: 0x2a2a3a, roughness: 0.9 }));
  legs.position.y = 0.3;
  root.add(body, head, legs);
  if (opts.hat === 'cap') {
    const cap = new THREE.Mesh(new THREE.CylinderGeometry(0.34, 0.36, 0.18, 12), new THREE.MeshStandardMaterial({ color: 0x1a2a5a }));
    cap.position.y = 2.22;
    const brim = new THREE.Mesh(new THREE.BoxGeometry(0.5, 0.05, 0.3), new THREE.MeshStandardMaterial({ color: 0x1a2a5a }));
    brim.position.set(0, 2.14, 0.3);
    root.add(cap, brim);
  } else if (opts.hat === 'cowboy') {
    const crown = new THREE.Mesh(new THREE.CylinderGeometry(0.28, 0.3, 0.3, 10), new THREE.MeshStandardMaterial({ color: 0x4a3222 }));
    crown.position.y = 2.3;
    const brim = new THREE.Mesh(new THREE.CylinderGeometry(0.62, 0.62, 0.05, 12), new THREE.MeshStandardMaterial({ color: 0x4a3222 }));
    brim.position.y = 2.17;
    root.add(crown, brim);
  }
  return { root, mixer: null, clips: { idle: null, walk: null, run: null }, procedural: true, setColour: (c) => bodyMat.color.set(c) };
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
  const dark = new THREE.MeshStandardMaterial({ color: 0x222228, roughness: 0.5, metalness: 0.4 });
  const barrel = new THREE.Mesh(new THREE.BoxGeometry(0.08, 0.1, 0.42), dark); barrel.position.set(0, 0.05, 0.18);
  const grip = new THREE.Mesh(new THREE.BoxGeometry(0.08, 0.22, 0.1), new THREE.MeshStandardMaterial({ color: 0x5a3a22 })); grip.position.set(0, -0.1, 0); grip.rotation.x = 0.2;
  g.add(barrel, grip);
  return g;
}
