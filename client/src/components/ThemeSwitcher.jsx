// Opens a theme picker with position, className, and initialOpen.

import { useCallback, useEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { Check, Palette } from './icons';
import { useThemeContext } from './ThemeContext';
import { getFamilyIcon } from '../themes/familyIcons';
import { loadFullThemes } from '../themes/themeCatalog';
import usePopoverPosition, { VIEWPORT_PADDING } from '../hooks/usePopoverPosition.js';
import useClickOutside from '../hooks/useClickOutside.js';
import { useEscLayer } from './ui/Modal';

const MENU_WIDTH = 288;
const ITEM_SELECTOR = '[role="menuitemradio"]';
const TABBABLE_SELECTOR = 'a[href],button:not(:disabled),input:not(:disabled),select:not(:disabled),textarea:not(:disabled),[tabindex]:not([tabindex="-1"])';

export default function ThemeSwitcher({ position = 'above', className = '', initialOpen = false }) {
  const { themeId, theme, themeList, setTheme, previewTheme, clearPreview } = useThemeContext();
  const [open, setOpen] = useState(initialOpen);
  const previewActiveRef = useRef(false);

  const revertPreview = useCallback(() => {
    if (!previewActiveRef.current) return;
    previewActiveRef.current = false;
    clearPreview?.();
  }, [clearPreview]);

  const showPreview = useCallback((id) => {
    if (id === themeId) {
      revertPreview();
      return;
    }
    previewActiveRef.current = true;
    previewTheme?.(id);
  }, [themeId, previewTheme, revertPreview]);

  useEffect(() => {
    if (open) void loadFullThemes().catch(() => {});
  }, [open]);

  useEffect(() => () => revertPreview(), [revertPreview]);

  const containerRef = useRef(null);
  const {
    triggerRef,
    popoverRef: menuRef,
    style: menuStyle,
  } = usePopoverPosition({ open, width: MENU_WIDTH, minWidth: 180, gap: 8, position, constrainHeight: true });

  const close = useCallback((refocus, { skipRevert = false } = {}) => {
    if (!skipRevert) revertPreview();
    setOpen(false);
    if (refocus) triggerRef.current?.focus();
  }, [revertPreview, triggerRef]);

  // Close on outside-click / Escape — the popover-position hook owns placement
  // and reflow; this component still owns its own dismiss semantics. The menu is
  // portaled to <body>, so both the trigger container and the panel have to count
  // as "inside" — that's what the array form of useClickOutside is for.
  useClickOutside([containerRef, menuRef], open, () => close(false));
  // On the shared Esc stack so it dismisses before the mobile nav drawer holding it.
  useEscLayer(open, () => close(true));

  useEffect(() => {
    if (!open || !menuStyle) return;
    const selected = menuRef.current?.querySelector(`${ITEM_SELECTOR}[aria-checked="true"]`);
    (selected ?? menuRef.current?.querySelector(ITEM_SELECTOR))?.focus();
  }, [open, menuRef, menuStyle]);

  const menuItems = () => Array.from(menuRef.current?.querySelectorAll(ITEM_SELECTOR) ?? []);

  const focusItem = (index) => {
    const items = menuItems();
    items[(index + items.length) % items.length]?.focus();
  };

  const moveFocus = (direction) => {
    const items = menuItems();
    const current = items.indexOf(document.activeElement);
    focusItem(current === -1 ? (direction > 0 ? 0 : items.length - 1) : current + direction);
  };

  const focusPastTrigger = (backwards) => {
    const trigger = triggerRef.current;
    const items = Array.from(document.querySelectorAll(TABBABLE_SELECTOR))
      .filter(element => !menuRef.current?.contains(element));
    const triggerIndex = items.indexOf(trigger);
    const next = triggerIndex === -1 ? null : items[triggerIndex + (backwards ? -1 : 1)];
    (next ?? trigger)?.focus();
  };

  const handleMenuKeyDown = (event) => {
    if (event.key === 'ArrowDown') {
      event.preventDefault();
      moveFocus(1);
    } else if (event.key === 'ArrowUp') {
      event.preventDefault();
      moveFocus(-1);
    } else if (event.key === 'Home') {
      event.preventDefault();
      focusItem(0);
    } else if (event.key === 'End') {
      event.preventDefault();
      focusItem(-1);
    } else if (event.key === 'Tab') {
      event.preventDefault();
      focusPastTrigger(event.shiftKey);
      close(false);
    }
  };

  return (
    <div ref={containerRef} className={`relative ${className}`}>
      <button
        type="button"
        ref={triggerRef}
        onClick={() => setOpen(!open)}
        onKeyDown={(event) => {
          if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
            event.preventDefault();
            setOpen(true);
          }
        }}
        className="min-h-[44px] min-w-[44px] pointer-fine:lg:min-h-0 pointer-fine:lg:min-w-0 inline-flex items-center justify-center p-1.5 rounded-lg text-gray-500 hover:text-port-accent transition-colors"
        title="Switch theme"
        aria-label={`Switch theme. Current theme: ${theme?.label ?? 'Classic Midnight'}`}
        aria-haspopup="menu"
        aria-expanded={open}
      >
        <Palette size={18} />
      </button>

      {open && createPortal(
        <div
          ref={menuRef}
          role="menu"
          aria-label="Interface theme"
          onKeyDown={handleMenuKeyDown}
          onMouseLeave={() => {
            const focusedId = menuRef.current?.contains(document.activeElement)
              ? document.activeElement.getAttribute('data-theme-id')
              : null;
            if (focusedId) showPreview(focusedId);
            else revertPreview();
          }}
          className="fixed max-w-[calc(100vw-1rem)] overflow-y-auto bg-port-card port-opaque-surface border border-port-border rounded-xl shadow-xl z-[100] p-2"
          style={{
            left: menuStyle?.left ?? `${VIEWPORT_PADDING}px`,
            top: menuStyle?.top ?? `${VIEWPORT_PADDING}px`,
            width: menuStyle?.width ?? `${MENU_WIDTH}px`,
            maxHeight: menuStyle?.maxHeight,
            visibility: menuStyle ? 'visible' : 'hidden',
          }}
        >
          <div className="px-2 py-1.5 text-xs font-medium uppercase text-port-text-muted">
            Interface theme
          </div>
          <div className="space-y-1">
            {themeList.map(option => {
              const Icon = getFamilyIcon(option.family);
              const active = themeId === option.id;
              const [swatchBg, swatchCard, swatchAccent, swatchAccent2] = option.swatches ?? [];
              const accentColor = swatchAccent ?? option.accent;
              const accent2Color = swatchAccent2 ?? accentColor;
              return (
                <button
                  type="button"
                  key={option.id}
                  role="menuitemradio"
                  aria-checked={active}
                  data-theme-id={option.id}
                  onMouseEnter={() => showPreview(option.id)}
                  onFocus={() => showPreview(option.id)}
                  onClick={() => {
                    previewActiveRef.current = false;
                    setTheme(option.id);
                    close(true, { skipRevert: true });
                  }}
                  className={`w-full flex items-center gap-3 px-2.5 py-2.5 rounded-lg text-sm transition-colors ${
                    active
                      ? 'bg-port-accent/10 text-port-accent'
                      : 'text-port-text-muted hover:text-port-text hover:bg-port-border/50'
                  }`}
                >
                  <span
                    className="relative w-8 h-8 rounded-lg border shrink-0 overflow-hidden flex items-center justify-center"
                    style={{
                      background: swatchBg && swatchCard
                        ? `linear-gradient(135deg, ${swatchBg} 50%, ${swatchCard} 50%)`
                        : swatchBg,
                      borderColor: swatchCard || accentColor,
                    }}
                  >
                    <span aria-hidden="true" className="absolute inset-x-0 bottom-0 h-2 flex">
                      <span className="flex-1" style={{ backgroundColor: accentColor }} />
                      <span className="flex-1" style={{ backgroundColor: accent2Color }} />
                    </span>
                    <Icon
                      size={14}
                      className="relative -translate-y-0.5"
                      style={{ color: option.colorScheme === 'light' ? '#111827' : '#f9fafb' }}
                      aria-hidden="true"
                    />
                  </span>
                  <span className="min-w-0 flex-1 text-left">
                    <span className="block font-medium truncate">{option.label}</span>
                    <span className="block text-xs text-port-text-muted truncate">{option.shortLabel} - {option.density}</span>
                  </span>
                  {active && <Check size={16} className="shrink-0" />}
                </button>
              );
            })}
          </div>
        </div>,
        document.body
      )}
    </div>
  );
}
