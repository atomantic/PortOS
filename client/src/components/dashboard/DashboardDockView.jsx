// Renders Dashboard widgets inside the shared DockWorkspace with drag-to-tab, split resizing, and layout presets.

import { useMemo } from 'react';
import { buildGridDockTree, createDockPane } from '../../lib/dockLayout.js';
import useDockLayout from '../../hooks/useDockLayout.js';
import DockWorkspace from '../ui/dock/DockWorkspace.jsx';
import DockLayoutMenu from '../ui/dock/DockLayoutMenu.jsx';

export default function DashboardDockView({ layoutId, visibleWidgets, renderWidget }) {
  const widgetIds = useMemo(() => visibleWidgets.map((w) => w.id), [visibleWidgets]);
  const defaultLayout = useMemo(() => buildGridDockTree(widgetIds, 3), [widgetIds]);
  const presets = useMemo(() => {
    if (!widgetIds.length) return [];
    return [
      { id: 'cols-3', label: '3 columns', layout: buildGridDockTree(widgetIds, 3) },
      { id: 'cols-2', label: '2 columns', layout: buildGridDockTree(widgetIds, 2) },
      { id: 'tabbed', label: 'Single tabbed deck', layout: createDockPane('deck', widgetIds, widgetIds[0]) },
    ];
  }, [widgetIds]);

  const dock = useDockLayout({
    workspaceId: `dashboard-${layoutId || 'default'}`,
    version: 1,
    defaultLayout,
    presets,
    panelIds: widgetIds,
  });

  const panels = useMemo(
    () => visibleWidgets.map((widget) => ({
      id: widget.id,
      title: widget.label,
      content: renderWidget({ id: widget.id }),
    })),
    [visibleWidgets, renderWidget],
  );

  if (!panels.length || !dock.layout) return null;

  return (
    <div className="flex flex-col gap-1.5">
      <div className="flex items-center justify-between gap-2 px-1 text-xs text-port-text-muted">
        <span>Drag widget tabs to group or split panes · Drag dividers to resize</span>
        <DockLayoutMenu
          presets={presets}
          activePresetId={dock.activePresetId}
          panels={panels}
          onApplyPreset={dock.applyPreset}
          onFocusPanel={dock.focusPanel}
          onResetLayout={dock.resetLayout}
          label="Dashboard dock layout"
        />
      </div>
      <div className="h-[calc(100dvh-9rem)] min-h-[540px] flex flex-col">
        <DockWorkspace
          layout={dock.layout}
          onLayoutChange={dock.setLayout}
          panels={panels}
          ariaLabel="Dashboard dock workspace"
          className="flex-1 min-h-0"
        />
      </div>
    </div>
  );
}
