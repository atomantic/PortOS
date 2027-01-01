/** The plain-language reason a model install failed, with its stage, code and exit status under "Technical details". Nothing without a failure. */
export default function InstallFailureMessage({ failure }) {
  if (!failure) return null;
  return (
    <div className="space-y-1">
      <p>{[failure.message, failure.action].filter(Boolean).join(' ') || 'Installation failed.'}</p>
      {(failure.stage || failure.code || Number.isInteger(failure.exitCode)) && (
        <details className="text-xs text-port-text-muted">
          <summary className="cursor-pointer pointer-coarse:py-2">Technical details</summary>
          <p className="mt-1 font-mono">
            {[failure.stage, failure.code].filter(Boolean).join(': ')}
            {Number.isInteger(failure.exitCode) ? ` (exit ${failure.exitCode})` : ''}
          </p>
        </details>
      )}
    </div>
  );
}
