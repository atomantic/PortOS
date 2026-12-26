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
import { useHasWebGLGuard, WebGLCanvasGuard } from './WebGLCanvasGuard.jsx';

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

function ThreeCanvasHost({
  children,
  camera,
  gl,
  dpr,
  shadows,
  frameloop = 'always',
  onPointerMissed,
  onReload,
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
  const contextLost = useSyncExternalStore(root.subscribe, root.isContextLost);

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
    const canvas = canvasRef.current;
    root.getState().set({ surface: wrapper });
    const disconnect = root.events.connect(wrapper);

    const handleContextLost = (event) => {
      if (root.isDisposed()) return;
      event.preventDefault();
      console.warn('⚠️ WebGL context lost; pausing 3D rendering until restored.');
      root.setContextLost(true);
    };
    const handleContextRestored = () => {
      if (root.isDisposed()) return;
      root.setContextLost(false);
    };
    canvas?.addEventListener('webglcontextlost', handleContextLost);
    canvas?.addEventListener('webglcontextrestored', handleContextRestored);

    const update = () => {
      const size = measure(container);
      if (!root.getState().gl) {
        if (size.width < 1 || size.height < 1) return;
        try {
          root.createRenderer(canvas, gl);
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
      canvas?.removeEventListener('webglcontextlost', handleContextLost);
      canvas?.removeEventListener('webglcontextrestored', handleContextRestored);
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
      {contextLost && (
        <div
          role="status"
          aria-live="polite"
          data-testid="webgl-context-lost-overlay"
          className="absolute inset-0 z-20 flex flex-col items-center justify-center gap-2 bg-port-bg/90 p-4 text-center"
        >
          <p className="text-sm font-medium text-port-text">3D graphics paused</p>
          <p className="max-w-xs text-xs text-port-text-muted">
            The graphics context was interrupted. Waiting for it to recover automatically, or reload the 3D view.
          </p>
          <button
            type="button"
            onClick={onReload}
            className="port-btn port-btn-secondary min-h-[36px] rounded-lg px-3 py-1.5 text-xs"
          >
            Reload 3D view
          </button>
        </div>
      )}
    </div>
  );
}

export function ThreeCanvas({
  guard = true,
  onError,
  errorFallback,
  unsupportedFallback,
  resetKey,
  ...canvasProps
}) {
  const hasOuterGuard = useHasWebGLGuard();
  const [mountKey, setMountKey] = useState(0);
  const handleReload = () => setMountKey((n) => n + 1);

  const host = (
    <ThreeCanvasHost
      key={mountKey}
      onReload={handleReload}
      {...canvasProps}
    />
  );

  const hasCustomGuardProps = onError !== undefined
    || errorFallback !== undefined
    || unsupportedFallback !== undefined
    || resetKey !== undefined;

  if (!guard || (hasOuterGuard && !hasCustomGuardProps)) {
    return host;
  }

  return (
    <WebGLCanvasGuard
      onError={onError}
      errorFallback={errorFallback}
      unsupportedFallback={unsupportedFallback}
      resetKey={resetKey}
      className={canvasProps.className}
      style={canvasProps.style}
    >
      {host}
    </WebGLCanvasGuard>
  );
}

export { WebGLCanvasGuard };
