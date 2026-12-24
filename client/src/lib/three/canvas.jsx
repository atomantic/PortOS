// `<ThreeCanvas>`: the DOM canvas for a Three.js scene — creates its renderer and camera, sizes them to the container, runs its frames and pointer events, and releases the renderer on unmount.
//
// Props mirror the react-three-fiber `<Canvas>` these scenes were written for:
// `camera` (options or an instance) and `gl` (renderer options, or
// `defaults => renderer`) apply once at creation; `dpr`, `shadows`,
// `frameloop` (`always`, `demand` or `never`) and `onPointerMissed` follow
// every render. Remaining props (`style`, `className`, DOM handlers) land on
// the wrapper element, which is also the pointer and controls surface. The
// scene children mount once the renderer exists and the container has a real
// size, and render in the caller's React tree, so its contexts, Suspense and
// error boundaries all apply. A renderer that cannot be created, or a frame
// callback that throws, surfaces as a render error for the nearest boundary.
import { useInsertionEffect, useLayoutEffect, useRef, useState, useSyncExternalStore } from 'react';
import { SceneRoot } from './sceneContext.jsx';
import { createSceneRoot } from './sceneRoot.js';

// Zooming or moving to another display changes the device pixel ratio without resizing anything.
function watchDpr(onChange) {
  if (typeof window === 'undefined' || typeof window.matchMedia !== 'function' || !window.devicePixelRatio) return () => {};
  let query = null;
  const unlisten = () => {
    query?.removeEventListener?.('change', handleChange);
    query = null;
  };
  const listen = () => {
    try {
      query = window.matchMedia(`(resolution: ${window.devicePixelRatio}dppx)`);
      query?.addEventListener?.('change', handleChange);
    } catch {
      query = null;
    }
  };
  // A resolution query matches only the ratio it was built for, so it is rebuilt after each change.
  function handleChange() {
    unlisten();
    listen();
    onChange();
  }
  listen();
  return unlisten;
}

function measure(element) {
  const { width, height } = element.getBoundingClientRect();
  return { width, height };
}

export function ThreeCanvas({
  children,
  camera,
  gl,
  dpr,
  shadows,
  frameloop = 'always',
  onPointerMissed,
  style,
  ariaLabel,
  ariaLabelledBy,
  ariaDescribedBy,
  canvasRole = 'img',
  decorative = false,
  fallbackText,
  'aria-label': rawAriaLabel,
  'aria-labelledby': rawAriaLabelledBy,
  'aria-describedby': rawAriaDescribedBy,
  'aria-hidden': rawAriaHidden,
  ...props
}) {
  const wrapperRef = useRef(null);
  const containerRef = useRef(null);
  const canvasRef = useRef(null);
  const [root] = useState(() => createSceneRoot({ camera }));
  const [failure, setFailure] = useState(null);
  const ready = useSyncExternalStore(root.subscribe, root.isReady);

  // Insertion effects survive Strict Mode replay and hidden Activity boundaries,
  // so this runs only on final removal — after the scene's own cleanups.
  useInsertionEffect(() => () => queueMicrotask(() => root.dispose()), [root]);

  useLayoutEffect(() => {
    root.onPointerMissed = onPointerMissed;
    root.setFrameloop(frameloop);
    root.setDpr(dpr);
    root.setShadows(shadows);
  });

  // The renderer, camera and gl options are fixed for the canvas's lifetime.
  // A hidden or collapsed container creates no WebGL context until it first
  // has a real size: browsers cap live contexts.
  useLayoutEffect(() => {
    root.onError = setFailure;
    const wrapper = wrapperRef.current;
    const container = containerRef.current;
    root.getState().set({ surface: wrapper });
    const disconnect = root.events.connect(wrapper);
    const update = () => {
      const size = measure(container);
      if (!root.getState().gl) {
        if (size.width < 1 || size.height < 1) return;
        try {
          root.createRenderer(canvasRef.current, gl);
        } catch (error) {
          setFailure(error);
          return;
        }
      }
      root.setSize(size);
    };
    update();
    const observer = typeof ResizeObserver === 'function' ? new ResizeObserver(update) : null;
    observer?.observe(container);
    const unwatchDpr = watchDpr(() => root.refreshDpr());
    return () => {
      observer?.disconnect();
      unwatchDpr();
      disconnect();
    };
  }, [root]);

  // After the scene's own layout effects, so its first frame already has every object.
  useLayoutEffect(() => {
    if (!ready) return undefined;
    root.activate();
    return () => root.deactivate();
  }, [root, ready]);

  if (failure) throw failure;

  const isDecorative = Boolean(decorative) || rawAriaHidden === true || rawAriaHidden === 'true';
  const canvasA11yProps = isDecorative
    ? { 'aria-hidden': 'true', tabIndex: -1 }
    : {
        role: canvasRole,
        'aria-label': ariaLabel ?? rawAriaLabel,
        'aria-labelledby': ariaLabelledBy ?? rawAriaLabelledBy,
        'aria-describedby': ariaDescribedBy ?? rawAriaDescribedBy,
      };

  return (
    <div
      ref={wrapperRef}
      style={{ position: 'relative', width: '100%', height: '100%', overflow: 'hidden', pointerEvents: 'auto', ...style }}
      {...props}
    >
      <div ref={containerRef} style={{ width: '100%', height: '100%' }}>
        <canvas ref={canvasRef} style={{ display: 'block' }} {...canvasA11yProps}>
          {!isDecorative && fallbackText ? fallbackText : null}
        </canvas>
      </div>
      {ready && <SceneRoot root={root}>{children}</SceneRoot>}
    </div>
  );
}
