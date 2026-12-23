// The Film header's Export bundle popover: a preview download of the Writers Room film bundle.
import { plural } from '../../../lib/formatters';

export default function FilmBundleMenu({ workId, developmentCount, disabled }) {
  return (
    <details className="relative">
      <summary className="port-studio-btn cursor-pointer">Export bundle</summary>
      <div className="absolute right-0 z-30 mt-1 w-64 max-w-[calc(100vw-1rem)] rounded border border-port-border bg-port-card p-3 shadow-lg">
        <p className="mb-2 text-xs text-port-text-muted">Preview, not a full backup. Voice assets are not included; verify bindings after import. External links and pending requests are kept as inactive references. Phone clips keep the place where they were filmed.</p>
        {developmentCount > 0 && (
          <p role="status" className="mb-2 text-xs text-port-warning">
            {plural(developmentCount, 'Development file')} {developmentCount === 1 ? 'stays' : 'stay'} on this machine and {developmentCount === 1 ? 'is' : 'are'} not included. Download the originals you need from the Development panel.
          </p>
        )}
        <a className="port-studio-btn aria-disabled:opacity-50" aria-disabled={disabled}
          href={disabled ? undefined : `/api/writers-room/works/${encodeURIComponent(workId)}/film-bundle-stream`}
          download="portos-film.zip">Download bundle (preview)</a>
      </div>
    </details>
  );
}
