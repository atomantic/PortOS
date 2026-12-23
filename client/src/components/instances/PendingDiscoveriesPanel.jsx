import { useState } from 'react';
import { approvePendingDiscovery, dismissPendingDiscovery } from '../../services/apiInstances.js';
import { timeAgo } from '../../lib/formatters.js';

export default function PendingDiscoveriesPanel({ discoveries, onApproved, onDismissed }) {
  const [busyId, setBusyId] = useState(null);

  if (!Array.isArray(discoveries) || discoveries.length === 0) return null;

  const handleApprove = async (discovery) => {
    setBusyId(discovery.id);
    const peer = await approvePendingDiscovery(discovery.id).catch(() => null);
    setBusyId(null);
    if (peer) onApproved?.(discovery.id, peer);
  };

  const handleDismiss = async (discovery) => {
    setBusyId(discovery.id);
    const result = await dismissPendingDiscovery(discovery.id).catch(() => null);
    setBusyId(null);
    if (result) onDismissed?.(discovery.id);
  };

  return (
    <section aria-label="Pending discoveries" className="rounded-xl border border-port-border bg-port-card p-4 space-y-3">
      <div>
        <h2 className="text-sm font-medium text-gray-200 uppercase tracking-wider">
          Pending Discoveries ({discoveries.length})
        </h2>
        <p className="text-xs text-gray-400 mt-1">
          Unverified peers announced themselves on your network. Approve a peer to add and probe it.
        </p>
      </div>
      <div className="space-y-2">
        {discoveries.map((discovery) => {
          const isBusy = busyId === discovery.id;
          return (
            <div
              key={discovery.id}
              className="flex flex-wrap items-center justify-between gap-3 rounded-lg border border-port-border/70 bg-port-bg/60 px-3 py-2"
            >
              <div className="min-w-0">
                <p className="text-sm font-medium text-white truncate">{discovery.name || discovery.address}</p>
                <p className="text-xs text-gray-400 break-all">
                  {discovery.address}:{discovery.port} · seen {timeAgo(discovery.lastSeen, 'just now')}
                </p>
              </div>
              <div className="flex flex-wrap items-center gap-2">
                <button
                  type="button"
                  onClick={() => handleApprove(discovery)}
                  disabled={isBusy}
                  className="port-btn port-btn-tint min-h-[44px]"
                >
                  {isBusy ? 'Working…' : 'Approve'}
                </button>
                <button
                  type="button"
                  onClick={() => handleDismiss(discovery)}
                  disabled={isBusy}
                  className="port-btn port-btn-secondary min-h-[44px]"
                >
                  Dismiss
                </button>
              </div>
            </div>
          );
        })}
      </div>
    </section>
  );
}
