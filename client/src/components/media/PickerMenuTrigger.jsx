import { useCallback, useRef, useState } from 'react';

// Trigger button and open state shared by the card and lightbox picker popovers.

// Only the trigger button varies by size — popover styling is fixed.
const SIZES = {
  sm: { button: 'shrink-0 min-h-[44px] min-w-[44px] px-1.5 py-1 text-[10px]', icon: 'w-3 h-3' },
  md: { button: 'shrink-0 min-h-[44px] min-w-[44px] px-2 py-1.5 text-xs', icon: 'w-3.5 h-3.5' },
  // MediaCard's file row sizes the trigger to its grid cell. A 44px min-width
  // here is what pushed Delete onto its own line on a five-up render card.
  fill: { button: 'h-full w-full min-w-0 min-h-[44px] px-0 py-1 text-[10px]', icon: 'w-3.5 h-3.5' },
};

// `open` / `onOpenChange` let a parent control the popover; `anchorRef` positions it off another element.
export function usePickerMenu({ open: openProp, onOpenChange, anchorRef }) {
  const [innerOpen, setInnerOpen] = useState(false);
  const open = openProp ?? innerOpen;
  const setOpen = useCallback((next) => {
    const value = typeof next === 'function' ? next(open) : next;
    if (onOpenChange) onOpenChange(value);
    else setInnerOpen(value);
  }, [onOpenChange, open]);
  const triggerRef = useRef(null);
  return { open, setOpen, triggerRef, anchorRef: anchorRef || triggerRef };
}

export function PickerMenuTrigger({ menu, size, label, icon: Icon }) {
  const sizeCls = SIZES[size] || SIZES.sm;
  return (
    <button
      ref={menu.triggerRef}
      type="button"
      onClick={(e) => {
        e.stopPropagation();
        menu.setOpen((prev) => !prev);
      }}
      className={`port-hit-target-24 pointer-coarse:min-h-11 pointer-coarse:min-w-11 ${sizeCls.button} bg-port-border hover:bg-port-border/70 text-white rounded flex items-center justify-center`}
      title={label} aria-label={label}
      aria-expanded={menu.open}
    >
      <Icon className={sizeCls.icon} />
    </button>
  );
}
