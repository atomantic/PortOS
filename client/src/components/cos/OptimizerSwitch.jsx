import ToggleSwitch from '../ToggleSwitch';

/** A compact on/off switch with a 44px touch target, for the optimizer's dense app rows. */
export default function OptimizerSwitch({ checked, onChange, label, disabled = false }) {
  return (
    <ToggleSwitch
      size="sm"
      enabled={Boolean(checked)}
      ariaLabel={label}
      disabled={disabled}
      onChange={() => onChange(!checked)}
      className="port-toggle-disabled focus-visible:ring-2 focus-visible:ring-port-accent"
    />
  );
}
