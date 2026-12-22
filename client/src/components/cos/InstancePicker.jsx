import { Server } from '../icons';

// Which federated instance runs this task (#4520). `''` is "Any instance" — the
// default, and the opportunistic first-claim-wins behavior CoS has always had.
// Picking a specific instance pins the task there: every other peer passes over
// it even when it is idle.
//
// Presentational on purpose — the instance list is fetched once by the owning
// view (`useAssignableInstances`) and passed in, so a list of task rows doesn't
// issue one request per row.
export default function InstancePicker({ id, value, onChange, instances = [], label = 'Run on' }) {
  // A pin whose instance has left the registry has no <option> to match, so the
  // control would show "Any instance" while still holding — and submitting — the
  // stale id, which the server then rejects. Surface it as its own option so what
  // is shown is what is sent, and the user can move the task to a live instance.
  const orphanedValue = value && !instances.some((i) => i.instanceId === value) ? value : '';
  return (
    <label htmlFor={id} className="flex items-center gap-2 py-1">
      <span className="flex items-center gap-1.5 text-sm text-gray-400 whitespace-nowrap">
        <Server size={14} className="text-port-accent-2" aria-hidden="true" />
        {label}
      </span>
      <select
        id={id}
        value={value || ''}
        onChange={(e) => onChange(e.target.value)}
        title="Pin this task to one federated instance. Any instance keeps the default behavior: whichever peer picks it up first runs it. A peer runs it only if that machine allows this one's tasks in its Instances sync settings."
        className="min-w-44 rounded border border-port-border bg-port-bg px-2 py-1 text-sm text-white focus:border-port-accent focus:outline-hidden"
      >
        <option value="">Any instance</option>
        {orphanedValue ? <option value={orphanedValue}>unknown instance ({orphanedValue})</option> : null}
        {instances.map((instance) => (
          <option key={instance.instanceId} value={instance.instanceId}>
            {instance.isSelf ? `${instance.name} (this instance)` : instance.name}
          </option>
        ))}
      </select>
    </label>
  );
}
