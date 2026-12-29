import { useState, useRef, useEffect } from 'react';
import { Upload, Loader2, CheckCircle2 } from '../icons';
import toast from '../ui/Toast';
import FilePickerButton from '../ui/FilePickerButton';
import { formatDateNumeric } from '../../lib/formatters';

// Shared bulk-backfill importer panel for the timeline (#2160). Two-step flow:
// pick a file → preview (parse-only, no write) → confirm import. The import is
// idempotent server-side, so re-importing the same or overlapping export never
// double-counts. Collapsed by default so it stays out of the way of the day
// timeline; `onImported` lets the page refresh once events are added or updated.
//
// Source-specific bits are props so each source (Spotify, Takeout location, …)
// is a thin wrapper around this one seam:
//   icon         — lucide icon component for the toggle header
//   title        — header label ("Import Spotify history")
//   noun         — the record noun, singular ("play", "visit") for button/toasts
//   help         — JSX help text (where to get the export)
//   importFn     — (file, { preview, silent }) => Promise<result>
//   renderPreview— (summary) => JSX for the preview details block
//   accept       — file-input accept list; defaults to ZIP/JSON. A source that
//                  also takes another single-file shape (e.g. Discord's older
//                  `messages.csv`) widens it so the OS file picker doesn't hide
//                  a file the server would actually accept.
//   controls     — optional JSX rendered under the help text for source-specific
//                  inputs (e.g. WhatsApp's "your name"). Given `{ disabled }` so
//                  the input greys out while a request is in flight.
//   importOptions— optional extra options spread into every importFn call (both
//                  preview and import), so a control's value reaches the server.
//                  Changing it invalidates a stale preview so counts can't lie.
//   canImport    — optional (preview) => boolean gating the Import button, for a
//                  source whose preview needs a user decision first. renderPreview
//                  also receives the full preview response as its 2nd argument.
//   hideFilePicker — optional boolean for path-based sources that don't upload a
//                  browser File (e.g. Gmail .mbox); hides FilePickerButton, renders
//                  the Preview/Import row whenever `!result`, and passes `null` as
//                  the first argument to `importFn`.
//   canPreview   — optional boolean (default true) gating Preview in path mode (or
//                  alongside a selected file).
const DEFAULT_ACCEPT = '.zip,.json,application/zip,application/json';
export default function ActivityImportPanel({
  icon: Icon,
  title,
  noun,
  help,
  importFn,
  renderPreview,
  onImported,
  accept = DEFAULT_ACCEPT,
  controls,
  importOptions,
  canImport,
  hideFilePicker = false,
  canPreview = true,
}) {
  const [open, setOpen] = useState(false);
  const [file, setFile] = useState(null);
  const [busy, setBusy] = useState(false);
  const [preview, setPreview] = useState(null);
  const [result, setResult] = useState(null);
  // Monotonic request id — a response only applies if it's still the latest
  // request, so swapping the file or editing options mid-flight can't let a
  // stale response land on the new selection.
  const reqIdRef = useRef(0);

  const reset = () => { reqIdRef.current += 1; setBusy(false); setFile(null); setPreview(null); setResult(null); };

  // A control (e.g. WhatsApp's "your name" or Gmail's local path) changing
  // after a preview would make the shown counts stale — invalidate any
  // in-flight response and clear the preview so the user re-previews with the
  // new option before importing.
  const optionsKey = JSON.stringify(importOptions ?? null);
  useEffect(() => {
    reqIdRef.current += 1;
    setBusy(false);
    setPreview(null);
    setResult(null);
  }, [optionsKey]);

  const pickFile = (e) => {
    const next = e.target.files?.[0] || null;
    reqIdRef.current += 1; // invalidate any in-flight response for the old file
    setBusy(false);
    setFile(next);
    setPreview(null);
    setResult(null);
  };

  const canRun = (hideFilePicker || Boolean(file)) && Boolean(canPreview) && !busy;

  const run = (dryRun) => {
    if (!canRun) return;
    const rid = ++reqIdRef.current;
    setBusy(true);
    if (dryRun) setResult(null);
    importFn(hideFilePicker ? null : file, { preview: dryRun, silent: true, ...importOptions })
      .then((res) => {
        if (rid !== reqIdRef.current) return;
        if (dryRun) {
          setPreview(res);
          if (!res.mapped) {
            toast.error(`No ${noun} records found ${hideFilePicker ? 'at that path' : 'in that file'}.`);
          }
        } else {
          setResult(res);
          toast.success(`Imported ${res.recorded} ${noun}(s) (${res.skipped} already present).`);
          if (res.recorded > 0) onImported?.();
        }
      })
      .catch((err) => { if (rid === reqIdRef.current) toast.error(`${dryRun ? 'Preview' : 'Import'} failed: ${err.message}`); })
      .finally(() => { if (rid === reqIdRef.current) setBusy(false); });
  };

  return (
    <div className="rounded border border-port-border bg-port-card">
      <button
        type="button"
        onClick={() => setOpen((v) => !v)}
        className="flex w-full items-center gap-2 px-3 py-2 text-left text-sm text-gray-300 hover:text-gray-100"
        aria-expanded={open}
      >
        <Icon size={16} className="text-port-accent" />
        <span className="font-medium">{title}</span>
        <span className="ml-auto text-xs text-gray-500">{open ? 'Hide' : 'Backfill'}</span>
      </button>

      {open && (
        <div className="flex flex-col gap-3 border-t border-port-border p-3">
          <p className="text-xs text-gray-500">{help}</p>

          {typeof controls === 'function' ? controls({ disabled: busy }) : controls}

          {!hideFilePicker && (
            <div className="flex flex-wrap items-center gap-2">
              <FilePickerButton
                accept={accept}
                onChange={pickFile}
                disabled={busy}
                className="inline-flex items-center gap-2 rounded border border-port-border bg-port-bg px-3 py-1.5 text-sm text-gray-200 hover:border-port-accent"
              >
                <Upload size={14} />
                <span>{file ? 'Change file' : 'Choose file'}</span>
              </FilePickerButton>
              {file && <span className="truncate text-xs text-gray-400">{file.name}</span>}
            </div>
          )}

          {(hideFilePicker || file) && !result && (
            <div className="flex flex-wrap gap-2">
              <button
                type="button"
                onClick={() => run(true)}
                disabled={!canRun}
                className="inline-flex items-center gap-2 rounded border border-port-border bg-port-bg px-3 py-1.5 text-sm hover:border-port-accent disabled:opacity-40"
              >
                {busy && !preview ? <Loader2 size={14} className="animate-spin" /> : null}
                Preview
              </button>
              {preview && preview.mapped > 0 && (canImport ? canImport(preview) : true) && (
                <button
                  type="button"
                  onClick={() => run(false)}
                  disabled={busy}
                  className="port-btn port-btn-primary gap-2"
                >
                  {busy && preview ? <Loader2 size={14} className="animate-spin" /> : null}
                  Import {preview.mapped} {noun}{preview.mapped === 1 ? '' : 's'}
                </button>
              )}
            </div>
          )}

          {preview && !result && (
            <div className="rounded border border-port-border bg-port-bg p-3 text-xs text-gray-400">
              <div className="mb-1 font-medium text-gray-300">Preview</div>
              {renderPreview(preview.summary, preview)}
            </div>
          )}

          {result && (
            <div className="rounded border border-port-success/40 bg-port-bg p-3 text-xs text-gray-300">
              <div className="mb-1 flex items-center gap-2 font-medium text-port-success">
                <CheckCircle2 size={14} /> Import complete
              </div>
              <div>{result.recorded} {noun}(s) imported, {result.skipped} already present.</div>
              <button
                type="button"
                onClick={reset}
                className="mt-2 rounded border border-port-border px-2 py-1 text-gray-300 hover:border-port-accent"
              >
                Import another
              </button>
            </div>
          )}
        </div>
      )}
    </div>
  );
}

// Shared preview helper: render a date range like "1/2/2023 — 4/5/2024" (or a
// single date when from === to), or null when either bound is missing.
export function dateRangeLabel(from, to) {
  if (!from || !to) return null;
  const f = formatDateNumeric(from);
  const t = formatDateNumeric(to);
  return f === t ? f : `${f} — ${t}`;
}
