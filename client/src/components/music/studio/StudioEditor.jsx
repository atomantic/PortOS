/**
 * StudioEditor — the code editor of the music studio: line numbers, syntax
 * colors, and every track or section drawn in its lane's color (stripe,
 * name, pattern strings and a faint wash behind its lines), shared by all
 * code music languages.
 *
 * A plain `<textarea>` does the editing (selection, undo, IME, touch
 * keyboards, accessibility), laid transparently over a highlighted copy of
 * the same text. The textarea never scrolls on its own: it is as tall and
 * wide as the text, and the one outer box scrolls both layers together, so
 * the two can never drift apart. No editor library is loaded.
 *
 * While a song plays, `meter()` returns the live level of each lane and the
 * stripes and washes of the sections that are sounding light up.
 */

import LimitedTextarea from '../../ui/LimitedTextarea.jsx';
import { useEffect, useMemo, useRef } from 'react';
import { findStudioSections, studioLineSections, studioSectionColors, studioTextColor, tokenizeStudioCode } from './studioCode';

const TOKEN_CLASS = {
  comment: 'italic text-gray-500',
  string: 'text-port-success',
  number: 'text-port-warning',
  keyword: 'text-port-accent',
  call: 'text-gray-100',
  method: 'text-gray-300',
  name: 'text-gray-300',
  text: 'text-gray-400',
};

// Both layers must set type identically or the caret lands beside the glyphs.
// The overlay's own colors live in index.css (`.port-code-overlay`), where they can outrank the theme's field rules.
const TYPE_STYLE = {
  fontFamily: 'var(--port-font-mono, ui-monospace, SFMono-Regular, Menlo, monospace)',
  fontSize: '12px',
  lineHeight: '20px',
  letterSpacing: '0',
  tabSize: 2,
};
const IDLE_STRIPE = 0.6;
// The wash behind a section's lines follows the stripe at a fraction of its strength, so text stays readable.
const WASH = 0.2;

export default function StudioEditor({
  id,
  value,
  onChange,
  onKeyDown,
  onBlur,
  editorRef,
  disabled = false,
  maxLength,
  placeholder = '',
  laneNames = null,
  meter = null,
  playing = false,
  tall = false,
}) {
  const boxRef = useRef(null);
  const lanes = useMemo(() => laneNames || [], [laneNames ? laneNames.join('\n') : '']);
  const { lines, lineSections, colors } = useMemo(() => {
    const sections = findStudioSections(value, lanes);
    const tokens = tokenizeStudioCode(value).lines;
    return {
      lines: tokens,
      lineSections: studioLineSections(sections, tokens.length),
      colors: studioSectionColors(sections),
    };
  }, [value, lanes]);

  // Stripes follow the live lane levels by direct style writes: no React work per frame.
  useEffect(() => {
    const box = boxRef.current;
    if (!box) return undefined;
    const stripes = box.querySelectorAll('[data-lane]');
    const show = (stripe, strength) => { stripe.style.opacity = String(strength * (stripe.dataset.wash ? WASH : 1)); };
    const reset = () => stripes.forEach((stripe) => show(stripe, IDLE_STRIPE));
    if (!playing || typeof meter !== 'function') {
      reset();
      return undefined;
    }
    let frame = 0;
    const tick = () => {
      const levels = meter();
      stripes.forEach((stripe) => {
        const level = levels ? levels[Number(stripe.dataset.lane)] : null;
        show(stripe, typeof level === 'number' ? Math.min(1, 0.25 + Math.sqrt(Math.max(0, level)) * 1.5) : IDLE_STRIPE);
      });
      frame = requestAnimationFrame(tick);
    };
    frame = requestAnimationFrame(tick);
    return () => {
      cancelAnimationFrame(frame);
      reset();
    };
  }, [playing, meter, lineSections]);

  // The field spans the gutter too (padded past it): were it to start beside the gutter, focusing it
  // would scroll the box sideways by the gutter's width and hide the first columns of code.
  const gutterWidth = `calc(${Math.max(2, String(lines.length).length)}ch + 1.125rem)`;

  return (
    <div
      data-studio-editor
      className={`${tall ? 'max-h-[70vh] @4xl:max-h-[calc(100dvh-15rem)]' : 'max-h-[70vh]'} overflow-auto rounded border border-port-border bg-port-bg focus-within:border-port-accent ${disabled ? 'opacity-60' : ''}`}
    >
      <div ref={boxRef} className="relative flex min-h-[15rem] w-max min-w-full" style={TYPE_STYLE}>
        <div
          aria-hidden="true"
          className="sticky left-0 z-10 shrink-0 select-none border-r border-port-border bg-port-bg py-2 text-right text-gray-600"
          style={{ width: gutterWidth }}
        >
          {lines.map((_, index) => {
            const section = lineSections[index];
            const lane = section ? section.lane : -1;
            return (
              <div key={index} className="flex h-5 items-stretch">
                <span
                  {...(lane !== -1 ? { 'data-lane': lane } : {})}
                  data-section={section?.name}
                  className="w-1.5 shrink-0"
                  style={section ? { backgroundColor: section.color, opacity: IDLE_STRIPE } : undefined}
                />
                <span className="min-w-0 flex-1 px-1.5 tabular-nums">{index + 1}</span>
              </div>
            );
          })}
        </div>
        <div className="min-w-0 flex-1">
          <div aria-hidden="true" data-studio-highlight className="min-h-full whitespace-pre px-2 py-2">
            {lines.map((line, index) => {
              const section = lineSections[index];
              return (
                <div key={index} className="relative h-5">
                  {section && (
                    <span
                      {...(section.lane !== -1 ? { 'data-lane': section.lane } : {})}
                      data-wash="true"
                      className="pointer-events-none absolute inset-y-0 -left-2 -right-2"
                      style={{ backgroundColor: section.color, opacity: IDLE_STRIPE * WASH }}
                    />
                  )}
                  {line.map((token, at) => {
                    const named = token.type === 'name' || token.type === 'call' ? colors.get(token.text) : null;
                    // A track's pattern strings are its notes: they take the track's color, like its lane.
                    const color = named || (section && token.type === 'string' ? section.color : null);
                    return color
                      ? <span key={at} style={{ color: studioTextColor(color) }} className={`relative ${named ? 'font-semibold' : ''}`}>{token.text}</span>
                      : <span key={at} className={`relative ${TOKEN_CLASS[token.type]}`}>{token.text}</span>;
                  })}
                </div>
              );
            })}
          </div>
        </div>
        <LimitedTextarea
          ref={editorRef}
          id={id}
          value={value}
          onChange={onChange}
          onKeyDown={onKeyDown}
          onBlur={onBlur}
          disabled={disabled}
          limit={maxLength}
          placeholder={placeholder}
          spellCheck={false}
          autoCapitalize="off"
          autoCorrect="off"
          wrap="off"
          className="port-code-overlay absolute inset-0 block h-full w-full resize-none overflow-hidden whitespace-pre border-0 py-2 pr-2 outline-hidden placeholder:text-gray-600"
          style={{ ...TYPE_STYLE, paddingLeft: `calc(${gutterWidth} + 0.5rem)` }}
        />
      </div>
    </div>
  );
}
