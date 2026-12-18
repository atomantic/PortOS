// An above-the-fold dashboard; secondary widgets remain reachable as Dock tabs.

import { useLayoutEffect, useMemo, useRef, useState } from 'react';
import useDockLayout from '../../hooks/useDockLayout.js';
import DockWorkspace from '../ui/dock/DockWorkspace.jsx';
import DockLayoutMenu from '../ui/dock/DockLayoutMenu.jsx';
import { buildDashboardDockLayout, buildDashboardTabColumns } from './dashboardDockLayout.js';

const ARRANGEMENT_PRESET = 'dashboard-arrangement';

export default function DashboardDockView({ layoutId, layoutName, grid, visibleWidgets, renderWidget }) {
  const viewportRef = useRef(null);
  const [height, setHeight] = useState(650);
  useLayoutEffect(() => {
    const element = viewportRef.current;
    const sync = () => {
      if (element.clientHeight > 0) setHeight(element.clientHeight);
    };
    sync();
    if (typeof ResizeObserver === 'undefined') return undefined;
    const observer = new ResizeObserver(sync);
    observer.observe(element);
    return () => observer.disconnect();
  }, []);

  const widgetIds = useMemo(() => visibleWidgets.map((widget) => widget.id), [visibleWidgets]);
  const orderedIds = useMemo(() => grid.map(({ id }) => id), [grid]);
  const defaultLayout = useMemo(() => buildDashboardDockLayout(grid, height), [grid, height]);
  const presets = useMemo(() => [
    { id: ARRANGEMENT_PRESET, label: `Match ${layoutName || 'dashboard'} arrangement`, layout: defaultLayout },
    { id: 'cols-3', label: 'Three tabbed columns', layout: buildDashboardTabColumns(orderedIds, 3) },
    { id: 'cols-2', label: 'Two tabbed columns', layout: buildDashboardTabColumns(orderedIds, 2) },
    { id: 'tabbed', label: 'Single tabbed deck', layout: buildDashboardTabColumns(orderedIds, 1) },
  ], [defaultLayout, layoutName, orderedIds]);

  const dock = useDockLayout({
    workspaceId: `dashboard-${layoutId || 'default'}`,
    defaultLayout,
    presets,
    panelIds: widgetIds,
    followDefault: true,
  });

  const panels = useMemo(
    () => visibleWidgets.map((widget) => ({
      id: widget.id,
      title: widget.label,
      content: renderWidget({ id: widget.id }),
    })),
    [visibleWidgets, renderWidget],
  );

  return (
    <div className="flex flex-1 min-h-0 flex-col gap-1.5">
      <div className="flex shrink-0 items-center justify-between gap-2 px-1 text-xs text-port-text-muted">
        <span>Drag tabs to group or split widgets. Drag dividers to resize.</span>
        <DockLayoutMenu
          presets={presets}
          activePresetId={dock.activePresetId}
          panels={panels}
          onApplyPreset={(id) => id === ARRANGEMENT_PRESET ? dock.resetLayout() : dock.applyPreset(id)}
          onFocusPanel={dock.focusPanel}
          onResetLayout={dock.resetLayout}
          label="Dashboard dock layout"
        />
      </div>
      <div ref={viewportRef} className="flex flex-1 min-h-0 flex-col">
        {dock.layout && <DockWorkspace
          layout={dock.layout}
          onLayoutChange={dock.setLayout}
          panels={panels}
          ariaLabel="Dashboard dock workspace"
          className="flex-1 min-h-0"
        />}
      </div>
    </div>
  );
}
