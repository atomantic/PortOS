// Renders a shared title bar with title, subtitle, icon, and actions.
//
// Shared title bar for top-level pages (Brain, MeatSpace, Settings, Goals,
// Calendar, Insights, Film, …). Standardizes the bar with compact vertical
// rhythm (`px-3 py-1.5 sm:px-4 sm:py-2` by default, `py-1` in `compact` studio
// mode) so actionable content starts above the fold without visual jitter
// between sections.
//
// Slots:
//   leading    — optional ReactNode rendered before the icon/title (e.g. a compact back link)
//   icon       — an icon component from `components/icons` (passed as the component, not an element)
//   iconColor  — Tailwind color class for the icon (default `text-port-accent`;
//                MeatSpace passes `text-port-error`)
//   title      — string or ReactNode, the page name
//   titleTooltip — optional hover text for the title (a compact string title is its own)
//   titleBlockClassName — width floor of the title block (default `min-w-0`, which lets actions squeeze it away)
//   subtitle   — optional descriptive tagline (hidden below `sm` to save space)
//   subtitleOnMobile — keeps the subtitle below `sm`, for one that states the record's status
//   actions    — optional ReactNode rendered right-aligned on the title row; when
//                it wraps onto several rows below `sm` they start at the left
//                (counts, badges, `.port-btn` / `.port-btn-primary` /
//                `.port-btn-secondary` buttons, or a compact tab control)
//   compact    — single-row studio header density (~40px tall) for dense workspaces
//   className  — merged onto the outer bar (e.g. Goals' `bg-port-card`,
//                MeatSpace's `print:hidden`)
//
// PageHeader owns ONLY the title bar. Pages with a full tab strip render the
// shared `TabPills` immediately below it (see Brain/Calendar/MeatSpace/Insights)
// rather than nesting tabs inside the header, so every page keeps one
// consistent border + padding regardless of how it lays out its tabs.
export default function PageHeader({
  leading,
  icon: Icon,
  iconColor = 'text-port-accent',
  title,
  titleTooltip,
  subtitle,
  subtitleOnMobile = false,
  actions,
  compact = false,
  className = '',
  titleBlockClassName = 'min-w-0',
}) {
  const hasVerticalPadding = /(?:^|\s)(?:[a-z0-9-]+:)?p(?:y|t|b)?-/.test(className);
  const barPadding = compact
    ? `px-3 ${hasVerticalPadding ? '' : 'py-1 '}sm:px-4`
    : `px-3 ${hasVerticalPadding ? '' : 'py-1.5 '}sm:px-4${hasVerticalPadding ? '' : ' sm:py-2'}`;
  const iconSize = compact ? 'w-4 h-4' : 'w-5 h-5 sm:w-6 sm:h-6';
  const titleCls = compact
    ? 'text-sm sm:text-base font-semibold text-port-text leading-tight truncate'
    : 'text-base sm:text-lg font-bold text-port-text leading-tight';

  return (
    <div className={`shrink-0 ${barPadding} border-b border-port-border ${compact ? 'port-studio-bar' : ''} ${className}`}>
      <div className={`flex flex-wrap items-center justify-between gap-x-3 ${compact ? 'gap-y-1 min-h-8 lg:flex-nowrap' : 'gap-y-1.5'}`}>
        <div className={`flex items-center gap-2 min-w-0 ${compact ? 'lg:flex-1' : 'flex-auto'}`}>
          {leading}
          {Icon && <Icon className={`${iconSize} shrink-0 ${iconColor}`} aria-hidden="true" />}
          <div className={compact ? `${titleBlockClassName} flex items-baseline gap-2` : titleBlockClassName}>
            <h1 className={titleCls} title={titleTooltip ?? (typeof title === 'string' && compact ? title : undefined)}>{title}</h1>
            {subtitle && (
              <p className={compact
                ? 'hidden xl:block text-xs text-port-text-muted leading-tight truncate'
                : `${subtitleOnMobile ? '' : 'hidden sm:block '}text-xs text-port-text-muted leading-tight`}
                title={typeof subtitle === 'string' && compact ? subtitle : undefined}>
                {subtitle}
              </p>
            )}
          </div>
        </div>

        {actions && (
          <div className={`flex items-center ${compact ? 'gap-x-1.5 gap-y-1 lg:shrink-0 lg:flex-nowrap' : 'gap-x-2.5 gap-y-1 shrink-0'} flex-wrap justify-start sm:justify-end min-w-0 max-w-full`}>
            {actions}
          </div>
        )}
      </div>
    </div>
  );
}
