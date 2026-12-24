import { useState } from 'react';
import useProviderCatalog from '../../hooks/useProviderCatalog';
import { WORLD_ROLES, canRunAgent } from '../../lib/worldBuilder.js';
import WorldAgentPicker from './WorldAgentPicker';

const names = (roles) => roles.map((role) => role.label).join(', ');

/** One provider > model > effort for every role that provider can do; the rest are named and keep their agent. */
export default function WorldAllRolesAgent({ busy, onApply }) {
  const { presets } = useProviderCatalog(true);
  const [agent, setAgent] = useState(null);
  // A provider turned off since it was picked is no longer offered, so it fills nothing.
  const provider = presets.find((p) => p.id === agent?.providerId && p.enabled);
  const can = provider ? WORLD_ROLES.filter((role) => canRunAgent(provider, role.capability)) : [];
  const cannot = provider ? WORLD_ROLES.filter((role) => !canRunAgent(provider, role.capability)) : [];
  const apply = () => {
    const chosen = { providerId: agent.providerId, model: agent.model || null, effort: agent.effort || null };
    onApply(Object.fromEntries(can.map((role) => [role.id, chosen])));
  };
  return (
    <div className="rounded border border-port-border p-2 space-y-2">
      <WorldAgentPicker label="One agent for all roles" value={agent} emptyLabel="Choose a provider" disabled={busy} onChange={setAgent} />
      <button type="button" className="port-btn port-btn-secondary text-xs" disabled={busy || can.length === 0} onClick={apply}>
        Use one agent for all roles
      </button>
      {cannot.length > 0 && (
        <p role="status" className="text-xs text-port-warning">
          {provider.name || provider.id} cannot do these roles, which keep their current agent: {names(cannot)}.
        </p>
      )}
    </div>
  );
}
