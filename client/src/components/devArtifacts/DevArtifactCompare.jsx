import { useEffect, useState } from 'react';
import DevArtifactPreview from '../musicVideo/DevArtifactPreview.jsx';
import SideBySideDiff from '../ui/SideBySideDiff.jsx';

const isTextMime = (mime) => mime === 'text/markdown' || mime === 'text/plain';

/** Fetch one version's text; `{ url, text }` for a file that loaded, `{ url, text: null }` for one that did not. */
function useVersionText(url, enabled) {
  const [state, setState] = useState(null);
  useEffect(() => {
    if (!enabled) return undefined;
    let active = true;
    fetch(url)
      .then(async (res) => ({ url, text: res.ok ? await res.text() : null }))
      .catch(() => ({ url, text: null }))
      .then((next) => { if (active) setState(next); });
    return () => { active = false; };
  }, [url, enabled]);
  return state?.url === url ? state : null;
}

const MissingPane = ({ version }) => (
  <p role="alert" className="text-xs text-port-warning rounded border border-port-border p-3">File missing: v{version} is not on this machine.</p>
);

function TextCompare({ owner, artifact, left, right }) {
  const a = useVersionText(owner.fileUrl(artifact.id, left.version), true);
  const b = useVersionText(owner.fileUrl(artifact.id, right.version), true);
  if (!a || !b) return <p role="status">Loading versions…</p>;
  if (a.text === null || b.text === null) {
    return (
      <div className="grid gap-2 sm:grid-cols-2">
        {a.text === null ? <MissingPane version={left.version} /> : <pre className="text-xs whitespace-pre-wrap break-words">{a.text}</pre>}
        {b.text === null ? <MissingPane version={right.version} /> : <pre className="text-xs whitespace-pre-wrap break-words">{b.text}</pre>}
      </div>
    );
  }
  return (
    <div className="max-h-[calc(100vh-14rem)] overflow-auto rounded border border-port-border">
      <SideBySideDiff oldText={a.text} newText={b.text} oldLabel={`v${left.version}`} newLabel={`v${right.version}`} emptyLabel="The two versions are identical." />
    </div>
  );
}

function ImageCompare({ owner, artifact, left, right }) {
  const [overlay, setOverlay] = useState(false);
  const [showRight, setShowRight] = useState(true);
  const shownEntry = showRight ? right : left;
  const img = (entry) => (
    entry.missing
      ? <MissingPane version={entry.version} />
      : <img src={owner.fileUrl(artifact.id, entry.version)} alt={`${artifact.title} v${entry.version}`} className="w-full min-w-0 rounded border border-port-border" />
  );
  return (
    <div className="space-y-2">
      <button type="button" aria-pressed={overlay} onClick={() => setOverlay((on) => !on)}
        className="text-xs text-port-accent min-h-[44px] pointer-fine:sm:min-h-0">
        Swap view
      </button>
      {overlay ? (
        <button type="button" onClick={() => setShowRight((r) => !r)} aria-label={`Showing v${shownEntry.version}. Click to switch`}
          className="block w-full min-w-0 text-left">
          {img(shownEntry)}
        </button>
      ) : (
        <div className="grid gap-2 sm:grid-cols-2">
          {[left, right].map((entry) => (
            <figure key={entry.version} className="min-w-0 space-y-1">
              <figcaption className="text-xs text-port-text-muted">v{entry.version}</figcaption>
              {img(entry)}
            </figure>
          ))}
        </div>
      )}
    </div>
  );
}

/** Two versions of one development file side by side: a word diff for text, paired previews for the rest. */
export default function DevArtifactCompare({ projectId, artifact, left, right, adapter }) {
  const mime = left.mimeType || artifact.mimeType;
  const props = { owner: adapter, artifact, left, right };
  const otherMime = right.mimeType || artifact.mimeType;
  if (isTextMime(mime) && isTextMime(otherMime) && !left.missing && !right.missing) return <TextCompare {...props} />;
  if (mime?.startsWith('image/') && otherMime?.startsWith('image/')) return <ImageCompare {...props} />;
  return (
    <div className="grid gap-2 lg:grid-cols-2">
      {[left, right].map((entry) => (
        <div key={entry.version} className="min-w-0 space-y-1">
          <p className="text-xs text-port-text-muted">v{entry.version}</p>
          {entry.missing
            ? <MissingPane version={entry.version} />
            : <DevArtifactPreview projectId={projectId} artifact={artifact} version={entry.version} adapter={adapter} />}
        </div>
      ))}
    </div>
  );
}
