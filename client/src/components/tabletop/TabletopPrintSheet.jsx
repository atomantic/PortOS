/**
 * Print sheet for a board game: every component at its physical size in millimetres, repeated by copy count, then the rulebook.
 *
 * Printing uses the browser's print dialog (Save as PDF for print-and-play or
 * a print shop). A scoped print stylesheet hides the rest of the app and lays
 * the sheet out from the top-left of the page; on screen the same sheet is a
 * preview. Printed text is overlaid on the art here rather than baked into the
 * render, because image models garble lettering.
 */

import { useMemo, useState } from 'react';
import { Printer } from '../icons';
import { TABLETOP_COMPONENT_KINDS, TABLETOP_COMPONENT_KIND_LABELS, TABLETOP_ITEM_STATUS, tabletopComponentSizeMm } from '../../lib/tabletop.js';

// Cap repeated copies per component so a 500-token stack can't build a
// six-figure DOM; the sheet says when it capped.
const MAX_COPIES_PER_COMPONENT = 60;
const PRINT_ROOT = 'tabletop-print-root';

const PRINT_CSS = `
@media print {
  body * { visibility: hidden !important; }
  #${PRINT_ROOT}, #${PRINT_ROOT} * { visibility: visible !important; }
  #${PRINT_ROOT} { position: absolute; left: 0; top: 0; width: 100%; background: #fff; color: #000; }
  #${PRINT_ROOT} .tabletop-print-hide { display: none !important; }
  #${PRINT_ROOT} .tabletop-print-break { break-before: page; }
  #${PRINT_ROOT} .tabletop-print-item { break-inside: avoid; }
  @page { margin: 8mm; }
}`;

function PrintedComponent({ component }) {
  const { widthMm, heightMm } = tabletopComponentSizeMm(component);
  const image = component.primaryImageRef ? `/data/images/${encodeURIComponent(component.primaryImageRef)}` : null;
  // Text runs at a size relative to the component's short edge so a card and a
  // board both stay legible.
  const fontMm = Math.max(1.8, Math.min(6, Math.min(widthMm, heightMm) / 22));
  return (
    <div
      className="tabletop-print-item relative overflow-hidden border border-dashed border-gray-400 bg-white text-black"
      style={{ width: `${widthMm}mm`, height: `${heightMm}mm` }}
    >
      {image ? <img src={image} alt={component.name} className="absolute inset-0 h-full w-full object-cover" /> : (
        <div className="absolute inset-0 flex items-center justify-center p-1 text-center text-gray-400" style={{ fontSize: `${fontMm}mm` }}>
          {component.name}
        </div>
      )}
      {image && component.text ? (
        <div className="absolute inset-x-0 bottom-0 bg-white/85 p-[1mm] text-black" style={{ fontSize: `${fontMm}mm`, lineHeight: 1.2 }}>
          <div className="font-bold">{component.name}</div>
          <div className="whitespace-pre-wrap">{component.text}</div>
        </div>
      ) : null}
    </div>
  );
}

export default function TabletopPrintSheet({ game }) {
  const [approvedOnly, setApprovedOnly] = useState(false);
  const [includeRulebook, setIncludeRulebook] = useState(true);

  const byKind = useMemo(() => {
    const included = game.components.filter((c) => !approvedOnly || c.status === TABLETOP_ITEM_STATUS.APPROVED);
    return TABLETOP_COMPONENT_KINDS
      .map((kind) => [kind, included.filter((c) => c.kind === kind)])
      .filter(([, list]) => list.length);
  }, [game.components, approvedOnly]);
  const sections = game.rulebook.filter((s) => !approvedOnly || s.status === TABLETOP_ITEM_STATUS.APPROVED);
  const capped = game.components.some((c) => c.quantity > MAX_COPIES_PER_COMPONENT);
  const missingArt = byKind.flatMap(([, list]) => list).filter((c) => !c.primaryImageRef).length;

  return (
    <div id={PRINT_ROOT} className="space-y-6">
      <style>{PRINT_CSS}</style>
      <div className="tabletop-print-hide flex flex-wrap items-center gap-3 rounded-xl border border-port-border bg-port-card p-4">
        <button
          type="button"
          onClick={() => window.print()}
          className="inline-flex min-h-[44px] items-center gap-2 rounded-lg bg-port-accent px-4 text-sm font-medium text-white"
        >
          <Printer className="h-4 w-4" aria-hidden="true" /> Print or save as PDF
        </button>
        <label htmlFor="tabletop-print-approved" className="inline-flex min-h-[44px] items-center gap-2 text-sm text-gray-300">
          <input id="tabletop-print-approved" type="checkbox" checked={approvedOnly} onChange={(e) => setApprovedOnly(e.target.checked)} className="h-5 w-5" />
          Approved only
        </label>
        <label htmlFor="tabletop-print-rulebook" className="inline-flex min-h-[44px] items-center gap-2 text-sm text-gray-300">
          <input id="tabletop-print-rulebook" type="checkbox" checked={includeRulebook} onChange={(e) => setIncludeRulebook(e.target.checked)} className="h-5 w-5" />
          Include rulebook
        </label>
        <p className="w-full text-xs text-gray-500">
          Print at 100% scale (no "fit to page") so components come out at their real size. Boards larger than the paper need a print shop or tiling.
          {missingArt ? ` ${missingArt} component${missingArt === 1 ? ' has' : 's have'} no art yet and print as a labelled outline.` : ''}
          {capped ? ` Components with more than ${MAX_COPIES_PER_COMPONENT} copies print ${MAX_COPIES_PER_COMPONENT}.` : ''}
        </p>
      </div>

      <div className="overflow-x-auto rounded-xl bg-white p-4 text-black">
        <h1 className="mb-4 text-2xl font-bold">{game.name}</h1>
        {byKind.length ? byKind.map(([kind, list], i) => (
          <section key={kind} className={i > 0 ? 'tabletop-print-break mt-6' : ''}>
            <h2 className="mb-2 text-lg font-semibold">{TABLETOP_COMPONENT_KIND_LABELS[kind]}s</h2>
            <div className="flex flex-wrap gap-[2mm]">
              {list.flatMap((c) => Array.from(
                { length: Math.min(c.quantity, MAX_COPIES_PER_COMPONENT) },
                (_, copy) => <PrintedComponent key={`${c.id}-${copy}`} component={c} />,
              ))}
            </div>
          </section>
        )) : <p className="text-sm text-gray-600">No components to print{approvedOnly ? ' — none are approved yet' : ''}.</p>}

        {includeRulebook && sections.length ? (
          <section className="tabletop-print-break mt-8">
            <h2 className="mb-3 text-xl font-bold">Rulebook</h2>
            {game.pitch ? <p className="mb-4 whitespace-pre-wrap italic">{game.pitch}</p> : null}
            {sections.map((s) => (
              <article key={s.id} className="mb-4">
                <h3 className="mb-1 text-lg font-semibold">{s.title}</h3>
                <div className="whitespace-pre-wrap text-sm leading-relaxed">{s.body}</div>
              </article>
            ))}
          </section>
        ) : null}
      </div>
    </div>
  );
}
