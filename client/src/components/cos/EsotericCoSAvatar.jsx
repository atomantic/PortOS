import { useMemo } from 'react';
import { ThreeCanvas } from '../../lib/three/canvas.jsx';
import { createMesh, withProps } from '../../lib/three/assignProps.js';
import { Float, Sparkles, Stars, useDistortMaterial } from '../../lib/three/effects.jsx';
import { SceneParent, useFrame } from '../../lib/three/sceneContext.jsx';
import { useObjectProps, useSceneObject } from '../../lib/three/sceneObject.js';
import * as THREE from 'three';
import { AGENT_STATES } from './constants';
import CoSAvatarOrbitControls from './CoSAvatarOrbitControls';
import CoSBackgroundCamera from './CoSBackgroundCamera';
import CoSCanvasGuard from './CoSCanvasGuard';
import CoSInvalidateOnStateChange from './CoSInvalidateOnStateChange';
import { graphMotionSettings } from '../graph3d/GraphScene';
import usePrefersReducedMotion from '../../hooks/usePrefersReducedMotion';

function EsotericCoreParts({ color, state, speaking }) {
  const coreMaterial = useDistortMaterial({
    color,
    emissive: color,
    emissiveIntensity: state === 'thinking' ? 2 : 0.5,
    roughness: 0.1,
    metalness: 1,
    distort: 0.4,
    speed: 2,
    wireframe: state === 'investigating',
  });
  // Inner Core
  const core = useSceneObject(() => createMesh(new THREE.OctahedronGeometry(0.8, 0), coreMaterial), [coreMaterial]);
  // Outer Glow Shell
  const glow = useSceneObject(() => createMesh(
    new THREE.IcosahedronGeometry(0.9, 2),
    new THREE.MeshBasicMaterial({ transparent: true, opacity: 0.1, wireframe: true, side: THREE.DoubleSide }),
  ), []);
  useObjectProps(glow.material, { color });

  useFrame(({ clock }) => {
    const t = clock.getElapsedTime();

    // Core rotation and pulse
    core.rotation.x = Math.sin(t * 0.2) * 0.5;
    core.rotation.y += 0.01;

    // React to speaking
    const speakPulse = speaking ? Math.sin(t * 20) * 0.2 : 0;
    core.scale.setScalar(1 + Math.sin(t * 1.5) * 0.05 + speakPulse);

    glow.scale.setScalar(1.2 + Math.sin(t * 2) * 0.1);
    glow.material.opacity = 0.2 + Math.sin(t * 3) * 0.1;
  });
  return null;
}

// Central mystical core - an artifact of unknown origin
function EsotericCore({ color, state, speaking }) {
  const group = useSceneObject(() => new THREE.Group(), []);
  return (
    <SceneParent object={group}>
      <Float speed={2} rotationIntensity={0.5} floatIntensity={0.5}>
        <EsotericCoreParts color={color} state={state} speaking={speaking} />
      </Float>
    </SceneParent>
  );
}

// Orbiting runic shards
function RunicShards({ color, state }) {
  const shards = useMemo(() => {
    return Array.from({ length: 5 }).map(() => ({
      rotationSpeed: (Math.random() - 0.5) * 2,
      orbitSpeed: 0.5 + Math.random() * 0.5,
      orbitRadius: 1.5 + Math.random() * 0.5,
      phase: Math.random() * Math.PI * 2,
      scale: 0.2 + Math.random() * 0.3
    }));
  }, []);
  const group = useSceneObject(() => new THREE.Group().add(...shards.map((shard) => createMesh(
    new THREE.ConeGeometry(shard.scale, shard.scale * 2, 4),
    new THREE.MeshStandardMaterial({ emissiveIntensity: 1, transparent: true, opacity: 0.8, roughness: 0.2, metalness: 0.8 }),
  ))), [shards]);
  useObjectProps(group.children.map((child) => child.material), { color, emissive: color });

  useFrame(({ clock }) => {
    const t = clock.getElapsedTime();
    group.children.forEach((child, i) => {
      const shard = shards[i];
      const angle = t * shard.orbitSpeed + shard.phase;

      // Orbital motion
      child.position.x = Math.cos(angle) * shard.orbitRadius;
      child.position.z = Math.sin(angle) * shard.orbitRadius;
      child.position.y = Math.sin(t * 0.5 + shard.phase) * 0.5;

      // Self rotation
      child.rotation.x += shard.rotationSpeed * 0.02;
      child.rotation.y += shard.rotationSpeed * 0.03;
    });

    // Speed up for active states
    const speedMult = state === 'coding' || state === 'thinking' ? 2 : 1;
    group.rotation.y = t * 0.1 * speedMult;
  });
  return null;
}

// Ancient halo rings
function AncientHalo({ color }) {
  const halo = useSceneObject(() => new THREE.Group().add(
    createMesh(new THREE.TorusGeometry(1.8, 0.02, 16, 100), new THREE.MeshStandardMaterial({ emissiveIntensity: 0.5, transparent: true, opacity: 0.4 })),
    createMesh(new THREE.TorusGeometry(2.2, 0.01, 16, 100), new THREE.MeshStandardMaterial({ emissiveIntensity: 0.3, transparent: true, opacity: 0.2 })),
  ), []);
  const [ring, ring2] = halo.children;
  useObjectProps([ring.material, ring2.material], { color, emissive: color });

  useFrame(({ clock }) => {
    const t = clock.getElapsedTime();
    ring.rotation.z = t * 0.2;
    ring.rotation.x = Math.PI / 2 + Math.sin(t * 0.5) * 0.2;
    ring2.rotation.z = -t * 0.15;
    ring2.rotation.y = Math.PI / 3 + Math.sin(t * 0.3) * 0.1;
  });
  return null;
}

function FloatingRunes({ color }) {
  return (
    <Sparkles
      count={30}
      scale={4}
      size={4}
      speed={0.4}
      opacity={0.5}
      color={color}
    />
  );
}

function SceneLights({ color }) {
  useSceneObject(() => withProps(new THREE.AmbientLight(), { intensity: 0.2 }), []);
  const key = useSceneObject(() => withProps(new THREE.PointLight(), { position: [10, 10, 10], intensity: 1 }), []);
  useSceneObject(() => withProps(new THREE.PointLight(), { position: [-10, -10, -10], intensity: 0.5, color: '#4c1d95' }), []);
  useObjectProps(key, { color });
  return null;
}

function Scene({ state, speaking, background }) {
  const stateConfig = AGENT_STATES[state] || AGENT_STATES.sleeping;
  const color = stateConfig.color;

  return (
    <>
      <CoSBackgroundCamera enabled={background} z={5} />

      <CoSInvalidateOnStateChange state={state} speaking={speaking} />

      <SceneLights color={color} />

      <EsotericCore color={color} state={state} speaking={speaking} />
      <RunicShards color={color} state={state} />
      <AncientHalo color={color} state={state} />
      <FloatingRunes color={color} />

      {/* Background stars for depth */}
      <Stars radius={100} depth={50} count={1000} factor={4} saturation={0} fade speed={1} />

      <CoSAvatarOrbitControls />
    </>
  );
}

export default function EsotericCoSAvatar({ state, speaking, background = false }) {
  const reduceMotion = usePrefersReducedMotion();
  return (
    <CoSCanvasGuard label="Esoteric 3D avatar. Drag to rotate." background={background}>
      <ThreeCanvas
        decorative
        camera={{ position: [0, 0, 5], fov: 45 }}
        style={{ width: '100%', height: '100%', background: 'transparent' }}
        gl={{ alpha: true, antialias: true }}
        {...graphMotionSettings(reduceMotion)}
      >
        <Scene state={state} speaking={speaking} background={background} />
      </ThreeCanvas>
    </CoSCanvasGuard>
  );
}
