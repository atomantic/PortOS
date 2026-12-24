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

function NeuralCoreParts({ color, state, speaking }) {
  const speed = state === 'sleeping' ? 0.15 : state === 'coding' ? 1.5 : state === 'thinking' ? 1.2 : 0.6;
  const distort = state === 'sleeping' ? 0.1 : state === 'thinking' ? 0.5 : state === 'coding' ? 0.3 : 0.2;

  const mass = useDistortMaterial({
    color: '#0a0a15',
    emissive: color,
    emissiveIntensity: state === 'sleeping' ? 0.2 : 0.6,
    distort,
    speed: state === 'sleeping' ? 0.5 : 2,
    transparent: true,
    opacity: 0.95,
    roughness: 0.3,
    metalness: 0.7,
  });
  const core = useSceneObject(() => new THREE.Group().add(
    // Inner neural mass
    createMesh(new THREE.DodecahedronGeometry(0.45, 1), mass),
    // Outer neural shell - wireframe
    createMesh(new THREE.IcosahedronGeometry(0.6, 1), new THREE.MeshStandardMaterial({ emissiveIntensity: 0.4, wireframe: true, transparent: true, opacity: 0.5 })),
    // Pulse wave
    createMesh(new THREE.SphereGeometry(0.7, 16, 16), new THREE.MeshBasicMaterial({ transparent: true, opacity: 0.15, side: THREE.BackSide })),
  ), [mass]);
  const [, shell, pulse] = core.children;
  useObjectProps(shell.material, { color, emissive: color });
  useObjectProps(pulse.material, { color });

  useFrame(({ clock }) => {
    const t = clock.getElapsedTime();

    core.rotation.y = t * speed * 0.3;
    core.rotation.x = Math.sin(t * 0.4) * 0.1;
    const corePulse = speaking ? 1 + Math.sin(t * 15) * 0.08 : 1 + Math.sin(t * 2) * 0.03;
    core.scale.setScalar(corePulse);

    shell.rotation.y = -t * speed * 0.2;
    shell.rotation.z = t * speed * 0.15;

    const pulseScale = 1 + Math.sin(t * 3) * 0.15;
    pulse.scale.setScalar(pulseScale);
    pulse.material.opacity = 0.15 + Math.sin(t * 3) * 0.1;
  });
  return null;
}

// Central brain-like neural core
function NeuralCore({ color, state, speaking }) {
  return (
    <Float speed={1.5} rotationIntensity={0.1} floatIntensity={0.2}>
      <NeuralCoreParts color={color} state={state} speaking={speaking} />
    </Float>
  );
}

// Neural network nodes orbiting the core
function NeuralNodes({ color, state }) {
  const nodes = useMemo(() => {
    const arr = [];
    const count = 12;
    for (let i = 0; i < count; i++) {
      const phi = Math.acos(-1 + (2 * i) / count);
      const theta = Math.sqrt(count * Math.PI) * phi;
      arr.push({
        basePos: new THREE.Vector3(
          Math.cos(theta) * Math.sin(phi),
          Math.sin(theta) * Math.sin(phi),
          Math.cos(phi)
        ).multiplyScalar(1.1),
        size: 0.04 + Math.random() * 0.03,
        phase: Math.random() * Math.PI * 2,
        pulseSpeed: 2 + Math.random() * 2,
      });
    }
    return arr;
  }, []);
  const group = useSceneObject(() => new THREE.Group().add(...nodes.map((n) => createMesh(
    new THREE.SphereGeometry(n.size, 8, 8),
    new THREE.MeshStandardMaterial({ emissiveIntensity: 0.8, transparent: true, opacity: 0.9 }),
    { position: n.basePos },
  ))), [nodes]);
  useObjectProps(group.children.map((child) => child.material), { color, emissive: color });

  const speedMul = state === 'sleeping' ? 0.1 : state === 'coding' ? 1.8 : state === 'thinking' ? 1.2 : 0.7;

  useFrame(({ clock }) => {
    const t = clock.getElapsedTime();

    group.rotation.y = t * speedMul * 0.2;
    group.rotation.x = Math.sin(t * 0.3) * 0.1;

    group.children.forEach((node, i) => {
      const n = nodes[i];
      const breathe = 1 + Math.sin(t * 0.5 + n.phase) * 0.1;
      node.position.copy(n.basePos).multiplyScalar(breathe);
      const nodePulse = state === 'sleeping' ? 0.3 : 0.8 + Math.sin(t * n.pulseSpeed + n.phase) * 0.4;
      node.material.emissiveIntensity = nodePulse;
    });
  });
  return null;
}

// Synaptic connections between nodes
function SynapticLinks({ color, state }) {
  const links = useMemo(() => {
    const arr = [];
    const count = 8;
    for (let i = 0; i < count; i++) {
      const startAngle = (i / count) * Math.PI * 2;
      const endAngle = startAngle + Math.PI * (0.5 + Math.random() * 0.5);
      arr.push({
        startAngle,
        endAngle,
        radius: 0.9 + Math.random() * 0.3,
        yOffset: (Math.random() - 0.5) * 0.6,
        phase: Math.random() * Math.PI * 2,
      });
    }
    return arr;
  }, []);
  const group = useSceneObject(() => new THREE.Group().add(...links.map((l) => {
    const curve = new THREE.CatmullRomCurve3([
      new THREE.Vector3(Math.cos(l.startAngle) * l.radius, l.yOffset, Math.sin(l.startAngle) * l.radius),
      new THREE.Vector3(0, l.yOffset * 0.5, 0),
      new THREE.Vector3(Math.cos(l.endAngle) * l.radius, -l.yOffset, Math.sin(l.endAngle) * l.radius),
    ]);
    return createMesh(
      new THREE.TubeGeometry(curve, 20, 0.008, 4, false),
      new THREE.MeshStandardMaterial({ emissiveIntensity: 0.8, transparent: true, opacity: 0.4 }),
    );
  })), [links]);
  useObjectProps(group.children.map((child) => child.material), { color, emissive: color });

  const speedMul = state === 'sleeping' ? 0.1 : state === 'coding' ? 2 : 0.8;

  useFrame(({ clock }) => {
    const t = clock.getElapsedTime();
    group.children.forEach((link, i) => {
      const l = links[i];
      const progress = (Math.sin(t * speedMul + l.phase) + 1) / 2;
      link.material.opacity = state === 'sleeping' ? 0.1 : 0.3 + progress * 0.4;
      link.material.emissiveIntensity = 0.5 + progress * 1;
    });
  });
  return null;
}

// Data flow particles along synapses
function DataFlowParticles({ color, state }) {
  const particles = useMemo(() => {
    const arr = [];
    const count = 20;
    for (let i = 0; i < count; i++) {
      arr.push({
        angle: (i / count) * Math.PI * 2,
        radius: 0.8 + Math.random() * 0.5,
        speed: 1 + Math.random() * 2,
        yAmplitude: 0.3 + Math.random() * 0.4,
        phase: Math.random() * Math.PI * 2,
        size: 0.015 + Math.random() * 0.015,
      });
    }
    return arr;
  }, []);
  const group = useSceneObject(() => new THREE.Group().add(...particles.map((p) => createMesh(
    new THREE.SphereGeometry(p.size, 6, 6),
    new THREE.MeshStandardMaterial({ emissiveIntensity: 1.5, transparent: true }),
  ))), [particles]);
  useObjectProps(group.children.map((child) => child.material), { color, emissive: color, opacity: state === 'sleeping' ? 0.2 : 0.8 });

  const speedMul = state === 'sleeping' ? 0.05 : state === 'coding' ? 2.5 : state === 'thinking' ? 1.5 : 0.8;

  useFrame(({ clock }) => {
    const t = clock.getElapsedTime();
    group.children.forEach((particle, i) => {
      const p = particles[i];
      const angle = p.angle + t * p.speed * speedMul;
      particle.position.x = Math.cos(angle) * p.radius;
      particle.position.z = Math.sin(angle) * p.radius;
      particle.position.y = Math.sin(t * p.speed + p.phase) * p.yAmplitude;
      particle.material.emissiveIntensity = 1 + Math.sin(t * 5 + p.phase) * 0.5;
    });
  });
  return null;
}

// Outer hexagonal grid shell
function HexGrid({ color, state }) {
  const grid = useSceneObject(() => createMesh(
    new THREE.IcosahedronGeometry(1.6, 1),
    new THREE.MeshStandardMaterial({ wireframe: true, transparent: true }),
  ), []);
  useObjectProps(grid.material, {
    color,
    emissive: color,
    emissiveIntensity: state === 'sleeping' ? 0.1 : 0.3,
    opacity: state === 'sleeping' ? 0.1 : 0.25,
  });

  useFrame(({ clock }) => {
    const t = clock.getElapsedTime();
    const speed = state === 'sleeping' ? 0.05 : state === 'coding' ? 0.3 : 0.15;
    grid.rotation.y = t * speed;
    grid.rotation.x = Math.sin(t * 0.2) * 0.05;
  });
  return null;
}

// Status indicator ring
function StatusRing({ color, state }) {
  const ring = useSceneObject(() => createMesh(
    new THREE.TorusGeometry(0.6, 0.015, 8, 32, Math.PI * 1.5),
    new THREE.MeshStandardMaterial({ emissiveIntensity: 1, transparent: true, opacity: 0.7 }),
    { rotation: [Math.PI / 2, 0, 0], position: [0, -0.8, 0] },
  ), []);
  useObjectProps(ring.material, { color, emissive: color });

  useFrame(({ clock }) => {
    const t = clock.getElapsedTime();
    const speed = state === 'sleeping' ? 0.1 : state === 'coding' ? 1 : 0.5;
    ring.rotation.z = t * speed;
  });
  return null;
}

function SceneLights({ color }) {
  useSceneObject(() => withProps(new THREE.AmbientLight(), { intensity: 0.1 }), []);
  const key = useSceneObject(() => withProps(new THREE.PointLight(), { position: [3, 2, 3], intensity: 0.6 }), []);
  useSceneObject(() => withProps(new THREE.PointLight(), { position: [-2, -2, 2], intensity: 0.3, color: '#6366f1' }), []);
  useSceneObject(() => withProps(new THREE.PointLight(), { position: [0, 3, -2], intensity: 0.4, color: '#06b6d4' }), []);
  useObjectProps(key, { color });
  return null;
}

function Scene({ state, speaking, background }) {
  const stateConfig = AGENT_STATES[state] || AGENT_STATES.sleeping;
  const color = stateConfig.color;

  const sparkleCount = state === 'coding' ? 60 : state === 'thinking' ? 45 : state === 'sleeping' ? 10 : 30;
  const sparkleSpeed = state === 'coding' ? 2 : state === 'sleeping' ? 0.2 : 0.8;

  return (
    <>
      <CoSBackgroundCamera enabled={background} y={0.2} z={3.5} />

      <CoSInvalidateOnStateChange state={state} speaking={speaking} />

      <SceneLights color={color} />

      <NeuralCore color={color} state={state} speaking={speaking} />
      <NeuralNodes color={color} state={state} />
      <SynapticLinks color={color} state={state} />
      <DataFlowParticles color={color} state={state} />
      <HexGrid color={color} state={state} />
      <StatusRing color={color} state={state} />

      <Sparkles
        count={sparkleCount}
        scale={3}
        size={2}
        speed={sparkleSpeed}
        color={color}
      />

      <CoSAvatarOrbitControls />
    </>
  );
}

export default function NexusCoSAvatar({ state, speaking, background = false }) {
  const reduceMotion = usePrefersReducedMotion();
  return (
    <CoSCanvasGuard label="Nexus 3D avatar. Drag to rotate." background={background}>
      <ThreeCanvas
        decorative
        camera={{ position: [0, 0.2, 3.5], fov: 45 }}
        style={{ width: '100%', height: '100%', background: 'transparent' }}
        gl={{ alpha: true, antialias: true }}
        {...graphMotionSettings(reduceMotion)}
      >
        <Scene state={state} speaking={speaking} background={background} />
      </ThreeCanvas>
    </CoSCanvasGuard>
  );
}
