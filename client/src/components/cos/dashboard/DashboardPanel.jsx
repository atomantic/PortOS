import { Link } from '../../../lib/router/index.js';
import { ChevronRight } from '../../icons';
import { SchematicLabel } from '../../micrographics';

/**
 * One panel of the Chief of Staff dashboard: a titled frame whose body owns
 * its own scroll, so a long queue never pushes the decisions or the call out
 * of the first viewport. `to` names the full tab the panel summarizes.
 */
export default function DashboardPanel({
  id,
  code,
  title,
  icon: Icon,
  meta,
  state = 'idle',
  tone = 'accent',
  to,
  toLabel = 'Open',
  actions,
  className = '',
  bodyClassName = '',
  children,
}) {
  const headingId = `cos-dash-${id}-title`;
  const corner = tone === 'warning' ? 'border-port-warning' : tone === 'error' ? 'border-port-error' : 'border-port-accent';
  return (
    <section
      aria-labelledby={headingId}
      data-area={id}
      className={`relative flex min-h-0 min-w-0 flex-col overflow-hidden rounded-lg border border-port-border bg-port-card/80 ${className}`}
    >
      <span aria-hidden="true" className={`pointer-events-none absolute left-0 top-0 h-2.5 w-2.5 border-l-2 border-t-2 ${corner}`} />
      <header className="flex min-h-11 shrink-0 items-center gap-2 border-b border-port-border px-3 py-1">
        {Icon && <Icon size={15} aria-hidden="true" className="shrink-0 text-port-accent" />}
        <h2 id={headingId} className="min-w-0 shrink-0 truncate text-sm font-semibold text-port-text">{title}</h2>
        {/* The schematic label is decoration (aria-hidden); the status it carries is repeated for screen readers. */}
        {meta && <span className="sr-only">{meta}</span>}
        <SchematicLabel
          module={code}
          prefix="COS"
          status={meta ? String(meta).toUpperCase() : undefined}
          state={state}
          className="min-w-0 shrink overflow-hidden whitespace-nowrap"
        />
        <div className="ml-auto flex shrink-0 items-center gap-1">
          {actions}
          {to && (
            <Link
              to={to}
              className="inline-flex min-h-9 items-center gap-0.5 rounded-md px-2 text-xs text-port-text-muted transition-colors hover:bg-port-accent/10 hover:text-port-accent pointer-coarse:min-h-11"
            >
              {toLabel}
              <ChevronRight size={12} aria-hidden="true" />
            </Link>
          )}
        </div>
      </header>
      <div className={`min-h-0 flex-1 overflow-y-auto ${bodyClassName}`}>
        {children}
      </div>
    </section>
  );
}

/** The quiet line a panel shows when it has nothing to list. */
export function PanelEmpty({ children }) {
  return <p className="px-3 py-6 text-center text-sm text-port-text-muted">{children}</p>;
}
