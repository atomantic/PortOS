import { Film, Image as ImageIcon } from '../icons';
import MediaImage from '../MediaImage';
import { formatDateTime } from '../../lib/formatters';
import ListLoadError from '../ui/ListLoadError';
import BrailleSpinner from '../BrailleSpinner';

const VIDEO_EXTENSION = /\.(mp4|webm|mov|m4v|mkv)$/i;
const IMAGE_EXTENSION = /\.(png|jpe?g|gif|webp)$/i;

// Stored examinations contain source identifiers, not preview URLs. Derive only
// known local media paths from basenames; never request an arbitrary saved URL.
function mediaSources(source) {
  const { sourceKind, filename } = source || {};
  if (typeof filename !== 'string' || !filename || /[/\\]/.test(filename)) return {};
  const name = encodeURIComponent(filename);
  if (sourceKind === 'image' && IMAGE_EXTENSION.test(filename)) return { src: `/data/images/${name}`, thumbnail: true };
  if (sourceKind === 'video' && VIDEO_EXTENSION.test(filename)) {
    const stem = encodeURIComponent(filename.replace(/\.[^.]+$/, ''));
    return { src: `/data/video-thumbnails/${stem}.jpg`, fallbackVideoSrc: `/data/videos/${name}` };
  }
  if (sourceKind === 'upload') {
    if (IMAGE_EXTENSION.test(filename)) return { src: `/api/uploads/${name}` };
    if (VIDEO_EXTENSION.test(filename)) return { fallbackVideoSrc: `/api/uploads/${name}` };
  }
  return {};
}

export function ExaminationThumbnail({ source }) {
  const props = mediaSources(source);
  return (
    <span className="w-20 h-20 shrink-0 overflow-hidden bg-port-bg border border-port-border rounded-lg flex items-center justify-center text-port-text-muted">
      {props.src || props.fallbackVideoSrc ? (
        <MediaImage {...props} assetSrc={props.fallbackVideoSrc || props.src} alt="Examination source" className="w-full h-full object-cover" loading="lazy" />
      ) : source?.sourceKind === 'video' ? <Film size={24} aria-hidden="true" /> : <ImageIcon size={24} aria-hidden="true" />}
    </span>
  );
}

function PromptPreview({ label, value }) {
  return (
    <td className="block @3xl:table-cell min-w-0 px-3 py-2 @3xl:p-3 align-top text-xs leading-relaxed text-port-text [overflow-wrap:anywhere] whitespace-pre-wrap">
      <span className="block @3xl:hidden text-[11px] font-semibold text-port-text-muted mb-1">{label}</span>
      {value || <span className="text-port-text-muted">Not generated</span>}
    </td>
  );
}

export default function MediaPromptHistoryTable({ history, error, loading, retry, offset, onNewer, onOlder, onOpen, onOpenSource, selectedId, running }) {
  return (
    <section aria-label="Saved examinations" className="@container border-t border-port-border pt-4 mt-5 space-y-3 min-w-0">
      <div>
        <h3 className="text-base font-semibold text-port-text">Saved examinations</h3>
        <p className="text-xs text-port-text-muted">Browse prompt previews from previous analyses. Open an examination to view and reuse its complete prompts.</p>
      </div>
      {error && <ListLoadError what="examination history" error={error} onRetry={retry} />}
      {loading && !history && <div className="text-xs text-port-text-muted flex items-center gap-2" role="status"><BrailleSpinner /> Loading examinations…</div>}
      {history?.items.length === 0 && <p className="text-xs text-port-text-muted">No saved examinations yet.</p>}
      {history?.items.length > 0 && (
        <div className="border border-port-border rounded-lg overflow-hidden">
          <table className="block @3xl:table table-fixed w-full text-left min-w-0" aria-label="Saved media prompt analyses">
            <thead className="hidden @3xl:table-header-group bg-port-bg text-xs text-port-text-muted">
              <tr><th scope="col" className="w-[30%] p-3">Source / analyzed</th><th scope="col" className="w-[35%] p-3">Image prompt</th><th scope="col" className="w-[35%] p-3">Video prompt</th></tr>
            </thead>
            <tbody className="block @3xl:table-row-group divide-y divide-port-border">
              {history.items.map(entry => {
                const label = entry.source?.filename || entry.source?.videoId || 'Unavailable source';
                return (
                  <tr key={entry.id} className={`block @3xl:table-row ${selectedId === entry.id ? 'bg-port-accent/5' : 'bg-port-card'}`}>
                    <td className="block @3xl:table-cell p-3 align-top min-w-0">
                      <div className="flex gap-2 min-w-0 items-start">
                        {onOpenSource && ((entry.source?.sourceKind === 'image' && entry.source.filename) || (entry.source?.sourceKind === 'video' && (entry.source.videoId || entry.source.filename))) ? (
                          <button type="button" onClick={() => onOpenSource(entry.source)} aria-label={`Open source media ${label}`}
                            title="Open source media" className="shrink-0 min-h-[44px] min-w-[44px] rounded-lg hover:ring-2 hover:ring-port-accent focus-visible:ring-2 focus-visible:ring-port-accent">
                            <ExaminationThumbnail source={entry.source} />
                          </button>
                        ) : <ExaminationThumbnail source={entry.source} />}
                        <div className="min-w-0 space-y-1">
                          <p className="text-xs font-medium text-port-text [overflow-wrap:anywhere]">{label}</p>
                          <p className="text-[11px] text-port-text-muted">{formatDateTime(entry.createdAt)}</p>
                          <button type="button" onClick={() => onOpen(entry.id)} disabled={running} aria-label={`Open examination ${label} · ${formatDateTime(entry.createdAt)}`} className="text-xs text-port-accent underline-offset-2 hover:underline min-h-[36px] disabled:opacity-50">{selectedId === entry.id ? 'View selected' : 'Open examination'}</button>
                        </div>
                      </div>
                    </td>
                    <PromptPreview label="Image prompt" value={entry.imagePromptPreview} />
                    <PromptPreview label="Video prompt" value={entry.videoPromptPreview} />
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      )}
      <div className="flex flex-wrap justify-between gap-3 text-xs text-port-accent">
        {offset > 0 && <button type="button" className="min-h-[36px] hover:underline" onClick={onNewer}>Newer examinations</button>}
        {history?.hasMore && <button type="button" className="min-h-[36px] ml-auto hover:underline" onClick={onOlder}>Older examinations</button>}
      </div>
    </section>
  );
}
