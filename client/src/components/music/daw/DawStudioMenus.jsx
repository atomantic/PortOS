/**
 * Compact header controls for the single-row DAW studio bar:
 *  - `ProjectTitleControl`: unified inline-editable project title + project browser trigger
 *  - `DawToolsMenu`: grouped Export/Tools actions (`Bounce`, `Suno`, `Visualizer`) + workspace layout presets/panels
 *  - `DawShortcutsPopover`: `?` popover listing timeline range, zoom, automation gestures, and keyboard shortcuts
 */

import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import {
  AudioLines, Check, ChevronDown, Disc3, FolderOpen, RotateCcw, Sparkles, X,
} from '../../icons';
import useDismissablePopover from '../../../hooks/useDismissablePopover.js';
import {
  commitOnEnterToGroup, focusGroup, MENU_ITEM_SELECTOR, onRovingMenuKeyDown,
} from '../../../lib/a11yKeyboard.js';

const SHORTCUT_SECTIONS = [
  {
    title: 'Timeline & Range',
    items: [
      { keys: 'Drag empty space', action: 'Select time range across lanes' },
      { keys: 'Shift + Drag clips', action: 'Select time range across clips' },
      { keys: 'Alt / Ctrl + Wheel', action: 'Zoom timeline around cursor' },
      { keys: 'Drag ruler', action: 'Set arrangement loop' },
    ],
  },
  {
    title: 'Automation (A)',
    items: [
      { keys: 'Click lane', action: 'Add breakpoint' },
      { keys: 'Drag point', action: 'Move (Alt free timing, Shift fine value)' },
      { keys: 'Click / Right-click', action: 'Toggle linear / hold shape' },
      { keys: 'Double-click point', action: 'Delete breakpoint' },
    ],
  },
  {
    title: 'Keyboard Shortcuts',
    items: [
      { keys: 'Space', action: 'Play / Pause' },
      { keys: 'A', action: 'Toggle automation mode' },
      { keys: '⌘/Ctrl + D', action: 'Duplicate selected range' },
      { keys: '⌘/Ctrl + L', action: 'Loop selected range' },
      { keys: 'Esc', action: 'Clear range & selection loop' },
      { keys: '⌘/Ctrl + Z / ⇧⌘Z', action: 'Undo / Redo' },
      { keys: 'S / D / Del', action: 'Split, duplicate, or delete clip' },
    ],
  },
];

/** Single inline-editable project title pill with a project browser trigger. */
export function ProjectTitleControl({ id, title, onCommit, onOpenBrowser }) {
  const [state, setState] = useState({ saved: title ?? '', draft: title ?? '' });
  if (state.saved !== (title ?? '')) setState({ saved: title ?? '', draft: title ?? '' });
  const cancelingRef = useRef(false);

  const commit = () => {
    if (cancelingRef.current) {
      cancelingRef.current = false;
      return;
    }
    const next = state.draft.trim();
    if (!next) {
      setState({ saved: title ?? '', draft: title ?? '' });
      return;
    }
    setState({ saved: title ?? '', draft: next });
    if (next !== (title ?? '')) onCommit(next);
  };

  return (
    <div
      role="group"
      aria-label="Project"
      className="flex h-7 w-28 shrink-0 items-center rounded border border-port-border bg-port-bg transition-colors focus-within:border-port-accent hover:border-port-accent/60"
    >
      <button
        type="button"
        className="port-hit-target-24 flex h-full shrink-0 items-center justify-center pl-1.5 pr-1 text-port-accent hover:text-port-text pointer-coarse:min-h-11 pointer-coarse:min-w-11"
        onClick={onOpenBrowser}
        aria-label={`Open DAW project, now ${title}`}
        title="Switch project, open a library track, or start a new project"
      >
        <FolderOpen className="h-3.5 w-3.5" aria-hidden="true" />
      </button>
      <input
        id={id}
        type="text"
        aria-label="Project"
        title="Click to rename project"
        value={state.draft}
        maxLength={200}
        onChange={(event) => setState({ saved: title ?? '', draft: event.target.value })}
        onBlur={commit}
        onKeyDown={(event) => {
          if (event.key === 'Escape') {
            event.preventDefault();
            cancelingRef.current = true;
            setState({ saved: title ?? '', draft: title ?? '' });
            focusGroup(event.currentTarget.closest('[role="group"]'));
            cancelingRef.current = false;
            return;
          }
          commitOnEnterToGroup(event);
        }}
        className="min-w-0 flex-1 truncate bg-transparent px-1 py-0.5 text-xs font-semibold text-port-text focus:outline-none"
      />
      <button
        type="button"
        className="port-hit-target-24 flex h-full shrink-0 items-center justify-center pl-0.5 pr-1.5 text-port-text-muted hover:text-port-text pointer-coarse:min-h-11 pointer-coarse:min-w-11"
        onClick={onOpenBrowser}
        aria-label="Switch project"
        title="Switch project, open a library track, or start a new project"
      >
        <ChevronDown className="h-3 w-3" aria-hidden="true" />
      </button>
    </div>
  );
}

/** Combined Tools, Export, and Workspace Layout menu in the right section of the studio bar. */
export function DawToolsMenu({
  canExport = false,
  onBounce,
  onSuno,
  onVisualizer,
  presets = [],
  activePresetId = null,
  panels = [],
  onApplyPreset,
  onFocusPanel,
  onResetLayout,
}) {
  const [open, setOpen] = useState(false);
  const triggerRef = useRef(null);
  const menuRef = useRef(null);
  const [pos, setPos] = useState({ top: 0, left: 0 });

  useLayoutEffect(() => {
    if (!open || !triggerRef.current) return;
    const rect = triggerRef.current.getBoundingClientRect();
    const width = 240;
    setPos({
      top: Math.max(8, Math.min(window.innerHeight - 320, rect.bottom + 4)),
      left: Math.max(8, Math.min(window.innerWidth - width - 8, rect.right - width)),
    });
  }, [open]);

  useEffect(() => {
    if (open) menuRef.current?.querySelector(MENU_ITEM_SELECTOR)?.focus();
  }, [open]);

  useDismissablePopover(open, () => setOpen(false), { triggerRef, ref: [menuRef, triggerRef], event: 'pointerdown' });

  const closeToTrigger = () => { setOpen(false); triggerRef.current?.focus(); };
  const closeAfter = (event) => { if (event.detail === 0) closeToTrigger(); else setOpen(false); };

  const itemCls = 'flex w-full items-center justify-between gap-2 rounded px-2 py-1.5 text-left text-xs text-port-text hover:bg-port-border/40 disabled:opacity-40 disabled:hover:bg-transparent pointer-coarse:min-h-11';

  return (
    <>
      <button
        ref={triggerRef}
        type="button"
        className="port-studio-btn h-7 shrink-0 gap-0.5 px-1.5! text-[11px] pointer-coarse:min-h-11"
        aria-label="Tools and layout"
        aria-expanded={open}
        aria-haspopup="menu"
        title="Export tools & workspace layout"
        onClick={() => setOpen((v) => !v)}
      >
        <span>Tools</span>
        <ChevronDown className="h-3 w-3 opacity-75" aria-hidden="true" />
      </button>

      {open && createPortal(
        <div
          ref={menuRef}
          role="menu"
          aria-label="Tools and layout"
          onKeyDown={(event) => onRovingMenuKeyDown(event, closeToTrigger)}
          className="port-opaque-surface fixed z-[9980] w-60 max-w-[calc(100vw-1rem)] overflow-y-auto rounded-lg border border-port-border p-1.5 shadow-xl"
          style={{ top: pos.top, left: pos.left, maxHeight: `calc(100dvh - ${pos.top + 8}px)` }}
        >
          <div className="mb-1 border-b border-port-border/60 pb-1">
            <div className="px-2 py-0.5 text-[10px] font-semibold uppercase tracking-wider text-port-text-muted">
              Export &amp; Tools
            </div>
            <button
              type="button"
              role="menuitem"
              disabled={!canExport}
              className={itemCls}
              onClick={() => { setOpen(false); onBounce?.(); }}
            >
              <span className="flex items-center gap-2">
                <Disc3 className="h-3.5 w-3.5 opacity-80" aria-hidden="true" /> Bounce
              </span>
            </button>
            <button
              type="button"
              role="menuitem"
              className={itemCls}
              onClick={() => { setOpen(false); onSuno?.(); }}
            >
              <span className="flex items-center gap-2">
                <AudioLines className="h-3.5 w-3.5 opacity-80" aria-hidden="true" /> Suno
              </span>
            </button>
            <button
              type="button"
              role="menuitem"
              disabled={!canExport}
              className={itemCls}
              onClick={() => { setOpen(false); onVisualizer?.(); }}
            >
              <span className="flex items-center gap-2">
                <Sparkles className="h-3.5 w-3.5 opacity-80" aria-hidden="true" /> Visualizer
              </span>
            </button>
          </div>

          {presets.length > 0 && (
            <div className="mb-1 border-b border-port-border/60 pb-1">
              <div className="px-2 py-0.5 text-[10px] font-semibold uppercase tracking-wider text-port-text-muted">
                Layout Presets
              </div>
              {presets.map((preset) => (
                <button
                  key={preset.id}
                  type="button"
                  role="menuitemradio"
                  aria-checked={activePresetId === preset.id}
                  className={itemCls}
                  onClick={(event) => { onApplyPreset?.(preset.id); closeAfter(event); }}
                >
                  <span>{preset.label}</span>
                  {activePresetId === preset.id && <Check size={13} className="text-port-accent" aria-hidden="true" />}
                </button>
              ))}
            </div>
          )}

          {panels.length > 0 && onFocusPanel && (
            <div className="mb-1 border-b border-port-border/60 pb-1">
              <div className="px-2 py-0.5 text-[10px] font-semibold uppercase tracking-wider text-port-text-muted">
                Panels
              </div>
              {panels.map((panel) => {
                const Icon = panel.icon;
                return (
                  <button
                    key={panel.id}
                    type="button"
                    role="menuitem"
                    className={itemCls}
                    onClick={(event) => { onFocusPanel(panel.id, event.detail === 0); setOpen(false); }}
                  >
                    <span className="flex items-center gap-2 truncate">
                      {Icon && <Icon size={13} className="shrink-0 opacity-75" aria-hidden="true" />}
                      <span className="truncate">{panel.title}</span>
                    </span>
                  </button>
                );
              })}
            </div>
          )}

          <button
            type="button"
            role="menuitem"
            className={itemCls}
            onClick={(event) => { onResetLayout?.(); closeAfter(event); }}
          >
            <span className="flex items-center gap-2">
              <RotateCcw size={13} aria-hidden="true" /> Reset layout
            </span>
          </button>
        </div>,
        document.body,
      )}
    </>
  );
}

/** `?` shortcuts & gestures reference popover in the DAW studio bar. */
export function DawShortcutsPopover() {
  const [open, setOpen] = useState(false);
  const triggerRef = useRef(null);
  const panelRef = useRef(null);
  const [pos, setPos] = useState({ top: 0, left: 0 });

  useLayoutEffect(() => {
    if (!open || !triggerRef.current) return;
    const rect = triggerRef.current.getBoundingClientRect();
    const width = 340;
    setPos({
      top: Math.max(8, Math.min(window.innerHeight - 360, rect.bottom + 4)),
      left: Math.max(8, Math.min(window.innerWidth - width - 8, rect.right - width)),
    });
  }, [open]);

  useDismissablePopover(open, () => setOpen(false), { triggerRef, ref: [panelRef, triggerRef], event: 'pointerdown' });

  return (
    <>
      <button
        ref={triggerRef}
        type="button"
        className="port-studio-btn h-7 w-6 justify-center px-0! font-mono text-[11px] pointer-coarse:min-h-11 pointer-coarse:min-w-11"
        aria-label="Keyboard shortcuts and gestures"
        aria-expanded={open}
        aria-haspopup="dialog"
        title="Keyboard shortcuts & gestures"
        onClick={() => setOpen((v) => !v)}
      >
        ?
      </button>

      {open && createPortal(
        <div
          ref={panelRef}
          role="dialog"
          aria-label="DAW shortcuts and gestures"
          className="port-opaque-surface fixed z-[9980] w-[21rem] max-w-[calc(100vw-1rem)] overflow-y-auto rounded-lg border border-port-border p-3 shadow-xl"
          style={{ top: pos.top, left: pos.left, maxHeight: `calc(100dvh - ${pos.top + 8}px)` }}
        >
          <div className="mb-2 flex items-center justify-between border-b border-port-border/60 pb-1.5">
            <h2 className="text-xs font-semibold text-port-text">Shortcuts &amp; Gestures</h2>
            <button
              type="button"
              aria-label="Close shortcuts"
              className="flex min-h-[44px] min-w-[44px] items-center justify-center rounded text-port-text-muted hover:bg-port-border/40 hover:text-port-text"
              onClick={() => { setOpen(false); triggerRef.current?.focus(); }}
            >
              <X className="h-3.5 w-3.5" aria-hidden="true" />
            </button>
          </div>
          <div className="space-y-2.5">
            {SHORTCUT_SECTIONS.map((section) => (
              <div key={section.title}>
                <h3 className="mb-1 text-[10px] font-semibold uppercase tracking-wider text-port-text-muted">
                  {section.title}
                </h3>
                <dl className="space-y-1">
                  {section.items.map((item) => (
                    <div key={item.keys} className="flex items-baseline justify-between gap-2 text-[11px]">
                      <dt className="shrink-0 rounded border border-port-border bg-port-bg px-1.5 py-0.5 font-mono text-[10px] text-port-text">
                        {item.keys}
                      </dt>
                      <dd className="text-right text-port-text-muted">{item.action}</dd>
                    </div>
                  ))}
                </dl>
              </div>
            ))}
          </div>
        </div>,
        document.body,
      )}
    </>
  );
}
