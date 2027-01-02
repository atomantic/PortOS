import { useId, useMemo, useState } from 'react';
import { Copy, LayoutGrid, List, RotateCcw, Save, Trash2 } from '../icons';
import {
  FILM_LOOK_CONTROLS, FILM_LOOK_GROUPS, FILM_LOOK_PRESET_CATEGORIES, FILM_LOOK_PRESETS,
  describeFilmLook, filmLookPreset, isFilmLookNeutral, normalizeFilmLook, sameFilmLook, scaleFilmLook,
} from '../../lib/filmLook.js';
import { copyToClipboard } from '../../lib/clipboard';
import { onColorPicked } from '../../lib/colorPicked.js';
import { safeReadStorage, safeWriteStorage } from '../../lib/safeStorage.js';
import FilmLookThumb from './FilmLookThumb.jsx';
import useSwapFocus from '../../hooks/useSwapFocus.js';

const VIEW_STORAGE_KEY = 'portos-film-look-preset-view';
const FILTER_LABELS = {
  'stock-35mm': '35mm Stocks',
  'camera-16mm': '16mm Cameras',
  'camera-super8': 'Super 8 Cameras',
  analog: 'Analog & Creative',
};
const GAUGE_BADGES = { '35mm': '35mm', '16mm': '16mm', 'Super 8': 'S8' };

const groupControls = (groupId) => FILM_LOOK_CONTROLS.filter((control) => control.group === groupId);
// Modifiers and tints ride under the effect they shape: they show once that effect is on.
const dependsOn = {
  halationColor: 'halation', castColor: 'cast', shadowColor: 'splitTone', highlightColor: 'splitTone',
  grainColor: 'grain', leakColor: 'leak',
};
const controlParent = (control) => control.modifier || dependsOn[control.id];
const shown = (control, look) => !controlParent(control) || Math.abs(look[controlParent(control)]) > 0;
const displayValue = (control, value) => {
  if (control.unit) return `${value} ${control.unit}`;
  return control.min < 0 ? `${value > 0 ? '+' : ''}${Math.round(value * 100)}` : `${Math.round(value * 100)}%`;
};

function Slider({ control, value, onChange, onCommit, id }) {
  return (
    <div className="space-y-0.5">
      <div className="flex items-baseline justify-between gap-2 text-xs">
        <label htmlFor={id} className="min-w-0 truncate">
          <span className="text-port-text">{control.label}</span>{' '}
          <span className="ml-1.5 text-port-text-muted">{control.term}</span>
        </label>
        <span className="tabular-nums text-port-text-muted">{displayValue(control, value)}</span>
      </div>
      <input id={id} type="range" min={control.min} max={control.max} step={control.step} value={value} title={control.hint}
        onChange={(event) => onChange(Number(event.target.value))}
        onPointerUp={onCommit} onKeyUp={onCommit} onBlur={onCommit}
        className="block h-6 w-full accent-port-accent" />
    </div>
  );
}

const chipCls = (on) => `min-h-[44px] rounded-full border px-3 py-1 pointer-fine:sm:min-h-0 ${on ? 'border-port-accent bg-port-accent/20 text-port-accent' : 'border-port-border bg-port-bg text-port-text-muted hover:text-port-text'}`;
const tabCls = (on) => `min-h-[44px] rounded border px-2 py-0.5 text-[11px] pointer-fine:sm:min-h-0 ${on ? 'border-port-accent bg-port-accent/20 text-port-accent' : 'border-port-border bg-port-bg text-port-text-muted hover:text-port-text'}`;
const tileCls = (on) => `w-full space-y-1 rounded border p-1 text-left text-[11px] text-port-text hover:border-port-accent ${on ? 'border-port-accent bg-port-accent/15' : 'border-port-border bg-port-bg'}`;

// A single preset (built-in or user-saved) rendered either as a live visual preview tile or a compact chip.
function PresetItem({ label, summary, look, gauge = null, active, view, previewSrc, playing, onApply, onEnter, onLeave }) {
  const badge = gauge ? GAUGE_BADGES[gauge] : null;
  if (view === 'tiles') {
    return (
      <li className="min-w-0">
        <button
          type="button"
          onClick={onApply}
          title={summary}
          aria-pressed={active}
          onPointerEnter={onEnter}
          onPointerLeave={onLeave}
          onFocus={onEnter}
          onBlur={onLeave}
          className={tileCls(active)}
        >
          <span className="relative block" aria-hidden="true">
            <FilmLookThumb look={look} src={previewSrc} playing={playing} />
            {badge && (
              <span className="port-media-overlay pointer-events-none absolute top-1 right-1 rounded px-1 py-px font-mono text-[9px] leading-tight">
                {badge}
              </span>
            )}
          </span>
          <span className="block break-words px-0.5 leading-tight">{label}</span>
        </button>
      </li>
    );
  }
  return (
    <button
      type="button"
      onClick={onApply}
      title={summary}
      aria-pressed={active}
      onPointerEnter={onEnter}
      onPointerLeave={onLeave}
      onFocus={onEnter}
      onBlur={onLeave}
      className={chipCls(active)}
    >
      {label}
    </button>
  );
}

// The install's saved looks (shared across Music Video, Film and Gallery): tap one to apply it,
// hover to preview it, save the current look under a name, or delete the saved look the controls match.
function SavedLooks({ look, saved, matched, onApply, view, previewSrc, hoveredId, onEnter, onLeave }) {
  const nameId = useId();
  const [naming, setNaming] = useState(false);
  const [name, setName] = useState('');
  const [confirming, setConfirming] = useState(false);
  const deleteRef = useSwapFocus(confirming);
  const nameRef = useSwapFocus(naming);
  const submit = (event) => {
    event.preventDefault();
    if (!name.trim()) return;
    saved.save(name, look);
    setNaming(false);
    setName('');
  };
  if (!saved.loaded) return null;
  return (
    <div className="space-y-1.5">
      {saved.presets.length > 0 && (
        <div className="space-y-1" role="group" aria-label="Your saved looks">
          <span className="text-[11px] font-medium text-port-text-muted">Your saved looks (shared across Film &amp; Music Video)</span>
          {view === 'tiles' ? (
            <ul className="grid grid-cols-[repeat(auto-fill,minmax(7rem,1fr))] gap-1.5">
              {saved.presets.map((preset) => {
                const key = `saved:${preset.id}`;
                return (
                  <PresetItem
                    key={preset.id}
                    label={preset.label}
                    summary="Saved custom look"
                    look={preset.look}
                    active={matched?.id === preset.id}
                    view={view}
                    previewSrc={previewSrc}
                    playing={hoveredId === key}
                    onApply={() => { setConfirming(false); onApply(preset.look); }}
                    onEnter={() => onEnter(key, preset.look, preset.label)}
                    onLeave={() => onLeave(key)}
                  />
                );
              })}
            </ul>
          ) : (
            <div className="flex flex-wrap gap-1.5">
              {saved.presets.map((preset) => {
                const key = `saved:${preset.id}`;
                return (
                  <PresetItem
                    key={preset.id}
                    label={preset.label}
                    summary="Saved custom look"
                    look={preset.look}
                    active={matched?.id === preset.id}
                    view={view}
                    previewSrc={previewSrc}
                    playing={hoveredId === key}
                    onApply={() => { setConfirming(false); onApply(preset.look); }}
                    onEnter={() => onEnter(key, preset.look, preset.label)}
                    onLeave={() => onLeave(key)}
                  />
                );
              })}
            </div>
          )}
        </div>
      )}
      {naming ? (
        <form onSubmit={submit} className="flex flex-wrap items-center gap-2">
          <label htmlFor={nameId} className="text-port-text-muted">Name</label>
          <input id={nameId} value={name} onChange={(event) => setName(event.target.value)} maxLength={60} autoFocus
            className="min-h-[44px] min-w-0 flex-1 rounded border border-port-border bg-port-bg px-2 pointer-fine:sm:min-h-0 sm:py-1" />
          <button type="submit" disabled={!name.trim()} className="port-btn port-btn-primary min-h-[44px] pointer-fine:sm:min-h-0">Save</button>
          <button type="button" onClick={() => setNaming(false)} className="min-h-[44px] px-2 pointer-fine:sm:min-h-0">Cancel</button>
        </form>
      ) : matched ? (
        confirming ? (
          <div className="flex flex-wrap items-center gap-2">
            <span>Delete &ldquo;{matched.label}&rdquo;?</span>
            <button type="button" onClick={() => { saved.remove(matched.id); setConfirming(false); }} className="min-h-[44px] px-2 text-port-error pointer-fine:sm:min-h-0">Delete</button>
            <button ref={deleteRef} type="button" onClick={() => setConfirming(false)} className="min-h-[44px] px-2 pointer-fine:sm:min-h-0">Keep</button>
          </div>
        ) : (
          <button ref={deleteRef} type="button" onClick={() => setConfirming(true)} className="inline-flex min-h-[44px] items-center gap-1 px-1 text-port-text-muted hover:text-port-text pointer-fine:sm:min-h-0">
            <Trash2 size={12} aria-hidden="true" /> Delete saved look
          </button>
        )
      ) : !isFilmLookNeutral(look) && (
        <button ref={nameRef} type="button" onClick={() => { setName(''); setNaming(true); }} className="inline-flex min-h-[44px] items-center gap-1 px-1 text-port-accent pointer-fine:sm:min-h-0">
          <Save size={12} aria-hidden="true" /> Save as preset
        </button>
      )}
    </div>
  );
}

/**
 * The film look's controls: visual preset preview tiles (or compact chips) grouped
 * by film gauge and stock category (35mm Kodak/Fuji stocks, 16mm, Super 8, Analog),
 * then every slider, color, stock selector and toggle grouped the way a colorist thinks.
 *
 * `previewSrc` feeds the active shot's picture into each preset thumbnail so every stock
 * previews directly over your frame; `onPreview(look, label)` streams hovered presets to
 * the parent's large sample viewer.
 */
export default function FilmLookControls({
  look: given, onChange, onCommit, compact = false, saved = null, previewSrc = null, onPreview = null,
}) {
  const look = normalizeFilmLook(given) || filmLookPreset('none');
  const base = useId();
  // Strength scales the look as it stood after the last preset pick or control
  // edit (its anchor), so dragging it back to 100% restores that look exactly.
  const [anchor, setAnchor] = useState(() => ({ look, amount: 1 }));
  const anchored = sameFilmLook(scaleFilmLook(anchor.look, anchor.amount), look) ? anchor : { look, amount: 1 };
  const [openGroups, setOpenGroups] = useState(() => new Set(compact ? [] : FILM_LOOK_GROUPS.map((group) => group.id)));
  const [category, setCategory] = useState('all');
  const [view, setView] = useState(() => (safeReadStorage(VIEW_STORAGE_KEY) === 'chips' ? 'chips' : 'tiles'));
  const [hoveredId, setHoveredId] = useState(null);

  const changeView = (next) => {
    setView(next);
    safeWriteStorage(VIEW_STORAGE_KEY, next);
  };
  const enterPreview = (id, previewLook, label) => {
    setHoveredId(id);
    onPreview?.(previewLook, label);
  };
  const leavePreview = (id) => {
    setHoveredId((current) => (current === id ? null : current));
    onPreview?.(null, null);
  };

  const presetLooks = useMemo(
    () => new Map(FILM_LOOK_PRESETS.filter((p) => p.id !== 'none').map((p) => [p.id, filmLookPreset(p.id)])),
    [],
  );
  const sections = useMemo(() => {
    const active = FILM_LOOK_PRESETS.filter((p) => p.id !== 'none');
    const categories = category === 'all'
      ? FILM_LOOK_PRESET_CATEGORIES
      : FILM_LOOK_PRESET_CATEGORIES.filter((c) => c.id === category);
    return categories
      .map((cat) => ({ ...cat, presets: active.filter((p) => (p.category || 'analog') === cat.id) }))
      .filter((sec) => sec.presets.length > 0);
  }, [category]);

  const set = (patch, { commit = true } = {}) => {
    const next = normalizeFilmLook({ ...look, ...patch, preset: 'custom' });
    setAnchor({ look: next, amount: 1 });
    onChange?.(next);
    if (commit) onCommit?.(next);
  };
  const live = (patch) => set(patch, { commit: false });
  const commit = () => onCommit?.(look);
  const applyLook = (next) => {
    setHoveredId(null);
    onPreview?.(null, null);
    setAnchor({ look: next, amount: 1 });
    onChange?.(next);
    onCommit?.(next);
  };
  const strengthId = `${base}-strength`;
  const setStrength = (amount) => {
    const next = amount === 1 ? anchored.look : { ...scaleFilmLook(anchored.look, amount), preset: 'custom' };
    setAnchor({ look: anchored.look, amount });
    onChange?.(next);
  };
  const applyPreset = (id) => applyLook(filmLookPreset(id));
  const matched = saved?.presets.find((preset) => sameFilmLook(preset.look, look)) || null;
  const words = describeFilmLook(look);
  const toggleGroup = (id) => setOpenGroups((current) => {
    const next = new Set(current);
    if (next.has(id)) next.delete(id); else next.add(id);
    return next;
  });

  return (
    <div className="space-y-3 text-xs">
      <div className="space-y-2">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <span className="font-medium text-port-text-muted">Presets</span>
          <div className="flex items-center gap-1">
            <div className="inline-flex items-center gap-0.5" role="group" aria-label="Preset preview mode">
              <button
                type="button"
                onClick={() => changeView('tiles')}
                aria-pressed={view === 'tiles'}
                title="Show live thumbnail previews"
                className={tabCls(view === 'tiles')}
              >
                <span className="inline-flex items-center gap-1"><LayoutGrid size={11} aria-hidden="true" /> Previews</span>
              </button>
              <button
                type="button"
                onClick={() => changeView('chips')}
                aria-pressed={view === 'chips'}
                title="Show compact preset chips"
                className={tabCls(view === 'chips')}
              >
                <span className="inline-flex items-center gap-1"><List size={11} aria-hidden="true" /> Chips</span>
              </button>
            </div>
            <button type="button" onClick={() => applyPreset('none')} className="inline-flex min-h-[44px] items-center gap-1 px-1.5 text-port-accent pointer-fine:sm:min-h-0" aria-label="Reset to a clean look">
              <RotateCcw size={12} aria-hidden="true" /> Reset
            </button>
          </div>
        </div>

        <div className="flex flex-wrap gap-1" role="group" aria-label="Film stock category">
          <button type="button" onClick={() => setCategory('all')} aria-pressed={category === 'all'} className={tabCls(category === 'all')}>
            All
          </button>
          {FILM_LOOK_PRESET_CATEGORIES.map((cat) => (
            <button key={cat.id} type="button" onClick={() => setCategory(cat.id)} aria-pressed={category === cat.id} className={tabCls(category === cat.id)}>
              {FILTER_LABELS[cat.id] || cat.label}
            </button>
          ))}
        </div>

        <div className="space-y-2.5" role="group" aria-label="Film look presets">
          {sections.map((section) => (
            <div key={section.id} className="space-y-1">
              {category === 'all' && (
                <div className="text-[10px] font-semibold uppercase tracking-wider text-port-text-subtle">
                  {section.label}
                </div>
              )}
              {view === 'tiles' ? (
                <ul className="grid grid-cols-[repeat(auto-fill,minmax(7rem,1fr))] gap-1.5">
                  {section.presets.map((preset) => {
                    const presetLook = presetLooks.get(preset.id);
                    return (
                      <PresetItem
                        key={preset.id}
                        label={preset.label}
                        summary={preset.summary}
                        look={presetLook}
                        gauge={preset.gauge}
                        active={look.preset === preset.id}
                        view={view}
                        previewSrc={previewSrc}
                        playing={hoveredId === preset.id}
                        onApply={() => applyPreset(preset.id)}
                        onEnter={() => enterPreview(preset.id, presetLook, preset.label)}
                        onLeave={() => leavePreview(preset.id)}
                      />
                    );
                  })}
                </ul>
              ) : (
                <div className="flex flex-wrap gap-1.5">
                  {section.presets.map((preset) => {
                    const presetLook = presetLooks.get(preset.id);
                    return (
                      <PresetItem
                        key={preset.id}
                        label={preset.label}
                        summary={preset.summary}
                        look={presetLook}
                        gauge={preset.gauge}
                        active={look.preset === preset.id}
                        view={view}
                        previewSrc={previewSrc}
                        playing={hoveredId === preset.id}
                        onApply={() => applyPreset(preset.id)}
                        onEnter={() => enterPreview(preset.id, presetLook, preset.label)}
                        onLeave={() => leavePreview(preset.id)}
                      />
                    );
                  })}
                </div>
              )}
            </div>
          ))}
        </div>
        {look.preset !== 'none' && !matched && (
          <p className="text-port-text-muted">{FILM_LOOK_PRESETS.find((preset) => preset.id === look.preset)?.summary || 'A custom look.'}</p>
        )}
      </div>

      {!isFilmLookNeutral(anchored.look) && (
        <div className="space-y-0.5">
          <div className="flex items-baseline justify-between gap-2">
            <label htmlFor={strengthId} className="text-port-text">Strength <span className="ml-1.5 text-port-text-muted">the whole look, lighter</span></label>
            <span className="tabular-nums text-port-text-muted">{Math.round(anchored.amount * 100)}%</span>
          </div>
          <input id={strengthId} type="range" min={0} max={1} step={0.05} value={anchored.amount}
            onChange={(event) => setStrength(Number(event.target.value))}
            onPointerUp={commit} onKeyUp={commit} onBlur={commit}
            className="block h-6 w-full accent-port-accent" />
        </div>
      )}
      {saved && (
        <SavedLooks
          look={look}
          saved={saved}
          matched={matched}
          view={view}
          previewSrc={previewSrc}
          hoveredId={hoveredId}
          onEnter={enterPreview}
          onLeave={leavePreview}
          onApply={(value) => applyLook(normalizeFilmLook({ ...value, preset: 'custom' }))}
        />
      )}

      {FILM_LOOK_GROUPS.map((group) => {
        const controls = groupControls(group.id).filter((control) => shown(control, look));
        const open = openGroups.has(group.id);
        const active = controls.filter((control) => !controlParent(control) && (
          control.type === 'color' ? look[control.id] !== control.def : !control.type && Math.abs(look[control.id]) > 0
        )).length;
        return (
          <section key={group.id} aria-label={group.label} className="rounded border border-port-border">
            <button type="button" onClick={() => toggleGroup(group.id)} aria-expanded={open}
              className="flex min-h-[44px] w-full items-center justify-between gap-2 px-2 py-1 text-left">
              <span className="font-medium text-port-text">{group.label}</span>
              <span className="text-port-text-muted">{active ? `${active} on` : 'off'} {open ? '▴' : '▾'}</span>
            </button>
            {open && group.hint && <p className="px-2 pb-1 text-port-text-muted">{group.hint}</p>}
            {open && (
              <div className="grid grid-cols-1 gap-x-4 gap-y-2 px-2 pb-2 sm:grid-cols-2">
                {controls.map((control) => {
                  const id = `${base}-${control.id}`;
                  if (control.type === 'color') {
                    return (
                      <div key={control.id} className="flex items-center justify-between gap-2">
                        <label htmlFor={id} className="min-w-0 truncate" title={control.hint}>
                          <span className="text-port-text">{control.label}</span>{' '}
                          <span className="ml-1.5 text-port-text-muted">{control.term}</span>
                        </label>
                        <input id={id} type="color" value={look[control.id]} onChange={(event) => live({ [control.id]: event.target.value })} ref={onColorPicked(commit)}
                          className="h-8 w-12 shrink-0 rounded border border-port-border bg-port-bg" />
                      </div>
                    );
                  }
                  if (control.type === 'select') {
                    return (
                      <div key={control.id} className="flex flex-wrap items-center justify-between gap-2">
                        <label htmlFor={id} className="text-port-text" title={control.hint}>{control.label}</label>
                        <select id={id} value={look[control.id]} onChange={(event) => set({ [control.id]: event.target.value })}
                          className="min-h-[44px] max-w-full rounded border border-port-border bg-port-bg px-2 pointer-fine:sm:min-h-0 sm:py-1">
                          {control.options.map((option) => <option key={option.id} value={option.id}>{option.label}</option>)}
                        </select>
                      </div>
                    );
                  }
                  if (control.type === 'toggle') {
                    return (
                      <label key={control.id} htmlFor={id} title={control.hint} className="flex min-h-[44px] items-center gap-2 pointer-fine:sm:min-h-0">
                        <input id={id} type="checkbox" checked={!!look[control.id]} onChange={(event) => set({ [control.id]: event.target.checked })} className="accent-port-accent" />
                        <span className="text-port-text">{control.label}</span>{' '}
                        <span className="text-port-text-muted">{control.term}</span>
                      </label>
                    );
                  }
                  return <Slider key={control.id} id={id} control={control} value={look[control.id] ?? control.def} onChange={(value) => live({ [control.id]: value })} onCommit={commit} />;
                })}
              </div>
            )}
          </section>
        );
      })}

      <div className="rounded border border-port-border bg-port-bg/60 p-2">
        <div className="mb-1 flex items-center justify-between gap-2">
          <span className="text-port-text-muted">In a prompt</span>
          {words && (
            <button type="button" onClick={() => copyToClipboard(words, 'Look words copied')} className="inline-flex min-h-[44px] items-center gap-1 px-1 text-port-accent pointer-fine:sm:min-h-0" aria-label="Copy the look as prompt words">
              <Copy size={12} aria-hidden="true" /> Copy
            </button>
          )}
        </div>
        <p className="text-port-text" data-testid="film-look-words">{words || 'Move a control and the words an image or video model understands for it appear here.'}</p>
      </div>
    </div>
  );
}
