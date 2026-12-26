// Shared WebGL capability check and ErrorBoundary guard for ThreeCanvas subtrees, with customizable fallback UI and onError hooks.
import { createContext, useContext, useState } from 'react';
import ErrorBoundary from '../../components/ErrorBoundary.jsx';
import { isWebGLAvailable } from '../webglSupport.js';

const WebGLGuardContext = createContext(false);

export function useHasWebGLGuard() {
  return useContext(WebGLGuardContext);
}

function DefaultWebGLUnavailableFallback({ className = '', style }) {
  return (
    <div
      role="status"
      data-testid="webgl-unavailable-fallback"
      className={`flex h-full min-h-[120px] w-full flex-col items-center justify-center gap-1.5 rounded-lg border border-port-border bg-port-card/80 p-4 text-center ${className}`.trim()}
      style={style}
    >
      <p className="text-sm font-medium text-port-text">3D view unavailable</p>
      <p className="max-w-xs text-xs text-port-text-muted">
        This browser or display does not support WebGL, so the 3D scene cannot be displayed.
      </p>
    </div>
  );
}

function DefaultWebGLErrorFallback({ error, onRetry, className = '', style }) {
  return (
    <div
      role="alert"
      data-testid="webgl-error-fallback"
      className={`flex h-full min-h-[120px] w-full flex-col items-center justify-center gap-2 rounded-lg border border-port-border bg-port-card/80 p-4 text-center ${className}`.trim()}
      style={style}
    >
      <p className="text-sm font-medium text-port-text">3D view could not be displayed</p>
      {error?.message && (
        <p className="max-w-sm break-words text-xs text-port-text-muted">{error.message}</p>
      )}
      <button
        type="button"
        onClick={onRetry}
        className="port-btn port-btn-secondary min-h-[36px] rounded-lg px-3 py-1.5 text-xs"
      >
        Retry
      </button>
    </div>
  );
}

/**
 * Gates a 3D canvas subtree on `isWebGLAvailable()` and wraps it in `ErrorBoundary`.
 * Callers with custom chrome can supply `unsupportedFallback`, `errorFallback`,
 * `onError`, and `resetKey`.
 */
export function WebGLCanvasGuard({
  children,
  unsupportedFallback,
  errorFallback,
  onError,
  resetKey,
  className = '',
  style,
}) {
  const [supported] = useState(() => isWebGLAvailable());

  if (!supported) {
    if (unsupportedFallback !== undefined) {
      return typeof unsupportedFallback === 'function' ? unsupportedFallback() : unsupportedFallback;
    }
    return <DefaultWebGLUnavailableFallback className={className} style={style} />;
  }

  const boundaryFallback = errorFallback !== undefined
    ? errorFallback
    : (error, reset) => <DefaultWebGLErrorFallback error={error} onRetry={reset} className={className} style={style} />;

  return (
    <WebGLGuardContext value={true}>
      <ErrorBoundary resetKey={resetKey} onError={onError} fallback={boundaryFallback}>
        {children}
      </ErrorBoundary>
    </WebGLGuardContext>
  );
}

export default WebGLCanvasGuard;
