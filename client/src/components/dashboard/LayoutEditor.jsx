import { useState, useEffect, useRef, useCallback } from 'react';
import { X, ArrowUp, ArrowDown, Trash2, Plus, Save, Clock } from '../icons';
import { isRepeatedOrComposingKey, preventAccidentalEnter } from '../../lib/a11yKeyboard.js';
import useMounted from '../../hooks/useMounted';
import { useSingleFlight } from '../../hooks/useSingleFlight';
import { useScrollLock } from '../../hooks/useScrollLock';
import { WIDGETS, WIDGETS_BY_ID } from './widgetRegistry.jsx';
import { isValidTimeString, MORNING_DEFAULT_WINDOW } from '../../lib/timeWindow.js';
import toast from '../ui/Toast';
import Modal from '../ui/Modal';
import useUnsavedChangesGuard from '../../hooks/useUnsavedChangesGuard';

// Keyboard-first editor. No drag-and-drop dep — reorder uses up/down buttons
// (keyboard + touch friendly). Delete and "save as new" use inline state
// instead of window.confirm/prompt per project convention.
// Fallback if the server didn't return limits (shouldn't happen, but keeps
// the editor functional in degraded states). Kept in sync with the server's
// ID_MAX_LENGTH by convention — the server value is authoritative.
const FALLBACK_ID_MAX = 60;
const FALLBACK_NAME_MAX = 80;
const FALLBACK_WIDGETS_MAX = 50;

const defaultDomainEnabled = () => true;

export default function LayoutEditor({
  layouts,
  activeLayoutId,
  limits,
  domains = null,
  isDomainEnabled = defaultDomainEnabled,
  onClose,
  onSave,
  onDelete,
  onDuplicate,
}) {
  const domainLabelFor = (domainId) => {
    if (!domainId) return '';
    const entry = Array.isArray(domains) ? domains.find((d) => d?.id === domainId) : null;
    return entry?.label || domainId;
  };
  const idMax = limits?.idMaxLength || FALLBACK_ID_MAX;
  const nameMax = limits?.nameMaxLength || FALLBACK_NAME_MAX;
  const widgetsMax = limits?.widgetsMax || FALLBACK_WIDGETS_MAX;
  const [editingId, setEditingId] = useState(activeLayoutId);
  const editing = layouts.find((l) => l.id === editingId);
  const [widgets, setWidgets] = useState(editing?.widgets ?? []);
  const [name, setName] = useState(editing?.name ?? '');
  const [activateWindow, setActivateWindow] = useState(editing?.activateWindow ?? null);
  const [dirty, setDirty] = useState(false);
  const [mode, setMode] = useState('idle'); // 'idle' | 'duplicate' | 'delete' | 'switch' | 'close'
  const [dupName, setDupName] = useState('');
  const [pendingSwitchId, setPendingSwitchId] = useState(null);
  const closeRef = useRef(null);
  const mounted = useMounted();
  const [pending, setPending] = useState(false);
  const runMutation = useSingleFlight(async (perform) => {
    setPending(true);
    try {
      await perform();
    } finally {
      if (mounted.current) setPending(false);
    }
  });
  // The order this draft would have if the user had never pressed Move: the
  // stored order, with `add`'s appends and `remove`'s deletions applied but
  // `move` deliberately left out. Comparing it against `widgets` at save time
  // is what tells the dashboard whether the ORDER is part of this edit — see
  // isReordered below. It can't be derived from `widgets` after the fact,
  // because nothing in the list records which widgets were added in this
  // session or in what order. A ref, not state: no render depends on it.
  const unmovedOrder = useRef(editing?.widgets ?? []);

  useScrollLock(true);

  useEffect(() => {
    requestAnimationFrame(() => closeRef.current?.focus());
  }, []);

  // Rehydrate draft state when the user switches layouts OR when the
  // `layouts` prop changes (e.g. "Save as new…" calls setEditingId(newId)
  // before the parent's setLayouts has propagated; this effect re-runs
  // once the new entry lands so the editor shows its name/widgets).
  // The `dirty` guard preserves in-flight edits across unrelated parent
  // refreshes (palette-triggered layout switches, socket events, etc.).
  useEffect(() => {
    const cur = layouts.find((l) => l.id === editingId);
    if (!cur) return;
    if (dirty) return;
    const curWidgets = cur.widgets ?? [];
    setWidgets(curWidgets);
    unmovedOrder.current = curWidgets;
    setName(cur.name);
    setActivateWindow(cur.activateWindow ?? null);
    setMode('idle');
    setDupName('');
    setPendingSwitchId(null);
  }, [editingId, layouts]);

  // Guard layout switches when there are unsaved edits: instead of silently
  // discarding the draft, surface an inline confirm in the footer.
  const requestSwitch = (id) => {
    if (id === editingId) return;
    if (dirty) {
      setPendingSwitchId(id);
      setMode('switch');
      return;
    }
    setEditingId(id);
  };

  const confirmSwitch = () => {
    if (!pendingSwitchId) { setMode('idle'); return; }
    setDirty(false); // user chose to discard; lets the rehydrate effect run
    setEditingId(pendingSwitchId);
  };

  const cancelSwitch = () => {
    setPendingSwitchId(null);
    setMode('idle');
  };

  // Route navigation and tab close are guarded while the draft has unsaved
  // edits; a parked navigation surfaces the same footer discard confirm.
  const guard = useUnsavedChangesGuard(dirty && !pending);

  // ×, backdrop and Escape all land here: a dirty draft asks before it is
  // thrown away instead of closing straight through.
  const close = useCallback(() => {
    if (dirty) { setMode('close'); return; }
    onClose();
  }, [dirty, onClose]);

  // Inline modes (duplicate-name input, delete confirm, switch confirm) need
  // Esc to cancel just the inline state, not close the whole editor. The
  // inputs' own onKeyDown handlers DO see Esc first (Modal's window listener
  // is bubble-phase) and call preventDefault() — and our Modal honours
  // `defaultPrevented` by skipping the close. But relying on every inline
  // handler to remember preventDefault is fragile. Cleaner: hand Modal a
  // single `onEsc` that maps Esc to `setMode('idle')` while a mode is
  // active, falling back to close() at the top level. This works regardless
  // of whether the focused element has its own onKeyDown.
  const handleEsc = useCallback(() => {
    if (pending) return;
    if (mode !== 'idle') { setMode('idle'); return; }
    close();
  }, [mode, close, pending]);

  const move = (index, delta) => {
    setWidgets((prev) => {
      const target = index + delta;
      if (target < 0 || target >= prev.length) return prev;
      const next = [...prev];
      [next[index], next[target]] = [next[target], next[index]];
      return next;
    });
    setDirty(true);
  };

  // The dashboard renders from the layout's `grid`, not from this list, so a
  // save has to say out loud when the widget order IS the edit — otherwise the
  // grid keeps its old reading order and Move up/down looks inert (#4132).
  // Both lists always hold the same widgets, so a positional compare is exact.
  // Because only `move` can make them differ, a move up followed by a move
  // back down correctly nets out to "not a reorder", and a widget added in
  // this session and then moved is caught like any other.
  const isReordered = () => widgets.some((id, i) => id !== unmovedOrder.current[i]);

  const remove = (id) => {
    setWidgets((prev) => prev.filter((w) => w !== id));
    unmovedOrder.current = unmovedOrder.current.filter((w) => w !== id);
    setDirty(true);
  };

  const add = (id) => {
    if (widgets.includes(id)) return;
    // Match server's Zod cap so users don't hit a 400 on Save after
    // silently accumulating past the limit.
    if (widgets.length >= widgetsMax) {
      toast.error(`Layouts are capped at ${widgetsMax} widgets`);
      return;
    }
    setWidgets([...widgets, id]);
    unmovedOrder.current = [...unmovedOrder.current, id];
    setDirty(true);
  };

  // Each async handler awaits an API write through onSave/onDuplicate/
  // onDelete. request() toasts failures centrally; swallow here so a
  // rejection from a sync click handler doesn't surface as unhandled.
  // On failure we keep dirty/mode state so the user can retry.
  const save = () => runMutation(async () => {
    const trimmed = name.trim();
    if (!trimmed) { toast.error('Name required'); return; }
    if (activateWindow && !(isValidTimeString(activateWindow.start) && isValidTimeString(activateWindow.end) && activateWindow.start !== activateWindow.end)) {
      toast.error('Time window: start and end must be HH:MM and differ');
      return;
    }
    const ok = await onSave({ id: editingId, name: trimmed, widgets, activateWindow, reordered: isReordered() }).then(() => true, () => false);
    if (!ok || !mounted.current) return;
    setDirty(false);
    toast.success('Layout saved');
  });

  const updateWindowField = (field, value) => {
    setActivateWindow((prev) => {
      const next = { ...(prev ?? { start: '', end: '' }), [field]: value };
      if (!next.start && !next.end) return null;
      return next;
    });
    setDirty(true);
  };
  const clearWindow = () => { setActivateWindow(null); setDirty(true); };
  const setMorningDefault = () => { setActivateWindow({ ...MORNING_DEFAULT_WINDOW }); setDirty(true); };

  const commitDuplicate = () => runMutation(async () => {
    const trimmed = dupName.trim();
    if (!trimmed) { toast.error('Name required'); return; }
    // Final id must fit the server's idMax. Suffix grows with collisions
    // (-2, -10, -100) so the base is trimmed per iteration. Strip trailing
    // dashes after slicing so a boundary mid-dash doesn't produce a
    // trailing dash (`foo-`) or, combined with the suffix, a double-dash
    // (`foo--2`) — both violate the server's ID_PATTERN.
    const baseSlug = trimmed.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '');
    if (!baseSlug) { toast.error('Use letters/numbers in the name'); return; }
    const fitId = (n) => {
      const suffix = n <= 1 ? '' : `-${n}`;
      const body = baseSlug.slice(0, idMax - suffix.length).replace(/-+$/g, '');
      return `${body}${suffix}`;
    };
    const existingIds = new Set(layouts.map((l) => l.id));
    let n = 1;
    let id = fitId(n);
    while (existingIds.has(id)) { n += 1; id = fitId(n); }
    // Duplicate inherits the source's activateWindow — easier to clear post-duplicate than to re-enter.
    const ok = await onDuplicate({ id, name: trimmed, widgets, activateWindow, reordered: isReordered() }).then(() => true, () => false);
    if (!ok || !mounted.current) return;
    // The duplicate IS saved — clear dirty so the rehydrate effect runs
    // when the new layout lands in `layouts` props; otherwise the editor
    // could show stale name/widgets for the new id.
    setDirty(false);
    setEditingId(id);
    setMode('idle');
    toast.success('New layout created');
  });

  const commitDelete = () => runMutation(async () => {
    const ok = await onDelete(editingId).then(() => true, () => false);
    if (!ok || !mounted.current) return;
    const remaining = layouts.filter((l) => l.id !== editingId);
    // The layout we were editing is gone — any in-flight edits on it are
    // meaningless. Clear dirty so the rehydrate effect can sync to the
    // next selected layout (otherwise the guard would leave stale state).
    setDirty(false);
    setMode('idle');
    if (remaining.length > 0) setEditingId(remaining[0].id);
    else onClose();
  });

  const confirmClose = () => {
    if (guard.blocked) guard.proceed();
    else onClose();
  };

  const cancelClose = () => {
    guard.reset?.();
    setMode('idle');
  };

  const available = WIDGETS.filter((w) => !w.hidden && !widgets.includes(w.id));

  return (
    <Modal
      open
      onClose={close}
      onEsc={handleEsc}
      closeOnBackdrop={!pending}
      size="xl"
      align="top"
      usePortal
      zIndexClassName="z-[9999]"
      backdropClassName="bg-black/60"
      ariaLabelledBy="layout-editor-title"
      panelClassName="flex flex-col bg-port-card rounded-xl border border-port-border shadow-2xl overflow-hidden"
    >
        <div className="flex shrink-0 items-center justify-between px-5 py-4 border-b border-port-border">
          <h2 id="layout-editor-title" className="text-sm font-semibold text-white">Edit Layouts</h2>
          <button ref={closeRef} onClick={close} disabled={pending} className="p-1 text-gray-500 hover:text-white transition-colors rounded min-h-[44px] min-w-[44px] flex items-center justify-center disabled:opacity-40" aria-label="Close">
            <X size={16} />
          </button>
        </div>

      <fieldset disabled={pending} aria-busy={pending} className="flex min-h-0 min-w-0 flex-1 flex-col">
        {/* The modal owns the viewport cap. Scroll the stacked phone body as
            one region; desktop columns scroll independently within that cap. */}
        <div className="min-h-0 flex-1 overflow-y-auto sm:grid sm:grid-cols-3 sm:overflow-hidden">
          <div className="min-w-0 border-b sm:border-b-0 sm:border-r border-port-border sm:min-h-0 sm:overflow-y-auto">
            {layouts.map((l) => {
              const totalWidgets = Array.isArray(l.widgets) ? l.widgets.length : 0;
              const hiddenCount = (l.widgets ?? []).filter((id) => {
                const widget = WIDGETS_BY_ID[id];
                return widget?.domain && !isDomainEnabled(widget.domain);
              }).length;
              const allHidden = totalWidgets > 0 && hiddenCount === totalWidgets;
              return (
                <button
                  key={l.id}
                  aria-current={l.id === editingId ? 'true' : undefined}
                  onClick={() => requestSwitch(l.id)}
                  className={`w-full min-w-0 min-h-[44px] text-left px-4 py-2 text-sm border-l-2 ${
                    l.id === editingId ? 'border-port-accent bg-white/5 text-port-text' : 'border-transparent text-port-text-muted hover:bg-white/5 hover:text-port-text'
                  }`}
                >
                  <div className="break-words">{l.name}</div>
                  <div className="flex flex-wrap items-center gap-2 text-[10px] text-port-text-muted">
                    {l.builtIn && <span className="uppercase">Built-in</span>}
                    {hiddenCount > 0 && (
                      <span>{allHidden ? 'All hidden' : `${hiddenCount} hidden`}</span>
                    )}
                  </div>
                </button>
              );
            })}
          </div>

          <div className="min-w-0 sm:min-h-0 sm:col-span-2 p-4 sm:overflow-y-auto space-y-4">
            <div>
              <label htmlFor="layout-editor-name" className="block text-xs text-gray-400 mb-1">Name</label>
              <input
                id="layout-editor-name"
                type="text"
                value={name}
                onChange={(e) => { setName(e.target.value); setDirty(true); }}
                maxLength={nameMax}
                className="w-full min-h-[44px] bg-port-bg border border-port-border rounded-lg px-3 py-2 text-sm text-white focus:border-port-accent outline-hidden"
              />
            </div>

            <div>
              <div className="flex flex-wrap items-center justify-between gap-x-2 mb-1">
                <label htmlFor="layout-editor-window-start" className="text-xs text-gray-400 flex items-center gap-1.5">
                  <Clock size={12} aria-hidden="true" />
                  Auto-activate window
                </label>
                {!activateWindow && (
                  <button
                    type="button"
                    onClick={setMorningDefault}
                    className="min-h-[44px] text-xs text-port-accent hover:text-port-accent/80"
                  >
                    Set as morning default
                  </button>
                )}
                {activateWindow && (
                  <button
                    type="button"
                    onClick={clearWindow}
                    className="min-h-[44px] min-w-[44px] text-xs text-gray-500 hover:text-port-error"
                  >
                    Clear
                  </button>
                )}
              </div>
              {activateWindow ? (
                <div className="grid grid-cols-[minmax(0,1fr)_auto_minmax(0,1fr)] items-center gap-2 text-sm">
                  <input
                    id="layout-editor-window-start"
                    type="time"
                    value={activateWindow.start}
                    onChange={(e) => updateWindowField('start', e.target.value)}
                    className="w-full min-w-0 min-h-[44px] bg-port-bg border border-port-border rounded-lg px-2 py-1.5 text-white focus:border-port-accent outline-hidden"
                  />
                  <span className="text-gray-500">to</span>
                  <input
                    id="layout-editor-window-end"
                    type="time"
                    aria-label="Auto-activate window end time"
                    value={activateWindow.end}
                    onChange={(e) => updateWindowField('end', e.target.value)}
                    className="w-full min-w-0 min-h-[44px] bg-port-bg border border-port-border rounded-lg px-2 py-1.5 text-white focus:border-port-accent outline-hidden"
                  />
                  <span className="col-span-3 text-xs text-gray-500">Activates on dashboard load if now is in this window.</span>
                </div>
              ) : (
                <p className="text-xs text-gray-500">No auto-activation. Set a window to make this layout the default during specific hours.</p>
              )}
            </div>

            <div>
              <h3 className="text-xs text-gray-400 uppercase tracking-wide mb-2">Widgets ({widgets.length})</h3>
              <ul className="space-y-1">
                {widgets.map((id, idx) => {
                  const meta = WIDGETS_BY_ID[id];
                  const label = meta?.label ?? id;
                  const domainHidden = Boolean(meta?.domain && !isDomainEnabled(meta.domain));
                  const domainLabel = domainHidden ? domainLabelFor(meta.domain) : '';
                  return (
                    <li key={id} className="flex items-center gap-2 bg-port-bg border border-port-border rounded-lg px-3 py-2">
                      <span className="min-w-0 flex-1 text-sm text-port-text truncate">
                        {label}
                        {!meta && <span className="ml-2 text-xs text-port-warning">(unknown — skipped)</span>}
                        {domainHidden && (
                          <span className="ml-2 text-xs text-port-text-muted">({domainLabel} hidden)</span>
                        )}
                      </span>
                      <button onClick={() => move(idx, -1)} disabled={idx === 0} className="min-h-[44px] min-w-[44px] inline-flex items-center justify-center p-1 rounded text-port-text-muted hover:text-port-text disabled:opacity-30 disabled:hover:text-port-text-muted" aria-label={`Move up ${label}`}><ArrowUp size={14} /></button>
                      <button onClick={() => move(idx, 1)} disabled={idx === widgets.length - 1} className="min-h-[44px] min-w-[44px] inline-flex items-center justify-center p-1 rounded text-port-text-muted hover:text-port-text disabled:opacity-30 disabled:hover:text-port-text-muted" aria-label={`Move down ${label}`}><ArrowDown size={14} /></button>
                      <button onClick={() => remove(id)} className="min-h-[44px] min-w-[44px] inline-flex items-center justify-center p-1 rounded text-port-text-muted hover:text-port-error" aria-label={`Remove ${label}`}><Trash2 size={14} /></button>
                    </li>
                  );
                })}
                {widgets.length === 0 && (
                  <li className="text-sm text-gray-500 py-4 text-center">No widgets — add some below</li>
                )}
              </ul>
            </div>

            {available.length > 0 && (
              <div>
                <h3 className="text-xs text-gray-400 uppercase tracking-wide mb-2">Add widget</h3>
                <div className="flex flex-wrap gap-2">
                  {available.map((w) => {
                    const domainHidden = Boolean(w.domain && !isDomainEnabled(w.domain));
                    const domainLabel = domainHidden ? domainLabelFor(w.domain) : '';
                    return (
                      <button
                        key={w.id}
                        onClick={() => add(w.id)}
                        title={domainHidden ? `${domainLabel} section is currently hidden in Settings → Features` : undefined}
                        className={`flex min-h-[44px] items-center gap-1.5 px-2.5 py-1.5 rounded-lg bg-port-bg border border-port-border text-xs transition-colors ${
                          domainHidden
                            ? 'text-port-text-muted opacity-80 hover:border-port-accent hover:text-port-text'
                            : 'text-port-text hover:border-port-accent'
                        }`}
                      >
                        <Plus size={12} />
                        <span>{w.label}</span>
                        {domainHidden && (
                          <span className="text-[10px] text-port-text-muted">({domainLabel} hidden)</span>
                        )}
                      </button>
                    );
                  })}
                </div>
              </div>
            )}
          </div>
        </div>

        <div className="flex shrink-0 flex-col gap-2 px-5 py-3 border-t border-port-border">
          {mode === 'duplicate' && (
            <div className="flex flex-wrap items-center gap-2">
              <input
                type="text"
                value={dupName}
                autoFocus
                onChange={(e) => setDupName(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === 'Enter') {
                    if (isRepeatedOrComposingKey(e)) return;
                    e.preventDefault();
                    e.stopPropagation();
                    commitDuplicate();
                  }
                  else if (e.key === 'Escape') { e.preventDefault(); e.stopPropagation(); setMode('idle'); }
                }}
                maxLength={nameMax}
                placeholder="Name for new layout"
                aria-label="Name for new layout"
                className="w-full min-w-0 min-h-[44px] sm:w-auto sm:flex-1 bg-port-bg border border-port-border rounded-lg px-3 py-2 text-sm text-white focus:border-port-accent outline-hidden"
              />
              <button onClick={commitDuplicate} onKeyDown={preventAccidentalEnter} className="port-btn port-btn-primary min-h-[44px]">Create</button>
              <button onClick={() => setMode('idle')} className="min-h-[44px] px-3 py-1.5 text-sm text-gray-300 hover:text-white rounded-lg border border-port-border">Cancel</button>
            </div>
          )}
          {mode === 'delete' && (
            <div className="flex flex-wrap items-center gap-2">
              <span className="w-full min-w-0 break-words sm:w-auto sm:flex-1 text-sm text-port-error">Delete &ldquo;{editing?.name}&rdquo;? This can&apos;t be undone.</span>
              <button onClick={commitDelete} onKeyDown={preventAccidentalEnter} className="min-h-[44px] px-3 py-1.5 text-sm rounded-lg bg-port-error text-white hover:bg-port-error/80 disabled:opacity-40">Delete</button>
              <button onClick={() => setMode('idle')} className="min-h-[44px] px-3 py-1.5 text-sm text-gray-300 hover:text-white rounded-lg border border-port-border">Cancel</button>
            </div>
          )}
          {mode === 'switch' && (
            <div className="flex flex-wrap items-center gap-2">
              <span className="w-full min-w-0 break-words sm:w-auto sm:flex-1 text-sm text-port-warning">Discard unsaved changes to &ldquo;{editing?.name}&rdquo;?</span>
              <button onClick={confirmSwitch} className="min-h-[44px] px-3 py-1.5 text-sm rounded-lg bg-port-warning text-black hover:bg-port-warning/80">Discard</button>
              <button onClick={cancelSwitch} className="min-h-[44px] px-3 py-1.5 text-sm text-gray-300 hover:text-white rounded-lg border border-port-border">Cancel</button>
            </div>
          )}
          {(mode === 'close' || guard.blocked) && (
            <div className="flex flex-wrap items-center gap-2">
              <span className="w-full min-w-0 break-words sm:w-auto sm:flex-1 text-sm text-port-warning">Discard unsaved changes to &ldquo;{editing?.name}&rdquo;?</span>
              <button onClick={confirmClose} className="min-h-[44px] px-3 py-1.5 text-sm rounded-lg bg-port-warning text-black hover:bg-port-warning/80">Discard</button>
              <button onClick={cancelClose} className="min-h-[44px] px-3 py-1.5 text-sm text-gray-300 hover:text-white rounded-lg border border-port-border">Keep editing</button>
            </div>
          )}
          {mode === 'idle' && !guard.blocked && (
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div className="flex flex-wrap items-center gap-2">
                <button
                  onKeyDown={preventAccidentalEnter}
                  onClick={() => { setDupName(`${name} (copy)`); setMode('duplicate'); }}
                  className="min-h-[44px] px-3 py-1.5 text-sm text-gray-300 hover:text-white rounded-lg border border-port-border hover:border-gray-600"
                >
                  Save as new…
                </button>
                {editing && !editing.builtIn && (
                  <button
                    onKeyDown={preventAccidentalEnter}
                    onClick={() => setMode('delete')}
                    className="min-h-[44px] px-3 py-1.5 text-sm text-port-error hover:bg-port-error/10 rounded-lg border border-port-border"
                  >
                    Delete
                  </button>
                )}
              </div>
              <button
                onClick={save} onKeyDown={preventAccidentalEnter}
                disabled={!dirty}
                className="port-btn port-btn-primary flex min-h-[44px] gap-1.5"
              >
                <Save size={14} />
                <span>Save</span>
              </button>
            </div>
          )}
        </div>
      </fieldset>
    </Modal>
  );
}
