import { useEffect, useState } from 'react';
import { FileArchive } from '../icons';
import MarkdownOutput from '../cos/MarkdownOutput.jsx';
import DevArtifactImageZoom from '../devArtifacts/DevArtifactImageZoom.jsx';
import { musicVideoDevArtifactAdapter } from '../devArtifacts/devArtifactAdapter.js';

/**
 * Pin the served version and check availability before embedding a sandboxed
 * file. `adapter` (devArtifactAdapter.js) picks the owner's file route; without
 * one this is a Music Video project's file. HTML only ever runs in an
 * opaque-origin sandboxed frame; SVG is only an `<img>`; Markdown rendered by
 * an adapter goes through MarkdownOutput, which never interprets HTML and is
 * told not to load images (a file must not reach the network from PortOS).
 */
export default function DevArtifactPreview({ projectId, artifact, version = artifact.version, onReady, adapter = null }) {
  const owner = adapter || musicVideoDevArtifactAdapter(projectId);
  const entry = (artifact.versions || []).find(v => v.version === version) || artifact;
  const mimeType = entry.mimeType || artifact.mimeType;
  const url = owner.fileUrl(artifact.id, version);
  const renderMarkdown = owner.markdown === 'render' && mimeType === 'text/markdown';
  const [response, setResponse] = useState(null);
  useEffect(() => {
    let active = true;
    fetch(url, { method: renderMarkdown ? 'GET' : 'HEAD' })
      .then(async result => {
        const text = renderMarkdown && result.ok ? await result.text() : null;
        if (active) setResponse({ url, available: result.ok, text });
      })
      .catch(() => { if (active) setResponse({ url, available: false }); });
    return () => { active = false; };
  }, [url, renderMarkdown]);
  if (response?.url !== url) return <p role="status">Loading review asset…</p>;
  if (!response.available) return <p role="alert">This review asset could not be loaded. Restore or select an available Development file before approving.</p>;
  const title = `${artifact.title} v${version || 1}`;
  const fail = () => { onReady?.(false); setResponse({ url, available: false }); };
  const props = { onLoad: () => onReady?.(true), onError: fail, className: 'w-full min-w-0 rounded border border-port-border' };
  if (mimeType === 'application/zip') {
    return (
      <div className="flex flex-col items-center gap-3 rounded border border-port-border bg-port-bg p-6 text-center text-sm">
        <FileArchive size={32} aria-hidden="true" className="text-port-text-muted" />
        <p className="break-words max-w-full font-medium">{title}</p>
        <p className="text-port-text-muted">Download the ZIP to inspect the files in their original folders.</p>
        <a href={owner.fileUrl(artifact.id, version, { download: true })} download data-native-download className="port-btn port-btn-primary">
          Download ZIP v{version}
        </a>
      </div>
    );
  }
  if (renderMarkdown) {
    return (
      <article aria-label={title} className="min-w-0 max-h-[calc(100vh-11rem)] overflow-auto rounded border border-port-border bg-port-bg p-3 text-sm">
        <MarkdownOutput content={response.text} allowImages={false} />
      </article>
    );
  }
  if (mimeType?.startsWith('image/')) {
    return owner.zoomableImages
      ? <DevArtifactImageZoom src={url} alt={title} onLoad={() => onReady?.(true)} onError={fail} />
      : <img {...props} src={url} alt={title} />;
  }
  if (mimeType?.startsWith('video/')) return <video {...props} onLoadedData={() => onReady?.(true)} src={url} controls playsInline preload="metadata" aria-label={title} />;
  return <iframe {...props} key={url} src={url} title={title} sandbox="allow-scripts" referrerPolicy="no-referrer" className={`${props.className} h-[calc(100vh-11rem)] min-h-[24rem] bg-white`} />;
}
