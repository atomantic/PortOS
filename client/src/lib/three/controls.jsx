// Connects Three's orbit and map controls to the scene camera, the canvas's pointer surface and its frame loop.
import { useEffect, useImperativeHandle, useLayoutEffect, useMemo, useRef } from 'react';
import { OrbitControls as ThreeOrbitControls } from 'three/examples/jsm/controls/OrbitControls.js';
import { MapControls as ThreeMapControls } from 'three/examples/jsm/controls/MapControls.js';
import { assignProps } from './assignProps.js';
import { useFrame, useThree } from './sceneContext.jsx';

// Remaining props (`target`, `minDistance`, `enablePan`, ...) are written onto
// the controls whenever their values change. `makeDefault` publishes them as
// the scene's `controls` and restores the previous owner on unmount.
function CameraControls({ type: Type, makeDefault, ref, onChange, onStart, onEnd, enableDamping = true, ...props }) {
  const camera = useThree((state) => state.camera);
  const surface = useThree((state) => state.surface);
  const invalidate = useThree((state) => state.invalidate);
  const get = useThree((state) => state.get);
  const set = useThree((state) => state.set);
  const controls = useMemo(() => new Type(camera), [Type, camera]);
  const applied = useRef(null);
  useImperativeHandle(ref, () => controls, [controls]);

  useLayoutEffect(() => {
    const next = { enableDamping, ...props };
    assignProps(controls, next, applied.current?.controls === controls ? applied.current.props : null);
    applied.current = { controls, props: next };
  });
  useFrame(() => {
    if (controls.enabled) controls.update();
  }, -1);

  useEffect(() => {
    if (!surface) return undefined;
    controls.connect(surface);
    return () => controls.dispose();
  }, [controls, surface]);
  useEffect(() => {
    const change = (event) => {
      invalidate();
      onChange?.(event);
    };
    controls.addEventListener('change', change);
    if (onStart) controls.addEventListener('start', onStart);
    if (onEnd) controls.addEventListener('end', onEnd);
    return () => {
      controls.removeEventListener('change', change);
      if (onStart) controls.removeEventListener('start', onStart);
      if (onEnd) controls.removeEventListener('end', onEnd);
    };
  }, [controls, invalidate, onChange, onStart, onEnd]);
  useEffect(() => {
    if (!makeDefault) return undefined;
    const previous = get().controls;
    set({ controls });
    return () => set({ controls: previous });
  }, [controls, get, makeDefault, set]);
  return null;
}

export function OrbitControls(props) {
  return <CameraControls type={ThreeOrbitControls} {...props} />;
}

export function MapControls(props) {
  return <CameraControls type={ThreeMapControls} {...props} />;
}
