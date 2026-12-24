/** What became of a Synth lane's applied code. The status box stays mounted, so a screen reader hears each change. */

import { Loader2 } from '../../icons';

export default function DawSynthStatus({ lane, live }) {
  const { status, validated } = live ?? {};
  const score = validated?.engineScore;
  const count = score?.tracks?.length ?? 0;
  return (
    <div className="min-w-0 space-y-1">
      <div role="status" className="space-y-1">
        {status === 'compiling' && <span className="text-port-text-muted"><Loader2 className="mr-1 inline h-3 w-3 animate-spin" />Compiling…</span>}
        {status === 'live' && (
          <span className="text-port-success">Live · {score ? `${score.seconds.toFixed(1)}s · ${count} ${count === 1 ? 'track' : 'tracks'}` : 'Ready'}</span>
        )}
        {status === 'live' && validated?.warning && <p className="break-words text-port-warning">{validated.warning}</p>}
      </div>
      {status === 'error' && (
        <p role="alert" className="text-port-error">{live.error}{validated && live.source !== lane.synthSource ? ' The last version keeps playing.' : ''}</p>
      )}
    </div>
  );
}
