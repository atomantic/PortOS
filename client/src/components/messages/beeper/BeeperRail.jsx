import { Bookmark, Plus, Settings } from '../../icons';
import NetworkLogo, { networkLabel } from './BeeperNetworkLogo';
import { NETWORK_SCOPE_PREFIX, SYSTEM_SCOPES } from './useBeeperScopes';

export default function BeeperRail({
  networks, scope, onScope, totalUnread, onOpenSettings, savedScopes, onAddScope, scopesReady,
}) {
  const item = 'relative flex size-11 shrink-0 items-center justify-center rounded-xl transition';
  return (
    <div className="flex w-full shrink-0 flex-row items-center gap-1 overflow-x-auto border-b border-port-border bg-port-bg/60 px-2 py-1.5 sm:w-[68px] sm:flex-col sm:overflow-x-visible sm:overflow-y-auto sm:border-b-0 sm:border-r sm:px-0 sm:py-2">
      {SYSTEM_SCOPES.map((systemScope) => {
        const Icon = systemScope.icon;
        const active = scope === systemScope.id;
        return (
          <button
            key={systemScope.id}
            type="button"
            title={systemScope.label}
            aria-label={systemScope.label}
            aria-pressed={active}
            onClick={() => onScope(systemScope.id)}
            className={`${item} ${active ? 'bg-port-card text-white' : 'text-gray-500 hover:text-white'}`}
          >
            <Icon size={19} />
            {systemScope.id === 'inbox' && totalUnread > 0 && (
              <span className="absolute -right-0.5 -top-0.5 rounded-full bg-port-accent px-1 text-[9px] font-semibold text-port-bg">
                {totalUnread > 999 ? '999+' : totalUnread}
              </span>
            )}
          </button>
        );
      })}

      {savedScopes.map((entry) => (
        <button
          key={entry.id}
          type="button"
          title={entry.name}
          aria-label={entry.name}
          aria-pressed={scope === `saved:${entry.id}`}
          onClick={() => onScope(`saved:${entry.id}`)}
          className={`${item} ${scope === `saved:${entry.id}` ? 'bg-port-card text-white' : 'text-gray-500 hover:text-white'}`}
        >
          <Bookmark size={19} />
        </button>
      ))}
      <button
        type="button"
        title="Save current scope"
        aria-label="Add scope"
        disabled={!scopesReady}
        onClick={onAddScope}
        className={`pointer-coarse:min-h-11 pointer-coarse:min-w-11 ${item} text-gray-500 hover:text-white`}
      >
        <Plus size={19} />
      </button>

      <div className="mx-1 h-7 w-px shrink-0 bg-port-border sm:mx-0 sm:my-1.5 sm:h-px sm:w-7" />

      {networks.map((entry) => {
        const id = `${NETWORK_SCOPE_PREFIX}${entry.network}`;
        const active = scope === id;
        const label = networkLabel(entry.network);
        return (
          <button
            key={entry.network}
            type="button"
            title={label}
            aria-label={label}
            aria-pressed={active}
            onClick={() => onScope(id)}
            className={`${item} ${active ? 'bg-port-card ring-2 ring-port-accent' : 'opacity-80 hover:opacity-100'}`}
          >
            <NetworkLogo network={entry.network} label={label} size={26} />
            {entry.unreadCount > 0 && (
              <span className="absolute -right-1 -top-1 min-w-4 rounded-full bg-port-accent px-1 text-[9px] font-semibold text-port-bg">
                {entry.unreadCount > 99 ? '99+' : entry.unreadCount}
              </span>
            )}
          </button>
        );
      })}

      <div className="mx-1 h-7 w-px shrink-0 bg-port-border sm:mx-0 sm:my-1.5 sm:h-px sm:w-7" />

      <button
        type="button"
        onClick={onOpenSettings}
        title="Beeper settings and connection status"
        aria-label="Beeper settings"
        className={`pointer-coarse:min-h-11 pointer-coarse:min-w-11 ${item} ml-auto text-gray-500 hover:text-white sm:ml-0 sm:mt-auto`}
      >
        <Settings size={18} />
      </button>
    </div>
  );
}
