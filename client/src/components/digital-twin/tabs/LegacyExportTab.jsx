import { useState, useEffect, useCallback, useRef } from 'react';
import { Download, Archive, RefreshCw, Package, AlertTriangle } from '../../icons';
import BrailleSpinner from '../../BrailleSpinner';
import { StackedCardsSkeleton } from '../../ui/TabSkeleton';
import { subscribeSocketEvent } from '../../../hooks/useSocketEvent';
import useSwapFocus from '../../../hooks/useSwapFocus.js';
import { getLegacyExportPreview, downloadLegacyExport } from '../../../services/apiDigitalTwin.js';
import toast from '../../ui/Toast';
import ListLoadError from '../../ui/ListLoadError';
import { downloadBlob } from '../../../lib/downloadBlob';
import { warnPdfTextSubstitutions } from '../../../lib/pdfDownload';
import { formatBytes } from '../../../lib/formatters';

// Legacy Bundle surface (#1432) — pick sections, preview stats, generate, and
// download the portable identity zip. The server foundation (#901 Phase 1)
// streams `Content-Disposition: attachment` and emits `legacy-export:*` socket
// events for per-section progress.

// Build the count summary line for a section's preview metadata. The server
// stamps each section with `{ label, present, included, ...counts }`; the
// counts are the remaining numeric keys (memories, stories, goals, …).
const META_KEYS = new Set(['label', 'present', 'included', 'source']);
function describeCounts(meta) {
  const parts = Object.entries(meta)
    .filter(([k, v]) => !META_KEYS.has(k) && typeof v === 'number' && v > 0)
    .map(([k, v]) => `${v} ${k}`);
  return parts.join(' · ');
}

export default function LegacyExportTab() {
  const [preview, setPreview] = useState(null);
  const [previewError, setPreviewError] = useState(null);
  const refreshRef = useSwapFocus(Boolean(previewError));
  // The sections the user could choose from so far.
  const offered = useRef([]);
  const [loading, setLoading] = useState(true);
  const [selected, setSelected] = useState([]);
  const [generating, setGenerating] = useState(false);
  const [includePdf, setIncludePdf] = useState(false);
  const [progress, setProgress] = useState(null);

  const loadPreview = useCallback(async () => {
    setLoading(true);
    setPreviewError(null);
    try {
      const data = await getLegacyExportPreview({ silent: true });
      setPreview(data);
      // A section that is new here starts selected; the others keep the user's choice.
      const present = Object.entries(data?.sections ?? {}).filter(([, m]) => m.present).map(([k]) => k);
      const before = offered.current;
      offered.current = present;
      setSelected(prev => present.filter(k => prev.includes(k) || !before.includes(k)));
    } catch (err) {
      // The last preview and the choices stay.
      setPreviewError(err);
      return false;
    } finally {
      setLoading(false);
    }
    return true;
  }, []);

  const refresh = async () => {
    if (await loadPreview()) toast.success('Sections refreshed');
  };

  useEffect(() => { loadPreview(); }, [loadPreview]);

  // Per-section progress from the server-side bundle build.
  useEffect(() => {
    const onProgress = (payload) => setProgress(payload || null);
    const onCompleted = () => setProgress(null);
    const stopExportProgress = subscribeSocketEvent('legacy-export:progress', onProgress);
    const stopExportCompleted = subscribeSocketEvent('legacy-export:completed', onCompleted);
    return () => {
      stopExportProgress();
      stopExportCompleted();
    };
  }, []);

  const toggleSection = (key) => {
    setSelected(prev => prev.includes(key) ? prev.filter(k => k !== key) : [...prev, key]);
  };

  const sections = preview?.sections ? Object.entries(preview.sections) : [];
  const presentSections = sections.filter(([, m]) => m.present);
  const unreadLabels = sections.filter(([, m]) => m.unread).map(([key, m]) => m.label || key);
  const selectedPresent = selected.filter(k => preview?.sections?.[k]?.present);
  const canGenerate = !generating && selectedPresent.length > 0;
  const phaseLabel = progress?.phase === 'gathered'
    ? 'Gathering sections…'
    : progress?.phase === 'pdf'
      ? `Rendering PDF portrait…${progress.pageCount ? ` (${progress.pageCount} pages)` : ''}`
      : 'Generating…';

  const handleGenerate = async () => {
    setGenerating(true);
    setProgress(null);
    // If every present section is selected, send no filter (server treats
    // omitted `sections` as "all") so a future section is included by default.
    const allPresent = selectedPresent.length === presentSections.length;
    const download = await downloadLegacyExport({ sections: allPresent ? null : selectedPresent, includePdf }, { silent: true })
      .catch((error) => {
        if (!error.toasted) toast.error(`Could not build legacy bundle: ${error.message}`);
        return null;
      });
    setGenerating(false);
    setProgress(null);
    if (!download) return;
    downloadBlob(download.blob, download.filename, 'application/zip');
    toast.success('Legacy bundle downloaded');
    warnPdfTextSubstitutions(download.textSubstitutions);
  };

  if (loading && !preview) {
    return <StackedCardsSkeleton label="Loading legacy export" cards={2} />;
  }

  return (
    <div className="max-w-2xl mx-auto space-y-4 sm:space-y-6">
      {/* Intro */}
      <div className="bg-port-card rounded-lg border border-port-border p-4">
        <div className="flex items-start gap-3">
          <Archive className="w-6 h-6 text-port-accent shrink-0 mt-0.5" />
          <div>
            <h2 className="font-semibold text-white">Legacy Bundle</h2>
            <p className="text-sm text-gray-400 mt-1">
              A portable, human-readable archive of your identity — Markdown + JSON for each
              section, zipped with a manifest. Pick what to include and download a time capsule
              you can keep, share, or hand on.
            </p>
          </div>
        </div>
      </div>

      {/* Section picker */}
      <div className="bg-port-card rounded-lg border border-port-border p-4">
        <div className="flex items-center justify-between mb-4">
          <h2 className="font-semibold text-white">Sections ({selectedPresent.length})</h2>
          <button
            ref={refreshRef}
            onClick={refresh}
            className="flex items-center gap-1.5 text-xs py-1 px-2 min-h-[32px] text-gray-400 hover:text-white"
            title="Re-scan sections"
          >
            <RefreshCw size={14} className={loading ? 'animate-spin' : ''} /> Refresh
          </button>
        </div>

        {previewError && (
          <ListLoadError what="legacy bundle sections" error={previewError} onRetry={loadPreview} className="mb-4" />
        )}
        {unreadLabels.length > 0 && (
          <p role="alert" className="mb-4 flex items-start gap-2 rounded border border-port-warning/40 bg-port-warning/10 p-2.5 text-xs text-port-warning">
            <AlertTriangle size={14} className="shrink-0 mt-0.5" aria-hidden="true" />
            <span>Not everything could be read: {unreadLabels.join(', ')}. A bundle made now misses that data. Refresh to try again.</span>
          </p>
        )}
        {/* A failed read is not "no identity data". */}
        {preview && (presentSections.length === 0 ? unreadLabels.length === 0 && (
          <p className="text-sm text-gray-500 py-4 text-center">
            No identity data available yet — build out your Digital Twin to populate the bundle.
          </p>
        ) : (
          <div className="space-y-1">
            {presentSections.map(([key, meta]) => {
              const counts = describeCounts(meta);
              return (
                <label
                  key={key}
                  htmlFor={`legacy-section-${key}`}
                  className="flex items-center gap-3 p-2 min-h-[44px] rounded hover:bg-port-border cursor-pointer"
                >
                  <input
                    id={`legacy-section-${key}`}
                    type="checkbox"
                    checked={selected.includes(key)}
                    onChange={() => toggleSection(key)}
                    className="w-5 h-5 rounded border-port-border bg-port-bg text-port-accent focus:ring-port-accent"
                  />
                  <div className="flex-1 min-w-0">
                    <div className="text-sm text-white">{meta.label || key}</div>
                    {counts && <div className="text-xs text-gray-500">{counts}</div>}
                  </div>
                </label>
              );
            })}
          </div>
        ))}

        {/* Estimated size */}
        {preview && (
          <div className="mt-4 pt-4 border-t border-port-border flex items-center gap-2 text-xs text-gray-500">
            <Package size={14} />
            <span>
              ~{preview.fileCount} files
              {preview.estimatedBytes != null && ` · ${formatBytes(preview.estimatedBytes)} (full bundle)`}
            </span>
          </div>
        )}

        {/* Large-bundle warning — the server flags an estimate over its soft cap
            (it never truncates; the zip itself is compressed and smaller). The
            status wrapper stays mounted so the warning's arrival is announced. */}
        <div role="status">
          {preview?.sizeWarning && (
            <div className="mt-3 flex items-start gap-2 rounded border border-port-warning/40 bg-port-warning/10 p-2.5 text-xs text-port-warning">
              <AlertTriangle size={14} className="shrink-0 mt-0.5" aria-hidden="true" />
              <span>
                Large bundle — about {formatBytes(preview.sizeWarning.estimatedBytes)} of identity data
                {preview.sizeWarning.largestSection && `, mostly from “${preview.sizeWarning.largestSection}”`}.
                The download is compressed and smaller; deselect sections you don't need to trim it.
              </span>
            </div>
          )}
        </div>
      </div>

      {/* Optional rendered portrait */}
      <label
        htmlFor="legacy-include-pdf"
        className="flex items-center gap-3 p-2 min-h-[44px] rounded border border-port-border cursor-pointer"
      >
        <input
          id="legacy-include-pdf"
          type="checkbox"
          checked={includePdf}
          onChange={(event) => setIncludePdf(event.target.checked)}
          disabled={generating}
          className="w-5 h-5 rounded border-port-border bg-port-bg text-port-accent focus:ring-port-accent"
        />
        <span className="text-sm text-white">Include PDF portrait (legacy-portrait.pdf)</span>
      </label>

      {/* Generate — the button's own text changes while disabled, which screen
          readers don't announce, so a persistent polite live region mirrors
          each build phase (it must stay mounted to announce its first change). */}
      <p role="status" aria-live="polite" className="sr-only">
        {generating ? phaseLabel : ''}
      </p>
      <button
        onClick={handleGenerate}
        disabled={!canGenerate}
        className="port-btn port-btn-primary w-full flex gap-2 min-h-[48px] px-6 py-3"
      >
        {generating ? (
          <>
            <BrailleSpinner />
            {phaseLabel}
          </>
        ) : (
          <>
            <Download className="w-5 h-5" />
            Generate &amp; Download
          </>
        )}
      </button>
    </div>
  );
}
