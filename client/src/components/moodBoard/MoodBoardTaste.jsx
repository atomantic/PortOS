/**
 * Extract taste, and the design demo it saves on the board.
 * The demo is a reference kit in the board's look. An older sample that only
 * has a rule sheet still renders until it is extracted again.
 */
import { useEffect, useRef, useState } from 'react';
import HtmlPreviewFrame from '../htmlPages/HtmlPreviewFrame';
import MoodBoardDemoRefine from './MoodBoardDemoRefine';

function PaletteStrip({ palette }) {
  if (!palette?.length) return <p className="text-gray-500">No local images were measured. The rules come from notes and analyses.</p>;
  return (
    <div className="space-y-1">
      <div className="flex h-3 gap-px" aria-hidden="true">
        {palette.map((color) => (
          <div key={color.hex} style={{ background: color.hex, width: `${Math.max(color.share, 0.02) * 100}%` }} />
        ))}
      </div>
      <ul className="space-y-0.5">
        {palette.map((color) => (
          <li key={`${color.hex}-${color.role}`}>
            <span className="font-mono text-gray-400">{color.hex}</span>
            {' '}
            {Math.round(color.share * 100)}%
            {' · '}
            {color.role}
          </li>
        ))}
      </ul>
    </div>
  );
}

function RuleSheet({ taste }) {
  return (
    <div className="space-y-2 text-xs text-gray-300">
      <PaletteStrip palette={taste.palette} />
      <p>{taste.feels}</p>
      <ul className="list-disc pl-4 space-y-0.5">
        {(taste.rules || []).map((rule) => <li key={rule}>{rule}</li>)}
      </ul>
      {taste.avoid?.length ? <p>Avoid: {taste.avoid.join('; ')}</p> : null}
      <p>{taste.signature}</p>
      <p className="text-gray-400">{taste.application}</p>
    </div>
  );
}

/** True when image pins were added or removed after this sample. */
export function tasteSampleIsStale(board) {
  const taste = board?.taste;
  if (!taste) return false;
  const imageIds = (board?.items || []).filter((item) => item.type === 'image' && item.id).map((item) => item.id);
  if (Array.isArray(taste.imageItemIds)) {
    if (imageIds.length !== taste.imageItemIds.length) return true;
    const known = new Set(taste.imageItemIds);
    return imageIds.some((id) => !known.has(id));
  }
  const sampled = new Set(taste.sourceItemIds || []);
  return imageIds.some((id) => !sampled.has(id));
}

/**
 * The saved design demo, full width, shown while `open`. Scripts stay off: the page is markup and CSS.
 * With `onBoardChange`, a Refine action opens the refine form under the demo.
 */
export function MoodBoardDesignDemo({ board, open, onOpen, onBoardChange }) {
  const taste = board?.taste;
  const html = taste?.demoHtml;
  const frame = useRef(null);
  const seen = useRef(html);
  const [refining, setRefining] = useState(false);
  useEffect(() => {
    // A demo built or refined on this page opens and comes into view. A saved one waits to be asked for.
    if (!html || seen.current === html) return;
    if (!open) { onOpen(); return; }
    seen.current = html;
    frame.current?.scrollIntoView?.({ block: 'nearest' });
  }, [html, open, onOpen]);
  if (!html || !open) return null;
  const stale = tasteSampleIsStale(board);
  return (
    <section ref={frame} id="board-design-demo" aria-label="Design demo" className="scroll-mt-16 space-y-2">
      <div className="flex flex-wrap items-baseline justify-between gap-2">
        <h2 className="text-sm font-medium text-white">Design demo</h2>
        <div className="flex min-w-0 flex-[1_1_16rem] flex-wrap items-baseline justify-end gap-2">
          <p className="min-w-0 text-xs text-gray-400">{taste.feels}</p>
          {onBoardChange ? (
            <button
              type="button"
              onClick={() => setRefining((open) => !open)}
              aria-expanded={refining}
              className="min-h-[36px] shrink-0 rounded border border-port-border bg-port-bg px-2.5 text-xs text-gray-200 hover:text-white"
            >
              {refining ? 'Close refine' : 'Refine demo'}
            </button>
          ) : null}
        </div>
      </div>
      <HtmlPreviewFrame html={html} title="Design demo" sandbox="" />
      {refining && onBoardChange ? (
        <MoodBoardDemoRefine board={board} onBoardChange={onBoardChange} onDone={() => setRefining(false)} />
      ) : null}
      {stale ? <p className="text-xs text-port-warning">Pins changed since this demo. Extract taste again to include them.</p> : null}
    </section>
  );
}

export default function MoodBoardTaste({ board, extracting, extractTaste, busy }) {
  const taste = board?.taste;
  const stale = tasteSampleIsStale(board);

  return (
    <div className="space-y-2 border-t border-port-border pt-3">
      <div className="flex items-center justify-between gap-2">
        <h3 className="text-xs font-medium text-gray-300">Design demo</h3>
        <button
          type="button"
          onClick={extractTaste}
          disabled={busy}
          className="min-h-[36px] px-2.5 text-xs rounded bg-port-bg border border-port-border text-gray-200 hover:text-white disabled:opacity-50"
        >
          {extracting ? 'Building demo…' : taste ? 'Extract taste again' : 'Extract taste'}
        </button>
      </div>
      {taste?.demoHtml ? (
        <p className="text-xs text-gray-500">Open Design demo under the board name to see it. The rules are inside that page.</p>
      ) : taste ? (
        <>
          <p className="text-xs text-gray-500">This sample is a rule sheet only. Extract taste again to build the design demo.</p>
          <RuleSheet taste={taste} />
        </>
      ) : (
        <p className="text-xs text-gray-500">Builds a reference kit from the pins: the components, textures, type, and motion this board's look is made of, plus palette and one full composition. Use it as the reference for HTML animations and other work in this look.</p>
      )}
      {taste && !taste.demoHtml && stale ? <p className="text-xs text-port-warning">Pins changed since this sample. Extract taste again to include them.</p> : null}
    </div>
  );
}
