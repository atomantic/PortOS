import { useEffect } from 'react';
import { useThree } from '../../lib/three/sceneContext.jsx';

// Under frameloop='demand', state/speaking changes that only affect
// useFrame-driven properties need to invalidate the frame so one renders.
export default function CoSInvalidateOnStateChange({ state, speaking }) {
  const invalidate = useThree((state) => state.invalidate);
  useEffect(() => {
    invalidate();
  }, [state, speaking, invalidate]);
  return null;
}
