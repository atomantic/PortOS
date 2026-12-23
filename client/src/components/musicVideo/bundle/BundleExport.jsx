import { useState } from 'react';
import { Download } from '../../icons';
import { checkMusicVideoBundle } from '../../../services/apiMusicVideo.js';
import { useLocalStorageBool } from '../../../hooks/useLocalStorageBool.js';
import { formatBytes } from '../../../lib/formatters.js';
import BundleLocationChoice, { bundleDownloadHref } from '../../media/BundleLocationChoice.jsx';
import Banner from '../../ui/Banner.jsx';

// The project header below pulls itself up by the page padding and would cover the notice's bottom edge.
const NOTICE_GAP = 'mb-5 md:mb-8';

const bundleHref = id => `/api/music-video/${encodeURIComponent(id)}/bundle-stream`;

/** Ask before the download: a native download cannot show a refusal, what the bundle leaves out, or the location choice. */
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

function BundleDownload({ result: { id, omitted, sizeBytes }, dismiss }) {
  const [omitLocations, setOmitLocations] = useState(false);
  return (
    <Banner tone={omitted.length ? 'warning' : 'info'} size="md" title={omitted.length ? 'The bundle leaves these out' : 'The bundle is ready to download'}
      className={NOTICE_GAP} actions={dismissButton(dismiss, 'Close')}>
      {omitted.length > 0 && <ul className="mb-2 list-disc pl-5">{omitted.map(item => <li key={item}>{item}</li>)}</ul>}
      <p>The bundle holds about {formatBytes(sizeBytes)} of media.</p>
      <BundleLocationChoice checked={omitLocations} onChange={setOmitLocations} />
      <a className="port-studio-btn mt-1 inline-flex" href={bundleDownloadHref(bundleHref(id), omitLocations)} download>Download bundle</a>
    </Banner>
  );
}

export function BundleExportNotice({ bundle }) {
  const { result, dismiss } = bundle;
  if (!result) return null;
  if (result.error) {
    return <Banner tone="error" size="md" title="This project cannot be exported" className={NOTICE_GAP} actions={dismissButton(dismiss, 'Dismiss')}><p>{result.error}</p></Banner>;
  }
  return <BundleDownload result={result} dismiss={dismiss} />;
}

/** What the imported project's bundle left out, shown until the director acknowledges it. */
export function ImportedOmissions({ project }) {
  const [seen, setSeen] = useLocalStorageBool(`mv-bundle-omitted-seen:${project.id}`);
  const omitted = project.bundleImport?.omitted;
  if (seen || !omitted?.length) return null;
  return (
    <Banner tone="info" size="md" title="Left out of the imported bundle" className={NOTICE_GAP} actions={dismissButton(() => setSeen(true), 'Got it')}>
      <ul className="list-disc pl-5">{omitted.map(item => <li key={item}>{item}</li>)}</ul>
    </Banner>
  );
}
