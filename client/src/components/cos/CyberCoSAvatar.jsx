import { useMemo } from 'react';
import { ThreeCanvas } from '../../lib/three/canvas.jsx';
import { createMesh, withProps } from '../../lib/three/assignProps.js';
import { Float, Sparkles, useDistortMaterial } from '../../lib/three/effects.jsx';
import { SceneParent, useFrame } from '../../lib/three/sceneContext.jsx';
import { useObjectProps, useSceneObject } from '../../lib/three/sceneObject.js';
import * as THREE from 'three';
import { AGENT_STATES } from './constants';
import CoSAvatarOrbitControls from './CoSAvatarOrbitControls';
import CoSCanvasGuard from './CoSCanvasGuard';
import CoSInvalidateOnStateChange from './CoSInvalidateOnStateChange';
import CoSBackgroundCamera from './CoSBackgroundCamera';
import { graphMotionSettings } from '../graph3d/GraphScene';
import usePrefersReducedMotion from '../../hooks/usePrefersReducedMotion';

// The head's parts, built once; `color`, `state` and `speaking` restyle them in place.
function CyberHeadParts({ color, state, speaking, glitch }) {
  const inner = useDistortMaterial({
    color: '#0a0a1a',
    emissive: color,
    emissiveIntensity: 0.15,
    distort: state === 'thinking' ? 0.3 : state === 'coding' ? 0.15 : 0.05,
    speed: state === 'sleeping' ? 0.5 : 2,
    transparent: true,
    opacity: 0.85,
  });
  const head = useSceneObject(() => new THREE.Group().add(
    // Main head - icosahedron wireframe for cyberpunk look
    createMesh(new THREE.IcosahedronGeometry(0.8, 1), new THREE.MeshStandardMaterial({ wireframe: true, transparent: true, opacity: 0.4, emissiveIntensity: 0.3 })),
    // Inner head solid with distortion
    createMesh(new THREE.IcosahedronGeometry(0.65, 2), inner),
    // Face visor - flat plane across face
    createMesh(new THREE.PlaneGeometry(1.0, 0.35), new THREE.MeshStandardMaterial({ color: '#000', emissiveIntensity: 0.5, transparent: true, opacity: 0.7, side: THREE.DoubleSide }), { position: [0, 0.05, 0.55], rotation: [0, 0, 0] }),
    // Eyes
    createMesh(new THREE.OctahedronGeometry(0.1, 0), new THREE.MeshStandardMaterial({ transparent: true }), { position: [-0.22, 0.08, 0.7] }),
    createMesh(new THREE.OctahedronGeometry(0.1, 0), new THREE.MeshStandardMaterial({ transparent: true }), { position: [0.22, 0.08, 0.7] }),
    // Mouth / Jaw piece
    createMesh(new THREE.BoxGeometry(0.4, 0.08, 0.3), new THREE.MeshStandardMaterial({ color: '#1a1a2e', metalness: 0.8, roughness: 0.2 }), { position: [0, -0.65, 0.35] }),
    // Antenna
    createMesh(new THREE.CylinderGeometry(0.02, 0.02, 0.3), new THREE.MeshStandardMaterial({ color: '#334155', metalness: 0.9, roughness: 0.1 }), { position: [0, 0.9, 0] }),
    createMesh(new THREE.SphereGeometry(0.06, 8, 8), new THREE.MeshStandardMaterial({ emissiveIntensity: 1, transparent: true, opacity: 0.9 }), { position: [0, 1.1, 0] }),
    // Side panels - cybernetic implants
    createMesh(new THREE.BoxGeometry(0.15, 0.5, 0.2), new THREE.MeshStandardMaterial({ color: '#1a1a2e', emissiveIntensity: 0.2, metalness: 0.9, roughness: 0.1 }), { position: [-0.75, 0, 0], rotation: [0, 0, Math.PI / 6] }),
    createMesh(new THREE.BoxGeometry(0.15, 0.5, 0.2), new THREE.MeshStandardMaterial({ color: '#1a1a2e', emissiveIntensity: 0.2, metalness: 0.9, roughness: 0.1 }), { position: [0.75, 0, 0], rotation: [0, 0, -Math.PI / 6] }),
    // Neck piece
    createMesh(new THREE.CylinderGeometry(0.25, 0.35, 0.3, 6), new THREE.MeshStandardMaterial({ color: '#1a1a2e', wireframe: true, emissiveIntensity: 0.15 }), { position: [0, -0.85, 0] }),
  ), [inner]);
  const [wire, , visor, eyeLeft, eyeRight, jaw, , antenna, panelLeft, panelRight, neck] = head.children;
  useObjectProps(wire.material, { color, emissive: color });
  useObjectProps(visor.material, { emissive: color });
  const eye = { color, emissive: color, emissiveIntensity: state === 'sleeping' ? 0.2 : 2, opacity: state === 'sleeping' ? 0.3 : 1 };
  useObjectProps(eyeLeft.material, eye);
  useObjectProps(eyeRight.material, eye);
  useObjectProps(jaw.material, { emissive: color, emissiveIntensity: speaking ? 1.5 : 0.2 });
  useObjectProps(antenna.material, { color, emissive: color });
  useObjectProps(panelLeft.material, { emissive: color });
  useObjectProps(panelRight.material, { emissive: color });
  useObjectProps(neck.material, { emissive: color });

  useFrame(({ clock }) => {
    const t = clock.getElapsedTime();

    // Head subtle float
    head.rotation.y = Math.sin(t * 0.5) * 0.15;
    head.rotation.x = Math.sin(t * 0.3) * 0.05;

    // Eye pulsing
    const eyeScale = 1 + Math.sin(t * 3) * 0.15;
    eyeLeft.scale.setScalar(state === 'sleeping' ? 0.3 : eyeScale);
    eyeRight.scale.setScalar(state === 'sleeping' ? 0.3 : eyeScale);

    // Jaw animation for speaking
    const jawOpen = speaking ? Math.sin(t * 15) * 0.08 : 0;
    jaw.position.y = -0.65 + jawOpen;

    // Antenna glow pulse
    antenna.material.emissiveIntensity = 1 + Math.sin(t * 4) * 0.5;

    // Glitch effect for certain states
    const shouldGlitch = state === 'coding' || state === 'investigating';
    if (shouldGlitch && Math.random() > 0.95) {
      glitch.position.x = (Math.random() - 0.5) * 0.1;
      glitch.position.y = (Math.random() - 0.5) * 0.05;
    } else {
      glitch.position.x *= 0.9;
      glitch.position.y *= 0.9;
    }
  });
  return null;
}

// Holographic wireframe skull/head geometry
function CyberHead({ color, state, speaking }) {
  const glitch = useSceneObject(() => new THREE.Group(), []);
  return (
    <SceneParent object={glitch}>
      <Float speed={2} rotationIntensity={0.1} floatIntensity={0.3}>
        <CyberHeadParts color={color} state={state} speaking={speaking} glitch={glitch} />
      </Float>
    </SceneParent>
  );
}

// Orbital ring that spins around the head
function OrbitalRing({ color, state }) {
  const ring = useSceneObject(() => createMesh(new THREE.TorusGeometry(1.2, 0.015, 8, 64), new THREE.MeshStandardMaterial({ emissiveIntensity: 0.8, transparent: true, opacity: 0.6 })), []);
  const ring2 = useSceneObject(() => createMesh(new THREE.TorusGeometry(1.35, 0.01, 8, 64), new THREE.MeshStandardMaterial({ emissiveIntensity: 0.5, transparent: true, opacity: 0.3 })), []);
  useObjectProps(ring.material, { color, emissive: color });
  useObjectProps(ring2.material, { color, emissive: color });

  const speed = state === 'sleeping' ? 0.2 : state === 'coding' ? 2 : 1;

  useFrame(({ clock }) => {
    const t = clock.getElapsedTime();
    ring.rotation.z = t * speed;
    ring.rotation.x = Math.PI / 3;
    ring2.rotation.z = -t * speed * 0.7;
    ring2.rotation.y = Math.PI / 4;
  });
  return null;
}

// Data streams - floating glyphs/particles around the head
function DataStream({ color, state }) {
  const count = 30;

  const particles = useMemo(() => {
    const arr = [];
    for (let i = 0; i < count; i++) {
      const angle = (i / count) * Math.PI * 2;
      const radius = 1.5 + Math.random() * 0.5;
      arr.push({
        angle,
        radius,
        speed: 0.3 + Math.random() * 0.5,
        y: (Math.random() - 0.5) * 2,
        size: 0.02 + Math.random() * 0.03,
      });
    }
    return arr;
  }, []);

  const group = useSceneObject(() => new THREE.Group().add(...particles.map((p) => createMesh(
    new THREE.BoxGeometry(p.size, p.size * 3, p.size),
    new THREE.MeshStandardMaterial({ emissiveIntensity: 1, transparent: true, opacity: 0.6 }),
    { position: [0, 0, 0] },
  ))), [particles]);
  useObjectProps(group.children.map((child) => child.material), { color, emissive: color });

  useFrame(({ clock }) => {
    const t = clock.getElapsedTime();
    const speedMul = state === 'sleeping' ? 0.1 : state === 'coding' ? 1.5 : 0.8;
    group.children.forEach((child, i) => {
      const p = particles[i];
      const a = p.angle + t * p.speed * speedMul;
      child.position.x = Math.cos(a) * p.radius;
      child.position.z = Math.sin(a) * p.radius;
      child.position.y = p.y + Math.sin(t * 2 + i) * 0.3;
    });
  });
  return null;
}

// Holographic scan lines effect
function ScanLines({ color, state }) {
  const line = useSceneObject(() => createMesh(
    new THREE.PlaneGeometry(3, 0.02),
    new THREE.MeshStandardMaterial({ emissiveIntensity: 2, transparent: true, opacity: 0.15, side: THREE.DoubleSide }),
    { position: [0, 0, 0] },
  ), []);
  useObjectProps(line.material, { color, emissive: color });

  useFrame(({ clock }) => {
    const t = clock.getElapsedTime();
    line.position.y = Math.sin(t * 2) * 0.8;
    line.material.opacity = state === 'investigating' ? 0.4 : 0.15;
  });
  return null;
}

// State-specific sparkle density, size and speed
const STATE_SPARKLES = {
  // Thinking: pulsing brain-like energy
  thinking: { count: 40, scale: 2.5, size: 3, speed: 0.8 },
  // Coding: fast particles
  coding: { count: 80, scale: 3, size: 2, speed: 3 },
  // Investigating: scan effect with more sparkles
  investigating: { count: 60, scale: 3, size: 4, speed: 1.5 },
  // Ideating: bright creative sparks
  ideating: { count: 50, scale: 2.5, size: 5, speed: 1 },
};
// Default: subtle ambient sparkles
const AMBIENT_SPARKLES = { count: 20, scale: 3, size: 1.5, speed: 0.3 };

function StateEffects({ color, state }) {
  return <Sparkles {...(STATE_SPARKLES[state] || AMBIENT_SPARKLES)} color={color} />;
}

// Ground glow plane
function GroundGlow({ color }) {
  const glow = useSceneObject(() => createMesh(
    new THREE.CircleGeometry(1.5, 32),
    new THREE.MeshStandardMaterial({ emissiveIntensity: 0.3, transparent: true, opacity: 0.15 }),
    { rotation: [-Math.PI / 2, 0, 0], position: [0, -1.3, 0] },
  ), []);
  useObjectProps(glow.material, { color, emissive: color });
  return null;
}

// Lighting
function SceneLights({ color }) {
  useSceneObject(() => withProps(new THREE.AmbientLight(), { intensity: 0.1 }), []);
  const key = useSceneObject(() => withProps(new THREE.PointLight(), { position: [2, 3, 4], intensity: 0.5 }), []);
  useSceneObject(() => withProps(new THREE.PointLight(), { position: [-2, -1, 3], intensity: 0.3, color: '#6366f1' }), []);
  useObjectProps(key, { color });
  return null;
}

function Scene({ state, speaking, background }) {
  const stateConfig = AGENT_STATES[state] || AGENT_STATES.sleeping;
  const color = stateConfig.color;

  return (
    <>
      <CoSBackgroundCamera enabled={background} z={3.5} />

      {/* Invalidate the frame when state changes so emissive colors update */}
      <CoSInvalidateOnStateChange state={state} speaking={speaking} />

      <SceneLights color={color} />

      {/* Main head */}
      <CyberHead color={color} state={state} speaking={speaking} />

      {/* Orbital rings */}
      <OrbitalRing color={color} state={state} />

      {/* Data stream particles */}
      <DataStream color={color} state={state} />

      {/* Scan lines */}
      <ScanLines color={color} state={state} />

      {/* State-specific effects */}
      <StateEffects color={color} state={state} />

      {/* Ground glow */}
      <GroundGlow color={color} />

      {/* Drag-to-rotate controls */}
      <CoSAvatarOrbitControls />
    </>
  );
}

export default function CyberCoSAvatar({ state, speaking, background = false }) {
  const reduceMotion = usePrefersReducedMotion();
  return (
    <CoSCanvasGuard label="Cyber 3D avatar. Drag to rotate." background={background}>
      <ThreeCanvas
        decorative
        camera={{ position: [0, 0, 3.5], fov: 45 }}
        style={{ width: '100%', height: '100%', background: 'transparent' }}
        gl={{ alpha: true, antialias: true }}
        {...graphMotionSettings(reduceMotion)}
      >
        <Scene state={state} speaking={speaking} background={background} />
      </ThreeCanvas>
    </CoSCanvasGuard>
  );
}
