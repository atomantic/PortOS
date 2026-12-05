import { Loader2 } from '../icons';
import { stageStatusIcon } from '../../hooks/useImporterProgress';

// Live checklist of the analyze phase's AI passes. `stages` is null until the
// server's first `importer:progress` frame arrives — show a generic spinner in
// that window so the panel never looks empty between click and first frame.
export default function ImporterProgress({ stages, message = 'Analyzing source — this runs several AI passes and can take a minute or two.' }) {
  return (
    <div className="bg-port-bg border border-port-border rounded-lg p-4 space-y-2">
      <p className="text-sm font-medium flex items-center gap-2">
        <Loader2 className="w-4 h-4 animate-spin text-port-accent" />
        {message}
      </p>
      {Array.isArray(stages) && stages.length > 0 ? (
        <ul className="space-y-1.5 mt-2">
          {stages.map((s) => {
            const { Icon, className } = stageStatusIcon(s.status);
            return (
              <li key={s.id} className="flex items-center gap-2 text-sm">
                <Icon className={className} />
                <span className={s.status === 'running' ? 'text-port-text' : 'text-port-text-muted'}>
                  {s.label}
                </span>
              </li>
            );
          })}
        </ul>
      ) : (
        <p className="text-xs text-port-text-muted">Starting…</p>
      )}
    </div>
  );
}
