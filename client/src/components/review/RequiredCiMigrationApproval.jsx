import { useEffect, useId, useState } from 'react';
import { applyRequiredCiMigration, getRequiredCiMigration } from '../../services/apiReview.js';
import { useSingleFlight } from '../../hooks/useSingleFlight';
import { FormField } from '../ui/FormField';

export default function RequiredCiMigrationApproval({ notificationId, onApplied }) {
  const id = useId();
  const [preview, setPreview] = useState(null);
  const [password, setPassword] = useState('');
  const [reviewed, setReviewed] = useState(false);
  const [error, setError] = useState('');
  const [applied, setApplied] = useState(false);
  const [working, setWorking] = useState(false);

  useEffect(() => {
    const controller = new AbortController();
    getRequiredCiMigration(notificationId, { silent: true, signal: controller.signal })
      .then(result => { if (!controller.signal.aborted) setPreview(result); })
      .catch(err => { if (!controller.signal.aborted) setError(err.message); });
    return () => controller.abort();
  }, [notificationId]);

  const apply = useSingleFlight(async (event) => {
    event.preventDefault();
    if (!preview?.applyEnabled || !reviewed || !password || applied) return;
    setWorking(true);
    setError('');
    try {
      await applyRequiredCiMigration(notificationId, preview.revision, password);
      setApplied(true);
      await onApplied?.();
    } catch (err) {
      setError(err.message);
    } finally {
      setPassword('');
      setWorking(false);
    }
  });

  if (!preview) return <p role="status" className="text-sm text-port-text-muted">{error || 'Loading the proposed GitHub ruleset change…'}</p>;
  if (applied) return <p role="status">Required checks updated. The pull request has not been merged.</p>;
  return (
    <form onSubmit={apply} className="space-y-3 rounded border border-port-border p-3 text-sm">
      <p><strong>{preview.repository}</strong> · {preview.base} · Ruleset {preview.rulesetName} ({preview.rulesetId})</p>
      <p className="break-all">PR #{preview.pullNumber} · <code>{preview.head}</code></p>
      <p>Remove <code>{preview.remove}</code>. Require {preview.add.map(name => <code key={name} className="mr-2">{name}</code>)} from GitHub Actions.</p>
      <p>No other protections change. This does not approve or merge the PR.</p>
      <div className="flex flex-wrap gap-4">
        <a href={preview.diffUrl} target="_blank" rel="noreferrer" className="text-port-accent underline">Review pinned workflow diff</a>
        <a href={`https://github.com/${preview.repository}/actions/runs/${preview.runId}`} target="_blank" rel="noreferrer" className="text-port-accent underline">See passing checks</a>
      </div>
      {preview.applyEnabled ? (
        <>
          <label htmlFor={`${id}-diff`} className="flex items-start gap-2">
            <input id={`${id}-diff`} type="checkbox" checked={reviewed} onChange={event => setReviewed(event.target.checked)} disabled={working} />
            I’ve reviewed this change to the workflow and required checks.
          </label>
          <FormField
            id={`${id}-password`}
            label="Confirm your PortOS instance password"
            labelClassName="block text-sm mb-1"
            error={error || undefined}
          >
            <input type="password" autoComplete="current-password" disabled={working} value={password}
              onChange={event => setPassword(event.target.value)} className="w-full rounded border border-port-border bg-port-bg px-3 py-2" />
          </FormField>
          <button type="submit" disabled={!reviewed || !password || working}
            className="port-btn port-btn-primary">
            {working ? 'Verifying and applying…' : 'Apply required check change'}
          </button>
        </>
      ) : (
        <p role="status" className="text-port-text-muted">
          Approval is off for this repository. Add it to <code className="break-all">PORTOS_GITHUB_RULESET_MIGRATION_REPOS</code>. It must be exported; see “Change a Server Setting” in <code className="break-all">docs/TROUBLESHOOTING.md</code>.
        </p>
      )}
    </form>
  );
}
