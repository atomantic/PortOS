// The small controls the shared frame and clip forms are built from: messages, switches, action rows, the price and a frame choice.

import { Activity } from '../icons';
import MediaImage from '../MediaImage';

const TONES = { muted: 'text-port-text-muted', warning: 'text-port-warning', error: 'text-port-error' };
const SELECT = 'w-full min-w-0 max-w-full rounded border border-port-border bg-port-bg px-2 py-1 text-xs text-port-text pointer-coarse:min-h-11 disabled:opacity-50';

/** `notices` are `{ id, text, tone?, role?, boxed?, testId?, action? }`. `action` is the fix, as in `ShotActions`. Falsy entries are skipped. */
export function ShotNotices({ notices = [] }) {
  return notices.filter(Boolean).map(({ id, text, tone = 'muted', role, boxed = false, testId, action }) => (
    <div key={id} role={role} data-testid={testId}
      className={`flex min-w-0 flex-wrap items-center gap-x-2 gap-y-1 text-[11px] ${TONES[tone]} ${boxed ? 'rounded border border-port-warning/40 bg-port-warning/10 px-2 py-1' : ''}`}>
      {text && <span className="min-w-0 break-words">{text}</span>}
      {action && <ActionButton action={action} />}
    </div>
  ));
}

/** `toggle` is `{ id, label, checked, onChange, disabled?, note?, title? }`. */
export function ShotToggle({ toggle }) {
  const { id, label, checked, onChange, disabled = false, note, title } = toggle;
  return (
    <span title={title} className="flex min-w-0 items-start gap-1.5 text-xs text-port-text-muted">
      <input id={id} type="checkbox" className="mt-0.5 h-4 w-4 shrink-0 pointer-coarse:mt-3.5" checked={checked} disabled={disabled} onChange={(event) => onChange(event.target.checked)} />
      <label htmlFor={id} className="min-w-0 pointer-coarse:py-3">{label}</label>
      {note && <span className="min-w-0 pointer-coarse:py-3">· {note}</span>}
    </span>
  );
}

function ActionButton({ action }) {
  const { label, icon: Icon, busy = false, emphasis, detail, title, ariaLabel, expanded, controls, disabled = false, testId, onClick } = action;
  const look = { primary: 'port-studio-btn-primary', quiet: 'bg-port-border' }[emphasis] || '';
  return (
    <button type="button" className={`port-studio-btn ${look}`} disabled={disabled} title={title} aria-label={ariaLabel}
      aria-expanded={expanded} aria-controls={controls} data-testid={testId} onClick={onClick}>
      {busy ? <Activity size={14} className="animate-spin" aria-hidden="true" /> : Icon && <Icon size={14} aria-hidden="true" />}
      {label}
      {detail && <span>{detail}</span>}
    </button>
  );
}

/**
 * A row of buttons, each `{ id, label, onClick, icon?, busy?, detail?, title?, ariaLabel?, expanded?, controls?, disabled?, testId?, emphasis? }`.
 * `emphasis` is `'primary'` for the view's one main action and `'quiet'` where a view repeats it.
 */
export function ShotActions({ actions = [], testId, children = null }) {
  const shown = actions.filter(Boolean);
  if (!shown.length && !children) return null;
  return (
    <div className="flex min-w-0 flex-wrap items-center gap-1.5" data-testid={testId}>
      {shown.map((action) => <ActionButton key={action.id} action={action} />)}
      {children}
    </div>
  );
}

/** What the render costs: `{ text, badge?, accept?, stale? }`. `accept` is the `ShotToggle` a render without a price needs. */
export function ShotPrice({ price }) {
  if (!price) return null;
  return (
    <>
      <p role="status" className={`text-xs ${price.stale ? 'text-port-text-muted' : 'text-port-text'}`} data-stale={price.stale || undefined}>
        {price.text}
        {price.badge && <span className="ml-1.5 rounded bg-port-accent/15 px-1 text-[10px] text-port-accent">{price.badge}</span>}
      </p>
      {price.accept && <ShotToggle toggle={price.accept} />}
    </>
  );
}

/** A frame's picture, opened full size with a tap: `{ label, src, thumbnail?, empty?, openLabel, onOpen }`. Without `src` it says `empty`. */
export function ShotPicture({ picture }) {
  const { label, src, thumbnail = true, empty, openLabel, onOpen } = picture;
  const tag = <span className="port-media-overlay-strong absolute left-1 top-1 rounded px-1 text-[10px] leading-tight">{label}</span>;
  if (!src) {
    return (
      <div className="relative min-w-0 overflow-hidden rounded border border-dashed border-port-border">
        <span className="flex aspect-video w-full items-center justify-center text-[11px] text-port-text-muted">{empty}</span>
        {tag}
      </div>
    );
  }
  return (
    <button type="button" onClick={onOpen} aria-label={openLabel} title={openLabel}
      className="relative block w-full min-w-0 overflow-hidden rounded border border-port-border focus:outline-hidden focus:ring-2 focus:ring-port-accent">
      <MediaImage thumbnail={thumbnail} src={src} alt="" className="block aspect-video w-full bg-port-bg object-cover" />
      {tag}
    </button>
  );
}

/** Which saved frame a clip starts or ends on: `{ id, label, value, options, onChange, src?, disabled?, action? }`. `options` may be empty. */
export function ShotFramePick({ frame }) {
  const { id, label, value, options, onChange, src, disabled = false, action } = frame;
  return (
    <div className="flex min-w-0 flex-wrap items-center gap-2 text-xs">
      {src && <img className="h-10 w-16 rounded bg-port-bg object-contain" src={src} alt="" />}
      {options.length > 0 && (
        <div className="min-w-0 flex-1 basis-32">
          <label htmlFor={id} className="mb-0.5 block text-port-text-muted">{label}</label>
          <select id={id} className={SELECT} value={value} disabled={disabled} onChange={(event) => onChange(event.target.value)}>
            {options.map((option) => <option key={option.value} value={option.value} disabled={option.disabled}>{option.label}</option>)}
          </select>
        </div>
      )}
      {action && <ActionButton action={action} />}
    </div>
  );
}
