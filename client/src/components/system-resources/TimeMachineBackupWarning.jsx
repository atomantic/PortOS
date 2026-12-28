import { useState } from 'react';
import { ExternalLink } from '../icons';
import Banner from '../ui/Banner';
import { useAsyncAction } from '../../hooks/useAsyncAction';
import { includeInTimeMachine } from '../../services/apiSystem';

/** Warns while a folder that cannot be rebuilt is left out of Time Machine. */
export default function TimeMachineBackupWarning({ result, onResult }) {
  // The report returned by the last attempt; a later check supersedes it.
  const [attempted, setAttempted] = useState(null);
  const [include, including] = useAsyncAction(async (id) => {
    const next = await includeInTimeMachine(id, { silent: true });
    setAttempted(next);
    onResult(next);
  }, { errorMessage: 'Could not change Time Machine. Check again before retrying.' });
  const folder = result?.shouldBackUp;
  if (!folder) return null;
  return (
    <Banner tone="warning" title={folder.status === 'excluded'
      ? `${folder.label} are not backed up by Time Machine`
      : `Could not verify that Time Machine backs up ${folder.label.toLowerCase()}`}>
      <p>This folder should be backed up: it holds files that cannot be rebuilt.</p>
      <code className="block break-all">{folder.path}</code>
      {attempted === result && (
        <p className="mt-1">
          It is still excluded or could not be verified. Remove it from the excluded list on the Mac running PortOS.{' '}
          <a className="inline-flex items-center gap-1 underline" href={result.settingsUrl}>
            <ExternalLink size={12} aria-hidden="true" /> Open Time Machine settings
          </a>
        </p>
      )}
      <button type="button" className="port-btn port-btn-secondary mt-2 min-h-11" disabled={including} onClick={() => include(folder.id)}>
        {including ? 'Including…' : 'Back up again'}
      </button>
    </Banner>
  );
}
