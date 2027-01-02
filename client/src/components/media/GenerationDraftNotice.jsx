import { plural } from '../../lib/formatters';

/** The line under a generate page's prompt after its draft was restored (`useGenerationDraft`). */
export default function GenerationDraftNotice({ notice, onStartEmpty }) {
  if (!notice) return null;
  const { uploads } = notice;
  return (
    <div role="status" className="mt-1 flex flex-wrap items-center gap-x-2 text-[11px] text-port-text-muted leading-snug">
      <span>
        This is what you had here last time.
        {uploads > 0 && ` ${plural(uploads, 'uploaded picture')} must be added again.`}
      </span>
      <button type="button" className="port-btn port-btn-secondary" onClick={onStartEmpty}>Start empty</button>
    </div>
  );
}
