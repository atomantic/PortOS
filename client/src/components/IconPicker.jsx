// Chooses an icon with controlled value and onChange.

import { useId, useState } from 'react';
import { createPortal } from 'react-dom';
import AppIcon, { iconNames } from './AppIcon';
import { useEscLayer } from '../hooks/useEscLayer.js';
import useFocusTrap, { useFocusTrapPortalRef } from '../hooks/useFocusTrap.js';
import usePopoverPosition from '../hooks/usePopoverPosition.js';

export default function IconPicker({ value, onChange }) {
  const [isOpen, setIsOpen] = useState(false);
  const choicesId = useId();
  const { triggerRef, popoverRef, style } = usePopoverPosition({
    open: isOpen,
    width: 384,
    gap: 4,
    position: 'below',
    align: 'start',
  });
  const dialogRef = useFocusTrapPortalRef(triggerRef, popoverRef);
  const backdropRef = useFocusTrapPortalRef(popoverRef);

  const close = () => setIsOpen(false);
  useEscLayer(isOpen, close);
  useFocusTrap(isOpen && Boolean(style), popoverRef, { isolateBackground: true });

  return (
    <div>
      <span className="block text-sm text-gray-400 mb-1">Icon</span>
      <button
        type="button"
        ref={triggerRef}
        aria-label={`Icon: ${value || 'package'}`}
        aria-haspopup="dialog"
        aria-expanded={isOpen}
        aria-controls={isOpen ? choicesId : undefined}
        onClick={(event) => {
          // Safari doesn't focus buttons on pointer activation.
          event.currentTarget.focus();
          setIsOpen(true);
        }}
        className="flex items-center gap-3 w-full px-3 py-2 bg-port-bg border border-port-border rounded-lg text-white hover:border-port-accent/50 focus:border-port-accent focus:outline-hidden transition-colors"
      >
        <div className="w-8 h-8 rounded bg-port-border flex items-center justify-center text-port-accent">
          <AppIcon icon={value || 'package'} size={20} />
        </div>
        <span className="text-sm text-gray-300">{value || 'package'}</span>
        <span className="ml-auto text-gray-500" aria-hidden="true">▼</span>
      </button>

      {isOpen && createPortal(
        <>
          <div
            ref={backdropRef}
            className="fixed inset-0 z-[99]"
            onClick={close}
            aria-hidden="true"
          />
          <div
            ref={dialogRef}
            id={choicesId}
            role="dialog"
            aria-modal="true"
            aria-label="Choose icon"
            className="fixed z-[100] max-w-[calc(100vw-1rem)] max-h-dvh-cap [--dvh-cap:16rem] [--dvh-inset:1rem] overflow-auto overscroll-contain bg-port-card port-opaque-surface border border-port-border rounded-lg shadow-xl p-2"
            style={{ ...style, visibility: style ? 'visible' : 'hidden' }}
          >
            <div className="grid grid-cols-3 gap-1 sm:grid-cols-5">
              {iconNames.map(name => (
                <button
                  key={name}
                  type="button"
                  onClick={() => {
                    onChange(name);
                    close();
                  }}
                  className={`p-2 rounded-lg border border-transparent flex flex-col items-center gap-1 transition-colors pointer-coarse:min-h-11 pointer-coarse:min-w-11 ${
                    value === name
                      ? 'bg-port-accent/20 text-port-accent border border-port-accent'
                      : 'hover:bg-port-border text-gray-400 hover:text-white'
                  }`}
                  title={name}
                  aria-pressed={value === name}
                >
                  <AppIcon icon={name} size={20} />
                  <span className="text-[10px] truncate w-full text-center">{name}</span>
                </button>
              ))}
            </div>
          </div>
        </>,
        document.body
      )}
    </div>
  );
}
