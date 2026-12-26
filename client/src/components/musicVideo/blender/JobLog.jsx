import { useEffect, useRef, useState } from 'react';
import { RefreshCw } from '../../icons';
import { buttonCls } from './blenderStyles.js';

/**
 * What a job printed. `read()` resolves to the text, and is null while there is none. It is called when the log
 * opens, when `revision` changes (the job's file and state) and on Refresh; never on a timer.
 */
export default function JobLog({ title, read, revision }) {
  const [log, setLog] = useState({ text: '', status: 'loading', error: null });
  const [reload, setReload] = useState(0);
  const latest = useRef(read);
  latest.current = read;
  const readable = !!read;
  useEffect(() => {
    if (!readable) {
      setLog({ text: '', status: 'none', error: null });
      return undefined;
    }
    let active = true;
    setLog((current) => ({ ...current, status: 'loading', error: null }));
    latest.current()
      .then((text) => { if (active) setLog({ text: typeof text === 'string' ? text : '', status: 'ready', error: null }); })
      .catch((err) => { if (active) setLog({ text: '', status: 'error', error: err?.message || 'Could not read the log' }); });
    return () => { active = false; };
  }, [readable, revision, reload]);

  return (
    <section aria-label={`Log of ${title}`} className="min-w-0 space-y-1.5">
      <div className="flex min-w-0 flex-wrap items-center gap-1.5">
        <h4 className="min-w-0 flex-1 break-words text-sm font-medium">Log · {title}</h4>
        {readable && (
          <button type="button" className={buttonCls} disabled={log.status === 'loading'} onClick={() => setReload((count) => count + 1)}>
            <RefreshCw size={14} aria-hidden="true" className={log.status === 'loading' ? 'animate-spin' : ''} /> Refresh log
          </button>
        )}
      </div>
      {log.status === 'none' && <p className="text-xs text-port-text-muted">This job has no log file yet.</p>}
      {log.status === 'error' && <p role="alert" className="text-xs text-port-error">{log.error}</p>}
      {log.status === 'loading' && !log.text && <p role="status" className="text-xs text-port-text-muted">Loading the log…</p>}
      {log.text && (
        <pre tabIndex={0} aria-label="Job log text" className="max-h-[50dvh] min-w-0 overflow-auto whitespace-pre-wrap break-words rounded border border-port-border bg-port-bg p-2 font-mono text-[11px] leading-4">
          {log.text}
        </pre>
      )}
      {log.status === 'ready' && !log.text && <p className="text-xs text-port-text-muted">The log is empty.</p>}
    </section>
  );
}
