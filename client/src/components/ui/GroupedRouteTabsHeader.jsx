// Renders grouped route links on desktop and a grouped select on phones.

import { useId } from 'react';
import { Link, useNavigate } from '../../lib/router/index.js';

/**
 * Desktop renders one labeled pill row per group; below `sm` the same
 * destinations collapse into one `<select>` with an `<optgroup>` per group, so
 * a long section never becomes a horizontally scrolled strip on a phone.
 * `groups` is `[{ label, tabs: [{ id, label, to, icon }] }]`; empty groups are
 * the caller's to drop (a feature-gated tab can empty one).
 */
export default function GroupedRouteTabsHeader({ groups, activeTab, ariaLabel, className = '' }) {
  const instanceId = useId();
  const navigate = useNavigate();
  if (!groups || groups.length === 0) return null;
  const goTo = (tabId) => {
    const target = groups.flatMap((group) => group.tabs).find((tab) => tab.id === tabId);
    if (target) navigate(target.to);
  };
  const selectId = `${instanceId}-select`;

  return (
    <nav aria-label={ariaLabel} className={`w-full min-w-0 shrink-0 ${className}`.trim()}>
      <div className="sm:hidden border-b border-port-border px-3 py-2">
        <label htmlFor={selectId} className="sr-only">{ariaLabel}</label>
        <select
          id={selectId}
          value={activeTab}
          onChange={(e) => goTo(e.target.value)}
          className="w-full bg-port-card border border-port-border rounded px-3 py-2 text-white text-sm focus:outline-none focus:border-port-accent min-h-[44px]"
        >
          {groups.map((group) => (
            <optgroup key={group.label} label={group.label}>
              {group.tabs.map((tab) => <option key={tab.id} value={tab.id}>{tab.label}</option>)}
            </optgroup>
          ))}
        </select>
      </div>
      <div className="hidden sm:flex flex-wrap items-center gap-x-2 gap-y-0.5 border-b border-port-border px-3 py-1">
        {groups.map((group, index) => {
          const labelId = `${instanceId}-group-${index}`;
          return (
            <div
              key={group.label}
              role="group"
              aria-labelledby={labelId}
              title={group.label}
              className={`flex min-w-0 items-center ${index > 0 ? 'border-l border-port-border pl-2' : ''}`}
            >
              <span id={labelId} className="sr-only">{group.label}</span>
              <ul className="flex flex-wrap items-center gap-1">
                {group.tabs.map(({ id, label, to, icon: Icon }) => (
                  <li key={id}>
                    <Link
                      to={to}
                      aria-current={id === activeTab ? 'page' : undefined}
                      className="flex min-h-11 items-center gap-1.5 rounded border border-transparent px-2 py-1 text-[13px] transition-colors hover:bg-port-bg aria-[current=page]:border-port-accent/40 aria-[current=page]:bg-port-accent/20 aria-[current=page]:text-port-accent-text pointer-fine:sm:min-h-0"
                    >
                      {Icon && <Icon size={14} aria-hidden="true" className="shrink-0" />}
                      {label}
                    </Link>
                  </li>
                ))}
              </ul>
            </div>
          );
        })}
      </div>
    </nav>
  );
}
