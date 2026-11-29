import { Suspense, useEffect } from 'react';
import * as THREE from 'three';
import { createMesh, withProps } from '../../lib/three/assignProps.js';
import { ThreeCanvas } from '../../lib/three/canvas.jsx';
import { Light, SceneBackground, SceneGroup } from '../../lib/three/primitives.jsx';
import { SceneParent, useThree } from '../../lib/three/sceneContext.jsx';
import { useObjectProps, useSceneObject } from '../../lib/three/sceneObject.js';
import { GreyboxModel } from '../catalog/GreyboxViewer.jsx';
import { PartMesh, SceneLabel } from '../catalog/GreyboxSceneViewer.jsx';
import { WorldScene } from '../catalog/WorldViewer.jsx';
import ErrorBoundary from '../ErrorBoundary';
import { GREYBOX_SKY_COLOR } from '../../../../server/lib/greyboxVocabulary.js';
import { worldSkyAt, worldSunDirection } from '../../../../server/lib/worldMap.js';
import { aspectRatio, fovFromFocalLength, partColor } from '../../lib/greybox';

const FIGURE_HEIGHT = 1.7;
const rad = (deg) => (deg * Math.PI) / 180;
const noop = () => {};

// Body height and ground lift of each pose; a rider sits on the vehicle frame, a sitter on a seat block, a crouch is a short capsule.
const POSE_BODY = {
  stand: { body: FIGURE_HEIGHT, lift: 0 },
  walk: { body: FIGURE_HEIGHT, lift: 0 },
  run: { body: FIGURE_HEIGHT, lift: 0, lean: 0.35 },
  crouch: { body: 1.0, lift: 0 },
  sit: { body: 1.1, lift: 0.45 },
  ride: { body: 1.1, lift: 0.55 },
};

const paint = (color) => new THREE.MeshStandardMaterial({ color, roughness: 0.9 });

// Two wheels and a thin frame: reads as a vehicle from ahead or behind, not as a plinth.
function Vehicle({ color }) {
  useSceneObject(() => new THREE.Group().add(
    ...[-0.65, 0.65].map((z) => createMesh(new THREE.CylinderGeometry(0.3, 0.3, 0.08, 20), paint(color), { position: [0, 0.3, z], rotation: [0, 0, Math.PI / 2] })),
    createMesh(new THREE.BoxGeometry(0.06, 0.06, 1.3), paint(color), { position: [0, 0.5, 0] }),
  ), [color]);
  return null;
}

function Seat({ height }) {
  useSceneObject(() => createMesh(new THREE.BoxGeometry(0.5, height, 0.5), paint('#8a8f99'), { position: [0, height / 2, 0] }), [height]);
  return null;
}

// The body capsule and the nose that shows which way the figure faces.
function Figure({ body, color, position, rotation }) {
  const figure = useSceneObject(() => new THREE.Group().add(
    createMesh(new THREE.CapsuleGeometry(0.22, Math.max(body - 0.44, 0.01), 6, 16), paint(color), { position: [0, body / 2, 0] }),
    createMesh(new THREE.ConeGeometry(0.07, 0.2, 12), new THREE.MeshStandardMaterial({ color: '#ffffff' }), { position: [0, body * 0.85, 0.28], rotation: [Math.PI / 2, 0, 0] }),
  ), [body, color]);
  useObjectProps(figure, { position, rotation });
  return null;
}

// A person at their mark in their pawn color; the nose shows which way they face. Riding a vehicle, a two-wheeled frame in the vehicle's pawn color sits under a seated figure; a sitter has a seat block, a runner leans forward.
function ActorProxy({ actor, labelPortal }) {
  const riding = actor.pose === 'ride';
  const sitting = actor.pose === 'sit';
  const { body, lift, lean = 0 } = POSE_BODY[actor.pose] || POSE_BODY.stand;
  return (
    <SceneGroup position={actor.position} rotation={[0, rad(actor.facingDegrees), 0]}>
      {riding && <Vehicle color={actor.vehicleColor || actor.color} />}
      {sitting && <Seat height={lift} />}
      <Figure body={body} color={actor.color} position={[0, lift, riding ? -0.1 : 0]} rotation={[lean, 0, 0]} />
      <SceneLabel portal={labelPortal} position={[0, lift + body + 0.25, 0]} text={actor.name} />
    </SceneGroup>
  );
}

const LAMP_COLOR = '#ffd58a';
const HEADLIGHT_COLOR = '#fff4dc';

// A beam from where it sits along its local +Z, aimed at a target it carries with it.
function Beam({ position = [0, 0, 0], intensity = 60, distance = 40 }) {
  const beam = useSceneObject(() => {
    const target = withProps(new THREE.Object3D(), { position: [0, -0.6, 10] });
    return new THREE.Group().add(target, withProps(new THREE.SpotLight(), { target, color: HEADLIGHT_COLOR, angle: 0.45, penumbra: 0.5, decay: 1.5 }));
  }, []);
  useObjectProps(beam, { position });
  useObjectProps(beam.children[1], { intensity, distance });
  return null;
}

// The light a greybox part marked as a practical gives off once it is dark (`part.light`, greyboxVocabulary.js).
function PracticalLight({ part }) {
  const [rx, ry, rz] = part.rotationDegrees || [0, 0, 0];
  if (part.light === 'headlight') {
    return <SceneGroup position={part.position} rotation={[rad(rx), rad(ry), rad(rz)]}><Beam /></SceneGroup>;
  }
  const pool = part.light === 'lamp';
  return <Light type={THREE.PointLight} position={part.position} color={LAMP_COLOR} intensity={pool ? 40 : 8} distance={pool ? 14 : 6} decay={1.5} />;
}

// A car: body and cabin, with headlights that glow and throw beams after dark.
function Car({ color, dark }) {
  const car = useSceneObject(() => new THREE.Group().add(
    createMesh(new THREE.BoxGeometry(1.8, 0.7, 4.4), paint(color), { position: [0, 0.55, 0] }),
    createMesh(new THREE.BoxGeometry(1.6, 0.55, 2.2), paint(color), { position: [0, 1.15, -0.3] }),
    ...[-0.65, 0.65].map((x) => createMesh(
      new THREE.BoxGeometry(0.3, 0.15, 0.02),
      new THREE.MeshStandardMaterial({ color: HEADLIGHT_COLOR, emissive: dark ? HEADLIGHT_COLOR : '#000000', emissiveIntensity: dark ? 2 : 0 }),
      { position: [x, 0.6, 2.21] },
    )),
  ), [color, dark]);
  return <SceneParent object={car}>{dark && <Beam position={[0, 0.6, 2.3]} intensity={120} distance={60} />}</SceneParent>;
}

// On its side: both wheels flat on the ground, the frame between them.
function Bike({ color }) {
  useSceneObject(() => new THREE.Group().add(
    ...[-0.55, 0.55].map((z) => createMesh(new THREE.CylinderGeometry(0.33, 0.33, 0.06, 20), paint(color), { position: [0, 0.06, z] })),
    createMesh(new THREE.BoxGeometry(0.06, 0.06, 1.1), paint(color), { position: [0, 0.1, 0] }),
  ), [color]);
  return null;
}

function Parcel({ color }) {
  useSceneObject(() => createMesh(new THREE.BoxGeometry(0.35, 0.3, 0.25), paint(color), { position: [0, 0.15, 0] }), [color]);
  return null;
}

// A cast object at its mark (lib/musicVideo/musicVideoPreviz.js `cutProps`): a car (headlights on after dark), a bike lying on its side, or a small box.
function PropProxy({ prop, dark, labelPortal }) {
  const top = prop.shape === 'car' ? 1.5 : 0.4;
  return (
    <SceneGroup position={prop.position} rotation={[0, rad(prop.facingDegrees), 0]}>
      {prop.shape === 'car' ? <Car color={prop.color} dark={dark} /> : prop.shape === 'bike' ? <Bike color={prop.color} /> : <Parcel color={prop.color} />}
      <SceneLabel portal={labelPortal} position={[0, top + 0.25, 0]} text={prop.name} />
    </SceneGroup>
  );
}

// A set's light: plain daylight with no clock, else the sky at the cut's story clock, with a faint moon fill so figures still read at night.
function SetLights({ clockMinutes }) {
  if (clockMinutes == null) {
    return (
      <>
        <SceneBackground color={GREYBOX_SKY_COLOR} />
        <Light type={THREE.AmbientLight} intensity={0.9} />
        <Light type={THREE.HemisphereLight} color="#ffffff" groundColor="#555a66" intensity={0.6} />
        <Light type={THREE.DirectionalLight} position={[10, 18, 8]} color="#ffffff" intensity={1.4} />
      </>
    );
  }
  const sky = worldSkyAt(clockMinutes, 'outdoor');
  return (
    <>
      <SceneBackground color={sky.sky} />
      <Light type={THREE.AmbientLight} intensity={sky.ambient} />
      <Light type={THREE.HemisphereLight} color={sky.sky} groundColor="#222018" intensity={sky.ambient * 0.6} />
      {sky.sunIntensity > 0 && <Light type={THREE.DirectionalLight} position={worldSunDirection(sky).map((v) => v * 50)} color="#ffffff" intensity={sky.sunIntensity} />}
      {sky.lampsOn && <Light type={THREE.DirectionalLight} position={[-20, 30, -10]} color="#8fa3d9" intensity={0.25} />}
    </>
  );
}

// Puts the render camera on the cut's camera each time the frame moves; the canvas renders on demand.
function CameraRig({ camera: shot }) {
  const camera = useThree((state) => state.camera);
  const invalidate = useThree((state) => state.invalidate);
  const [px, py, pz] = shot.position;
  const [tx, ty, tz] = shot.target;
  useEffect(() => {
    camera.position.set(px, py, pz);
    camera.lookAt(tx, ty, tz);
    camera.fov = fovFromFocalLength(shot.focalLengthMm);
    camera.updateProjectionMatrix();
    invalidate();
  }, [camera, invalidate, px, py, pz, tx, ty, tz, shot.focalLengthMm]);
  return null;
}

/**
 * One previz frame (lib/musicVideo/musicVideoPreviz.js `previzFrameAt`) drawn over its
 * set's greybox, or over the whole world when the cut plays on the timeline: the layout lit by the frame's
 * clock (its marked practicals on after dark), every visible person and named prop as a proxy, seen through the
 * cut's camera at its lens and aspect. `labelPortal` is the DOM overlay for names.
 */
export default function PrevizCanvas({ frame, modelSrc = null, labelPortal }) {
  const { greybox, camera } = frame;
  if (frame.world) {
    // A shot on the timeline: the whole world, lit by the story clock, from the cut's camera.
    return (
      <ErrorBoundary fallback={<p role="alert" className="p-4 text-sm text-port-text">The world could not be drawn.</p>}>
        <ThreeCanvas camera={{ position: camera.position, fov: fovFromFocalLength(camera.focalLengthMm), near: 0.1, far: 20000 }}
          gl={{ antialias: true, preserveDrawingBuffer: true }} dpr={[1, 2]} frameloop="demand" style={{ aspectRatio: aspectRatio(camera.aspect) }}>
          <WorldScene world={frame.world} places={frame.worldPlaces || {}} clockMinutes={frame.clockMinutes} labelPortal={labelPortal} />
          {frame.actors.filter((actor) => actor.visible).map((actor) => <ActorProxy key={actor.subjectId} actor={actor} labelPortal={labelPortal} />)}
          <CameraRig camera={camera} />
        </ThreeCanvas>
      </ErrorBoundary>
    );
  }
  const layout = { zones: greybox.zones || [] };
  // Practicals switch on with the streetlamps (worldSkyAt `lampsOn`); with no clock it is day.
  const dark = frame.clockMinutes != null && worldSkyAt(frame.clockMinutes, 'outdoor').lampsOn;
  const practicals = dark && greybox.source !== 'glb' ? (greybox.parts || []).filter((part) => part.light) : [];
  return (
    <ErrorBoundary key={modelSrc || 'spec'} fallback={<p role="alert" className="p-4 text-sm text-port-text">The set's 3D model could not be drawn.</p>}>
      <ThreeCanvas
        camera={{ position: camera.position, fov: fovFromFocalLength(camera.focalLengthMm), near: 0.1, far: 2000 }}
        gl={{ antialias: true, preserveDrawingBuffer: true }}
        dpr={[1, 2]}
        frameloop="demand"
        style={{ aspectRatio: aspectRatio(camera.aspect) }}
      >
        <SetLights clockMinutes={frame.clockMinutes} />
        {greybox.source === 'glb' && modelSrc && <Suspense fallback={null}><GreyboxModel src={modelSrc} onReady={noop} /></Suspense>}
        {greybox.source !== 'glb' && (greybox.parts || []).map((part) => (
          <PartMesh key={part.id} part={part} color={partColor(layout, part)} glow={dark && part.light ? (part.light === 'headlight' ? HEADLIGHT_COLOR : LAMP_COLOR) : null} />
        ))}
        {practicals.map((part) => <PracticalLight key={part.id} part={part} />)}
        {(frame.props || []).map((prop) => <PropProxy key={prop.subjectId} prop={prop} dark={dark} labelPortal={labelPortal} />)}
        {frame.actors.filter((actor) => actor.visible).map((actor) => <ActorProxy key={actor.subjectId} actor={actor} labelPortal={labelPortal} />)}
        <CameraRig camera={camera} />
      </ThreeCanvas>
    </ErrorBoundary>
  );
}
