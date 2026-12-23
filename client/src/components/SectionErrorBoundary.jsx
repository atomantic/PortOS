// Catches localized widget or tab render errors without tearing down surrounding page chrome.

import ErrorBoundary from './ErrorBoundary';
import { AlertTriangle, RefreshCw } from './icons';
import { isStaleChunkError, reloadOnceForStaleChunk } from '../lib/staleChunkReload';

async function handleSectionRetry(error, resetError) {
  if (isStaleChunkError(error, { duringRender: true })) {
    const reloaded = await reloadOnceForStaleChunk({ forceCachePurge: true });
    if (reloaded) return;
    window.location.reload();
    return;
  }
  resetError();
}

export default function SectionErrorBoundary({
  children,
  label,
  variant = 'panel',
  resetKey,
  onError,
  className = '',
}) {
  const isCard = variant === 'card';

  return (
    <ErrorBoundary
      resetKey={resetKey}
      onError={onError}
      fallback={(error, resetError) => (
        <section
          role="alert"
          data-error-variant={variant}
          className={
            isCard
              ? `h-full w-full min-h-[120px] rounded-xl border border-port-border bg-port-card p-4 text-port-text flex flex-col justify-between gap-3 overflow-y-auto ${className}`.trim()
              : `bg-port-card border border-port-border rounded-xl p-6 max-w-lg w-full max-h-full overflow-y-auto mx-auto my-4 text-port-text space-y-4 ${className}`.trim()
          }
        >
          <div className="space-y-2">
            <div className="flex items-start gap-2.5">
              <AlertTriangle
                size={isCard ? 18 : 20}
                className="text-port-error shrink-0 mt-0.5"
                aria-hidden="true"
              />
              <div className="min-w-0">
                <h2 className={isCard ? 'text-sm font-semibold text-port-text' : 'text-base font-semibold text-port-text'}>
                  {label
                    ? (isCard ? `${label} failed to load` : `${label} hit an error`)
                    : (isCard ? 'Widget failed to load' : 'This section hit an error')}
                </h2>
                <p className="text-xs text-port-text-muted mt-0.5">
                  {isCard
                    ? 'An error occurred while rendering this widget.'
                    : 'An error occurred while rendering this section. You can retry or switch to another tab.'}
                </p>
              </div>
            </div>

            <details className="text-xs">
              <summary className="cursor-pointer text-port-text-muted hover:text-port-text select-none">
                Error details
              </summary>
              <pre className="text-xs font-mono whitespace-pre-wrap break-all mt-2 p-2 rounded-lg bg-port-bg/60 border border-port-border text-port-text-muted max-h-40 overflow-y-auto">
                {error?.message || 'Unknown error'}
              </pre>
            </details>
          </div>

          <div>
            <button
              type="button"
              className={`inline-flex items-center gap-1.5 bg-port-accent hover:bg-port-accent/80 text-port-on-accent rounded-lg font-medium transition-colors ${isCard ? 'px-3 py-1.5 text-xs' : 'px-4 py-2 text-sm'}`}
              onClick={() => handleSectionRetry(error, resetError)}
            >
              <RefreshCw size={isCard ? 12 : 14} aria-hidden="true" />
              Retry
            </button>
          </div>
        </section>
      )}
    >
      {children}
    </ErrorBoundary>
  );
}
