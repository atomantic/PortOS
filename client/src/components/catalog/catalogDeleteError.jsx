// The toast for a refused catalog delete: the server's reason, with a link to each record it names.
import { Link } from '../../lib/router/index.js';
import { threadRefLabel, threadRefUrl } from '../../lib/threadRefKinds.js';
import toast from '../ui/Toast';

// Long enough to read the reason and pick a link.
const HOLDERS_DURATION_MS = 12000;

export function showCatalogDeleteError(err) {
  const message = err?.message || 'Delete failed';
  const links = (err?.context?.holders || [])
    .map((holder) => ({ ...holder, url: threadRefUrl(holder.refKind, holder.refId) }))
    .filter((holder) => holder.url);
  if (!links.length) {
    toast.error(message);
    return;
  }
  toast.error((t) => (
    <span className="flex min-w-0 flex-col gap-1">
      <span className="break-words">{message}</span>
      {links.map(({ refKind, refId, refName, url }) => (
        <Link key={`${refKind}:${refId}`} to={url} onClick={() => toast.dismiss(t.id)}
          className="inline-flex items-center break-words text-port-accent underline pointer-coarse:min-h-11">
          {threadRefLabel(refKind)}: {refName}
        </Link>
      ))}
    </span>
  ), { duration: HOLDERS_DURATION_MS, copyText: message });
}
