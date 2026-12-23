import { useState } from 'react';
import { Download } from '../../icons';
import { checkMusicVideoBundle } from '../../../services/apiMusicVideo.js';
import { useLocalStorageBool } from '../../../hooks/useLocalStorageBool.js';
import { formatBytes } from '../../../lib/formatters.js';
import Banner from '../../ui/Banner.jsx';

const bundleHref = id => `/api/music-video/${encodeURIComponent(id)}/bundle-stream`;

// A real anchor click, so a large bundle streams to disk and the touch save sheet still intercepts it.
function startDownload(id) {
  const link = document.createElement('a');
  link.href = bundleHref(id);
  link.setAttribute('download', '');
  document.body.appendChild(link);
  link.click();
  link.remove();
}

/** Ask before downloading: a native download cannot show a refusal or what the bundle leaves out. */
export function useBundleExport(projectId) {
  const [result, setResult] = useState(null);
  const [checking, setChecking] = useState(null);
  const start = async () => {
    const id = projectId;
    setChecking(id);
    setResult(null);
    try {
      const { omitted, sizeBytes } = await checkMusicVideoBundle(id, { silent: true });
      setResult({ id, omitted, sizeBytes });
      if (!omitted.length) startDownload(id);
    } catch (error) {
      setResult({ id, error: error?.message || 'Could not check the project bundle' });
    } finally {
      setChecking(null);
    }
  };
  // An answer for a project no longer open is not shown.
  return { start, checking: checking === projectId, result: result?.id === projectId ? result : null, dismiss: () => setResult(null) };
}

export function BundleExportButton({ bundle, compact }) {
  return (
    <button type="button" className="port-studio-btn shrink-0 pointer-coarse:min-w-11" onClick={bundle.start} disabled={bundle.checking}
      title="Export project bundle (preview)">
      {compact && <Download size={15} aria-hidden="true" />}
      <span className={compact ? 'sr-only' : undefined}>Export project bundle (preview)</span>
    </button>
  );
}

const dismissButton = (onClick, label) => (
  <button type="button" onClick={onClick} className="min-h-[44px] rounded border border-port-border px-3 py-2 text-sm">{label}</button>
);

export function BundleExportNotice({ bundle }) {
  const { result, dismiss } = bundle;
  if (!result) return null;
  if (result.error) {
    return <Banner tone="error" size="md" title="This project cannot be exported" className="mb-4" actions={dismissButton(dismiss, 'Dismiss')}><p>{result.error}</p></Banner>;
  }
  const contents = `The bundle holds about ${formatBytes(result.sizeBytes)} of media. Phone clips in it keep the place where they were filmed.`;
  if (!result.omitted.length) {
    return <Banner tone="info" size="md" title="The bundle is downloading" className="mb-4" actions={dismissButton(dismiss, 'Dismiss')}><p>{contents}</p></Banner>;
  }
  return (
    <Banner tone="warning" size="md" title="The bundle leaves these out" className="mb-4" actions={dismissButton(dismiss, 'Cancel')}>
      <ul className="list-disc pl-5">{result.omitted.map(item => <li key={item}>{item}</li>)}</ul>
      <p className="mt-2">{contents}</p>
      <a className="port-studio-btn mt-2 inline-flex" href={bundleHref(result.id)} download>Download bundle</a>
    </Banner>
  );
}

/** What the imported project's bundle left out, shown until the director acknowledges it. */
export function ImportedOmissions({ project }) {
  const [seen, setSeen] = useLocalStorageBool(`mv-bundle-omitted-seen:${project.id}`);
  const omitted = project.bundleImport?.omitted;
  if (seen || !omitted?.length) return null;
  return (
    <Banner tone="info" size="md" title="Left out of the imported bundle" className="mb-4" actions={dismissButton(() => setSeen(true), 'Got it')}>
      <ul className="list-disc pl-5">{omitted.map(item => <li key={item}>{item}</li>)}</ul>
    </Banner>
  );
}
