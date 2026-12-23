// Displays an inline loading or transition status with a decorative spinner inside a polite live region.

import { Loader2 } from '../icons';

// Same display-override guard as Pill: a caller's own unprefixed display
// utility replaces the default `inline-flex`, and an explicit `gap-*` replaces
// the default `gap-2` so Tailwind v4 source order never overrides caller styles.
const OWN_DISPLAY = /(?:^|\s)(?:hidden|block|inline|inline-block|flex|inline-flex|grid|inline-grid|contents)(?:\s|$)/;
const OWN_GAP = /(?:^|\s)gap-\S+/;

export default function InlineStatus({
  as: Tag = 'span',
  icon: Icon = Loader2,
  iconSize = 14,
  iconClassName = '',
  spin = true,
  label,
  className = '',
  children,
  ...rest
}) {
  const hasChildren = children !== undefined && children !== null && children !== false && children !== '';
  const cls = [
    OWN_DISPLAY.test(className) ? '' : 'inline-flex',
    'items-center',
    OWN_GAP.test(className) ? '' : 'gap-2',
    className,
  ]
    .join(' ')
    .replace(/\s+/g, ' ')
    .trim();

  return (
    <Tag
      // Rely on the implicit live semantics of role="status" (polite) without
      // pairing a redundant aria-live attribute that double-announces in NVDA
      // and VoiceOver. Placed before {...rest} so callers may override if needed.
      role="status"
      className={cls}
      {...rest}
    >
      {Icon ? (
        <Icon
          size={iconSize}
          aria-hidden="true"
          className={`shrink-0 ${spin ? 'animate-spin' : ''} ${iconClassName}`.trim()}
        />
      ) : null}
      {hasChildren ? children : label ? <span className="sr-only">{label}</span> : null}
    </Tag>
  );
}
