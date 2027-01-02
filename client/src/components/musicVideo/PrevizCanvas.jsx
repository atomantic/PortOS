import { memo, Suspense, useEffect, useImperativeHandle, useMemo, useRef, useState } from 'react';
import PrevizActorHandle from './PrevizActorHandle.jsx';
import PrevizAvatar from './PrevizAvatar.jsx';
import * as THREE from 'three';
import { createMesh, withProps } from '../../lib/three/assignProps.js';
import { ThreeCanvas } from '../../lib/three/canvas.jsx';
import { WebGLCanvasGuard } from '../../lib/three/WebGLCanvasGuard.jsx';
import { OrbitControls } from '../../lib/three/controls.jsx';
import { Light, SceneBackground, SceneGroup } from '../../lib/three/primitives.jsx';
import { SceneParent, useThree } from '../../lib/three/sceneContext.jsx';
import { useObjectProps, useSceneObject } from '../../lib/three/sceneObject.js';
import { GreyboxModel } from '../catalog/GreyboxViewer.jsx';
import { PartMesh, SceneLabel } from '../catalog/GreyboxSceneViewer.jsx';
import { WorldScene } from '../catalog/WorldViewer.jsx';
import ErrorBoundary from '../ErrorBoundary';
import { GREYBOX_SKY_COLOR } from '../../../../server/lib/greybox/greyboxVocabulary.js';
import { worldSkyAt, worldSunDirection } from '../../../../server/lib/worldMap.js';
import { aspectRatio, fovFromFocalLength, partColor } from '../../lib/greybox';
import { previzArms, previzPoseBody } from '../../../../server/lib/musicVideo/previzFigure.js';

const rad = (deg) => (deg * Math.PI) / 180;
const noop = () => {};
const NO_CAST_MODELS = Object.freeze({});
const NO_WORLD_PLACES = Object.freeze({});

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

const HEAD_RADIUS = 0.12;
const GAZE_LENGTH = 4;

function HeadMesh({ color }) {
  useSceneObject(() => new THREE.Group().add(
    createMesh(new THREE.SphereGeometry(HEAD_RADIUS, 16, 12), paint(color)),
    createMesh(new THREE.ConeGeometry(0.05, 0.14, 12), new THREE.MeshStandardMaterial({ color: '#ffffff' }), { position: [0, 0, HEAD_RADIUS + 0.05], rotation: [Math.PI / 2, 0, 0] }),
  ), [color]);
  return null;
}

// The head on its neck pivot, turned relative to the body (yaw, then pitch, then roll; up is a positive pitch), with the nose and, when asked, the eyeline it looks along. A track saved before heads turned faces forward.
function Head({ color, height, head, gaze }) {
  return (
    <SceneGroup position={[0, height, 0]} rotation={[0, rad(head?.yaw || 0), 0]}>
      <SceneGroup rotation={[-rad(head?.pitch || 0), 0, rad(head?.roll || 0)]}>
        <HeadMesh color={color} />
        {gaze && <GazeRay />}
      </SceneGroup>
    </SceneGroup>
  );
}

// A thin beam straight out of the eyes, so a glance reads apart from where the body faces.
function GazeRay() {
  useSceneObject(() => createMesh(
    new THREE.CylinderGeometry(0.012, 0.012, GAZE_LENGTH, 6),
    new THREE.MeshBasicMaterial({ color: '#ffe066', transparent: true, opacity: 0.85 }),
    { position: [0, 0, GAZE_LENGTH / 2], rotation: [Math.PI / 2, 0, 0] },
  ), []);
  return null;
}

// The torso capsule (its shoulders hold the body facing) and the articulated head above it.
function Figure({ body, color, position, rotation, head, gaze = false }) {
  const torso = Math.max(body - 2 * HEAD_RADIUS - 0.04, 0.3);
  const figure = useSceneObject(() => new THREE.Group().add(
    createMesh(new THREE.CapsuleGeometry(0.22, Math.max(torso - 0.44, 0.01), 6, 16), paint(color), { position: [0, torso / 2, 0] }),
  ), [torso, color]);
  useObjectProps(figure, { position, rotation });
  return <SceneParent object={figure}><Head color={color} height={body - HEAD_RADIUS} head={head} gaze={gaze} /></SceneParent>;
}

const LIMB_RADIUS = 0.045;
const HAND_RADIUS = 0.07;
const LIMB_UP = new THREE.Vector3(0, 1, 0);
const LIMB_FROM = new THREE.Vector3();
const LIMB_TO = new THREE.Vector3();
const LIMB_DIR = new THREE.Vector3();

// A thin bar from one point to another (actor frame), re-aimed whenever the arm moves.
function Limb({ from, to, color }) {
  const limb = useSceneObject(() => createMesh(new THREE.CylinderGeometry(LIMB_RADIUS, LIMB_RADIUS, 1, 8), paint(color)), [color]);
  const [fx, fy, fz] = from;
  const [tx, ty, tz] = to;
  useEffect(() => {
    LIMB_FROM.set(fx, fy, fz);
    LIMB_TO.set(tx, ty, tz);
    const span = LIMB_FROM.distanceTo(LIMB_TO);
    limb.position.copy(LIMB_FROM).add(LIMB_TO).multiplyScalar(0.5);
    limb.scale.set(1, Math.max(span, 1e-3), 1);
    LIMB_DIR.subVectors(LIMB_TO, LIMB_FROM).normalize();
    limb.quaternion.setFromUnitVectors(LIMB_UP, LIMB_DIR);
  }, [limb, fx, fy, fz, tx, ty, tz]);
  return null;
}

function Hand({ at, color }) {
  const hand = useSceneObject(() => createMesh(new THREE.SphereGeometry(HAND_RADIUS, 12, 8), paint(color)), [color]);
  useObjectProps(hand, { position: at });
  return null;
}

// Upper arm, forearm and hand for each side the key raises; the solver (previzFigure.js) keeps the bones their length and the elbow on one side.
function Arms({ pose, hands, color }) {
  return previzArms(pose, hands).map(({ side, shoulder, elbow, wrist }) => (
    <SceneGroup key={side}>
      <Limb from={shoulder} to={elbow} color={color} />
      <Limb from={elbow} to={wrist} color={color} />
      <Hand at={wrist} color={color} />
    </SceneGroup>
  ));
}

// A person at their mark in their pawn color, at their figure scale; the shoulders show which way the body faces and the nose where the head turns. Riding a vehicle, a two-wheeled frame in the vehicle's pawn color sits under a seated figure; a sitter has a seat block, a runner leans forward.
// `handle`, when given, makes them pickable (PrevizActorHandle.jsx). A dragged person is drawn where the drag holds them; their mark moves once, when it ends.
function Actor({ actor: marked, labelPortal, avatarKey, timeSec, handle }) {
  const [held, setHeld] = useState(null);
  const actor = useMemo(() => (held ? { ...marked, position: held } : marked), [marked, held]);
  const riding = actor.pose === 'ride';
  const sitting = actor.pose === 'sit';
  const { body, lift, lean = 0, tilt = 0 } = previzPoseBody(actor.pose);
  const scale = actor.scale || 1;
  const proxy = (
    <>
      <Figure body={body} color={actor.color} position={[0, lift, riding ? -0.1 : 0]} rotation={[lean, 0, tilt]} head={actor.head} gaze={!!actor.gaze} />
      {actor.hands && <Arms pose={actor.pose} hands={actor.hands} color={actor.color} />}
    </>
  );
  return (
    <SceneGroup position={actor.position} rotation={[0, rad(actor.facingDegrees), 0]}>
      <SceneGroup scale={scale}>
        {riding && <Vehicle color={actor.vehicleColor || actor.color} />}
        {sitting && <Seat height={lift} />}
        {avatarKey ? (
          <ErrorBoundary key={avatarKey} fallback={proxy}>
            <PrevizAvatar mediaKey={avatarKey} actor={actor} timeSec={timeSec} fallback={proxy} gaze={actor.gaze && <GazeRay />} />
          </ErrorBoundary>
        ) : proxy}
        {handle && <PrevizActorHandle {...handle} actor={marked} timeSec={timeSec} selected={handle.selectedId === marked.subjectId} onHold={setHeld} />}
      </SceneGroup>
      <SceneLabel portal={labelPortal} position={[0, (tilt ? lift + 0.5 : lift + body) * scale + 0.25, 0]} text={actor.name} />
    </SceneGroup>
  );
}

// The taking camera as seen from the orbit view: a small body and a line to what it aims at.
// `aspect`, when given, draws the camera's cone in that picture shape; without it the cone is square.
function TakingCamera({ camera, aspect }) {
  const marker = useSceneObject(() => {
    // Turned in the geometry, not on the mesh, so that the mesh's x and y are the picture's width and height.
    const cone = new THREE.ConeGeometry(0.16, 0.3, 4);
    cone.rotateY(Math.PI / 4);
    cone.rotateX(-Math.PI / 2);
    return new THREE.Group().add(
      createMesh(new THREE.BoxGeometry(0.3, 0.22, 0.4), new THREE.MeshBasicMaterial({ color: '#ff5577' })),
      createMesh(cone, new THREE.MeshBasicMaterial({ color: '#ff5577', wireframe: true }), { position: [0, 0, 0.32] }),
    );
  }, []);
  const line = useSceneObject(() => new THREE.Line(new THREE.BufferGeometry(), new THREE.LineBasicMaterial({ color: '#ff5577' })), []);
  const invalidate = useThree((state) => state.invalidate);
  const [px, py, pz] = camera.position;
  const [tx, ty, tz] = camera.target;
  const wide = aspect ? Math.sqrt(aspectRatio(aspect)) : 1;
  useEffect(() => {
    marker.position.set(px, py, pz);
    marker.lookAt(tx, ty, tz);
    marker.children[1].scale.set(wide, 1 / wide, 1);
    line.geometry.setFromPoints([new THREE.Vector3(px, py, pz), new THREE.Vector3(tx, ty, tz)]);
    invalidate();
  }, [marker, line, invalidate, px, py, pz, tx, ty, tz, wide]);
  return null;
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

// Where the orbit view opens: centered on the people in the shot (the holder too) at chest height, from
// behind and above the taking camera and far enough back to see them all. Afterwards the orbit is the viewer's.
function orbitStart(frame) {
  const people = frame.actors.filter((actor) => actor.visible || actor.holder);
  const pivot = people.length
    ? new THREE.Vector3(...[0, 1, 2].map((i) => people.reduce((sum, actor) => sum + actor.position[i], 0) / people.length)).add(new THREE.Vector3(0, 1.1, 0))
    : new THREE.Vector3(...frame.camera.target);
  const spread = people.reduce((most, actor) => Math.max(most, Math.hypot(actor.position[0] - pivot.x, actor.position[2] - pivot.z)), 0);
  const back = new THREE.Vector3(...frame.camera.position).sub(pivot);
  back.y = 0;
  if (back.lengthSq() < 1e-6) back.set(0, 0, 1);
  const reach = Math.max(back.length(), spread * 2.5, 4) * 1.4;
  back.normalize().multiplyScalar(reach);
  return { pivot: pivot.toArray(), position: pivot.clone().add(back).add(new THREE.Vector3(0, reach * 0.35, 0)).toArray() };
}

// A view from straight above or below has no up direction, so a camera saved from it could come out turned.
const LEAST_TILT = 0.03;

function OrbitView({ frame, drawnAspect, orbitRef, lensMm }) {
  const camera = useThree((state) => state.camera);
  const invalidate = useThree((state) => state.invalidate);
  const controls = useRef(null);
  const start = useRef(null);
  start.current ??= orbitStart(frame);
  useEffect(() => {
    camera.position.set(...start.current.position);
    camera.lookAt(...start.current.pivot);
    invalidate();
  }, [camera, invalidate]);
  useEffect(() => {
    if (!lensMm) return;
    camera.fov = fovFromFocalLength(lensMm);
    camera.updateProjectionMatrix();
    invalidate();
  }, [camera, invalidate, lensMm]);
  useImperativeHandle(orbitRef, () => ({ getView: () => ({ position: camera.position.toArray(), target: controls.current.target.toArray() }) }), [camera]);
  return (
    <>
      <OrbitControls ref={controls} makeDefault target={start.current.pivot} minDistance={0.1} minPolarAngle={LEAST_TILT} maxPolarAngle={Math.PI - LEAST_TILT} />
      <TakingCamera camera={frame.camera} aspect={drawnAspect} />
    </>
  );
}

const StaticSetGeometry = memo(function StaticSetGeometry({ greybox, dark }) {
  const { parts, practicals } = useMemo(() => {
    if (!greybox || greybox.source === 'glb') return { parts: [], practicals: [] };
    const layout = { zones: greybox.zones || [] };
    const rawParts = greybox.parts || [];
    return {
      parts: rawParts.map((part) => ({
        part,
        color: partColor(layout, part),
        glow: dark && part.light ? (part.light === 'headlight' ? HEADLIGHT_COLOR : LAMP_COLOR) : null,
      })),
      practicals: dark ? rawParts.filter((part) => part.light) : [],
    };
  }, [greybox, dark]);
  return (
    <>
      {parts.map(({ part, color, glow }) => <PartMesh key={part.id} part={part} color={color} glow={glow} />)}
      {practicals.map((part) => <PracticalLight key={part.id} part={part} />)}
    </>
  );
});

/**
 * One previz frame (lib/musicVideo/musicVideoPreviz.js `previzFrameAt`) drawn over its
 * set's greybox, or over the whole world when the cut plays on the timeline: the layout lit by the frame's
 * clock (its marked practicals on after dark), each visible person as an avatar or proxy and each named prop as a proxy, seen through the
 * cut's camera at its lens and aspect. `labelPortal` is the DOM overlay for names. With `orbit`, a free
 * camera looks around the set instead and the taking camera is drawn where it stands; the cut's own
 * camera is never changed. The orbit view looks through the lens `orbitLensMm` when it is given, and `orbitRef` gets
 * `{ getView() }`, which returns its `{ position, target }`. `actorHandle` (`{ selectedId, onSelect, onGrab, onMove }`,
 * PrevizActorHandle.jsx) lets people be selected and dragged there. `children` mount last in a set's scene, after everything
 * that the frame moves, and `onError` gets an error that stops that scene.
 */
export default function PrevizCanvas({ frame, modelSrc = null, castModels = NO_CAST_MODELS, labelPortal, orbit = false, drawnAspect, orbitLensMm, orbitRef, actorHandle, children = null, onError }) {
  const { greybox, camera } = frame;
  // With `drawnAspect`, the shape belongs to the drawn camera alone: the orbit view itself is wide.
  const viewAspect = orbit && drawnAspect ? '16:9' : camera.aspect;
  if (frame.world) {
    // A shot on the timeline: the whole world, lit by the story clock, from the cut's camera.
    return (
      <WebGLCanvasGuard errorFallback={<p role="alert" className="p-4 text-sm text-port-text">The world could not be drawn.</p>}>
        <ThreeCanvas camera={{ position: camera.position, fov: fovFromFocalLength(camera.focalLengthMm), near: 0.1, far: 20000 }}
          gl={{ antialias: true, preserveDrawingBuffer: true }} dpr={[1, 2]} frameloop="demand" style={{ aspectRatio: aspectRatio(camera.aspect) }}
          ariaLabel="3D world previsualization">
          <WorldScene world={frame.world} places={frame.worldPlaces || NO_WORLD_PLACES} clockMinutes={frame.clockMinutes} labelPortal={labelPortal} />
          {frame.actors.filter((actor) => actor.visible).map((actor) => <Actor key={actor.subjectId} actor={actor} avatarKey={Object.hasOwn(castModels, actor.subjectId) ? castModels[actor.subjectId] : null} timeSec={frame.timeSec ?? 0} labelPortal={labelPortal} />)}
          <CameraRig camera={camera} />
        </ThreeCanvas>
      </WebGLCanvasGuard>
    );
  }
  // Practicals switch on with the streetlamps (worldSkyAt `lampsOn`); with no clock it is day.
  const dark = frame.clockMinutes != null && worldSkyAt(frame.clockMinutes, 'outdoor').lampsOn;
  return (
    <WebGLCanvasGuard key={modelSrc || 'spec'} onError={onError} errorFallback={<p role="alert" className="p-4 text-sm text-port-text">The set's 3D model could not be drawn.</p>}>
      <ThreeCanvas
        camera={{ position: camera.position, fov: fovFromFocalLength(camera.focalLengthMm), near: 0.1, far: 2000 }}
        gl={{ antialias: true, preserveDrawingBuffer: true }}
        dpr={[1, 2]}
        frameloop="demand"
        style={{ aspectRatio: aspectRatio(viewAspect) }}
        ariaLabel={orbit ? 'Interactive 3D set previsualization orbit view' : '3D set previsualization'}
      >
        <SetLights clockMinutes={frame.clockMinutes} />
        {greybox.source === 'glb' && modelSrc && <Suspense fallback={null}><GreyboxModel src={modelSrc} onReady={noop} /></Suspense>}
        {greybox.source !== 'glb' && <StaticSetGeometry greybox={greybox} dark={dark} />}
        {(frame.props || []).map((prop) => <PropProxy key={prop.subjectId} prop={prop} dark={dark} labelPortal={labelPortal} />)}
        {frame.actors.filter((actor) => actor.visible || (orbit && actor.holder)).map((actor) => <Actor key={actor.subjectId} actor={actor} avatarKey={Object.hasOwn(castModels, actor.subjectId) ? castModels[actor.subjectId] : null} timeSec={frame.timeSec ?? 0} labelPortal={labelPortal} handle={orbit ? actorHandle : undefined} />)}
        {orbit ? <OrbitView frame={frame} drawnAspect={drawnAspect} orbitRef={orbitRef} lensMm={orbitLensMm} /> : <CameraRig camera={camera} />}
        {children}
      </ThreeCanvas>
    </WebGLCanvasGuard>
  );
}
