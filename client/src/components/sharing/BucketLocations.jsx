/** Find shared files in one bucket that still name the place they were taken, and replace them with clean copies. */
import { useState } from 'react';
import { Link } from '../../lib/router/index.js';
import { checkShareBucketLocations, replaceShareBucketLocations } from '../../services/apiSharing.js';
import { plural } from '../../lib/formatters.js';

function FileList({ children, files }) {
  if (!files.length) return null;
  return (
    <div>
      <p>{children}</p>
      <ul className="mt-1 max-h-48 list-disc overflow-auto pl-5 text-port-text-muted">
        {files.map((name, index) => <li key={`${index}:${name}`} className="break-all">{name}</li>)}
      </ul>
    </div>
  );
}

function Result({ result: { checked, replaced, located, kept, unchecked } }) {
  const nothing = !replaced?.length && !located.length && !kept.length;
  return (
    <>
      {nothing && checked > 0 && <p className="text-port-success">None of the {plural(checked, 'file')} this computer shared here names the place where it was taken.</p>}
      {nothing && !checked && !unchecked.length && <p>This computer has no shared photos or clips in this folder.</p>}
      {replaced?.length > 0 && (
        <FileList files={replaced}>
          Replaced {plural(replaced.length, 'file')} with a clean copy. Anyone who already has an old file keeps it, and your sync service can keep old versions.
        </FileList>
      )}
      <FileList files={located}>
        {replaced
          ? `${plural(located.length, 'file')} could not be replaced and can still name the place:`
          : `${plural(located.length, 'file')} can still name the place:`}
      </FileList>
      <FileList files={kept}>
        {plural(kept.length, 'file')} with a place must stay: a share from another PortOS computer uses the same file. Run this check on that computer:
      </FileList>
      <FileList files={unchecked}>
        Could not check {plural(unchecked.length, 'file')}, so nothing changed there. A file can be missing, damaged, not downloaded yet or shared by a very early version. Clips also need FFmpeg
        {' '}(<Link className="underline" to="/settings/software">Settings → Software</Link>).
      </FileList>
    </>
  );
}

export default function BucketLocations({ bucketId }) {
  const [{ busy, result, error }, setState] = useState({});
  const run = async (step, action) => {
    setState((current) => ({ ...current, busy: step, error: null }));
    setState(await action(bucketId, { silent: true }).then(
      (found) => ({ result: found }),
      (err) => ({ error: err?.message || 'PortOS could not open this bucket.' }),
    ));
  };

  return (
    <div className="p-4 bg-port-card border border-port-border rounded-lg">
      <h3 className="text-sm font-medium text-port-text mb-1">Filming locations</h3>
      <p className="text-[11px] text-port-text-muted mb-3">
        Photos and clips that an earlier version of PortOS shared can still name the place where they were taken, and everyone who can open this folder can read it. The check covers the files this computer shared.
      </p>
      <div role="status" className="space-y-3 text-xs text-port-text">
        {error && <p className="text-port-error break-words">{error}</p>}
        {result && <Result result={result} />}
      </div>
      {result?.located.length > 0 && (
        <p className="mt-3 text-xs text-port-text">
          Replacing deletes the old files, so let this folder finish syncing first. A share from another PortOS computer that has not arrived here yet can miss a file until it is shared there again.
        </p>
      )}
      <div className="mt-3 flex flex-wrap gap-2">
        {result?.located.length > 0 && (
          <button type="button" className="port-btn port-btn-primary" disabled={!!busy} onClick={() => run('replace', replaceShareBucketLocations)}>
            {busy === 'replace' ? 'Replacing…' : 'Replace with clean copies'}
          </button>
        )}
        <button type="button" className="port-btn port-btn-secondary" disabled={!!busy} onClick={() => run('check', checkShareBucketLocations)}>
          {busy === 'check' ? 'Checking…' : 'Check for filming locations'}
        </button>
      </div>
    </div>
  );
}
