import { Redo2 } from '../icons';
import { isMac, modKey } from '../../lib/platform.js';

// The toolbar's Redo, beside Undo. It stays focusable when there is nothing to redo, so the keyboard does not lose its place.
export default function VideoTimelineRedoButton({ history: { redoCount, redoLabel, redo } }) {
  const keys = isMac ? `${modKey}+Shift+Z` : `${modKey}+Shift+Z or ${modKey}+Y`;
  return (
    <button
      type="button"
      onClick={() => redo()}
      aria-disabled={redoCount === 0 || undefined}
      title={redoLabel ? `Redo ${redoLabel} (${keys})` : 'Nothing to redo'}
      aria-label={redoLabel ? `Redo ${redoLabel}` : 'Redo'}
      className="flex items-center justify-center gap-1.5 px-2 py-1.5 text-xs text-port-text-muted hover:text-port-text border border-port-border rounded-md hover:bg-port-border/50 aria-disabled:opacity-40 aria-disabled:cursor-not-allowed pointer-coarse:min-h-11 pointer-coarse:min-w-11"
    >
      <Redo2 className="w-3.5 h-3.5" aria-hidden="true" /> <span className="hidden sm:inline">Redo</span>
    </button>
  );
}
