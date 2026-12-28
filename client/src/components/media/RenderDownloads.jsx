// Offer the exact MP4 named by the last render. Its history id is not a file name.
import { Link } from '../../lib/router/index.js';
import { assetDownloadUrl, supportsFileSharing } from '../../lib/standaloneDownload.js';

export default function RenderDownloads({ name, lastRender, stale = false }) {
  if (!lastRender?.historyId || !lastRender.filename) return null;
  const older = stale || lastRender.olderCut;
  const href = assetDownloadUrl(`/data/videos/${encodeURIComponent(lastRender.filename)}`);
  const filename = `${name}${older ? ' - older cut' : ''}.mp4`;
  const label = older ? 'Download older MP4' : 'Download MP4';
  return (
    <>
      <a className="port-studio-btn text-xs" href={href} download={filename} aria-label={`${label} of ${name}`}>{label}</a>
      {!older && (
        <Link className="port-btn port-btn-tint text-xs" to={`/media/publish/mp-${encodeURIComponent(lastRender.historyId)}`} aria-label={`Publish ${name}`}>Publish</Link>
      )}
      {!older && supportsFileSharing() && (
        <a className="port-studio-btn text-xs" href={href} download={filename} data-share-file aria-label={`Share MP4 of ${name}`}>Share MP4…</a>
      )}
    </>
  );
}
