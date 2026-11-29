import { useEffect, memo } from 'react';
import * as THREE from 'three';
import { OrbitControls } from '../../lib/three/controls.jsx';
import { withProps } from '../../lib/three/assignProps.js';
import { useThree } from '../../lib/three/sceneContext.jsx';
import { useObjectEvents, useObjectProps, useSceneObject, useSceneResource } from '../../lib/three/sceneObject.js';
import GraphEdges from './GraphEdges';
import { pickNearestNodeByScreenDistance } from '../../lib/graphPicking';

// The force layout is settled before the scene renders, so reduced-motion
// users can see it immediately at rest: keep the canvas on demand instead of
// running its render loop every frame. Canonical home for both graph pages —
// call from the page that owns the <ThreeCanvas> to size its `frameloop` prop.
// GraphScene reads `reducedMotion` directly for its own OrbitControls
// damping below, rather than through this helper.
export const graphMotionSettings = (reducedMotion) => ({
  frameloop: reducedMotion ? 'demand' : 'always'
});

// Sphere radius for a node's importance — also used, +0.2, for the
// wireframe halo around the selected node below.
const nodeRadius = (node) => 0.4 + (node.importance ?? 0.5) * 0.8;

function GraphLights() {
  useSceneObject(() => new THREE.AmbientLight(0xffffff, 0.4), []);
  useSceneObject(() => withProps(new THREE.PointLight(), { position: [50, 50, 50], intensity: 0.8 }), []);
  useSceneObject(() => withProps(new THREE.PointLight(), { position: [-30, -30, -30], intensity: 0.3 }), []);
  return null;
}

function GraphNode({ node, geometry, color, isSelected, dimmed, onSelect, onFocus, onHover, touchGestureRef }) {
  const mesh = useSceneObject(() => new THREE.Mesh(geometry, new THREE.MeshStandardMaterial()), [geometry]);
  useObjectProps(mesh, { scale: nodeRadius(node), position: [node.x, node.y, node.z] });
  useObjectProps(mesh.material, {
    color: dimmed ? '#1a1a1a' : color,
    emissive: color,
    emissiveIntensity: isSelected ? 0.6 : (dimmed ? 0.03 : 0.2),
  });
  useObjectEvents(mesh, {
    // Touch selection is owned by the wrapper's threshold pick, which fires on
    // `pointerup` — ahead of the compatibility `click` the scene raycasts here —
    // so a tap that lands on a mesh must not toggle the same node a second
    // time. `click` is a MouseEvent with no `pointerType` after a touch, hence
    // the recorded gesture ref.
    onClick: (e) => {
      e.stopPropagation();
      if (touchGestureRef?.current) return;
      onSelect(node);
    },
    // `onFocus` is optional — MemoryGraph has no focus stack to drill into, so
    // it passes none and a double-click here is a no-op, matching its
    // pre-extraction behavior of never binding the prop.
    onDoubleClick: onFocus ? (e) => { e.stopPropagation(); onFocus(node); } : undefined,
    // Pass the enter event's coordinates up: the wrapper's onPointerMove only
    // tracks the cursor WHILE a node is hovered, so the tooltip's first frame
    // has to be placed from this event.
    onPointerOver: (e) => { e.stopPropagation(); onHover(node, { x: e.clientX, y: e.clientY }); },
    onPointerOut: () => onHover(null),
  });
  return null;
}

function SelectionHalo({ node, geometry }) {
  const mesh = useSceneObject(() => new THREE.Mesh(
    geometry,
    new THREE.MeshBasicMaterial({ color: '#ffffff', transparent: true, opacity: 0.15, wireframe: true }),
  ), [geometry]);
  useObjectProps(mesh, { position: [node.x, node.y, node.z], scale: nodeRadius(node) + 0.2 });
  return null;
}

// Memoized: the container's onPointerMove re-renders the owning page on every
// mouse move over the canvas WHILE A NODE IS HOVERED (it tracks the tooltip
// position), and every prop here is already identity-stable across that
// render — so without memo each move re-renders a node component per node for
// nothing (#4116).
const GraphScene = memo(function GraphScene({
  graph,
  selectedId,
  adjacentIds,
  nodeColor,
  edgeColor,
  edgeIntensity,
  onSelect,
  onFocus,
  onHover,
  pickRef,
  touchGestureRef,
  reducedMotion = false
}) {
  const sphereGeo = useSceneResource(() => new THREE.SphereGeometry(1, 16, 12), []);
  const camera = useThree((state) => state.camera);
  const size = useThree((state) => state.size);

  const selNode = selectedId ? graph.idMap.get(selectedId) : null;

  // Publish a live screen-space pick to the DOM wrapper, which owns the touch
  // gesture (see useGraphCanvasInteraction). The camera object is stable
  // across orbiting, so the matrices are read at tap time, not captured here.
  useEffect(() => {
    if (!pickRef) return;
    pickRef.current = (point) => {
      camera.updateMatrixWorld();
      const viewProjection = new THREE.Matrix4()
        .multiplyMatrices(camera.projectionMatrix, camera.matrixWorldInverse)
        .elements;
      return pickNearestNodeByScreenDistance({
        nodes: graph.simNodes,
        viewProjection,
        width: size.width,
        height: size.height,
        point
      });
    };
    return () => { pickRef.current = null; };
  }, [camera, graph, size.width, size.height, pickRef]);

  return (
    <>
      <GraphLights />

      <GraphEdges
        simEdges={graph.simEdges}
        selectedId={selectedId}
        edgeColor={edgeColor}
        edgeIntensity={edgeIntensity}
      />

      {graph.simNodes.map(node => {
        const isSelected = node.id === selectedId;
        const isConnected = adjacentIds?.has(node.id);
        return (
          <GraphNode
            key={node.id}
            node={node}
            geometry={sphereGeo}
            color={nodeColor(node)}
            isSelected={isSelected}
            dimmed={Boolean(selectedId && !isSelected && !isConnected)}
            onSelect={onSelect}
            onFocus={onFocus}
            onHover={onHover}
            touchGestureRef={touchGestureRef}
          />
        );
      })}

      {selNode && <SelectionHalo node={selNode} geometry={sphereGeo} />}

      <OrbitControls enableDamping={!reducedMotion} dampingFactor={0.05} minDistance={10} maxDistance={200} />
    </>
  );
});

export default GraphScene;
