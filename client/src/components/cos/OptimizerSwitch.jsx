/** A compact on/off switch with a 44px touch target, for the optimizer's dense app rows. */
export default function OptimizerSwitch({ checked, onChange, label, disabled = false }) {
  return (
    <button
      type="button"
      role="switch"
      aria-checked={Boolean(checked)}
      aria-label={label}
      disabled={disabled}
      onClick={() => onChange(!checked)}
      className="flex shrink-0 items-center justify-center rounded-full port-optimizer-switch disabled:cursor-not-allowed disabled:opacity-40 pointer-coarse:min-h-11 pointer-coarse:min-w-11 focus-visible:ring-2 focus-visible:ring-port-accent"
    >
      <span className={`relative inline-flex h-6 w-11 rounded-full transition-colors ${checked ? 'bg-port-accent' : 'port-toggle-track-off'}`}>
        <span className={`m-1 h-4 w-4 rounded-full bg-white transition-transform ${checked ? 'translate-x-5' : ''}`} />
      </span>
    </button>
  );
}
