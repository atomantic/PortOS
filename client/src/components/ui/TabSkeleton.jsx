// Reusable tab-body skeleton presets built on `Skeleton.jsx` and `PageSkeleton.jsx`.
//
// Hub tabs render inside a parent page shell that already owns the header,
// tab strip, padding, and scroll container. These presets match the three
// recurring tab body geometries — stacked cards, card grids (with optional
// hero/stat bands), and sidebar-detail split panes — so lazy-tab Suspense
// fallbacks and tab initial-load guards hold the same shape until data arrives.

import PageSkeleton from './PageSkeleton';
import {
  SkeletonBlock,
  SkeletonCard,
  SkeletonLines,
  SkeletonRegion,
  SkeletonRows,
  skeletonRepeat,
} from './Skeleton';

// Stacked content cards (e.g. GoalsTab, GsdTab, JobsTab, AgentToolsView).
// Set `showHeader` when the loaded tab renders its own title/action row above
// the card stack.
export function StackedCardsSkeleton({
  label = 'Loading section',
  cards = 3,
  showHeader = false,
  className = '',
}) {
  if (!showHeader) {
    return (
      <PageSkeleton
        header="none"
        label={label}
        cards={cards}
        sidebar={false}
        className={className}
      />
    );
  }

  return (
    <SkeletonRegion label={label} className={`space-y-6 ${className}`.trim()}>
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div className="space-y-2 min-w-0">
          <SkeletonBlock className="h-6 w-48" />
          <SkeletonBlock className="h-3.5 w-72 max-w-full" />
        </div>
        <SkeletonBlock className="h-8 w-24 shrink-0" />
      </div>
      <div className="space-y-4">
        {skeletonRepeat(cards).map((_, i) => (
          <SkeletonCard key={i} />
        ))}
      </div>
    </SkeletonRegion>
  );
}

// Responsive card grid (e.g. Loops, MeatSpace OverviewTab, ApiExplorer).
// Supports optional `hero` (2+1 summary row) and `stats` (compact metric tiles)
// bands above the card grid so overview tabs keep their vertical rhythm.
export function CardGridSkeleton({
  label = 'Loading items',
  cards = 4,
  gridColsClass = 'sm:grid-cols-2 xl:grid-cols-3',
  hero = false,
  stats = 0,
  statsColsClass = 'grid-cols-1 sm:grid-cols-3',
  className = '',
}) {
  const statSlots = skeletonRepeat(stats);

  if (!hero && statSlots.length === 0) {
    return (
      <PageSkeleton
        header="none"
        layout="grid"
        label={label}
        cards={cards}
        gridColsClass={gridColsClass}
        className={className}
      />
    );
  }

  return (
    <SkeletonRegion label={label} className={`space-y-4 ${className}`.trim()}>
      {hero && (
        <div className="grid grid-cols-1 lg:grid-cols-3 gap-4">
          <SkeletonCard
            className="lg:col-span-2"
            titleWidthClass="w-1/3"
            lineWidths={['w-2/3', 'w-1/2']}
          />
          <SkeletonCard
            titleWidthClass="w-1/2"
            lineWidths={['w-3/4', 'w-1/2']}
          />
        </div>
      )}
      {statSlots.length > 0 && (
        <div className={`grid gap-3 ${statsColsClass}`}>
          {statSlots.map((_, i) => (
            <div key={i} className="rounded-lg border border-port-border bg-port-card p-3 space-y-2">
              <SkeletonBlock tone="border" className="h-3 w-20" />
              <SkeletonBlock tone="border" className="h-6 w-16" />
            </div>
          ))}
        </div>
      )}
      <div className={`grid grid-cols-1 gap-4 items-start ${gridColsClass}`}>
        {skeletonRepeat(cards).map((_, i) => (
          <SkeletonCard key={i} />
        ))}
      </div>
    </SkeletonRegion>
  );
}

// Sidebar-detail split view (e.g. DigitalTwin DocumentsTab).
// Mirrors a fixed-width list sidebar next to a flexible editor/detail pane,
// collapsing to the list pane on mobile just like the loaded view.
export function SplitPaneSkeleton({
  label = 'Loading split view',
  sidebarWidthClass = 'lg:w-72',
  sidebarRows = 6,
  detailLineWidths = ['w-full', 'w-5/6', 'w-4/6', 'w-full', 'w-3/4'],
  className = '',
}) {
  return (
    <SkeletonRegion label={label} className={`flex flex-col gap-4 ${className}`.trim()}>
      <div className="flex flex-col lg:flex-row flex-1 min-h-0 gap-4">
        <div className={`flex w-full ${sidebarWidthClass} shrink-0 bg-port-card rounded-lg border border-port-border overflow-hidden flex-col`}>
          <div className="p-3 border-b border-port-border flex items-center justify-between">
            <SkeletonBlock tone="border" className="h-5 w-24" />
            <SkeletonBlock tone="border" className="h-7 w-7" />
          </div>
          <SkeletonRows
            rows={sidebarRows}
            tone="border"
            columnWidthClasses={['flex-1', 'w-12']}
            heightClass="h-3.5"
            rowClassName="flex items-center gap-3 px-3 py-3 border-b border-port-border/30 last:border-b-0"
          />
        </div>
        <div className="hidden lg:flex flex-1 bg-port-card rounded-lg border border-port-border overflow-hidden flex-col">
          <div className="p-3 border-b border-port-border flex items-center justify-between gap-3">
            <SkeletonBlock tone="border" className="h-5 w-48" />
            <div className="flex items-center gap-2">
              <SkeletonBlock tone="border" className="h-7 w-20" />
              <SkeletonBlock tone="border" className="h-7 w-16" />
            </div>
          </div>
          <div className="p-4 flex-1">
            <SkeletonLines tone="border" widths={detailLineWidths} gapClass="space-y-3" />
          </div>
        </div>
      </div>
    </SkeletonRegion>
  );
}

export default function TabSkeleton({ variant = 'stack', ...props }) {
  if (variant === 'grid') return <CardGridSkeleton {...props} />;
  if (variant === 'split') return <SplitPaneSkeleton {...props} />;
  return <StackedCardsSkeleton {...props} />;
}
