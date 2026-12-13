const PHASE_STATUS_COLORS = {
  completed: 'bg-port-success',
  executed: 'bg-port-accent',
  planned: 'bg-port-warning',
  unplanned: 'bg-gray-600'
};

export default function PhaseTimeline({ phases = [] }) {
  if (phases.length === 0) return <p className="text-xs text-gray-500 italic">No phases found</p>;

  return (
    <div className="space-y-1.5">
      {phases.map(phase => (
        <div key={phase.id} className="flex items-center gap-2">
          <div
            className={`w-2 h-2 rounded-full shrink-0 ${PHASE_STATUS_COLORS[phase.status] || 'bg-gray-600'}`}
            title={phase.status}
          />
          <span className="text-xs text-gray-300 truncate flex-1 font-mono">{phase.id}</span>
        </div>
      ))}
    </div>
  );
}
