// Unified Shot Inspector dock panel hosting shot-direction sub-sections behind a compact section switcher.

import { useId, useMemo } from 'react';
import TabPills, { TabPanel } from '../ui/TabPills.jsx';

export default function FilmShotInspector({ sections, activeSection, onChangeSection }) {
  const idPrefix = useId();
  const current = sections.find((section) => section.id === activeSection) || sections[0];
  const activeId = current?.id ?? '';

  const tabs = useMemo(() => sections.map((section) => ({
    id: section.id,
    label: section.title,
    icon: section.icon,
    count: !section.perShot && typeof section.badge === 'number' ? section.badge : undefined,
    // A per-shot badge changes as the film plays, so its room is kept while it is empty.
    trailing: section.perShot
      ? <span className="inline-block w-5 shrink-0 text-center text-[10px] tabular-nums text-port-accent">{section.badge}</span>
      : typeof section.badge === 'string'
        ? <span className="rounded bg-port-accent/15 px-1 text-[10px] text-port-accent">{section.badge}</span>
        : undefined,
  })), [sections]);

  return (
    <div className="flex h-full min-h-0 flex-col">
      <div className="shrink-0 border-b border-port-border/60 px-2 py-1.5">
        <TabPills
          variant="pills"
          size="xs"
          tabs={tabs}
          activeTab={activeId}
          onChange={onChangeSection}
          ariaLabel="Shot inspector sections"
          controlsIdPrefix={idPrefix}
        />
      </div>
      <TabPanel
        prefix={idPrefix}
        tabId={activeId}
        errorLabel={current?.title || 'Shot Inspector'}
        className={current?.padless ? 'flex min-h-0 flex-1 flex-col overflow-hidden' : 'min-h-0 flex-1 overflow-y-auto p-2.5'}
      >
        {current?.content}
      </TabPanel>
    </div>
  );
}
