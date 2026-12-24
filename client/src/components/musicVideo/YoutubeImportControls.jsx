import { Download, X } from '../icons';
import TrackImportStatus from '../music/TrackImportStatus.jsx';

// The URL input + Import/Cancel button pairing, and the line saying what the import does, for a useMusicVideoYoutubeImport
// slot (a YouTube video or a Suno song link) — shared by the create form (full-size) and the detail view's
// track-change row (compact). Both parents are flex-wrap rows. #1945
export default function YoutubeImportControls({ id, url, onUrlChange, job, onStart, compact = false, disabled = false }) {
  const size = compact ? 12 : 13;
  const py = compact ? 'py-1' : 'py-1.5';
  const btnExtra = compact ? 'min-h-[44px] pointer-fine:sm:min-h-0' : 'text-xs whitespace-nowrap min-h-[44px] pointer-fine:sm:min-h-0';
  return (
    <>
      <input
        id={id} type="url" value={url} onChange={onUrlChange} disabled={job.active || disabled}
        // The create form's usage sits inside a <form onSubmit={handleCreate}>
        // — without this, Enter (the natural gesture after pasting a URL)
        // submits the form (creating a track-less project) instead of
        // starting the import. Harmless on the detail view's usage, which
        // isn't inside a <form>.
        onKeyDown={(e) => { if (e.key === 'Enter') { e.preventDefault(); if (url.trim()) onStart(); } }}
        placeholder="Paste a YouTube or Suno link…" aria-label="Import audio from a YouTube or Suno link"
        className={`${compact ? 'flex-1 min-w-[160px]' : 'flex-1 min-w-0'} bg-port-bg border border-port-border rounded px-2 ${py} text-sm disabled:opacity-50 min-h-[44px] pointer-fine:sm:min-h-0`}
      />
      {job.active ? (
        <button type="button" onClick={job.cancel}
          className={`flex items-center gap-1 bg-port-bg border border-port-border rounded px-2 ${py} ${btnExtra}`}>
          <X size={size} aria-hidden="true" /> Cancel
        </button>
      ) : (
        <button type="button" onClick={onStart} disabled={!url.trim() || disabled}
          title="Import this song's audio as a track"
          className={`flex items-center gap-1 bg-port-bg border border-port-border rounded px-2 ${py} ${btnExtra} disabled:opacity-50`}>
          <Download size={size} /> Import
        </button>
      )}
      <TrackImportStatus job={job} className="basis-full text-xs" />
    </>
  );
}
