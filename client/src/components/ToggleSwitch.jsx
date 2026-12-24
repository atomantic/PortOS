// Renders an accessible on/off switch with enabled, onChange, disabled, ariaLabel, and size.

const SIZES = {
  sm: {
    track: 'h-7 w-12',
    knob: 'h-5 w-5',
    on: 'translate-x-6',
    off: 'translate-x-1'
  },
  md: {
    track: 'h-8 w-14',
    knob: 'h-6 w-6',
    on: 'translate-x-7',
    off: 'translate-x-1'
  }
};

export default function ToggleSwitch({ enabled, onChange, disabled, ariaLabel, id, role = 'switch', size = 'md', activeColor = 'bg-port-accent', className = '', tabIndex, decorative = false }) {
  const s = SIZES[size] || SIZES.md;
  const checkedAttr = enabled ? 'true' : 'false';
  const knob = (
    <span
      data-checked={checkedAttr}
      className={`port-toggle-knob inline-block ${s.knob} transform rounded-full bg-white transition-transform ${
        enabled ? s.on : s.off
      }`}
    />
  );
  const trackClass = `port-toggle-track relative inline-flex ${s.track} items-center pointer-coarse:before:absolute pointer-coarse:before:-inset-2 rounded-full transition-colors shrink-0 ${
    enabled ? activeColor : 'port-toggle-track-off'
  } border border-port-border/60 shadow-sm ${disabled ? 'opacity-50' : ''} ${className}`;

  // Decorative mode renders as a <span> so it can sit inside another <button>
  // without producing invalid nested-button HTML (which breaks tap on iOS Safari).
  if (decorative) {
    return <span aria-hidden="true" data-checked={checkedAttr} className={trackClass}>{knob}</span>;
  }

  return (
    <button
      type="button"
      role={role}
      aria-checked={enabled}
      data-checked={checkedAttr}
      id={id}
      onClick={onChange}
      disabled={disabled}
      tabIndex={tabIndex}
      className={trackClass}
      aria-label={ariaLabel}
    >
      {knob}
    </button>
  );
}
