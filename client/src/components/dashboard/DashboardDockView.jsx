// An above-the-fold dashboard; secondary widgets remain reachable as Dock tabs.

import { useLayoutEffect, useMemo, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import useDockLayout from '../../hooks/useDockLayout.js';
import DockWorkspace from '../ui/dock/DockWorkspace.jsx';
import DockLayoutMenu from '../ui/dock/DockLayoutMenu.jsx';
import { buildDashboardDockLayout, buildDashboardTabColumns } from './dashboardDockLayout.js';
import { buildDashboardDockPreset } from './dashboardDockPresets.js';

const ARRANGEMENT_PRESET = 'dashboard-arrangement';

export default function DashboardDockView({
  layoutId,
  layoutName,
  grid,
  visibleWidgets,
  isFiltered = false,
  renderWidget,
  menuHost,
}) {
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
  const defaultLayout = useMemo(() => buildDashboardDockPreset(layoutId, orderedIds, height)
    ?? buildDashboardDockLayout(grid, height), [layoutId, orderedIds, grid, height]);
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
    isFiltered,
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
    <div ref={viewportRef} className="flex flex-1 min-h-0 flex-col">
      {menuHost && createPortal(
        <DockLayoutMenu
          presets={presets}
          activePresetId={dock.activePresetId}
          panels={panels}
          onApplyPreset={(id) => id === ARRANGEMENT_PRESET ? dock.resetLayout() : dock.applyPreset(id)}
          onFocusPanel={dock.showPanel}
          onResetLayout={dock.resetLayout}
          label="Dashboard dock layout"
          buttonText="Dock layout"
        />,
        menuHost,
      )}
      {dock.layout && <DockWorkspace
        layout={dock.layout}
        onLayoutChange={dock.setLayout}
        panelRequest={dock.panelRequest}
        panels={panels}
        ariaLabel="Dashboard dock workspace"
        flush
        className="flex-1 min-h-0"
      />}
    </div>
  );
}
