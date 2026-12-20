import { Link } from '../../lib/router/index.js';

/**
 * The status strip the Image Gen and Video Gen forms show while the URL names a shot the
 * render is made for (Film or Music Video): what it is filed under, an "Open shot" link back
 * to it, and a clear button that drops the shot so the next render is filed without it.
 */
export default function ShotFilingChipShell({ children, openTo, clearLabel, onClear, disabled = false }) {
  return (
    <div role="status" className="flex min-w-0 flex-wrap items-center gap-2 rounded border border-port-border bg-port-bg/60 px-2 py-1 text-xs text-port-text-muted">
      <span className="min-w-0 break-words">{children}</span>
      <Link to={openTo} className="text-port-accent hover:underline">Open shot</Link>
      <button type="button" className="port-btn port-btn-secondary rounded min-h-[44px] px-2 pointer-fine:sm:min-h-0" disabled={disabled} onClick={onClear}>{clearLabel}</button>
    </div>
  );
}
