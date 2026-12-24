import { ChevronDown } from '../icons';

/**
 * Shared collapsible Options disclosure for Image Gen and Video Gen.
 * Preserves native `<details>`/`<summary>` keyboard semantics and a 44px hit
 * target on all viewports, showing concise active non-default overrides (or
 * the default summary) inline on the summary bar.
 */
export default function MediaOptionsDisclosure({
  open,
  onToggle,
  label = 'Options',
  summaryItems = [],
  defaultSummary = '',
  contentClassName = 'mt-3 min-w-0 space-y-3',
  children,
}) {
  const hasOverrides = summaryItems.length > 0;
  const summaryText = hasOverrides ? summaryItems.join(' · ') : defaultSummary;

  const handleToggle = (event) => {
    const nextOpen = event.currentTarget.open;
    // Ignore browser toggle events fired by programmatic `open` prop changes
    // so auto-expand never overwrites the user's persisted toggle preference.
    if (nextOpen !== open) onToggle?.(nextOpen);
  };

  return (
    <details
      open={open}
      onToggle={handleToggle}
      className="group min-w-0"
    >
      <summary className="flex min-h-[44px] cursor-pointer list-none items-center justify-between gap-3 rounded-lg border border-port-border bg-port-bg/60 px-3 py-2 text-sm font-medium text-port-text transition-colors hover:border-port-accent/50 hover:bg-port-border/30 [&::-webkit-details-marker]:hidden">
        <span className="shrink-0">{label}</span>
        {summaryText && (
          <span
            data-testid="media-options-summary"
            title={summaryText}
            className={`min-w-0 flex-1 truncate text-right text-xs font-normal ${hasOverrides ? 'text-port-text' : 'text-port-text-muted'}`}
          >
            {summaryText}
          </span>
        )}
        <ChevronDown
          className="h-4 w-4 shrink-0 text-port-text-muted transition-transform group-open:rotate-180"
          aria-hidden="true"
        />
      </summary>
      <div className={contentClassName}>
        {children}
      </div>
    </details>
  );
}
