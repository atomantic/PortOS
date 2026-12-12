/**
 * Print setup shared by the board/card game studio and the deck designer: paper and bleed settings, a ready-to-print checklist, a sheet preview and the PDF download.
 *
 * The caller passes a print description (the same shape the server's PDF
 * builder takes, built by the same pure function), so the sheet counts and
 * the preview here are the sheets the PDF will contain. Settings live in the
 * parent so the download and the preview read one set of values.
 */

import { useMemo, useRef, useState } from 'react';
import { AlertTriangle, CheckCircle2, Download } from '../icons';
import toast from '../ui/Toast';
import { downloadBlob } from '../../lib/downloadBlob';
import { warnPdfTextSubstitutions } from '../../lib/pdfDownload';
import useMounted from '../../hooks/useMounted';
import {
  PRINT_CARD_TRIMS, PRINT_COPIES_MAX, PRINT_DEFAULTS, PRINT_LARGE_MODE, PRINT_PAPERS, PRINT_PAPER_IDS, PRINT_PRESETS, printDuplexFlip,
  printGridCell, printGridLayout, printGridPages, printHasBacks, printReadiness, printRunCount, printRunSlots, printTileLayout,
} from '../../lib/printLayout.js';

const INPUT = 'w-full min-h-[44px] rounded-lg border border-port-border bg-port-bg px-3 py-2 text-sm text-white';
const CHECKBOX_LABEL = 'inline-flex min-h-[44px] items-center gap-2 text-sm text-gray-300';
const image = (ref) => (ref ? `/data/images/${encodeURIComponent(ref)}` : null);
const MAX_NAMES = 6;
const names = (list) => (list.length > MAX_NAMES ? `${list.slice(0, MAX_NAMES).join(', ')} and ${list.length - MAX_NAMES} more` : list.join(', '));

/** The query string form of print settings, as the `print.pdf` routes read it. */
export function printQuery(settings) {
  const flag = (v) => (v ? '1' : '0');
  return {
    paper: settings.paper,
    bleed: String(settings.bleedMm),
    margin: String(settings.marginMm),
    cropMarks: flag(settings.cropMarks),
    backs: flag(settings.backs),
    large: settings.largeMode,
    approvedOnly: flag(settings.approvedOnly),
    ...(settings.rulebook !== undefined ? { rulebook: flag(settings.rulebook) } : {}),
    ...(settings.trim ? { trim: settings.trim } : {}),
  };
}

// One sheet drawn to scale: each piece at its cell, its art filling the bleed box.
function SheetPreview({ layout, items, back = false, label }) {
  return (
    <figure className="min-w-0">
      <div
        className="relative w-full overflow-hidden rounded bg-white shadow"
        style={{ aspectRatio: `${layout.pageWidthMm} / ${layout.pageHeightMm}` }}
      >
        {items.map((item, i) => {
          const cell = printGridCell(layout, i, { mirror: back });
          const src = image(back ? item.backImageRef : item.imageRef);
          const pct = (mm, of) => `${(mm / of) * 100}%`;
          return (
            <div
              // Copies of one piece share an id; the slot index is the identity.
              key={i}
              className="absolute overflow-hidden border border-dashed border-gray-300 bg-gray-100"
              style={{
                left: pct(cell.bleed.x, layout.pageWidthMm),
                top: pct(cell.bleed.y, layout.pageHeightMm),
                width: pct(cell.bleed.width, layout.pageWidthMm),
                height: pct(cell.bleed.height, layout.pageHeightMm),
              }}
              title={item.name}
            >
              {src ? <img src={src} alt="" loading="lazy" className="h-full w-full object-cover" /> : (
                <span className="block p-0.5 text-[8px] leading-tight text-gray-500 break-words">{back ? '' : item.name}</span>
              )}
            </div>
          );
        })}
      </div>
      <figcaption className="mt-1 text-xs text-gray-500">{label}</figcaption>
    </figure>
  );
}

function SectionPlan({ section, settings }) {
  const total = printRunCount(section.items);
  const layout = printGridLayout({ trimWidthMm: section.widthMm, trimHeightMm: section.heightMm, paper: settings.paper, bleedMm: settings.bleedMm, marginMm: settings.marginMm });
  if (!layout) {
    const tiling = printTileLayout({
      widthMm: section.widthMm, heightMm: section.heightMm, paper: settings.paper, marginMm: settings.marginMm, overlapMm: settings.overlapMm ?? PRINT_DEFAULTS.overlapMm,
    });
    return (
      <div className="rounded-lg border border-port-border p-3">
        <div className="font-medium text-white break-words">{section.label}</div>
        <p className="mt-1 text-sm text-gray-400">
          {total} × larger than the paper —{' '}
          {settings.largeMode === PRINT_LARGE_MODE.SINGLE
            ? 'each prints on one oversize page (trim plus bleed) for a print shop.'
            : tiling.tooMany
              ? 'too large to tile onto this paper. Choose a larger sheet or one oversize page.'
              : `each tiles across ${tiling.tiles.length} sheets (${tiling.rows} × ${tiling.cols}) that overlap ${tiling.overlapMm} mm for trimming and taping.`}
        </p>
      </div>
    );
  }
  const sheets = printGridPages(layout, total);
  const hasBacks = settings.backs && printHasBacks(section);
  const first = printRunSlots(section.items, layout.perPage);
  return (
    <div className="space-y-3 rounded-lg border border-port-border p-3">
      <div>
        <div className="font-medium text-white break-words">{section.label}</div>
        <p className="mt-1 text-sm text-gray-400">
          {total} to print · {layout.perPage} per {PRINT_PAPERS[settings.paper]?.label || ''} sheet{layout.landscape ? ' (landscape)' : ''} · {sheets} sheet{sheets === 1 ? '' : 's'}
          {hasBacks ? `, each followed by its back — print double-sided and ${printDuplexFlip(layout)}` : ''}
        </p>
      </div>
      <div className="grid max-w-xl grid-cols-2 gap-3">
        <SheetPreview layout={layout} items={first} label="Sheet 1 front" />
        {hasBacks ? <SheetPreview layout={layout} items={first} back label="Sheet 1 back" /> : null}
      </div>
    </div>
  );
}

function Check({ ok, children }) {
  const Icon = ok ? CheckCircle2 : AlertTriangle;
  return (
    <li className="flex items-start gap-2 text-sm">
      <Icon className={`mt-0.5 h-4 w-4 shrink-0 ${ok ? 'text-port-success' : 'text-port-warning'}`} aria-hidden="true" />
      <span className={`min-w-0 break-words ${ok ? 'text-gray-300' : 'text-gray-200'}`}>{children}</span>
    </li>
  );
}

/**
 * @param {object} props
 * @param {string} props.idPrefix — unique prefix for form control ids
 * @param {object} props.description — print description (sections, rulebook)
 * @param {object} props.settings / props.onChange — controlled print settings
 * @param {Array<{ ok: boolean, text: string }>} [props.checks] — caller-specific checklist lines (approvals)
 * @param {boolean} [props.showRulebook] — offer the rulebook toggle
 * @param {boolean} [props.showTrim] — offer the standard card trims (decks)
 * @param {(query: object) => Promise<{ blob, filename }>} props.download
 */
export default function PrintSetupPanel({ idPrefix, description, settings, onChange, checks = [], showRulebook = false, showTrim = false, download }) {
  const [downloading, setDownloading] = useState(false);
  const mounted = useMounted();
  const runLock = useRef(false);
  const readiness = useMemo(() => printReadiness(description), [description]);
  const set = (patch) => onChange({ ...settings, ...patch });
  const preset = Object.entries(PRINT_PRESETS).find(([, p]) => p.bleedMm === settings.bleedMm && p.marginMm === settings.marginMm)?.[0] || '';
  const pieces = (description.sections || []).reduce((n, s) => n + (s.items?.length || 0), 0);
  const largeSections = description.sections.filter((s) => !printGridLayout({ trimWidthMm: s.widthMm, trimHeightMm: s.heightMm, paper: settings.paper, bleedMm: settings.bleedMm, marginMm: settings.marginMm }));
  const anyLarge = largeSections.length > 0;
  const oversizedWithBacks = settings.backs && largeSections.some(printHasBacks);
  const duplex = settings.backs && description.sections.some(printHasBacks);
  const rulebookSections = (description.rulebook || []).filter((s) => s.title || s.body).length;
  const hasPrintableContent = pieces > 0 || rulebookSections > 0;

  const run = async () => {
    if (runLock.current) return;
    runLock.current = true;
    setDownloading(true);
    const file = await download(printQuery(settings)).catch((err) => { toast.error(`Print PDF failed: ${err.message}`); return null; });
    runLock.current = false;
    // The file was requested; save it even if the panel has since unmounted.
    // Only the busy flag is component state.
    if (mounted.current) setDownloading(false);
    if (file) {
      downloadBlob(file.blob, file.filename, 'application/pdf');
      warnPdfTextSubstitutions(file.textSubstitutions);
      const { unreadableArt, shortenedText } = file.printWarnings || {};
      if (unreadableArt?.total > 0) {
        toast.warning(`Some artwork could not print: ${names(unreadableArt.examples)}.`);
      }
      if (shortenedText?.total > 0) {
        toast.warning(`Some labels or rules text did not fit: ${names(shortenedText.examples)}.`);
      }
    }
  };

  return (
    <div className="space-y-4">
      <section className="space-y-3 rounded-xl border border-port-border bg-port-card p-4" aria-labelledby={`${idPrefix}-setup`}>
        <h2 id={`${idPrefix}-setup`} className="font-semibold text-white">Print setup</h2>
        <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-4">
          <div className="min-w-0">
            <label htmlFor={`${idPrefix}-paper`} className="mb-1 block text-xs text-gray-400">Paper</label>
            <select id={`${idPrefix}-paper`} value={settings.paper} onChange={(e) => set({ paper: e.target.value })} className={INPUT}>
              {PRINT_PAPER_IDS.map((id) => <option key={id} value={id}>{PRINT_PAPERS[id].label}</option>)}
            </select>
          </div>
          <div className="min-w-0">
            <label htmlFor={`${idPrefix}-preset`} className="mb-1 block text-xs text-gray-400">Printing on</label>
            <select
              id={`${idPrefix}-preset`}
              value={preset}
              onChange={(e) => { const p = PRINT_PRESETS[e.target.value]; if (p) set({ bleedMm: p.bleedMm, marginMm: p.marginMm }); }}
              className={INPUT}
            >
              {preset ? null : <option value="">Custom ({settings.bleedMm} mm bleed)</option>}
              {Object.entries(PRINT_PRESETS).map(([id, p]) => <option key={id} value={id}>{p.label}</option>)}
            </select>
          </div>
          {showTrim ? (
            <div className="min-w-0">
              <label htmlFor={`${idPrefix}-trim`} className="mb-1 block text-xs text-gray-400">Card size</label>
              <select id={`${idPrefix}-trim`} value={settings.trim} onChange={(e) => set({ trim: e.target.value })} className={INPUT}>
                {Object.entries(PRINT_CARD_TRIMS).map(([id, t]) => <option key={id} value={id}>{t.label}</option>)}
              </select>
            </div>
          ) : null}
          {anyLarge ? (
            <div className="min-w-0">
              <label htmlFor={`${idPrefix}-large`} className="mb-1 block text-xs text-gray-400">Pieces larger than the paper</label>
              <select id={`${idPrefix}-large`} value={settings.largeMode} onChange={(e) => set({ largeMode: e.target.value })} className={INPUT}>
                <option value={PRINT_LARGE_MODE.TILE}>Tile across sheets</option>
                <option value={PRINT_LARGE_MODE.SINGLE}>One oversize page (print shop)</option>
              </select>
            </div>
          ) : null}
        </div>
        <div className="flex flex-wrap gap-x-5">
          <label htmlFor={`${idPrefix}-crop`} className={CHECKBOX_LABEL}>
            <input id={`${idPrefix}-crop`} type="checkbox" checked={settings.cropMarks} onChange={(e) => set({ cropMarks: e.target.checked })} className="h-5 w-5" />
            Crop marks
          </label>
          <label htmlFor={`${idPrefix}-backs`} className={CHECKBOX_LABEL}>
            <input id={`${idPrefix}-backs`} type="checkbox" checked={settings.backs} onChange={(e) => set({ backs: e.target.checked })} className="h-5 w-5" />
            Card backs (double-sided)
          </label>
          <label htmlFor={`${idPrefix}-approved`} className={CHECKBOX_LABEL}>
            <input id={`${idPrefix}-approved`} type="checkbox" checked={settings.approvedOnly} onChange={(e) => set({ approvedOnly: e.target.checked })} className="h-5 w-5" />
            Approved only
          </label>
          {showRulebook ? (
            <label htmlFor={`${idPrefix}-rulebook`} className={CHECKBOX_LABEL}>
              <input id={`${idPrefix}-rulebook`} type="checkbox" checked={settings.rulebook} onChange={(e) => set({ rulebook: e.target.checked })} className="h-5 w-5" />
              Rulebook
            </label>
          ) : null}
        </div>
        <p className="text-xs text-gray-500">
          Print at 100% (actual size), never “fit to page”, so pieces come out at their real size. Home printers can’t print to the paper edge, so home sheets use no bleed; a print shop wants 3 mm bleed.
        </p>
      </section>

      <section className="space-y-2 rounded-xl border border-port-border bg-port-card p-4" aria-labelledby={`${idPrefix}-ready`}>
        <h2 id={`${idPrefix}-ready`} className="font-semibold text-white">Ready to print?</h2>
        <ul className="space-y-1.5">
          <Check ok={hasPrintableContent}>
            {hasPrintableContent
              ? [pieces && `${pieces} piece${pieces === 1 ? '' : 's'}`, rulebookSections && `${rulebookSections} rulebook section${rulebookSections === 1 ? '' : 's'}`].filter(Boolean).join(' and ') + ' to print.'
              : 'Nothing to print yet.'}
          </Check>
          {oversizedWithBacks ? <Check ok={false}>Some cards with backs do not fit. Choose larger paper or turn Card backs off.</Check> : null}
          {checks.map((c) => <Check key={c.text} ok={c.ok}>{c.text}</Check>)}
          <Check ok={!readiness.missingArt.length}>
            {readiness.missingArt.length ? `No art yet (prints as a labelled outline): ${names(readiness.missingArt)}.` : 'Every piece has art.'}
          </Check>
          {readiness.lowRes.length ? (
            <Check ok={false}>
              Art that will print soft at its size: {names(readiness.lowRes.map((r) => `${r.name} (${r.dpi} dpi)`))}. Fine for a test print; upscale it for a print shop.
            </Check>
          ) : null}
          {readiness.cappedCopies.length ? (
            <Check ok={false}>Only {PRINT_COPIES_MAX} copies each will print for: {names(readiness.cappedCopies)}.</Check>
          ) : null}
          {settings.backs && readiness.missingBacks.length ? (
            <Check ok={false}>No back for: {names(readiness.missingBacks)} (their backs print blank).</Check>
          ) : null}
        </ul>
        <button
          type="button"
          onClick={run}
          disabled={downloading || !hasPrintableContent || oversizedWithBacks}
          className="mt-2 inline-flex min-h-[44px] items-center gap-2 rounded-lg bg-port-accent px-4 text-sm font-medium text-white disabled:opacity-50"
        >
          <Download className="h-4 w-4" aria-hidden="true" /> {downloading ? 'Building PDF…' : 'Download print PDF'}
        </button>
      </section>

      <section className="space-y-3" aria-label="Sheet preview">
        {duplex && !oversizedWithBacks ? <p className="text-sm text-gray-400">The PDF includes blank backs for front-only pieces and tiles so double-sided printing keeps each on its own sheet.</p> : null}
        {(description.sections || []).map((section) => <SectionPlan key={section.label} section={section} settings={settings} />)}
        {showRulebook && settings.rulebook && description.rulebook.length ? (
          <p className="text-sm text-gray-400">Then {description.rulebook.length} rulebook section{description.rulebook.length === 1 ? '' : 's'} on {PRINT_PAPERS[settings.paper]?.label} pages.</p>
        ) : null}
      </section>
    </div>
  );
}
