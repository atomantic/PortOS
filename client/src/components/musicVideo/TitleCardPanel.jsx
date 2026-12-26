import { useEffect, useState } from 'react';
import { Clapperboard, Play } from '../icons';
import { getMusicVideoPublishPlatforms } from '../../services/apiMusicVideo.js';
import {
  TITLE_CARD_FONT_FACES, TITLE_CARD_LIMITS, TITLE_CARD_MTV_COLORS, normalizeTitleCard, titleCardOutroWindow, titleCardPrefill, titleCardSteadySupported,
} from '../../../../server/lib/musicVideo/musicVideoTitleCard.js';
import { onRadioGroupKeyDown } from '../../lib/a11yKeyboard.js';
import { formatTimecode } from '../../lib/formatters.js';
import DraftNumber from '../ui/DraftNumber';

const POSITIONS = [['lower-left', 'Bottom left'], ['lower-right', 'Bottom right'], ['upper-left', 'Top left'], ['upper-right', 'Top right'], ['lower-center', 'Bottom centre'], ['center', 'Centre']];

// Each choice: [id, label, the face the card draws it in, its file under /fonts/title-card/ for the picker swatch, weight].
// The files are copies of the server's (titleCardFonts/, documentTemplates/shared/fonts/); a server test keeps them identical.
const FONTS = [
  ['display', 'Lyric type', '"MV Archivo", "Arial Black", sans-serif', 'archivo-variable.woff2', 800],
  ['sans', 'Helvetica', '"Helvetica Neue", Helvetica, Arial, sans-serif', null, 700],
  ['serif', 'Serif', 'Georgia, "Times New Roman", serif', null, 700],
  ['mono', 'Mono', '"MV Mono", Menlo, monospace', 'ibm-plex-mono-500.woff2', 500],
  ['oswald', 'Oswald', `"${TITLE_CARD_FONT_FACES.oswald.family}", "Arial Narrow", sans-serif`, 'oswald-700.woff2', 700],
  ['audiowide', 'Audiowide', `"${TITLE_CARD_FONT_FACES.audiowide.family}", sans-serif`, 'audiowide-400.woff2', 400],
  ['orbitron', 'Orbitron', `"${TITLE_CARD_FONT_FACES.orbitron.family}", sans-serif`, 'orbitron-700.woff2', 700],
  ['righteous', 'Righteous', `"${TITLE_CARD_FONT_FACES.righteous.family}", sans-serif`, 'righteous-400.woff2', 400],
  ['pacifico', 'Pacifico', `"${TITLE_CARD_FONT_FACES.pacifico.family}", cursive`, 'pacifico-400.woff2', 400],
  ['playfair', 'Playfair', `"${TITLE_CARD_FONT_FACES.playfair.family}", Georgia, serif`, 'playfair-display-700.woff2', 700],
];
let swatchFacesAdded = false;
// The picker shows each choice in its own face: register the bundled files once per page.
function addSwatchFaces() {
  if (swatchFacesAdded || typeof FontFace !== 'function' || !document.fonts?.add) return;
  swatchFacesAdded = true;
  for (const [, , stack, file] of FONTS) {
    if (file) document.fonts.add(new FontFace(stack.match(/^"([^"]+)"/)[1], `url(/fonts/title-card/${file})`, { weight: '100 900' }));
  }
}
const LOOKS = [['outline', 'Outlined, like the lyrics'], ['mtv', 'Classic MTV lower third']];
const SLIDES = [['none', 'Off'], ['left', 'From left'], ['right', 'From right']];
// Render styles that draw the card: the composition document, a composed cut's typography layer,
// and a Blender film, which lays it over its cuts, excerpts and final render.
const DRAWN_BY = ['document', 'composed', 'blender'];
// A Blender film has no live composite: its card is seen in an assembled cut.
const WHERE = { blender: 'In cuts and the final render' };
const inputCls = 'w-full rounded border border-port-border bg-port-bg px-2 py-1 text-sm min-h-[44px] pointer-fine:sm:min-h-0';
const labelCls = 'mb-0.5 block text-xs text-port-text-muted';
const clock = (sec) => formatTimecode(sec, 1);

/** The first timed lyric line that shares the screen with the card's window, if any. */
function lyricDuringCard(project, card) {
  return (project.lyricCues || [])
    .filter((cue) => typeof cue?.startSec === 'number' && cue.startSec < card.endSec && (typeof cue.endSec === 'number' ? cue.endSec : cue.startSec + 1) > card.startSec)
    .sort((a, b) => a.startSec - b.startSec)[0] || null;
}

/**
 * The MTV-style opening title card (lib/musicVideo/musicVideoTitleCard.js): song title,
 * artist and year in a corner, fading in (optionally sliding in from a side)
 * and out over the opener, outlined like the lyrics or as a classic lower
 * third. Drawn in the docked live preview, the storyboard animatic and the
 * final render (composed or document styles), and over a Blender film's cuts,
 * excerpts and final render. Keep steady is on by default so the card draws
 * over the film look and shot effects instead of under them.
 * Turning it on fills the song title, the artist named for DistroKid under
 * Where you post, this year and a window that ends before the first sung line.
 * Edits reach the preview at once (`onEditLocal`); leaving a field saves.
 * Optionally it shows again at the end (`outro`), timed from the song's length.
 * Edited on the Look step, under the docked preview (a card of its own there).
 */
export default function TitleCardPanel({ project, onEditLocal, onSave, onPreview }) {
  const [starting, setStarting] = useState(false);
  useEffect(addSwatchFaces, []);
  const drawn = DRAWN_BY.includes(project.composition?.mode);
  const raw = project.titleCard || null;
  const card = normalizeTitleCard(raw);
  const on = !!card?.enabled;

  const edit = (patch) => onEditLocal({ titleCard: { ...(raw || {}), ...patch } });
  const commit = (patch = {}) => {
    const next = normalizeTitleCard({ ...(raw || {}), ...patch });
    onEditLocal({ titleCard: next });
    return onSave({ titleCard: next });
  };

  const turnOn = () => {
    if (card) return commit({ enabled: true });
    setStarting(true);
    const firstLyricSec = (project.lyricCues || []).map((cue) => cue?.startSec).filter((s) => typeof s === 'number').sort((a, b) => a - b)[0] ?? null;
    return getMusicVideoPublishPlatforms({ silent: true }).catch(() => null)
      .then((response) => {
        const distrokid = response?.platforms?.distrokid;
        const next = titleCardPrefill(project, { artist: distrokid?.account || distrokid?.defaults?.artistName || '', firstLyricSec });
        onEditLocal({ titleCard: next });
        return onSave({ titleCard: next });
      })
      // The board's save already reports a failure; it must not leave the switch disabled.
      .catch(() => null)
      .finally(() => setStarting(false));
  };

  const overlap = on ? lyricDuringCard(project, card) : null;
  const endBefore = overlap ? Math.round((overlap.startSec - 0.5) * 10) / 10 : null;
  const field = (key) => (raw?.[key] ?? card?.[key] ?? '');
  const songSec = project.audioAnalysis?.durationSec;
  // Turning the end showing on times it from the song's length the first time.
  const setOutro = (outro) => commit(outro && card?.outroStartSec == null ? { outro, ...titleCardOutroWindow(card, songSec) } : { outro });
  const canOutro = card?.outro || card?.outroStartSec != null || !!titleCardOutroWindow(card, songSec);
  // A card saved with one fade for both ends keeps its fade out while the fade in is edited.
  const editFadeIn = (fadeSec) => edit(raw?.fadeOutSec == null ? { fadeSec, fadeOutSec: card.fadeOutSec } : { fadeSec });
  const sliding = card?.slideIn !== 'none';

  return (
    <section aria-label="Opening title card" className="@container space-y-2 rounded-lg border border-port-border bg-port-card p-2">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h3 className="inline-flex items-center gap-1.5 text-sm font-medium"><Clapperboard size={14} className="text-port-accent" aria-hidden="true" /> Opening title card</h3>
        <label htmlFor="mv-title-card-on" className="inline-flex min-h-[44px] items-center gap-2 text-xs text-port-text-muted pointer-fine:sm:min-h-0">
          {on ? `${WHERE[project.composition?.mode] || 'Live in the preview'} · ${clock(card.startSec)}–${clock(card.endSec)}` : 'Off'}
          <input id="mv-title-card-on" type="checkbox" checked={on} disabled={starting}
            onChange={(e) => (e.target.checked ? turnOn() : commit({ enabled: false }))} className="h-4 w-4" />
        </label>
      </div>
      {!drawn && on && (
        <p className="text-xs text-port-text-muted" role="status">This project's render style does not draw the title card; the composed, composition-document and Blender film styles do.</p>
      )}
      {on && (
        <>
          <div className="grid grid-cols-2 gap-2">
            <div>
              <label htmlFor="mv-title-card-title" className={labelCls}>Song title</label>
              <input id="mv-title-card-title" value={field('title')} maxLength={TITLE_CARD_LIMITS.textMax}
                onChange={(e) => edit({ title: e.target.value })} onBlur={() => commit()} className={inputCls} />
            </div>
            <div>
              <label htmlFor="mv-title-card-artist" className={labelCls}>Artist</label>
              <input id="mv-title-card-artist" value={field('artist')} maxLength={TITLE_CARD_LIMITS.textMax}
                onChange={(e) => edit({ artist: e.target.value })} onBlur={() => commit()} className={inputCls} />
            </div>
            <div>
              <label htmlFor="mv-title-card-year" className={labelCls}>Year</label>
              <input id="mv-title-card-year" value={field('year')} maxLength={TITLE_CARD_LIMITS.yearMax} inputMode="numeric"
                onChange={(e) => edit({ year: e.target.value })} onBlur={() => commit()} className={inputCls} />
              <label htmlFor="mv-title-card-roman-year" className="mt-1 inline-flex min-h-[44px] items-center gap-2 text-xs text-port-text-muted pointer-fine:sm:min-h-0">
                <input id="mv-title-card-roman-year" type="checkbox" checked={card.romanYear}
                  onChange={(e) => commit({ romanYear: e.target.checked })} className="h-4 w-4" />
                Roman numerals
              </label>
            </div>
            <div>
              <label htmlFor="mv-title-card-extra" className={labelCls}>Extra line</label>
              <input id="mv-title-card-extra" value={field('extra')} maxLength={TITLE_CARD_LIMITS.textMax} placeholder="Album or director"
                onChange={(e) => edit({ extra: e.target.value })} onBlur={() => commit()} className={inputCls} />
            </div>
          </div>
          <div className="grid grid-cols-2 gap-2 @min-[30rem]:grid-cols-4">
            <div>
              <label htmlFor="mv-title-card-start" className={labelCls}>In (s)</label>
              <DraftNumber value={field('startSec')} min={0} max={TITLE_CARD_LIMITS.startMax} onCommit={(startSec) => edit({ startSec })} onBlur={() => commit()}>
                {(input) => <input id="mv-title-card-start" type="number" step={0.1} {...input} className={inputCls} />}
              </DraftNumber>
            </div>
            <div>
              <label htmlFor="mv-title-card-end" className={labelCls}>Out (s)</label>
              <DraftNumber value={field('endSec')} min={0} onCommit={(endSec) => edit({ endSec })} onBlur={() => commit()}>
                {(input) => <input id="mv-title-card-end" type="number" step={0.1} {...input} className={inputCls} />}
              </DraftNumber>
            </div>
            <div>
              <label htmlFor="mv-title-card-fade" className={labelCls}>Fade in (s)</label>
              <DraftNumber value={field('fadeSec')} min={0} max={TITLE_CARD_LIMITS.fadeMax} onCommit={editFadeIn} onBlur={() => commit()}>
                {(input) => <input id="mv-title-card-fade" type="number" step={0.1} {...input} className={inputCls} />}
              </DraftNumber>
            </div>
            <div>
              <label htmlFor="mv-title-card-fade-out" className={labelCls}>Fade out (s)</label>
              <DraftNumber value={field('fadeOutSec')} min={0} max={TITLE_CARD_LIMITS.fadeMax} onCommit={(fadeOutSec) => edit({ fadeOutSec })} onBlur={() => commit()}>
                {(input) => <input id="mv-title-card-fade-out" type="number" step={0.1} {...input} className={inputCls} />}
              </DraftNumber>
            </div>
          </div>
          <div className="grid grid-cols-2 items-end gap-2 @min-[30rem]:grid-cols-3">
            <div className={sliding ? 'col-span-2 @min-[30rem]:col-span-1' : ''}>
              <label htmlFor="mv-title-card-slide" className={labelCls}>Slide in</label>
              <select id="mv-title-card-slide" value={card.slideIn} onChange={(e) => commit({ slideIn: e.target.value })} className={inputCls}>
                {SLIDES.map(([value, label]) => <option key={value} value={value}>{label}</option>)}
              </select>
            </div>
            {sliding && (
              <>
                <div>
                  <label htmlFor="mv-title-card-slide-sec" className={labelCls}>Slide time (s)</label>
                  <DraftNumber value={field('slideSec')} min={TITLE_CARD_LIMITS.slideSecMin} max={TITLE_CARD_LIMITS.slideSecMax} onCommit={(slideSec) => edit({ slideSec })} onBlur={() => commit()}>
                    {(input) => <input id="mv-title-card-slide-sec" type="number" step={0.1} {...input} className={inputCls} />}
                  </DraftNumber>
                </div>
                <div>
                  <label htmlFor="mv-title-card-slide-pct" className={labelCls}>Slide distance (% of frame width)</label>
                  <DraftNumber value={field('slidePct')} min={TITLE_CARD_LIMITS.slidePctMin} max={TITLE_CARD_LIMITS.slidePctMax} onCommit={(slidePct) => edit({ slidePct })} onBlur={() => commit()}>
                    {(input) => <input id="mv-title-card-slide-pct" type="number" step={1} {...input} className={inputCls} />}
                  </DraftNumber>
                </div>
              </>
            )}
          </div>
          <div className="space-y-2">
            <label htmlFor="mv-title-card-outro" className="inline-flex min-h-[44px] items-center gap-2 text-xs text-port-text-muted pointer-fine:sm:min-h-0">
              <input id="mv-title-card-outro" type="checkbox" checked={card.outro} disabled={!canOutro}
                onChange={(e) => setOutro(e.target.checked)} className="h-4 w-4" />
              Also at the end · Optional
            </label>
            {(!canOutro || (card.outro && card.outroStartSec == null && !songSec)) && <p className="text-xs text-port-text-muted">Needs the song's length; analyze the song first.</p>}
            {card.outro && (
              <div className="grid grid-cols-3 items-end gap-2">
                <div>
                  <label htmlFor="mv-title-card-outro-start" className={labelCls}>End in (s)</label>
                  <DraftNumber value={field('outroStartSec')} min={0} max={TITLE_CARD_LIMITS.outroMax} onCommit={(outroStartSec) => edit({ outroStartSec })} onBlur={() => commit()}>
                    {(input) => <input id="mv-title-card-outro-start" type="number" step={0.1} {...input} className={inputCls} />}
                  </DraftNumber>
                </div>
                <div>
                  <label htmlFor="mv-title-card-outro-end" className={labelCls}>End out (s)</label>
                  <DraftNumber value={field('outroEndSec')} min={0} onCommit={(outroEndSec) => edit({ outroEndSec })} onBlur={() => commit()}>
                    {(input) => <input id="mv-title-card-outro-end" type="number" step={0.1} {...input} className={inputCls} />}
                  </DraftNumber>
                </div>
                {onPreview && typeof card.outroStartSec === 'number' && (
                  <button type="button" onClick={() => onPreview(Math.max(0, card.outroStartSec - 0.5))}
                    className="inline-flex min-h-[44px] items-center gap-1 text-xs text-port-accent pointer-fine:sm:min-h-0">
                    <Play size={13} aria-hidden="true" /> Play from {clock(Math.max(0, card.outroStartSec - 0.5))}
                  </button>
                )}
              </div>
            )}
          </div>
          <div>
            <label htmlFor="mv-title-card-look" className={labelCls}>Look</label>
            <select id="mv-title-card-look" value={card.style} onChange={(e) => commit({ style: e.target.value })} className={inputCls}>
              {LOOKS.map(([value, label]) => <option key={value} value={value}>{label}</option>)}
            </select>
          </div>
          {titleCardSteadySupported(project) && (
            <div>
              <label htmlFor="mv-title-card-steady" className="inline-flex min-h-[44px] items-center gap-2 text-xs text-port-text-muted pointer-fine:sm:min-h-0">
                <input id="mv-title-card-steady" type="checkbox" checked={card.steady} aria-describedby="mv-title-card-steady-hint"
                  onChange={(e) => commit({ steady: e.target.checked })} className="h-4 w-4" />
                Keep steady
              </label>
              <p id="mv-title-card-steady-hint" className="text-xs text-port-text-muted">Draws the card over the film look and shot effects, so weave, flicker and grain do not touch it.</p>
            </div>
          )}
          <div>
            <label htmlFor="mv-title-card-position" className={labelCls}>Position</label>
            <select id="mv-title-card-position" value={card.position} onChange={(e) => commit({ position: e.target.value })} className={inputCls}>
              {POSITIONS.map(([value, label]) => <option key={value} value={value}>{label}</option>)}
            </select>
          </div>
          <div className="grid grid-cols-1 gap-2 @xs:grid-cols-2">
            <div>
              <label htmlFor="mv-title-card-margin-x" className={labelCls}>Horizontal margin (%)</label>
              <DraftNumber value={card.marginXPct} min={0} max={TITLE_CARD_LIMITS.marginPctMax} blankable
                onCommit={(value) => edit({ marginXPct: value ?? null })} onBlur={() => commit()}>
                {(props) => <input id="mv-title-card-margin-x" type="number" step={0.1} placeholder="Auto" aria-describedby="mv-title-card-margin-hint" className={inputCls} {...props} />}
              </DraftNumber>
            </div>
            {card.position !== 'center' && (
              <div>
                <label htmlFor="mv-title-card-margin-y" className={labelCls}>Vertical margin (%)</label>
                <DraftNumber value={card.marginYPct} min={0} max={TITLE_CARD_LIMITS.marginPctMax} blankable
                  onCommit={(value) => edit({ marginYPct: value ?? null })} onBlur={() => commit()}>
                  {(props) => <input id="mv-title-card-margin-y" type="number" step={0.1} placeholder="Auto" aria-describedby="mv-title-card-margin-hint" className={inputCls} {...props} />}
                </DraftNumber>
              </div>
            )}
            <p id="mv-title-card-margin-hint" className="text-xs text-port-text-muted @xs:col-span-2">
              {card.position === 'center' ? 'Horizontal margin limits the centered card’s width.' : card.position === 'lower-center' ? 'Horizontal margin limits width; vertical margin is measured from the bottom.' : 'Distance from the selected side and top or bottom.'} Percent of the frame; clear a field for the default title-safe margin.
            </p>
          </div>
          <div role="radiogroup" aria-labelledby="mv-title-card-font-label" onKeyDown={onRadioGroupKeyDown}>
            <span id="mv-title-card-font-label" className={labelCls}>Font</span>
            <div className="grid grid-cols-2 gap-1.5 sm:grid-cols-5">
              {FONTS.map(([value, label, stack, , weight], index) => {
                const selectedIndex = Math.max(0, FONTS.findIndex(([font]) => font === card.font));
                return (
                <button key={value} type="button" role="radio" aria-checked={card.font === value} tabIndex={index === selectedIndex ? 0 : -1} onClick={() => commit({ font: value })}
                  style={{ fontFamily: stack, fontWeight: weight }}
                  className={`min-h-[44px] truncate rounded border px-2 py-1 text-sm pointer-fine:sm:min-h-0 ${card.font === value ? 'border-port-accent bg-port-accent/15 text-port-text' : 'border-port-border bg-port-bg text-port-text-muted'}`}>
                  {label}
                </button>
                );
              })}
            </div>
          </div>
          <div className="flex flex-wrap items-end gap-x-4 gap-y-2">
            <div className="min-w-[10rem] flex-1">
              <label htmlFor="mv-title-card-size" className={labelCls}>Size {field('size')}%</label>
              <input id="mv-title-card-size" type="range" min={TITLE_CARD_LIMITS.sizeMin} max={TITLE_CARD_LIMITS.sizeMax} step={5} value={field('size')}
                onChange={(e) => edit({ size: Number(e.target.value) })} onPointerUp={() => commit()} onKeyUp={() => commit()} onBlur={() => commit()}
                className="h-11 w-full sm:h-auto" />
            </div>
            <div>
              <label htmlFor="mv-title-card-color" className={labelCls}>Text</label>
              <input id="mv-title-card-color" type="color" value={card.color}
                onChange={(e) => edit({ color: e.target.value })} onBlur={() => commit()} className="h-11 w-14 rounded border border-port-border bg-port-bg pointer-fine:sm:h-8" />
            </div>
            <div>
              <label htmlFor="mv-title-card-title-color" className={labelCls}>Title</label>
              <input id="mv-title-card-title-color" type="color" value={card.titleColor || (card.style === 'mtv' ? TITLE_CARD_MTV_COLORS.title : card.color)}
                onChange={(e) => edit({ titleColor: e.target.value })} onBlur={() => commit()} className="h-11 w-14 rounded border border-port-border bg-port-bg pointer-fine:sm:h-8" />
            </div>
            {card.style === 'mtv' && (
              <div>
                <label htmlFor="mv-title-card-accent" className={labelCls}>Bar</label>
                <input id="mv-title-card-accent" type="color" value={card.accentColor || TITLE_CARD_MTV_COLORS.accent}
                  onChange={(e) => edit({ accentColor: e.target.value })} onBlur={() => commit()} className="h-11 w-14 rounded border border-port-border bg-port-bg pointer-fine:sm:h-8" />
              </div>
            )}
            <label htmlFor="mv-title-card-quote" className="inline-flex min-h-[44px] items-center gap-2 text-xs text-port-text-muted pointer-fine:sm:min-h-0">
              <input id="mv-title-card-quote" type="checkbox" checked={card.quoteTitle} onChange={(e) => commit({ quoteTitle: e.target.checked })} className="h-4 w-4" />
              Quote the title
            </label>
            {onPreview && (
              <button type="button" onClick={() => onPreview(Math.max(0, card.startSec - 0.5))}
                className="inline-flex min-h-[44px] items-center gap-1 text-xs text-port-accent pointer-fine:sm:min-h-0">
                <Play size={13} aria-hidden="true" /> Play from {clock(Math.max(0, card.startSec - 0.5))}
              </button>
            )}
          </div>
          {overlap && (
            <p className="text-xs text-port-warning" role="status">
              A sung line starts at {clock(overlap.startSec)} while the card is up. Check the corner in the preview
              {endBefore > card.startSec + TITLE_CARD_LIMITS.windowMin && (
                <>, or{' '}
                  <button type="button" onClick={() => commit({ endSec: endBefore })} className="min-h-[44px] px-1 text-port-accent pointer-fine:sm:min-h-0">
                    end it at {clock(endBefore)}
                  </button>
                </>
              )}.
            </p>
          )}
        </>
      )}
    </section>
  );
}
