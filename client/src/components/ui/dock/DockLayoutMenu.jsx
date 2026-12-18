// Compact workspace header menu for switching dock presets, focusing panels, and resetting layouts.

import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { Check, LayoutGrid, RotateCcw } from '../../icons';

const MENU_ITEM_SELECTOR = '[role^="menuitem"]:not(:disabled)';

export default function DockLayoutMenu({
  presets = [],
  activePresetId = null,
  panels = [],
  onApplyPreset,
  onFocusPanel,
  onResetLayout,
  label = 'Workspace layout',
  buttonText,
}) {
  const [open, setOpen] = useState(false);
  const triggerRef = useRef(null);
  const menuRef = useRef(null);
  const [pos, setPos] = useState({ top: 0, left: 0 });

  useLayoutEffect(() => {
    if (!open || !triggerRef.current) return;
    const rect = triggerRef.current.getBoundingClientRect();
    const width = 224;
    setPos({
      top: Math.max(8, Math.min(window.innerHeight - 280, rect.bottom + 4)),
      left: Math.max(8, Math.min(window.innerWidth - width - 8, rect.right - width)),
    });
  }, [open]);

  useEffect(() => {
    if (!open) return undefined;
    menuRef.current?.querySelector(MENU_ITEM_SELECTOR)?.focus();
    const onKey = (event) => {
      if (event.key === 'Escape') {
        event.stopPropagation();
        setOpen(false);
        triggerRef.current?.focus();
      }
    };
    const onPointerDown = (event) => {
      if (menuRef.current?.contains(event.target) || triggerRef.current?.contains(event.target)) return;
      setOpen(false);
    };
    window.addEventListener('keydown', onKey);
    window.addEventListener('pointerdown', onPointerDown);
    return () => {
      window.removeEventListener('keydown', onKey);
      window.removeEventListener('pointerdown', onPointerDown);
    };
  }, [open]);

  const onMenuKeyDown = (event) => {
    const nodes = Array.from(menuRef.current?.querySelectorAll(MENU_ITEM_SELECTOR) || []);
    if (!nodes.length) return;
    const idx = nodes.indexOf(document.activeElement);
    if (event.key === 'ArrowDown') {
      event.preventDefault();
      nodes[idx === -1 ? 0 : (idx + 1) % nodes.length]?.focus();
    } else if (event.key === 'ArrowUp') {
      event.preventDefault();
      nodes[idx === -1 ? nodes.length - 1 : (idx - 1 + nodes.length) % nodes.length]?.focus();
    } else if (event.key === 'Home') {
      event.preventDefault();
      nodes[0]?.focus();
    } else if (event.key === 'End') {
      event.preventDefault();
      nodes[nodes.length - 1]?.focus();
    } else if (event.key === 'Tab') {
      setOpen(false);
      triggerRef.current?.focus();
    }
  };

  const itemCls = 'flex w-full items-center justify-between gap-2 rounded px-2 py-1.5 text-left text-xs text-port-text hover:bg-port-border/40 pointer-coarse:min-h-11';

  return (
    <>
      <button
        ref={triggerRef}
        type="button"
        className={`port-studio-btn min-w-7 pointer-coarse:min-h-11 pointer-coarse:min-w-11 ${buttonText ? '' : 'px-1.5'}`}
        aria-label={label}
        aria-expanded={open}
        aria-haspopup="menu"
        title="Workspace layouts & reset"
        onClick={() => setOpen((v) => !v)}
      >
        <LayoutGrid size={14} aria-hidden="true" />
        {buttonText && <span>{buttonText}</span>}
      </button>

      {open && createPortal(
        <div
          ref={menuRef}
          role="menu"
          aria-label={label}
          onKeyDown={onMenuKeyDown}
          className="port-opaque-surface fixed z-[9980] w-56 max-w-[calc(100vw-1rem)] overflow-y-auto rounded-lg border border-port-border p-1.5 shadow-xl"
          style={{ top: pos.top, left: pos.left, maxHeight: `calc(100dvh - ${pos.top + 8}px)` }}
        >
          {presets.length > 0 && (
            <div className="mb-1 border-b border-port-border/60 pb-1">
              <div className="px-2 py-0.5 text-[10px] font-semibold uppercase tracking-wider text-port-text-muted">
                Presets
              </div>
              {presets.map((preset) => (
                <button
                  key={preset.id}
                  type="button"
                  role="menuitemradio"
                  aria-checked={activePresetId === preset.id}
                  className={itemCls}
                  onClick={() => { onApplyPreset?.(preset.id); setOpen(false); }}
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
                    onClick={() => { onFocusPanel(panel.id); setOpen(false); }}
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
            onClick={() => { onResetLayout?.(); setOpen(false); }}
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
