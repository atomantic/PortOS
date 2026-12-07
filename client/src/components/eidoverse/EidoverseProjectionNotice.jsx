import { useState } from 'react';
import { connectEidoverseResident, reclaimEidoverseWorldOwner } from '../../services/apiSystem.js';
import { AlertTriangle } from '../icons';
import QueueInvestigationButton from '../ui/QueueInvestigationButton.jsx';

const GRANT_ERROR_CODES = new Set(['EIDOVERSE_WORLD_GRANT_REQUIRED', 'EIDOVERSE_WORLD_PROJECTION_GRANT_REQUIRED']);

const defaultGrantDetail = 'PortOS grants it as your Eidoverse name, which is an owner of this world, waiting until you are not in the world so it doesn’t take over your world tab. If your name is not an owner, make the resident an Owner in World Settings.';

const GRANT_SKIP_COPY = {
  'not-owner': {
    summary: 'Your Eidoverse name is not an owner of this world yet.',
    detail: 'PortOS could not grant its resident Owner automatically because your configured Eidoverse name is not an owner of this world. Make the resident an Owner in World Settings, or reclaim imported ownership if this world came from an older save.',
  },
  'human-present': {
    summary: 'PortOS is waiting for you to leave the world before granting its resident Owner.',
    detail: 'PortOS grants its resident Owner as your Eidoverse name while you are not in the world, so it does not take over your open world tab. Leave the world tab for a moment and retry.',
  },
  'no-sign-in': {
    summary: 'No signed-in Eidoverse human name is available to grant the resident Owner.',
    detail: 'Set your Eidoverse name in World controls and make sure the managed runtime accepts local sign-in, then retry.',
  },
};

const remedies = {
  EIDOVERSE_WORLD_ENROLLMENT_REQUIRED: {
    summary: 'PortOS sets up its own Eidoverse resident automatically once the updated runtime is running, founding the world for it when there is no save yet.',
    detail: 'If this persists, update Eidoverse Worlds first. A legacy save must be converted by the update before the resident can join it.',
  },
  EIDOVERSE_WORLD_GRANT_REQUIRED: {
    summary: 'PortOS grants its resident Owner automatically, as you.',
    detail: defaultGrantDetail,
  },
  EIDOVERSE_WORLD_PROJECTION_GRANT_REQUIRED: {
    summary: 'The resident needs Owner to refresh this world, and PortOS grants it automatically.',
    detail: defaultGrantDetail,
  },
};

const RESOLVE_AGENT_PROMPT = 'Inspect this PortOS instance and its registered Eidoverse runtime to resolve the resident ownership or enrollment block. Determine whether the runtime is local and managed, whether a dedicated PortOS resident is enrolled (without reading or printing any credential or token), and why the world grant did not complete. When a documented local repair applies, run it — `tools/world.ts managed-identity` (review then apply with the sequencer stopped) or `tools/operator/operator-repair.ts bind` for an account that has never signed in — then restart the runtime if stopped and verify the resident can connect. Never generate, read, transmit, or print credentials or tokens. End with either the repair applied and verified, or the runtime’s exact refusal.';

function resolveRemedy(error, residentGrant, humanName) {
  const base = remedies[error.code];
  if (!base) return null;
  if (!GRANT_ERROR_CODES.has(error.code)) return { ...base, importedUnbound: false };

  const grantInfo = error.context?.reason ? error.context : (residentGrant || null);
  const skipReason = grantInfo?.reason || null;
  if (skipReason === 'imported-owner-unbound') {
    const importedName = grantInfo?.importedName || humanName || 'your Eidoverse name';
    const reclaimAvailable = grantInfo?.reclaimAvailable === true;
    return {
      summary: 'This world’s owners came over from the old save without accounts.',
      detail: null,
      importedUnbound: true,
      importedName,
      reclaimAvailable,
    };
  }
  if (skipReason && GRANT_SKIP_COPY[skipReason]) {
    return { ...GRANT_SKIP_COPY[skipReason], importedUnbound: false };
  }
  return { ...base, importedUnbound: false };
}

export default function EidoverseProjectionNotice({ error, solo, appId, world, humanName, residentGrant, onRetry }) {
  const [connecting, setConnecting] = useState(false);
  const [connection, setConnection] = useState(null);
  const [connectError, setConnectError] = useState('');
  const [reclaiming, setReclaiming] = useState(false);
  const [reclaimError, setReclaimError] = useState('');

  const canConnect = error.code === 'EIDOVERSE_WORLD_ENROLLMENT_REQUIRED' && world && appId;
  const remedy = resolveRemedy(error, residentGrant, humanName);
  const canReclaim = Boolean(remedy?.importedUnbound && remedy.reclaimAvailable);

  const connect = async () => {
    setConnecting(true);
    setConnectError('');
    try {
      setConnection(await connectEidoverseResident(world, { silent: true }));
    } catch (reason) {
      setConnectError(reason?.message || 'Resident setup could not finish. Try again.');
    } finally {
      setConnecting(false);
    }
  };

  const reclaim = async () => {
    setReclaiming(true);
    setReclaimError('');
    try {
      await reclaimEidoverseWorldOwner({ silent: true });
      onRetry?.();
    } catch (reason) {
      setReclaimError(reason?.message || 'Ownership reclaim could not finish. Try again.');
    } finally {
      setReclaiming(false);
    }
  };

  const task = remedy && appId ? {
    app: appId,
    label: 'Resolve with agent',
    description: `Resolve Eidoverse resident setup (${error.code})`,
    prompt: RESOLVE_AGENT_PROMPT,
  } : null;

  return (
    <div className={`port-media-overlay-strong pointer-events-auto absolute inset-x-3 z-10 mx-auto flex max-w-2xl items-start gap-3 rounded-xl border border-port-error/50 p-3 text-sm text-port-error shadow-xl ${solo ? 'bottom-3' : 'top-3'}`} role="status">
      <AlertTriangle className="mt-0.5 shrink-0" size={17} aria-hidden="true" />
      <div className="min-w-0 flex-1">
        <p><strong>World projection unavailable.</strong> {remedy?.summary || error.message}</p>
        {remedy && (
          <details className="mt-2" open={canConnect || remedy.importedUnbound ? true : undefined}>
            <summary className="cursor-pointer font-medium">How to connect PortOS</summary>
            {remedy.importedUnbound ? (
              <p className="mt-2">
                This world’s owners came over from the old save without accounts. Make your Eidoverse name <em>{remedy.importedName}</em> its owner again?
                {!remedy.reclaimAvailable && ' Update Eidoverse Worlds to reclaim ownership automatically.'}
              </p>
            ) : (
              <p className="mt-2">{remedy.detail}</p>
            )}
            <div className="mt-2 flex flex-wrap items-center gap-2">
              {canReclaim && (
                <button type="button" className="min-h-[44px] rounded-lg border border-current px-3 text-xs font-medium hover:underline" onClick={reclaim} disabled={reclaiming}>
                  {reclaiming ? 'Reclaiming ownership…' : 'Reclaim ownership'}
                </button>
              )}
              {canConnect && !connection && (
                <button type="button" className="min-h-[44px] rounded-lg border border-current px-3 text-xs hover:underline" onClick={connect} disabled={connecting}>
                  {connecting ? 'Connecting resident…' : 'Connect resident'}
                </button>
              )}
              {connection && (
                <div role="status">
                  <p>{connection.name} is enrolled for {connection.world}. PortOS grants it Owner as your Eidoverse name when that name is an owner.</p>
                  <p>To grant it yourself instead, open <strong>World Settings → Who may come in</strong> in Eidoverse and make resident ID <code className="break-all select-all">{connection.actor}</code> an Owner.</p>
                </div>
              )}
              {reclaimError && <p role="alert">{reclaimError}</p>}
              {connectError && <p role="alert">{connectError}</p>}
              {task && <QueueInvestigationButton task={task} />}
              <button type="button" className="min-h-[36px] rounded-lg border border-current px-2 text-xs" onClick={onRetry}>Retry projection</button>
            </div>
          </details>
        )}
      </div>
    </div>
  );
}
