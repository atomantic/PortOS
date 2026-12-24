import { ExternalLink } from '../icons';
import toast from '../ui/Toast';
import useBaselineDraft from '../../hooks/useBaselineDraft.js';
import { isHttpUrl } from '../../lib/urlNormalize.js';
import { updateWritersRoomWork } from '../../services/apiWritersRoom';
import useSingleFlight from '../../hooks/useSingleFlight.js';
import { commitOnEnter } from '../../lib/a11yKeyboard.js';

/** "Watch" link to where a finished film was released; renders only for an http(s) URL, never a javascript: one. */
export function FilmWatchLink({ url, className }) {
  if (!isHttpUrl(url)) return null;
  return <a className={className} href={url} target="_blank" rel="noopener noreferrer">Watch <ExternalLink size={14} aria-hidden="true" /></a>;
}

/** Release link editor shown beside the project status once the film is complete or already has a link. */
export default function FilmReleaseLink({ work, busy, draft }) {
  const stored = work.releaseUrl || '';
  const { draft: form, setDraft: setForm, save } = useBaselineDraft({ url: stored });
  const value = form.url;
  const saveOnce = useSingleFlight(save, (_send, value) => value);
  if (work.status !== 'complete' && !stored) return null;
  const commit = async () => {
    const next = value.trim();
    if (next === stored) { setForm({ url: stored }); return; }
    if (next && !isHttpUrl(next)) {
      toast.error('Release link must start with http:// or https://');
      setForm({ url: stored });
      return;
    }
    const startOwner = draft.ownerKeyRef.current;
    await saveOnce(async () => {
      const updated = await updateWritersRoomWork(work.id, { releaseUrl: next }, { silent: true }).catch(err => {
        toast.error(`Release link save failed: ${err.message}`);
        return null;
      });
      if (!updated) { setForm({ url: stored }); return null; }
      draft.publishMetadata(updated, ['releaseUrl'], startOwner);
      return { url: updated.releaseUrl ?? next };
    }, next);
  };
  return <div className="flex flex-col gap-1 text-xs">
    <label className="flex flex-col gap-1">Release link
      <input type="url" className="min-h-7 rounded border border-port-border bg-port-bg px-2 text-xs pointer-coarse:min-h-11" maxLength={500} disabled={busy}
        placeholder="https://" value={value} onChange={event => setForm({ url: event.target.value })} onBlur={commit}
        onKeyDown={commitOnEnter} />
    </label>
    <FilmWatchLink url={stored} className="port-studio-btn self-start" />
  </div>;
}
