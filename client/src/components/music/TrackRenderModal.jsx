/**
 * TrackRenderModal — the full detail view for a single render take.
 *
 * Opened from a TrackRenderCard's "Details" action. Shows the complete prompt,
 * the lyrics that conditioned the take (lyric-aware engines), every piece of
 * generation metadata, and a full-width player. The "Remix" action seeds the
 * generation panel with this take's settings so the user can iterate; "Use this
 * take" makes it the active render. Mirrors the image/video MediaLightbox role.
 */

import { useRef, useState } from 'react';
import { Sparkles, CheckCircle2, Download, Trash2, X, Film } from '../icons';
import Modal from '../ui/Modal';
import InlineConfirmRow from '../ui/InlineConfirmRow';
import TrackAudioAnalysis from './TrackAudioAnalysis.jsx';
import SentPromptPanel from '../media/SentPromptPanel';
import { CaptionedAudio } from '../media/CaptionedMedia.jsx';
import TrackTakeJudgement from './TrackTakeJudgement';
import useSwapFocus from '../../hooks/useSwapFocus.js';
import { formatTimecode, timeAgo } from '../../lib/formatters';
import { trackAudioUrl, TRACK_TITLE_MAX } from '../../services/apiTracks.js';
import { renderSourceLabel, sunoRenderHref } from '../../lib/trackProvenance';

function MetaRow({ label, children }) {
  return (
    <div className="flex gap-3 text-xs">
      <span className="w-20 shrink-0 text-gray-500 uppercase tracking-wider text-[10px] pt-0.5">{label}</span>
      <span className="flex-1 min-w-0 text-gray-300 break-words">{children}</span>
    </div>
  );
}

export default function TrackRenderModal({ trackId, render, active = false, onClose, onSelect, onRemix, onDelete, onSendToVideo, onAnnotate }) {
  const [confirmingDelete, setConfirmingDelete] = useState(false);
  const deleteRef = useRef(null);
  // "Use this take" goes away once the take is active; the footer takes its place.
  const useTakeRef = useSwapFocus(active);
  if (!render) return null;
  const { prompt, lyrics, engine, modelId, durationSec, audioFilename, createdAt } = render;
  const isUpload = !engine;
  const sourceLabel = renderSourceLabel(render.source);
  const songHref = sunoRenderHref(render);

  return (
    <Modal
      open={!!render}
      onClose={onClose}
      size="lg"
      align="top"
      ariaLabelledBy="track-render-title"
      panelClassName="bg-port-card rounded-xl border border-port-border shadow-2xl overflow-hidden flex flex-col"
    >
      <div className="flex items-center justify-between px-5 py-3 border-b border-port-border">
        <h2 id="track-render-title" className="text-sm font-semibold text-white flex items-center gap-2">
          {isUpload ? 'Uploaded take' : 'Render details'}
          {active ? (
            <span className="inline-flex items-center gap-1 text-[10px] text-port-success">
              <CheckCircle2 size={11} aria-hidden="true" /> Active
            </span>
          ) : null}
        </h2>
        <button onClick={onClose} className="text-gray-400 hover:text-white p-1 min-h-[44px] min-w-[44px] flex items-center justify-center" aria-label="Close">
          <X size={18} />
        </button>
      </div>

      <div className="flex-1 overflow-auto px-5 py-4 space-y-4">
        <CaptionedAudio
          aria-label="Rendered track audio"
          controls
          preload="metadata"
          src={trackAudioUrl(audioFilename)}
          captions={render.lyrics || undefined}
          className="w-full"
        />

        {onAnnotate && (
          <div key={render.id} className="space-y-2">
            <label htmlFor="track-take-title" className="block text-[10px] uppercase tracking-wider text-gray-500">Take name</label>
            <input
              id="track-take-title"
              defaultValue={render.title || ''}
              maxLength={TRACK_TITLE_MAX}
              onBlur={(event) => { if (event.target.value.trim() !== (render.title || '')) onAnnotate(render, { title: event.target.value.trim() }); }}
              className="w-full rounded border border-port-border bg-port-bg px-2.5 py-1.5 text-xs text-port-text"
            />
            <TrackTakeJudgement render={render} onAnnotate={(changes) => onAnnotate(render, changes)} />
          </div>
        )}

        {trackId && <TrackAudioAnalysis key={`${trackId}/${render.id}`} trackId={trackId} renderId={render.id} />}

        <div className="space-y-1.5">
          {sourceLabel ? (
            <MetaRow label="Source">
              {songHref
                ? <a href={songHref} target="_blank" rel="noreferrer" className="text-port-accent hover:underline">{`Imported from ${sourceLabel}`}</a>
                : `Imported from ${sourceLabel}`}
            </MetaRow>
          ) : null}
          {engine ? <MetaRow label="Engine">{engine}</MetaRow> : null}
          {modelId ? <MetaRow label="Model">{modelId}</MetaRow> : null}
          {durationSec ? <MetaRow label="Duration">{formatTimecode(durationSec)} ({durationSec}s)</MetaRow> : null}
          {createdAt ? <MetaRow label="Created">{timeAgo(createdAt)}</MetaRow> : null}
          <MetaRow label="File">{audioFilename}</MetaRow>
        </div>

        {prompt ? (
          <div>
            <div className="text-[10px] uppercase tracking-wider text-gray-500 mb-1">Prompt</div>
            <p className="text-xs text-gray-300 whitespace-pre-wrap break-words bg-port-bg border border-port-border rounded p-2.5">{prompt}</p>
          </div>
        ) : null}

        <SentPromptPanel prompt={render.authoredPrompt || prompt} sentPrompt={render.sentPrompt} additions={render.promptAdditions || []} />

        {typeof render.sentLyrics === 'string' && (
          <section aria-label="Lyrics sent to the model" className="text-xs space-y-1">
            <p className="text-gray-500">Lyrics sent to the model</p>
            <SentPromptPanel prompt={lyrics} sentPrompt={render.sentLyrics} additions={render.lyricAdditions || []} />
          </section>
        )}

        {lyrics ? (
          <div>
            <div className="text-[10px] uppercase tracking-wider text-gray-500 mb-1">Lyrics (conditioning)</div>
            <pre className="text-xs text-gray-300 whitespace-pre-wrap break-words bg-port-bg border border-port-border rounded p-2.5 font-mono max-h-48 overflow-auto">{lyrics}</pre>
          </div>
        ) : null}
      </div>

      <div ref={active ? useTakeRef : undefined} role="group" aria-label="Take actions" className="px-5 py-3 border-t border-port-border flex items-center justify-end gap-2 flex-wrap">
        {confirmingDelete && onDelete ? (
          <InlineConfirmRow
            className="w-full"
            question="Delete this render?"
            confirmText="Delete"
            confirmTitle="Remove from history (audio stays in the library)"
            autoFocus
            dismissOnEscape
            returnFocusRef={deleteRef}
            onConfirm={() => onDelete(render)}
            onCancel={() => setConfirmingDelete(false)}
          />
        ) : (<>
          {onDelete ? (
            <button
              ref={deleteRef}
              type="button"
              onClick={() => setConfirmingDelete(true)}
              className="mr-auto inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg text-port-error hover:bg-port-error/10 text-xs"
            >
              <Trash2 size={13} /> Delete
            </button>
          ) : null}
          <a
            href={trackAudioUrl(audioFilename)}
            download
            className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg bg-port-border hover:bg-port-border/70 text-white text-xs"
          >
            <Download size={13} /> Download
          </a>
          {onSelect && !active ? (
            <button
              ref={useTakeRef}
              type="button"
              onClick={() => onSelect(render)}
              className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg bg-port-success/20 hover:bg-port-success/40 text-port-success text-xs font-medium"
            >
              <CheckCircle2 size={13} /> Use this take
            </button>
          ) : null}
          {onRemix ? (
            <button
              type="button"
              onClick={() => onRemix(render)}
              className="port-studio-btn port-studio-btn-primary gap-1.5"
            >
              <Sparkles size={13} /> Remix
            </button>
          ) : null}
          {onSendToVideo ? (
            <button
              type="button"
              onClick={() => onSendToVideo(render)}
              className="port-btn port-btn-tint gap-1.5 px-3 py-1.5 rounded-lg text-xs font-medium"
            >
              <Film size={13} /> Audio → Video
            </button>
          ) : null}
        </>)}
      </div>
    </Modal>
  );
}
