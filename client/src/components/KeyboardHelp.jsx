// Shows the keyboard shortcut guide with optional controlled open and setOpen props.

import { useRef, useCallback } from 'react';
import { Keyboard, X } from './icons';
import { useKeyboardHelp } from '../hooks/useKeyboardHelp';
import { useLocalStorageBool } from '../hooks/useLocalStorageBool.js';
import { useScrollLock } from '../hooks/useScrollLock';
import { SINGLE_CHAR_SHORTCUTS_KEY } from '../lib/a11yKeyboard.js';
import { modKey } from '../lib/platform';
import Modal from './ui/Modal';
import Kbd from './ui/Kbd';

const SHORTCUT_SECTIONS = [
  {
    title: 'Global',
    shortcuts: [
      { keys: [`${modKey}+K`], description: 'Open command palette' },
      { keys: ['?'], description: 'Show keyboard shortcuts' },
      { keys: ['Esc'], description: 'Close overlays' },
      { keys: ['Alt+Shift+N'], description: 'Focus the newest notification' },
    ],
  },
  {
    title: 'Command Palette (when open)',
    shortcuts: [
      { keys: ['\u2191', '\u2193'], description: 'Navigate commands and results' },
      { keys: ['Enter'], description: 'Go to page, run action, or open result' },
      { keys: ['Esc'], description: 'Close palette' },
    ],
  },
  {
    title: 'Dashboard Arrange (when a move or resize handle is focused)',
    shortcuts: [
      { keys: ['Enter', 'Space'], description: 'Grab the widget — press again to place it' },
      { keys: ['←', '→'], description: 'Move a column, or resize by a column' },
      { keys: ['↑', '↓'], description: 'Move up or down the order, or resize by a row' },
      { keys: ['Esc'], description: 'Put the widget back where it was' },
    ],
  },
  {
    // The terminal keeps Tab for shell completion, so the way back out is a
    // backtab — see useShellSession's attachCustomKeyEventHandler.
    title: 'Shell',
    shortcuts: [
      { keys: ['Shift+Tab'], description: 'Move focus out of the terminal' },
    ],
  },
];


export default function KeyboardHelp({ open: controlledOpen, setOpen: controlledSetOpen } = {}) {
  const isControlled = controlledOpen !== undefined;
  const fallback = useKeyboardHelp(isControlled);
  const open = isControlled ? controlledOpen : fallback.open;
  const setOpen = isControlled ? controlledSetOpen : fallback.setOpen;
  const [singleCharEnabled, , toggleSingleChar] = useLocalStorageBool(SINGLE_CHAR_SHORTCUTS_KEY, true);
  const closeButtonRef = useRef(null);

  const close = useCallback(() => setOpen(false), [setOpen]);

  // Lock body scroll when open
  useScrollLock(open);

  return (
    <Modal
      open={open}
      onClose={close}
      initialFocusRef={closeButtonRef}
      // Modal installs bubble-phase keydown listeners on BOTH `document`
      // and `window`. Its document listener is registered at module load
      // (before useKeyboardHelp's mount-time effect), so it fires first as
      // the top-most-modal dispatch and calls our `close`. The
      // `stopImmediatePropagation` then blocks useKeyboardHelp's later-
      // registered document listener — but the result is identical
      // (`setOpen(false)`), so the redundancy is harmless.
      size="md"
      align="top"
      usePortal
      zIndexClassName="z-[9999]"
      backdropClassName="bg-black/60"
      ariaLabelledBy="keyboard-help-title"
      panelClassName="flex flex-col overflow-hidden bg-port-card rounded-xl border border-port-border shadow-2xl"
    >
      <div className="flex min-h-0 flex-col">
        {/* Header */}
        <div className="flex items-center justify-between px-5 py-4 border-b border-port-border">
          <div className="flex items-center gap-2.5">
            <Keyboard size={18} className="text-port-accent" />
            <h2 id="keyboard-help-title" className="text-sm font-semibold text-white">Keyboard Shortcuts</h2>
          </div>
          <button
            ref={closeButtonRef}
            onClick={close}
            className="p-1 text-gray-500 hover:text-white transition-colors rounded min-h-[44px] min-w-[44px] flex items-center justify-center"
            aria-label="Close keyboard shortcuts"
          >
            <X size={16} />
          </button>
        </div>

        {/* Sections */}
        <div className="min-h-0 overflow-y-auto p-5 space-y-5">
          <div className="flex items-start justify-between gap-4 rounded-lg border border-port-border bg-port-bg/60 p-3.5">
            <div className="min-w-0">
              <div id="keyboard-help-single-char-label" className="text-sm font-medium text-port-text">
                Single-character shortcuts
              </div>
              <p id="keyboard-help-single-char-desc" className="mt-0.5 text-xs text-port-text-muted">
                Allow single-letter, number, symbol, and Space shortcuts. Turn off for speech input or to prevent accidental keystrokes.
              </p>
            </div>
            <button
              type="button"
              role="switch"
              aria-checked={singleCharEnabled}
              aria-labelledby="keyboard-help-single-char-label"
              aria-describedby="keyboard-help-single-char-desc"
              onClick={toggleSingleChar}
              className={`shrink-0 inline-flex items-center min-h-[44px] pointer-fine:sm:min-h-[32px] px-3 py-1 rounded-lg text-xs font-medium transition-colors ${
                singleCharEnabled
                  ? 'bg-port-accent text-port-on-accent'
                  : 'bg-port-border text-port-text-muted'
              }`}
            >
              {singleCharEnabled ? 'On' : 'Off'}
            </button>
          </div>
          {SHORTCUT_SECTIONS.map(section => (
            <div key={section.title}>
              <h3 className="text-xs font-medium text-gray-400 uppercase tracking-wide mb-2.5">
                {section.title}
              </h3>
              <div className="space-y-2">
                {section.shortcuts.map((shortcut, i) => (
                  <div key={i} className="flex items-center justify-between">
                    <span className="text-sm text-gray-300">{shortcut.description}</span>
                    <div className="flex items-center gap-1">
                      {shortcut.keys.map((key, j) => (
                        <Kbd key={j}>{key}</Kbd>
                      ))}
                    </div>
                  </div>
                ))}
              </div>
            </div>
          ))}
        </div>

        {/* Footer */}
        <div className="px-5 py-3 border-t border-port-border">
          <p className="text-xs text-port-text-muted text-center">
            {singleCharEnabled ? (
              <>Press <Kbd>?</Kbd> to toggle this dialog, or open it from <Kbd>{`${modKey}+K`}</Kbd></>
            ) : (
              <>Single-character shortcuts are off. Open this dialog from <Kbd>{`${modKey}+K`}</Kbd> or Settings</>
            )}
          </p>
        </div>
      </div>
    </Modal>
  );
}
