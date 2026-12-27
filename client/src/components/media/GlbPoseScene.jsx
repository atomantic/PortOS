// Displays selectable humanoid joints and drags wrists and ankles on a plane facing the camera.
import { useEffect, useLayoutEffect, useMemo, useRef } from 'react';
import { DataTexture, Group, Plane, Sprite, SpriteMaterial, Vector3 } from 'three';
import { SceneParent, useThree } from '../../lib/three/sceneContext.jsx';
import { useObjectEvents, useObjectProps, useSceneObject, useSceneResource } from '../../lib/three/sceneObject.js';
import { applyGlbHumanoidPose, canDragGlbJoint, findGlbHumanoidRig, solveGlbLimb } from './glbHumanoidPose.js';

export const GLB_POSE_HANDLES = 'glbPoseHandles';

function jointTexture() {
  const size = 32;
  const pixels = new Uint8Array(size * size * 4);
  for (let y = 0; y < size; y += 1) {
    for (let x = 0; x < size; x += 1) {
      const radius = Math.hypot(x + 0.5 - size / 2, y + 0.5 - size / 2);
      const offset = 4 * (size * y + x);
      const shade = radius < 12 ? 255 : 24;
      pixels.set([shade, shade, shade, Math.round(Math.max(0, Math.min(1, 15.5 - radius)) * 255)], offset);
    }
  }
  const texture = new DataTexture(pixels, size, size);
  texture.needsUpdate = true;
  return texture;
}

function PoseJoint({ joint, hasIkHandle, selected, texture, drag, onSelect, onStart, onMove, onEnd }) {
  const sprite = useSceneObject(() => {
    const marker = new Sprite(new SpriteMaterial({
      map: texture,
      depthTest: false,
      depthWrite: false,
      sizeAttenuation: false,
      toneMapped: false,
    }));
    // Three's default Sprite geometry is global, but the scene host disposes owned resources.
    marker.geometry = marker.geometry.clone();
    return marker;
  }, [texture]);
  const size = selected || hasIkHandle ? 0.043 : 0.03;
  useObjectProps(sprite, { renderOrder: 1000, scale: [size, size, size], name: joint });
  useObjectProps(sprite.material, { color: selected ? '#fbbf24' : hasIkHandle ? '#67e8f9' : '#f8fafc' });

  useObjectEvents(sprite, {
    // Selection is on press, so the same gesture can start an IK drag.
    onPointerDown(event) {
      if (event.button !== 0 || drag.current) return;
      event.stopPropagation();
      onSelect(joint);
      onStart(event, joint, sprite.position, hasIkHandle);
    },
    onPointerMove(event) { if (drag.current?.joint === joint) onMove(event); },
    onPointerUp(event) { if (drag.current?.joint === joint) onEnd(event); },
  });
  return null;
}

function PoseJointOverlay({ rig, rotations, selected, onSelect, onEdit, showHandles }) {
  const root = useSceneObject(() => {
    const group = new Group();
    group.userData[GLB_POSE_HANDLES] = true;
    return group;
  }, []);
  const texture = useSceneResource(jointTexture, []);
  const camera = useThree((state) => state.camera);
  const controls = useThree((state) => state.controls);
  const surface = useThree((state) => state.surface);
  const drag = useRef(null);
  const invalidate = useThree((state) => state.invalidate);

  useLayoutEffect(() => {
    applyGlbHumanoidPose(rig, rotations);
    for (const marker of root.children) {
      rig.joints.get(marker.name).bone.getWorldPosition(marker.position);
      marker.updateMatrixWorld();
    }
    invalidate();
  }, [invalidate, rig, root, rotations, showHandles]);

  useEffect(() => {
    const cancel = (event) => {
      if (event.pointerId === drag.current?.pointerId) finishDrag(drag);
    };
    surface?.addEventListener('pointercancel', cancel);
    surface?.addEventListener('lostpointercapture', cancel);
    return () => {
      surface?.removeEventListener('pointercancel', cancel);
      surface?.removeEventListener('lostpointercapture', cancel);
      finishDrag(drag);
    };
  }, [surface, showHandles]);

  const start = (event, joint, point, hasIkHandle) => {
    const plane = new Plane().setFromNormalAndCoplanarPoint(camera.getWorldDirection(new Vector3()), point);
    const hit = event.ray.intersectPlane(plane, new Vector3());
    if (!hit) return;
    const { pointerId, target } = event;
    target.setPointerCapture(pointerId);
    drag.current = { joint, pointerId, target, controls, wasEnabled: controls?.enabled, plane, offset: point.clone().sub(hit), rotations, hasIkHandle, recorded: false };
    if (controls) controls.enabled = false;
  };
  const move = (event) => {
    const current = drag.current;
    if (event.pointerId !== current.pointerId) return;
    event.stopPropagation();
    if (!current.hasIkHandle) return;
    const hit = event.ray.intersectPlane(current.plane, new Vector3());
    if (!hit) return;
    const updates = solveGlbLimb(rig, current.joint, hit.add(current.offset), current.rotations);
    if (updates) {
      onEdit(updates, { recordHistory: !current.recorded });
      current.recorded = true;
    }
  };
  const end = (event) => {
    if (event.pointerId !== drag.current.pointerId) return;
    event.stopPropagation();
    finishDrag(drag);
  };

  return (
    <SceneParent object={root}>
      {showHandles && [...rig.joints.keys()].map((joint) => (
        <PoseJoint
          key={joint}
          joint={joint}
          hasIkHandle={canDragGlbJoint(rig, joint)}
          selected={selected === joint}
          texture={texture}
          drag={drag}
          onSelect={onSelect}
          onStart={start}
          onMove={move}
          onEnd={end}
        />
      ))}
    </SceneParent>
  );
}

function finishDrag(drag) {
  const current = drag.current;
  if (!current) return;
  drag.current = null;
  if (current.controls) current.controls.enabled = current.wasEnabled;
  if (current.target.hasPointerCapture(current.pointerId)) current.target.releasePointerCapture(current.pointerId);
}

export default function GlbPoseScene({ model, rotations, selected, onSelect, onEdit, showHandles }) {
  const rig = useMemo(() => findGlbHumanoidRig(model), [model]);
  const scene = useThree((state) => state.scene);
  if (!rig) return null;
  return (
    <SceneParent object={scene}>
      <PoseJointOverlay rig={rig} rotations={rotations} selected={selected} onSelect={onSelect} onEdit={onEdit} showHandles={showHandles} />
    </SceneParent>
  );
}
