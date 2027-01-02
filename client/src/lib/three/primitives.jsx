// Scene helpers from plain Three.js objects: groups, lights and a background color as components, mesh edge outlines, a fading floor grid, and a group that faces the camera.
//
// Edges and the grid shader are adapted from Drei; Drei's MIT notice ships
// beside this module as LICENSE.drei.
import { useImperativeHandle, useLayoutEffect, useMemo, useState } from 'react';
import {
  Color, DoubleSide, EdgesGeometry, Group, LineBasicMaterial, LineSegments, Mesh, PlaneGeometry, Quaternion, ShaderMaterial,
} from 'three';
import { withProps } from './assignProps.js';
import { POINTER_HANDLERS } from './pointerEvents.js';
import { SceneParent, useFrame, useSceneParent, useThree } from './sceneContext.jsx';
import { useObjectEvents, useObjectProps, useSceneObject, useSceneProperty, useSceneResource } from './sceneObject.js';

/**
 * A group holding `props` (position, rotation, scale, name, visible, ...) with
 * `children` attached beneath it. Pointer handlers among the props (`onClick`,
 * `onPointerDown`, ...) receive events on its subtree. `ref` receives the group.
 */
export function SceneGroup({ ref, children, ...props }) {
  const group = useSceneObject(() => new Group(), []);
  const handlers = {};
  const values = {};
  for (const [key, value] of Object.entries(props)) (POINTER_HANDLERS.includes(key) ? handlers : values)[key] = value;
  useObjectProps(group, values);
  useObjectEvents(group, handlers);
  useImperativeHandle(ref, () => group, [group]);
  return <SceneParent object={group}>{children}</SceneParent>;
}

/** Paints the scene background `color` (any CSS color three parses) while mounted. */
export function SceneBackground({ color }) {
  const background = useMemo(() => new Color(color), [color]);
  useSceneProperty('background', background);
  return null;
}

/**
 * A light of class `type` (built with no arguments) holding `props` — color,
 * intensity, position, castShadow, a spot light's target — while mounted.
 */
export function Light({ type: Type, ...props }) {
  const light = useSceneObject(() => new Type(), [Type]);
  useObjectProps(light, props);
  return null;
}

/**
 * Outlines the edges of `geometry` (by default the enclosing mesh's) sharper
 * than `threshold` degrees in `color`. Pass the geometry when the mesh can be
 * handed a new one: the outline then follows it in the same commit. Pointer events
 * pass through: three counts a line as hit up to a meter away, so it would take
 * the press meant for something behind it or beside it.
 */
export function Edges({ geometry, threshold, color, userData }) {
  const mesh = useSceneParent();
  const source = geometry ?? mesh.geometry;
  const edges = useSceneResource(() => new EdgesGeometry(source, threshold), [source, threshold]);
  const line = useSceneObject(() => Object.assign(new LineSegments(edges, new LineBasicMaterial()), { raycast: () => {} }), []);
  useObjectProps(line, { geometry: edges, userData });
  useObjectProps(line.material, { color });
  return null;
}

const gridVertex = `
  varying vec3 world;
  uniform float fadeDistance;
  uniform bool infiniteGrid;
  void main() {
    world = (modelMatrix * vec4(position.x, 0., position.y, 1.)).xyz;
    if (infiniteGrid) world.xz = cameraPosition.xz + position.xy * (fadeDistance + 1.);
    gl_Position = projectionMatrix * viewMatrix * vec4(world, 1.);
  }`;
const gridFragment = `
  varying vec3 world;
  uniform float cellSize, sectionSize, fadeDistance;
  uniform vec3 cellColor, sectionColor;
  float lineAt(float stepSize) {
    vec2 coord = world.xz / stepSize;
    vec2 line = abs(fract(coord - .5) - .5) / fwidth(coord);
    return 1. - min(min(line.x, line.y), 1.);
  }
  void main() {
    float cell = lineAt(cellSize);
    float section = lineAt(sectionSize);
    float fade = max(0., 1. - distance(cameraPosition.xz, world.xz) / fadeDistance);
    gl_FragColor = vec4(mix(cellColor, sectionColor, section), max(cell, section) * fade);
    #include <tonemapping_fragment>
    #include <colorspace_fragment>
  }`;

/** A floor grid of `cellSize` cells and `sectionSize` sections fading out by `fadeDistance`; an infinite grid follows the camera. */
export function Grid({ args, cellSize, sectionSize, cellColor, sectionColor, fadeDistance, infiniteGrid }) {
  const [width, height] = infiniteGrid ? [2, 2] : args;
  const mesh = useSceneObject(() => withProps(new Mesh(new PlaneGeometry(width, height), new ShaderMaterial({
    uniforms: {
      cellSize: { value: 0 }, sectionSize: { value: 0 }, cellColor: { value: new Color() }, sectionColor: { value: new Color() },
      fadeDistance: { value: 0 }, infiniteGrid: { value: false },
    },
    vertexShader: gridVertex,
    fragmentShader: gridFragment,
    side: DoubleSide,
    transparent: true,
    depthWrite: false,
  })), { frustumCulled: false }), [width, height]);
  const invalidate = useThree((state) => state.invalidate);
  useLayoutEffect(() => {
    const { uniforms } = mesh.material;
    uniforms.cellSize.value = cellSize;
    uniforms.sectionSize.value = sectionSize;
    uniforms.cellColor.value.set(cellColor);
    uniforms.sectionColor.value.set(sectionColor);
    uniforms.fadeDistance.value = fadeDistance;
    uniforms.infiniteGrid.value = infiniteGrid;
    invalidate();
  }, [mesh, invalidate, cellColor, cellSize, fadeDistance, infiniteGrid, sectionColor, sectionSize]);
  return null;
}

/** Keeps `children` facing the camera from `position`; `ref` receives the positioned outer group. */
export function Billboard({ ref, position, children }) {
  const outer = useSceneObject(() => new Group().add(new Group()), []);
  const face = outer.children[0];
  const [worldRotation] = useState(() => new Quaternion());
  useImperativeHandle(ref, () => outer, [outer]);
  useObjectProps(outer, { position });
  useFrame(({ camera }) => {
    // Undo the parent's world rotation before applying the camera's.
    outer.getWorldQuaternion(face.quaternion).invert();
    face.quaternion.multiply(camera.getWorldQuaternion(worldRotation));
  });
  return <SceneParent object={face}>{children}</SceneParent>;
}
