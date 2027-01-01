import { useId, useState } from 'react';
import FolderPicker from '../FolderPicker';
import { formatCount } from '../../lib/formatters';
import { useAsyncAction } from '../../hooks/useAsyncAction';
import { previewUsageHarnessBackup } from '../../services/apiSystem';

const REASONS = {
  empty_backup: 'No supported logs were found in the selected backup.',
  conflicting_copies: 'Different copies of the same Codex session could not be reconciled.',
  missing_fork_parent: 'A Codex fork’s parent log is missing.',
  unreadable_live_root: 'The active harness folder could not be read.',
  unreadable_saved_usage: 'The saved usage history could not be read.',
};
const incompleteText = reason => reason?.split(', ').map(code => REASONS[code]).find(Boolean)
  || 'Some logs could not be read, changed during the scan, or exceeded the scan limits. Keep the backup.';

export default function HarnessBackupPreview() {
  const fieldId = useId();
  const [expanded, setExpanded] = useState(false);
  const [family, setFamily] = useState('claude');
  const [backupPath, setBackupPath] = useState('');
  const [result, setResult] = useState(null);
  const [preview, pending] = useAsyncAction(async () => {
    setResult(null);
    setResult(await previewUsageHarnessBackup({ family, backupPath }, { silent: true }));
  }, { errorMessage: 'Could not preview this harness backup' });

  return (
    <section className="min-w-0 rounded-xl border border-port-border bg-port-card p-3 sm:p-4">
      <button type="button" aria-expanded={expanded} onClick={() => setExpanded(value => !value)}
        className="min-h-11 rounded-lg border border-port-border px-3 font-semibold text-white hover:border-port-accent">Preview harness backup usage</button>
      {expanded && <>
      <p className="mt-2 text-sm text-gray-400">Compare logs in a backup with the active harness and saved usage. This reads local files only. It doesn’t import history or remove anything.</p>
      <form className="mt-3 space-y-3" onSubmit={event => { event.preventDefault(); preview(); }}>
        <fieldset disabled={pending} className="min-w-0 space-y-3">
          <div className="flex flex-wrap items-center gap-2">
            <label htmlFor={fieldId}>Harness</label>
            <select id={fieldId} value={family} className="rounded border border-port-border bg-port-bg p-2"
              onChange={event => { setFamily(event.target.value); setBackupPath(''); setResult(null); }}>
              <option value="claude">Claude Code</option>
              <option value="codex">Codex</option>
            </select>
          </div>
          <p className="text-sm text-gray-400">Select the backup folder containing {family === 'claude' ? 'projects' : 'sessions or archived_sessions'}.</p>
          <FolderPicker ariaLabel="Choose harness backup folder" value={backupPath}
            onChange={value => { setBackupPath(value); setResult(null); }} />
          <button type="submit" disabled={!backupPath || pending} className="min-h-11 rounded-lg border border-port-border px-3 hover:border-port-accent disabled:opacity-50">
            {pending ? 'Reading backup…' : 'Preview usage'}
          </button>
        </fieldset>
      </form>
      {result && <div className="mt-3 space-y-1 text-sm" role="status">
        {!result.complete ? <p className="text-port-warning">Preview incomplete. {incompleteText(result.reason)}</p> : <>
          <p>{formatCount(result.filesScanned)} logs read. {result.includesLive ? 'Backup and active logs compared together.' : 'No active logs folder was found.'}</p>
          {result.from ? <>
            <p>{result.from} to {result.to} (your configured timezone): {formatCount(result.observedTokens)} tokens observed, {formatCount(result.savedTokens)} saved on the observed dates.</p>
            <p>{formatCount(result.daysAboveSaved)} observed dates exceed the saved totals.</p>
          </> : <p>No usage counters were found in these logs.</p>}
          <p className="text-gray-400">Totals alone cannot prove that every backup session is already saved. Don’t remove the backup based on this preview.</p>
        </>}
      </div>}
      </>}
    </section>
  );
}
