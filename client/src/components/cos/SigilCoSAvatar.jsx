import { useMemo } from 'react';
import { ThreeCanvas } from '../../lib/three/canvas.jsx';
import { createMesh, withProps } from '../../lib/three/assignProps.js';
import { Float, Sparkles, useDistortMaterial } from '../../lib/three/effects.jsx';
import { useFrame } from '../../lib/three/sceneContext.jsx';
import { useObjectProps, useSceneObject } from '../../lib/three/sceneObject.js';
import * as THREE from 'three';
import { AGENT_STATES } from './constants';
import CoSAvatarOrbitControls from './CoSAvatarOrbitControls';
import CoSCanvasGuard from './CoSCanvasGuard';
import CoSInvalidateOnStateChange from './CoSInvalidateOnStateChange';
import CoSBackgroundCamera from './CoSBackgroundCamera';
import { graphMotionSettings } from '../graph3d/GraphScene';
import usePrefersReducedMotion from '../../hooks/usePrefersReducedMotion';

function SigilCoreParts({ color, state, speaking }) {
  const speed = state === 'sleeping' ? 0.12 : state === 'coding' ? 1.8 : state === 'investigating' ? 1.4 : 0.8;
  const distort = state === 'sleeping' ? 0.06 : state === 'thinking' ? 0.35 : state === 'investigating' ? 0.45 : state === 'coding' ? 0.18 : 0.12;
  const emissiveIntensity = state === 'sleeping' ? 0.12 : state === 'coding' ? 0.9 : 0.55;

  const voidMaterial = useDistortMaterial({
    color: '#05050a',
    emissive: color,
    emissiveIntensity: emissiveIntensity * 0.25,
    distort,
    speed: state === 'sleeping' ? 0.6 : 2.2,
    transparent: true,
    opacity: 0.9,
  });
  const core = useSceneObject(() => new THREE.Group().add(
    // Inner void
    createMesh(new THREE.OctahedronGeometry(0.55, 3), voidMaterial),
    // Outer knot - neon sigil
    createMesh(new THREE.TorusKnotGeometry(0.62, 0.14, 180, 18), new THREE.MeshStandardMaterial({ wireframe: true, transparent: true, opacity: 0.38 })),
    // Halos
    createMesh(new THREE.TorusGeometry(0.95, 0.01, 8, 80), new THREE.MeshStandardMaterial({ emissiveIntensity: 0.9, transparent: true, opacity: 0.55 })),
    createMesh(new THREE.TorusGeometry(1.05, 0.008, 8, 80), new THREE.MeshStandardMaterial({ color: '#06b6d4', emissiveIntensity: 0.55, transparent: true, opacity: 0.25 })),
    createMesh(new THREE.TorusGeometry(1.16, 0.006, 8, 80), new THREE.MeshStandardMaterial({ color: '#8b5cf6', emissiveIntensity: 0.45, transparent: true, opacity: 0.18 })),
    // Orbiting "eye"
    createMesh(new THREE.SphereGeometry(0.05, 12, 12), new THREE.MeshStandardMaterial({ emissiveIntensity: 1.2, transparent: true, opacity: 0.9 })),
  ), [voidMaterial]);
  const [, knot, haloA, haloB, haloC, eye] = core.children;
  useObjectProps(knot.material, { color, emissive: color, emissiveIntensity });
  useObjectProps(haloA.material, { color, emissive: color });
  useObjectProps([haloB.material, haloC.material], { emissive: color });
  useObjectProps(eye.material, { color, emissive: color });

  useFrame(({ clock }) => {
    const t = clock.getElapsedTime();

    core.rotation.y = t * speed * 0.25;
    core.rotation.x = Math.sin(t * 0.5) * 0.08;
    core.rotation.z = Math.cos(t * 0.35) * 0.06;
    const pulse = speaking ? 1 + Math.sin(t * 18) * 0.04 : 1 + Math.sin(t * 2) * 0.015;
    core.scale.setScalar(pulse);

    knot.rotation.y = -t * speed * 0.6;
    knot.rotation.x = t * speed * 0.35;

    haloA.rotation.z = t * speed * 0.7;
    haloA.rotation.x = Math.PI / 3;
    haloB.rotation.y = -t * speed * 0.55;
    haloB.rotation.x = Math.PI / 2.5;
    haloC.rotation.x = -t * speed * 0.45;
    haloC.rotation.z = Math.PI / 2.8;

    const r = 0.95;
    eye.position.x = Math.cos(t * speed * 1.2) * r;
    eye.position.z = Math.sin(t * speed * 1.2) * r;
    eye.position.y = Math.sin(t * 0.9) * 0.35;
    eye.material.emissiveIntensity = (speaking ? 2 : 1.2) + Math.sin(t * 6) * 0.25;
  });
  return null;
}

function SigilCore({ color, state, speaking }) {
  return (
    <Float speed={2} rotationIntensity={0.08} floatIntensity={0.28}>
      <SigilCoreParts color={color} state={state} speaking={speaking} />
    </Float>
  );
}

function RuneRing({ color, state }) {
  const runes = useMemo(() => {
    const count = 22;
    const arr = [];
    for (let i = 0; i < count; i++) {
      const angle = (i / count) * Math.PI * 2;
      arr.push({
        angle,
        radius: 1.35 + (i % 2) * 0.08,
        y: (Math.sin(i * 1.7) * 0.25),
        tilt: (Math.random() - 0.5) * 0.7,
        size: 0.028 + Math.random() * 0.02
      });
    }
    return arr;
  }, []);
  const group = useSceneObject(() => new THREE.Group().add(...runes.map((r) => createMesh(
    new THREE.BoxGeometry(r.size * 0.9, r.size * 4, r.size),
    new THREE.MeshStandardMaterial({ emissiveIntensity: 0.9, transparent: true, opacity: 0.65, metalness: 0.2, roughness: 0.5 }),
  ))), [runes]);
  useObjectProps(group.children.map((child) => child.material), { color, emissive: color });

  const speedMul = state === 'sleeping' ? 0.12 : state === 'coding' ? 1.7 : state === 'investigating' ? 1.3 : 0.7;

  useFrame(({ clock }) => {
    const t = clock.getElapsedTime();

    group.rotation.y = t * speedMul * 0.35;
    group.children.forEach((child, i) => {
      const r = runes[i];
      const a = r.angle + t * speedMul * 0.45;
      child.position.x = Math.cos(a) * r.radius;
      child.position.z = Math.sin(a) * r.radius;
      child.position.y = r.y + Math.sin(t * 1.8 + i) * 0.08;
      child.rotation.y = -a + r.tilt;
      child.rotation.z = Math.sin(t * 2.2 + i) * 0.25;
      const flicker = 0.6 + Math.sin(t * 6 + i) * 0.25;
      child.material.opacity = state === 'sleeping' ? 0.12 : flicker;
      child.material.emissiveIntensity = state === 'sleeping' ? 0.15 : 0.7 + flicker * 0.6;
    });
  });
  return null;
}

function Veil({ color, state }) {
  const veil = useSceneObject(() => createMesh(
    new THREE.SphereGeometry(1.35, 28, 18),
    new THREE.MeshStandardMaterial({ color: '#05050a', emissiveIntensity: 0.12, transparent: true, opacity: 0.08, side: THREE.DoubleSide }),
  ), []);
  useObjectProps(veil.material, { emissive: color });

  useFrame(({ clock }) => {
    const t = clock.getElapsedTime();
    veil.rotation.y = t * (state === 'sleeping' ? 0.05 : 0.25);
    veil.rotation.x = t * 0.1;
    veil.material.opacity = state === 'investigating' ? 0.14 : 0.08;
  });
  return null;
}

function ScanBeamPlane({ color }) {
  const beam = useSceneObject(() => createMesh(
    new THREE.PlaneGeometry(2.8, 0.06),
    new THREE.MeshStandardMaterial({ emissiveIntensity: 2, transparent: true, opacity: 0.16, side: THREE.DoubleSide }),
    { position: [0, 0, 0] },
  ), []);
  useObjectProps(beam.material, { color, emissive: color });

  useFrame(({ clock }) => {
    const t = clock.getElapsedTime();
    beam.rotation.y = t * 1.7;
    beam.position.y = Math.sin(t * 1.9) * 0.9;
    beam.material.opacity = 0.12 + Math.sin(t * 3.5) * 0.05;
  });
  return null;
}

function ScanBeam({ color, state }) {
  if (state !== 'investigating') return null;
  return <ScanBeamPlane color={color} />;
}

function SceneLights({ color }) {
  useSceneObject(() => withProps(new THREE.AmbientLight(), { intensity: 0.08 }), []);
  const key = useSceneObject(() => withProps(new THREE.PointLight(), { position: [2.2, 2.8, 3.2], intensity: 0.6 }), []);
  useSceneObject(() => withProps(new THREE.PointLight(), { position: [-2.5, -1.5, 3], intensity: 0.35, color: '#8b5cf6' }), []);
  useSceneObject(() => withProps(new THREE.PointLight(), { position: [0, 2.5, -2], intensity: 0.25, color: '#06b6d4' }), []);
  useObjectProps(key, { color });
  return null;
}

function Scene({ state, speaking, background }) {
  const stateConfig = AGENT_STATES[state] || AGENT_STATES.sleeping;
  const color = stateConfig.color;

  const sparkleCount = state === 'coding' ? 90 : state === 'thinking' ? 60 : state === 'investigating' ? 70 : 35;
  const sparkleSpeed = state === 'coding' ? 3.2 : state === 'sleeping' ? 0.2 : 0.9;
  const sparkleSize = state === 'sleeping' ? 1.2 : state === 'ideating' ? 4.5 : 2.4;

  return (
    <>
      <CoSBackgroundCamera enabled={background} y={0.1} z={3.7} />

      <CoSInvalidateOnStateChange state={state} speaking={speaking} />

      <SceneLights color={color} />

      <Veil color={color} state={state} />
      <SigilCore color={color} state={state} speaking={speaking} />
      <RuneRing color={color} state={state} />
      <ScanBeam color={color} state={state} />

      <Sparkles
        count={sparkleCount}
        scale={3.2}
        size={sparkleSize}
        speed={sparkleSpeed}
        color={color}
      />

      <CoSAvatarOrbitControls />
    </>
  );
}

export default function SigilCoSAvatar({ state, speaking, background = false }) {
  const reduceMotion = usePrefersReducedMotion();
  return (
    <CoSCanvasGuard label="Sigil 3D avatar. Drag to rotate." background={background}>
      <ThreeCanvas
        decorative
        camera={{ position: [0, 0.1, 3.7], fov: 45 }}
        style={{ width: '100%', height: '100%', background: 'transparent' }}
        gl={{ alpha: true, antialias: true }}
        {...graphMotionSettings(reduceMotion)}
      >
        <Scene state={state} speaking={speaking} background={background} />
      </ThreeCanvas>
    </CoSCanvasGuard>
  );
}
