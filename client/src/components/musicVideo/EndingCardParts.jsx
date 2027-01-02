import { useId } from 'react';
import { Play, RotateCcw, Square, X } from '../icons';
import FilmLookFrame from '../media/FilmLookFrame.jsx';

const PREVIEW_FPS = 24;

/** An ending's thumbnail on the board: `children` is its picture; the status is its run time after the song, or Off. */
export function EndingThumbnailButton({ open, onOpen, label, title, enabled, seconds, artClassName, children }) {
  const statusId = useId();
  return (
    <button type="button" aria-pressed={open} onClick={onOpen} aria-describedby={statusId} aria-label={label}
      className={`min-w-0 rounded border p-2 text-left ${open ? 'border-port-accent bg-port-accent/10' : 'border-dashed border-port-border bg-port-card'}`}>
      <span className={`flex aspect-video w-full flex-col items-center justify-center gap-1 rounded bg-black ${artClassName} ${enabled ? '' : 'opacity-50'}`}>
        {children}
      </span>
      <span className="mt-1 block truncate text-sm">{title}</span>
      <span id={statusId} className="block text-xs text-port-text-muted">
        {enabled
          ? <><span className="font-medium text-port-text">{seconds.toFixed(2)}s · </span>after the song</>
          : 'Off'}
      </span>
    </button>
  );
}

/**
 * An open ending on the board: a preview of `canvas` (with the project's film
 * look, as the render grades it) and its Play button, beside the editor in `children`.
 */
export function EndingCardFrame({ label, icon: Icon, title, closeLabel, onClose, filmLook, t, seconds, preview, canvas, children }) {
  const running = preview.active && preview.t < seconds;
  return (
    <section aria-label={label} className="space-y-2 rounded-lg border border-port-accent bg-port-card p-2">
      <div className="flex items-center justify-between gap-2">
        <h3 className="inline-flex min-w-0 items-center gap-1.5 text-sm font-medium">
          <Icon size={14} className="shrink-0 text-port-accent" aria-hidden="true" />
          <span className="truncate">{title}</span>
        </h3>
        <button type="button" onClick={onClose} aria-label={closeLabel}
          className="flex min-h-[44px] min-w-[44px] items-center justify-center rounded text-port-text-muted pointer-fine:sm:min-h-0 pointer-fine:sm:min-w-0 sm:p-1">
          <X size={16} aria-hidden="true" />
        </button>
      </div>
      <div className="grid gap-3 @2xl:grid-cols-[minmax(0,3fr)_minmax(0,2fr)]">
        <div className="space-y-1.5">
          <figure className="relative aspect-video w-full overflow-hidden rounded border border-port-border bg-black">
            <FilmLookFrame look={filmLook} frame={Math.round(t * PREVIEW_FPS)} playing={running} className="h-full w-full">
              {canvas}
            </FilmLookFrame>
          </figure>
          <button type="button" onClick={running ? preview.stop : preview.start}
            className="flex min-h-[44px] items-center gap-1 rounded border border-port-border px-2 text-xs pointer-fine:sm:min-h-0 sm:py-1">
            {running ? <><Square size={14} aria-hidden="true" /> Stop</>
              : preview.active ? <><RotateCcw size={14} aria-hidden="true" /> Replay</>
                : <><Play size={14} aria-hidden="true" /> Play {seconds}s</>}
          </button>
        </div>
        <div className="min-w-0 space-y-2">{children}</div>
      </div>
    </section>
  );
}
