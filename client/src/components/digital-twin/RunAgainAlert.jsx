/** A model action that gave no result: why, and the button to run it again. */
export default function RunAgainAlert({ children, onRun, disabled = false }) {
  return (
    <div role="alert" className="mt-4 flex flex-wrap items-center gap-3 text-port-error text-sm">
      <span className="min-w-0 wrap-anywhere">{children}</span>
      <button type="button" onClick={onRun} disabled={disabled} className="port-btn port-btn-secondary">
        Run again
      </button>
    </div>
  );
}
