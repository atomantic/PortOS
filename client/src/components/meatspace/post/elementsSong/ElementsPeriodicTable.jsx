import { useState, useEffect, useRef, useMemo, useCallback } from 'react';
import { ChevronLeft, ChevronRight, X, Search, Eye, BarChart3, Gauge, ShieldCheck } from '../../../icons';
import useSwapFocus from '../../../../hooks/useSwapFocus.js';
import { RapidReaderModal } from '../../../RapidReader';
import { ELEMENTS_PRACTICE_MODES as PRACTICE_MODES } from '../trainerModes';
import { PERIODIC_TABLE, ELEMENT_CATEGORIES, ROW_LABELS, getCategory, elementMasteryProgress, recommendedElementsMode } from './elementsData';

export function ElementsSongMain({ item, mastery, onSelectMode, onBack, onAttestMastery }) {
  const recommendedMode = recommendedElementsMode(mastery);
  const elementMap = useMemo(() => item.content?.elementMap ?? {}, [item]);
  const masteredElementCount = Object.keys(elementMap)
    .filter(symbol => elementMasteryProgress(mastery.elements?.[symbol]).mastered).length;
  const songElements = useMemo(() => {
    const s = new Set();
    for (const line of item.content?.lines || []) {
      for (const sym of line.elements || []) s.add(sym);
    }
    return s;
  }, [item]);

  const [tableView, setTableView] = useState('mastery');
  const [hoveredElement, setHoveredElement] = useState(null);
  const [hoverPos, setHoverPos] = useState(null);
  // Short close delay lets the pointer travel from a cell into the tooltip without
  // dismissing it (WCAG 1.4.13: hoverable); Escape closes it immediately.
  const tooltipCloseTimer = useRef(null);
  const cancelTooltipClose = useCallback(() => {
    clearTimeout(tooltipCloseTimer.current);
    tooltipCloseTimer.current = null;
  }, []);
  const closeTooltip = useCallback(() => {
    cancelTooltipClose();
    setHoveredElement(null);
    setHoverPos(null);
  }, [cancelTooltipClose]);
  const scheduleTooltipClose = useCallback(() => {
    cancelTooltipClose();
    tooltipCloseTimer.current = setTimeout(closeTooltip, 150);
  }, [cancelTooltipClose, closeTooltip]);
  useEffect(() => {
    if (!hoveredElement) return undefined;
    const onKeyDown = (e) => { if (e.key === 'Escape') closeTooltip(); };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [hoveredElement, closeTooltip]);
  useEffect(() => cancelTooltipClose, [cancelTooltipClose]);
  const [selectedElement, setSelectedElement] = useState(null);
  const [searchQuery, setSearchQuery] = useState('');
  // Speed-reading (RSVP): { text, title } while the rapid reader modal is open.
  const [rapidRead, setRapidRead] = useState(null);
  // Per-verse expand overrides ({ [chunkId]: bool }). Absent → falls back to
  // isHighlighted so selecting an element still auto-opens its verses.
  const [openVerses, setOpenVerses] = useState({});
  const [attestConfirming, setAttestConfirming] = useState(false);
  const attestRef = useSwapFocus(attestConfirming);
  const [attesting, setAttesting] = useState(false);
  const [attestError, setAttestError] = useState('');
  const retention = mastery.retention || { status: 'learning' };

  async function confirmAttestation() {
    setAttesting(true);
    setAttestError('');
    const result = await onAttestMastery().catch(() => null);
    setAttesting(false);
    if (result) setAttestConfirming(false);
    else setAttestError('Could not save mastery. Please try again.');
  }

  const songText = useMemo(
    () => (item.content?.lines || []).map(l => l.text).join(' '),
    [item]
  );

  const elementVerseMap = useMemo(() => {
    const map = {};
    for (const chunk of item.content?.chunks || []) {
      const lines = item.content.lines.slice(chunk.lineRange[0], chunk.lineRange[1] + 1);
      for (const line of lines) {
        for (const sym of line.elements || []) {
          if (!map[sym]) map[sym] = [];
          if (!map[sym].includes(chunk.id)) map[sym].push(chunk.id);
        }
      }
    }
    return map;
  }, [item]);

  const searchMatches = useMemo(() => {
    if (!searchQuery.trim()) return null;
    const q = searchQuery.toLowerCase();
    const matches = new Set();
    for (const [sym, info] of Object.entries(elementMap)) {
      if (sym.toLowerCase().includes(q) || info.name.toLowerCase().includes(q) || String(info.atomicNumber).includes(q)) matches.add(sym);
    }
    return matches;
  }, [searchQuery, elementMap]);

  const highlightedChunks = selectedElement ? (elementVerseMap[selectedElement] || []) : [];

  return (
    <div className="space-y-6">
      <div className="flex items-center gap-3">
        <button aria-label="Back" onClick={onBack} className="min-h-[44px] min-w-[44px] inline-flex items-center justify-center rounded-lg text-gray-400 hover:text-white hover:bg-port-card transition-colors shrink-0"><ChevronLeft size={20} /></button>
        <h2 className="text-lg sm:text-xl font-bold text-white leading-tight">The Elements Song</h2>
        <span className="text-gray-500 text-xs sm:text-sm ml-auto shrink-0">Tom Lehrer</span>
      </div>

      {/* Mastery header */}
      <div className="bg-port-card border border-port-border rounded-lg p-4 flex flex-col gap-2 sm:flex-row sm:items-center sm:justify-between">
        <div>
          <div className="text-gray-400 text-sm">Overall Mastery</div>
          <div className={`text-2xl font-bold font-mono ${mastery.overallPct >= 80 ? 'text-port-success' : mastery.overallPct >= 40 ? 'text-port-warning' : 'text-gray-500'}`}>
            {mastery.overallPct}%
          </div>
        </div>
        <div className="text-left sm:text-right text-sm text-gray-500">
          <div>{masteredElementCount} / {Object.keys(elementMap).length} elements mastered</div>
          <div>{Object.keys(elementMap).length} elements in song</div>
          <div className="text-xs text-gray-600">Mastery becomes durable after 3 checks at 80%+ accuracy</div>
        </div>
      </div>

      <div className="bg-port-card border border-port-border rounded-lg p-4 flex flex-col sm:flex-row sm:items-center sm:justify-between gap-3">
        <div className="flex items-start gap-3">
          <ShieldCheck size={20} className={retention.status === 'lapsed' ? 'text-amber-400' : 'text-emerald-400'} />
          <div>
            <div className="text-white text-sm font-medium">
              {retention.status === 'attested' && 'Mastery attested'}
              {retention.status === 'mastered' && (retention.spotCheckCompletedAt ? 'Mastery verified permanently' : 'Mastery verified')}
              {retention.status === 'lapsed' && 'Review resumed'}
              {retention.status === 'learning' && 'Still learning'}
            </div>
            <div className="text-xs text-gray-500 mt-0.5">
              {retention.status === 'attested' && 'Removed from routine practice; one surprise spot check will verify it.'}
              {retention.status === 'mastered' && (retention.spotCheckCompletedAt ? 'No more time decay or scheduled reviews.' : 'One future spot check remains; ordinary misses will not erase mastery.')}
              {retention.status === 'lapsed' && 'A spot check showed a weak area, so this item is back in the routine.'}
              {retention.status === 'learning' && 'Already know every element? You can attest now and verify it once later.'}
            </div>
          </div>
        </div>
        {retention.status === 'learning' && (
          attestConfirming ? (
            <div className="flex items-center gap-2">
              <button ref={attestRef} onClick={() => setAttestConfirming(false)} disabled={attesting} className="min-h-11 px-3 text-sm text-gray-400 hover:text-white">Cancel</button>
              <button onClick={confirmAttestation} disabled={attesting} className="min-h-11 px-3 text-sm bg-emerald-600 hover:bg-emerald-500 disabled:opacity-50 text-white rounded-lg">
                {attesting ? 'Saving...' : 'Yes, I know these'}
              </button>
            </div>
          ) : (
            <button ref={attestRef} onClick={() => setAttestConfirming(true)} className="shrink-0 min-h-11 px-3 text-sm border border-emerald-500/40 text-emerald-400 hover:bg-emerald-500/10 rounded-lg">
              I already know this
            </button>
          )
        )}
        {attestError && <div role="alert" className="text-xs text-port-error">{attestError}</div>}
      </div>

      {/* Practice Modes — above the periodic table so the page leads with what
          to DO, not what to look at (issue #3249). The recommended mode carries a
          "Start here" hint so the five options aren't an undirected menu. */}
      <div className="space-y-3">
        <h3 className="text-sm font-medium text-gray-400">Practice</h3>
        {PRACTICE_MODES.map(m => {
          const recommended = m.id === recommendedMode;
          return (
            <button key={m.id} onClick={() => onSelectMode(m.id)}
              className={`w-full bg-port-card border rounded-lg p-4 text-left transition-colors flex items-center gap-4 ${
                recommended ? 'border-emerald-500/60 hover:border-emerald-400' : 'border-port-border hover:border-port-accent/50'
              }`}>
              <m.icon size={20} className="text-emerald-400 shrink-0" />
              <div className="min-w-0">
                <div className="flex items-center gap-2">
                  <span className="text-white font-medium">{m.label}</span>
                  {recommended && (
                    <span className="text-[10px] uppercase tracking-wide text-emerald-400 border border-emerald-500/40 rounded px-1.5 py-0.5">
                      Start here
                    </span>
                  )}
                </div>
                <div className="text-gray-500 text-sm">{m.desc}</div>
              </div>
            </button>
          );
        })}
        {/* Rapid Read — RSVP speed-reading of the whole song to burn the element
            order into memory one word at a time. Stays a modal (it's also
            triggerable per-verse below), so it isn't a routable practice mode. */}
        <button onClick={() => setRapidRead({ text: songText, title: 'The Elements Song' })}
          className="w-full bg-port-card border border-port-border rounded-lg p-4 text-left hover:border-port-accent/50 transition-colors flex items-center gap-4">
          <Gauge size={20} className="text-emerald-400 shrink-0" />
          <div>
            <div className="text-white font-medium">Rapid Read</div>
            <div className="text-gray-500 text-sm">Speed-read the full lyrics one word at a time (RSVP)</div>
          </div>
        </button>
      </div>

      {/* Periodic Table */}
      <div className="bg-port-card border border-port-border rounded-lg p-4">
        <div className="flex flex-col gap-2 mb-3 sm:flex-row sm:items-center sm:justify-between">
          <h3 className="text-sm font-medium text-gray-400">Periodic Table</h3>
          <div className="flex items-center gap-2">
            <div className="relative flex-1 sm:flex-none">
              <Search size={14} className="absolute left-2 top-1/2 -translate-y-1/2 text-gray-600" />
              <input type="text" value={searchQuery} onChange={e => setSearchQuery(e.target.value)} placeholder="Search..." aria-label="Search elements"
                className="w-full sm:w-32 bg-port-bg border border-port-border rounded pl-7 pr-2 py-1.5 sm:py-1 text-xs text-white placeholder-gray-600 focus:border-port-accent focus:outline-none" />
            </div>
            <div role="group" aria-label="Periodic table view" className="flex bg-port-bg rounded border border-port-border shrink-0">
              <button type="button" aria-pressed={tableView === 'mastery'} onClick={() => setTableView('mastery')} className={`flex items-center gap-1 px-2 py-1.5 sm:py-1 text-xs rounded-l transition-colors ${tableView === 'mastery' ? 'bg-port-accent/20 text-port-accent' : 'text-gray-500 hover:text-white'}`}>
                <BarChart3 size={12} aria-hidden="true" /> Mastery
              </button>
              <button type="button" aria-pressed={tableView === 'category'} onClick={() => setTableView('category')} className={`flex items-center gap-1 px-2 py-1.5 sm:py-1 text-xs rounded-r transition-colors ${tableView === 'category' ? 'bg-port-accent/20 text-port-accent' : 'text-gray-500 hover:text-white'}`}>
                <Eye size={12} aria-hidden="true" /> Category
              </button>
            </div>
          </div>
        </div>

        <div className="relative">
          <div className="overflow-x-auto pb-1">
            <div className="inline-grid gap-[2px] sm:gap-[3px]" style={{ gridTemplateColumns: 'auto repeat(18, auto)' }}>
            {PERIODIC_TABLE.map((row, ri) => [
              <div key={`label-${ri}`} className="w-[38px] sm:w-[70px] h-[30px] sm:h-[36px] flex items-center justify-end pr-1 sm:pr-1.5 text-[8px] sm:text-[9px] text-gray-600 italic leading-tight text-right">
                {ROW_LABELS[ri] || ''}
              </div>,
              ...row.map((sym, ci) => {
                if (!sym) return <div key={`${ri}-${ci}`} className="w-[30px] sm:w-[36px] h-[30px] sm:h-[36px]" />;
                const inSong = songElements.has(sym);
                const m = mastery.elements?.[sym];
                const progress = elementMasteryProgress(m);
                const cat = getCategory(sym);
                const isHovered = hoveredElement === sym;
                const isSelected = selectedElement === sym;
                const dimmed = searchMatches && !searchMatches.has(sym);

                let bg, borderColor, catBorderStyle;
                if (tableView === 'mastery') {
                  bg = !inSong ? 'bg-gray-800/30' : progress.mastered ? 'bg-emerald-600/60' : progress.accuracy >= 0.5 ? 'bg-amber-600/50' : progress.attempts > 0 ? 'bg-red-600/40' : 'bg-port-border';
                  borderColor = isSelected ? 'border-port-accent' : cat ? cat.border : 'border-transparent';
                  catBorderStyle = cat ? 'border-l-2' : '';
                } else {
                  bg = cat ? cat.color : 'bg-gray-800/30';
                  borderColor = isSelected ? 'border-white' : cat ? cat.border : 'border-transparent';
                  catBorderStyle = '';
                }

                const textColor = dimmed ? 'text-gray-800' : !inSong && tableView === 'mastery' ? 'text-gray-700' : 'text-white';
                const atomicNum = elementMap[sym]?.atomicNumber;

                const toggleSelected = () => setSelectedElement(prev => prev === sym ? null : sym);
                const showTooltip = (el) => {
                  cancelTooltipClose();
                  setHoveredElement(sym);
                  const rect = el.getBoundingClientRect();
                  setHoverPos({ x: rect.left + rect.width / 2, y: rect.top });
                };
                const status = !inSong ? 'not in song' : progress.mastered ? 'mastered' : progress.attempts > 0 ? 'learning' : 'not practiced';
                const label = `${elementMap[sym]?.name || sym}, ${sym}${atomicNum ? `, atomic number ${atomicNum}` : ''}${cat ? `, ${cat.label}` : ''}, ${status}`;

                return (
                  <button key={`${ri}-${ci}`} type="button"
                    aria-label={label}
                    aria-pressed={isSelected}
                    className={`relative w-[30px] sm:w-[36px] h-[30px] sm:h-[36px] flex flex-col items-center justify-center font-mono rounded-sm border cursor-pointer transition-all duration-150 ${bg} ${textColor} ${borderColor} ${catBorderStyle} ${dimmed ? 'opacity-30' : ''} ${isHovered ? 'scale-125 z-10 shadow-lg shadow-black/50 ring-1 ring-white/30' : ''} ${isSelected ? 'ring-2 ring-port-accent' : ''}`}
                    onMouseEnter={(e) => showTooltip(e.currentTarget)}
                    onMouseLeave={scheduleTooltipClose}
                    onFocus={(e) => showTooltip(e.currentTarget)}
                    onBlur={closeTooltip}
                    onClick={toggleSelected}
                  >
                    {atomicNum && <span aria-hidden="true" className="text-[7px] leading-none absolute top-0.5 left-1">{atomicNum}</span>}
                    <span aria-hidden="true" className="text-[10px] leading-none font-semibold">{sym}</span>
                  </button>
                );
              })
            ])}
            </div>
          </div>
          {/* Mobile scroll affordance — hints the table extends to the right */}
          <div className="sm:hidden pointer-events-none absolute top-0 right-0 bottom-1 w-8 bg-gradient-to-l from-port-card to-transparent" />
        </div>

        {/* Legend */}
        {tableView === 'mastery' ? (
          <div className="flex flex-wrap gap-3 mt-3 text-xs text-gray-500">
            <span className="flex items-center gap-1"><span className="w-3 h-3 rounded-sm bg-emerald-600/60 inline-block" /> Mastered</span>
            <span className="flex items-center gap-1"><span className="w-3 h-3 rounded-sm bg-amber-600/50 inline-block" /> Learning</span>
            <span className="flex items-center gap-1"><span className="w-3 h-3 rounded-sm bg-red-600/40 inline-block" /> Needs work</span>
            <span className="flex items-center gap-1"><span className="w-3 h-3 rounded-sm bg-port-border inline-block" /> Not started</span>
            <span className="flex items-center gap-1"><span className="w-3 h-3 rounded-sm bg-gray-800/30 inline-block" /> Not in song</span>
          </div>
        ) : (
          <div className="flex flex-wrap gap-2 mt-3 text-xs text-gray-500">
            {Object.entries(ELEMENT_CATEGORIES).map(([id, cat]) => (
              <span key={id} className="flex items-center gap-1"><span className={`w-3 h-3 rounded-sm ${cat.color} inline-block`} />{cat.label}</span>
            ))}
          </div>
        )}

        {/* Selected element detail */}
        {selectedElement && (
          <SelectedElementDetail sym={selectedElement} elementMap={elementMap} mastery={mastery}
            inSong={songElements.has(selectedElement)} category={getCategory(selectedElement)}
            verses={elementVerseMap[selectedElement] || []} chunks={item.content?.chunks || []}
            lines={item.content?.lines || []} onClear={() => setSelectedElement(null)} />
        )}
      </div>

      {/* Verse breakdown */}
      <div className="bg-port-card border border-port-border rounded-lg p-4">
        <h3 className="text-sm font-medium text-gray-400 mb-3">Verses</h3>
        <div className="space-y-3">
          {(item.content?.chunks || []).map(chunk => {
            const chunkMastery = mastery.chunks?.[chunk.id];
            const pct = chunkMastery?.attempts > 0 ? Math.round((chunkMastery.correct / chunkMastery.attempts) * 100) : 0;
            const lines = item.content.lines.slice(chunk.lineRange[0], chunk.lineRange[1] + 1);
            const isHighlighted = highlightedChunks.includes(chunk.id);
            const isOpen = openVerses[chunk.id] ?? isHighlighted;

            // Custom disclosure (not <details>/<summary>): the collapsed row must
            // keep BOTH the toggle and the always-visible Rapid Read trigger, and
            // an interactive control can't live inside a <summary>. So the toggle
            // and the gauge button are independent siblings on the row.
            return (
              <div key={chunk.id}>
                <div className="flex items-center gap-2">
                  <button type="button" onClick={() => setOpenVerses(prev => ({ ...prev, [chunk.id]: !isOpen }))}
                    aria-expanded={isOpen}
                    className={`flex-1 min-w-0 flex items-center justify-between gap-2 pointer-coarse:min-h-11 cursor-pointer text-sm py-1 hover:text-white transition-colors ${isHighlighted ? 'text-port-accent font-medium' : 'text-gray-300'}`}>
                    <span className="min-w-0 flex items-center gap-1.5">
                      <ChevronRight size={14} className={`shrink-0 transition-transform ${isOpen ? 'rotate-90' : ''}`} />
                      <span className="truncate">{chunk.label}{isHighlighted && <span className="text-xs text-port-accent/60 ml-2">contains {selectedElement}</span>}</span>
                    </span>
                    <span className={`font-mono text-xs shrink-0 ${pct >= 80 ? 'text-port-success' : pct > 0 ? 'text-port-warning' : 'text-gray-600'}`}>
                      {pct > 0 ? `${pct}%` : '—'}
                    </span>
                  </button>
                  <button type="button" onClick={() => setRapidRead({ text: lines.map(l => l.text).join(' '), title: chunk.label })}
                    className="pointer-coarse:min-h-11 pointer-coarse:min-w-11 shrink-0 flex items-center justify-center w-7 h-7 rounded-md border border-port-border text-gray-500 hover:text-emerald-400 hover:border-emerald-400/50 transition-colors"
                    title={`Rapid read ${chunk.label}`} aria-label={`Rapid read ${chunk.label}`}>
                    <Gauge size={13} />
                  </button>
                </div>
                {isOpen && (
                  <div className="mt-2 ml-2 space-y-1">
                    {lines.map((line, i) => {
                      const lineHasSelected = selectedElement && line.elements?.includes(selectedElement);
                      return (
                        <div key={i} className={`text-xs leading-relaxed transition-colors ${lineHasSelected ? 'text-white font-medium' : 'text-gray-500'}`}>
                          {line.text}
                          {lineHasSelected && <span className="text-port-accent/60 text-[10px] ml-1">[{line.elements.join(', ')}]</span>}
                        </div>
                      );
                    })}
                  </div>
                )}
              </div>
            );
          })}
        </div>
      </div>

      {/* Speed-reading (RSVP) overlay — whole song or a single verse */}
      <RapidReaderModal
        open={!!rapidRead}
        text={rapidRead?.text || ''}
        title={rapidRead ? `Rapid Read — ${rapidRead.title}` : 'Rapid Read'}
        focalColor="#34d399"
        wpm={300}
        onClose={() => setRapidRead(null)}
      />

      {/* Fixed-position hover tooltip */}
      {hoveredElement && hoverPos && (
        <ElementTooltip sym={hoveredElement} elementMap={elementMap} mastery={mastery}
          inSong={songElements.has(hoveredElement)} category={getCategory(hoveredElement)}
          verses={elementVerseMap[hoveredElement] || []} chunks={item.content?.chunks || []} pos={hoverPos}
          onMouseEnter={cancelTooltipClose} onMouseLeave={scheduleTooltipClose} />
      )}
    </div>
  );
}

function ElementTooltip({ sym, elementMap, mastery, inSong, category, verses, chunks, pos, onMouseEnter, onMouseLeave }) {
  const info = elementMap[sym];
  const progress = elementMasteryProgress(mastery.elements?.[sym]);
  const pct = progress.attempts > 0 ? Math.round(progress.accuracy * 100) : null;
  const verseLabels = verses.map(v => chunks.find(c => c.id === v)?.label).filter(Boolean);

  return (
    <div style={{ position: 'fixed', left: `${Math.max(8, Math.min(pos.x - 120, window.innerWidth - 256))}px`, top: `${Math.max(8, pos.y - 8)}px`, transform: 'translateY(-100%)', zIndex: 9999 }}
      role="tooltip" onMouseEnter={onMouseEnter} onMouseLeave={onMouseLeave}
      className="w-[240px] bg-port-bg border border-port-border rounded-lg p-2.5 shadow-xl shadow-black/60">
      <div className="flex items-start gap-3">
        <div className="flex flex-col items-center gap-0 min-w-[40px]">
          <span className="text-[9px] text-gray-600">{info?.atomicNumber || '?'}</span>
          <span className="text-xl font-bold font-mono text-white leading-tight">{sym}</span>
          <span className="text-[10px] text-gray-400">{info?.name || sym}</span>
        </div>
        <div className="flex-1 space-y-0.5 text-[11px]">
          {category && <div className="text-gray-500">{category.label}</div>}
          {inSong ? (
            <>
              <div className="text-gray-500">
                Status: <span className={`font-medium ${progress.mastered ? 'text-port-success' : progress.attempts > 0 ? 'text-port-warning' : 'text-gray-600'}`}>
                  {progress.mastered ? 'Mastered' : progress.attempts > 0 ? 'Learning' : 'Not practiced'}
                </span>
              </div>
              <div className="text-gray-500">
                Accuracy: <span className="font-mono text-gray-300">{pct != null ? `${pct}%` : '—'}</span>
                {progress.attempts > 0 && <span className="text-gray-600 ml-1">({progress.correct}/{progress.attempts}{progress.hasRecent ? ' recent' : ''})</span>}
              </div>
              {verseLabels.length > 0 && <div className="text-gray-500">In: {verseLabels.join(', ')}</div>}
            </>
          ) : (
            <div className="text-gray-600 italic">Not in song</div>
          )}
        </div>
      </div>
    </div>
  );
}

function SelectedElementDetail({ sym, elementMap, mastery, inSong, category, verses, chunks, lines, onClear }) {
  const info = elementMap[sym];
  const progress = elementMasteryProgress(mastery.elements?.[sym]);
  const pct = progress.attempts > 0 ? Math.round(progress.accuracy * 100) : null;
  const verseLabels = verses.map(v => chunks.find(c => c.id === v)?.label).filter(Boolean);
  const containingLines = lines.filter(l => l.elements?.includes(sym));

  return (
    <div className="mt-3 bg-port-bg border border-port-accent/30 rounded-lg p-4 space-y-3">
      <div className="flex items-start justify-between">
        <div className="flex items-center gap-3">
          <div className="text-center">
            <span className="text-[10px] text-gray-600 block">{info?.atomicNumber || '?'}</span>
            <span className="text-3xl font-bold font-mono text-white">{sym}</span>
          </div>
          <div>
            <div className="text-white font-medium">{info?.name || sym}</div>
            {category && <div className="text-xs text-gray-500">{category.label}</div>}
          </div>
        </div>
        <button aria-label="Close" onClick={onClear} className="text-gray-500 hover:text-white transition-colors min-h-[44px] min-w-[44px] flex items-center justify-center"><X size={16} /></button>
      </div>
      {inSong ? (
        <>
          <div className="flex flex-wrap items-center gap-4 text-sm">
            <div>
              <span className="text-gray-500">Status: </span>
              <span className={`font-medium ${progress.mastered ? 'text-port-success' : progress.attempts > 0 ? 'text-port-warning' : 'text-gray-600'}`}>
                {progress.mastered ? 'Mastered' : progress.attempts > 0 ? 'Learning' : 'Not practiced'}
              </span>
            </div>
            <div className="text-gray-500">
              Accuracy: <span className="font-mono text-gray-300">{pct != null ? `${pct}%` : '—'}</span>
              {progress.attempts > 0 && <span className="text-xs ml-1">({progress.correct}/{progress.attempts}{progress.hasRecent ? ' recent' : ''})</span>}
            </div>
          </div>
          {containingLines.length > 0 && (
            <div className="space-y-1">
              <div className="text-xs text-gray-500">Appears in {verseLabels.join(', ')}:</div>
              {containingLines.map((line, i) => (
                <div key={i} className="text-xs text-gray-400 bg-port-card rounded px-2 py-1.5 font-mono">{line.text}</div>
              ))}
            </div>
          )}
        </>
      ) : (
        <div className="text-sm text-gray-600 italic">This element is not featured in The Elements Song</div>
      )}
    </div>
  );
}
