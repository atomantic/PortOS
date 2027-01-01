import { useEffect, useId, useRef, useState } from 'react';
import { noPointerFocusSurfaceProps } from '../../lib/a11yKeyboard.js';
import { PASTE_LIMIT } from '../../lib/browserLiveInput.js';
import { normalizeUrl } from '../../lib/urlNormalize.js';
import { ArrowLeft, ArrowRight, ClipboardPaste, Keyboard, RefreshCw } from '../icons';
import Banner from '../ui/Banner';
import InlineStatus from '../ui/InlineStatus';
import LimitedTextarea, { isTextOverLimit } from '../ui/LimitedTextarea';

const ENDED = {
  'taken-over': 'Another viewer took control of this tab.',
  disconnected: 'The connection was lost, so control ended.',
  failed: 'The tab did not take the last input, so control ended.',
};
const NAVIGATION_FAILED = {
  NO_HISTORY: 'There is no page in that direction.',
  UNSAFE_URL: 'PortOS cannot open this address. Use an http or https address of a site that can be found, other than this computer.',
  NAVIGATION_FAILED: 'The address did not open. If the tab is blank now, PortOS could not check where it leads.',
};

/** Who controls the tab, and the button that starts or takes control. */
export function BrowserLiveTakeControl({ control, disabled, buttonRef }) {
  const other = control.holder === 'other';
  return (
    <div className="flex flex-wrap items-center gap-3">
      <button ref={buttonRef} type="button" disabled={disabled} onClick={() => control.take(other)} className="port-btn port-btn-primary">
        {other ? 'Take over control' : 'Control this tab'}
      </button>
      <p role="status" className="min-w-0 text-xs text-port-text-muted">
        {[ENDED[control.ended], other && control.ended !== 'taken-over' && 'Another viewer controls this tab.'].filter(Boolean).join(' ')}
      </p>
    </div>
  );
}

function AddressField({ url, busy, navigate }) {
  const id = useId();
  const [draft, setDraft] = useState(null);
  return (
    <form
      className="flex min-w-48 flex-1 gap-2"
      onSubmit={(event) => {
        event.preventDefault();
        const address = normalizeUrl(draft ?? url, { allowGit: false });
        if (!address || busy) return;
        setDraft(null);
        navigate('address', address);
      }}
    >
      <label htmlFor={id} className="sr-only">Address</label>
      <input
        id={id}
        value={draft ?? url}
        onChange={(event) => setDraft(event.target.value)}
        inputMode="url" autoCapitalize="none" autoCorrect="off" autoComplete="off" spellCheck={false}
        className="min-w-0 flex-1 rounded-lg border border-port-border bg-port-bg px-3 py-2 text-sm text-port-text"
      />
      <button type="submit" disabled={busy} className="port-btn port-btn-secondary">Go</button>
    </form>
  );
}

function PasteText({ onSend, onClose }) {
  const id = useId();
  const [text, setText] = useState('');
  const fieldRef = useRef(null);
  useEffect(() => { fieldRef.current.focus(); }, []);
  return (
    <form
      className="space-y-2 rounded-lg border border-port-border bg-port-card p-3"
      onSubmit={(event) => { event.preventDefault(); onSend(text); }}
    >
      <label htmlFor={id} className="block text-sm text-port-text">Text to send to the tab</label>
      <LimitedTextarea
        ref={fieldRef} id={id} rows={3} value={text} limit={PASTE_LIMIT} onChange={(event) => setText(event.target.value)}
        autoComplete="off" spellCheck={false}
        className="w-full rounded-lg border border-port-border bg-port-bg px-3 py-2 text-sm text-port-text"
      />
      <div className="flex flex-wrap gap-2">
        <button type="submit" disabled={!text || isTextOverLimit(text, PASTE_LIMIT)} className="port-btn port-btn-primary">Send text</button>
        <button type="button" onClick={onClose} className="port-btn port-btn-secondary">Cancel</button>
      </div>
    </form>
  );
}

const ICON_BUTTON = 'port-btn port-btn-secondary min-h-11 min-w-11 justify-center';

/** What the viewer in control can do beside clicking and typing in the picture. */
export function BrowserLiveControls({ url, control, pasting, setPasting, onPasteText, showKeyboard }) {
  const { navigation, answered, navigate, release } = control;
  const busy = navigation === 'busy';
  // A mouse press leaves typing with the tab.
  return (
    <div className="space-y-2" {...noPointerFocusSurfaceProps}>
      <div className="flex flex-wrap items-center gap-2">
        <button type="button" aria-label="Back" disabled={busy} onClick={() => navigate('back')} className={ICON_BUTTON}><ArrowLeft size={16} /></button>
        <button type="button" aria-label="Forward" disabled={busy} onClick={() => navigate('forward')} className={ICON_BUTTON}><ArrowRight size={16} /></button>
        <button type="button" aria-label="Reload" disabled={busy} onClick={() => navigate('reload')} className={ICON_BUTTON}><RefreshCw size={16} /></button>
        <AddressField url={url} busy={busy} navigate={navigate} />
      </div>
      <div className="flex flex-wrap items-center gap-2">
        <button type="button" onClick={showKeyboard} className="port-btn port-btn-secondary hidden any-pointer-coarse:inline-flex"><Keyboard size={16} /> Keyboard</button>
        <button type="button" aria-expanded={pasting} onClick={() => setPasting(!pasting)} className="port-btn port-btn-secondary"><ClipboardPaste size={16} /> Paste text</button>
        <button type="button" onClick={release} className="port-btn port-btn-danger">Stop controlling</button>
      </div>
      {pasting && <PasteText onSend={onPasteText} onClose={() => setPasting(false)} />}
      {busy && <InlineStatus className="text-xs text-port-text-muted">Opening the page</InlineStatus>}
      {NAVIGATION_FAILED[navigation] && <Banner tone="error">{NAVIGATION_FAILED[navigation]}</Banner>}
      {!answered && <Banner tone="warning">The page does not react. It may be busy, or wait for an answer to a message box on the computer that runs PortOS Browser.</Banner>}
    </div>
  );
}
