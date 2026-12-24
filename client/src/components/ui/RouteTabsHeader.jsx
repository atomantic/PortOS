// Renders navigable route tabs with tabs, activeTab, and ariaLabel.

import { useNavigate } from '../../lib/router/index.js';
import TabPills from './TabPills';

const selectIdFor = (ariaLabel) => `${String(ariaLabel || 'section').toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '')}-select`;

/**
 * A `TabPills` bar whose tabs are ROUTES rather than local state: each tab is deep-linkable and reachable from ⌘K and voice because selecting one navigates instead of swapping state (the URL is the source of truth; `client/src/AGENTS.md`).
 * Each section passes a `{ id, label, to }` tab list (wrappers may derive it from the shared nav manifest); a tab whose `to` lives outside the route prefix (Models → Playground) is still selected by id, so the host passes its own `activeTab`.
 * Phone compaction follows `TabPills`'s shared automatic contract (`MOBILE_COMPACT_THRESHOLD` or overflow), collapsing under `sm` to an icon row or a labelled `<select>` when any tab lacks an icon.
 * @param {{ tabs: Array<{id:string,label:string,to:string}>, activeTab: string, ariaLabel: string }} props
 */
export default function RouteTabsHeader({ tabs, activeTab, ariaLabel }) {
  const navigate = useNavigate();

  const handleChange = (tabId) => {
    const target = tabs.find((t) => t.id === tabId);
    if (target) navigate(target.to);
  };

  return (
    <TabPills
      tabs={tabs}
      activeTab={activeTab}
      onChange={handleChange}
      ariaLabel={ariaLabel}
      mobileSelectId={selectIdFor(ariaLabel)}
      className="w-full min-w-0 shrink-0"
    />
  );
}
