// Displays an empty-state message with title, message, icon, and an optional action.

import { Link } from '../lib/router/index.js';
import { Info } from './icons';

/**
 * Workflow-teaching empty state.
 *
 * A "no data" state should not just say "Nothing here" — it should name the
 * next action that unlocks the feature, e.g. "Configure one API provider to
 * enable autonomous CoS" or "Connect calendar to unlock schedule-aware goals".
 *
 * Props:
 *   icon        — Lucide component for the centered glyph (default: Info)
 *   iconClassName — optional class override for the centered glyph
 *   title       — optional bold heading (the "what's missing")
 *   headingLevel — heading level for the title, 2–6 (default 2); pass 3 when
 *                  the empty state sits under an existing h2 section
 *   message     — the teaching hint that names the next action
 *   messageClassName — optional width/style class for the message paragraph (default: max-w-xs)
 *   actionTo    — internal route for the call-to-action Link
 *   actionLabel — text for the call-to-action
 *   onAction    — render a <button> instead of a Link (in-page action)
 *   actionDisabled — disable the in-page action while it is processing
 *   action      — optional custom action node (e.g. FilePickerButton); rendered
 *                 instead of the default button/Link when provided
 */
export default function EmptyState({
  icon: Icon = Info,
  iconClassName = 'text-gray-600 mb-3',
  title,
  headingLevel = 2,
  message,
  messageClassName = 'max-w-xs',
  actionTo,
  actionLabel,
  onAction,
  actionDisabled = false,
  action,
}) {
  const actionClass = 'mt-4 port-btn port-btn-primary';

  const Heading = `h${Math.min(6, Math.max(2, headingLevel))}`;

  return (
    <div className="flex flex-col items-center justify-center py-16 text-center">
      {Icon && <Icon size={32} className={iconClassName} />}
      {title && <Heading className="text-white font-semibold mb-1">{title}</Heading>}
      {message && <p className={`text-gray-400 text-sm ${messageClassName}`}>{message}</p>}
      {action ? (
        <div className="mt-4">{action}</div>
      ) : actionLabel && (onAction ? (
        <button
          type="button"
          onClick={onAction}
          disabled={actionDisabled}
          aria-busy={actionDisabled || undefined}
          className={actionClass}
        >
          {actionLabel}
        </button>
      ) : actionTo ? (
        <Link to={actionTo} className={actionClass}>
          {actionLabel}
        </Link>
      ) : null)}
    </div>
  );
}
