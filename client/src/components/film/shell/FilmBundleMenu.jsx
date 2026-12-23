// The Film header's Export bundle popover: a preview download of the Writers Room film bundle.
import { useState } from 'react';
import { plural } from '../../../lib/formatters';
import BundleLocationChoice, { bundleDownloadHref } from '../../media/BundleLocationChoice.jsx';

export default function FilmBundleMenu({ workId, developmentCount, disabled }) {
  const [omitLocations, setOmitLocations] = useState(false);
  return (
    <details className="relative">
      <summary className="port-studio-btn cursor-pointer">Export bundle</summary>
      <div className="absolute right-0 z-30 mt-1 w-64 max-w-[calc(100vw-1rem)] rounded border border-port-border bg-port-card p-3 shadow-lg">
        <p className="mb-2 text-xs text-port-text-muted">Preview, not a full backup. Voice assets are not included; verify bindings after import. External links and pending requests are kept as inactive references.</p>
        {developmentCount > 0 && (
          <p role="status" className="mb-2 text-xs text-port-warning">
            {plural(developmentCount, 'Development file')} {developmentCount === 1 ? 'stays' : 'stay'} on this machine and {developmentCount === 1 ? 'is' : 'are'} not included. Download the originals you need from the Development panel.
          </p>
        )}
        <BundleLocationChoice checked={omitLocations} onChange={setOmitLocations} />
        <a className="port-studio-btn aria-disabled:opacity-50" aria-disabled={disabled}
          href={disabled ? undefined : bundleDownloadHref(`/api/writers-room/works/${encodeURIComponent(workId)}/film-bundle-stream`, omitLocations)}
          download="portos-film.zip">Download bundle (preview)</a>
      </div>
    </details>
  );
}
