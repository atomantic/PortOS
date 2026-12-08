import { useState } from 'react';
import { connectEidoverseResident, reclaimEidoverseWorldOwner } from '../../services/apiSystem.js';
import { AlertTriangle } from '../icons';
import QueueInvestigationButton from '../ui/QueueInvestigationButton.jsx';

const grantedAsYou = 'PortOS grants it as your Eidoverse name when that name is an owner of this world, waiting until you are not in the world so it doesn’t take over your world tab. If your name is not an owner, make the resident an Owner in World Settings.';

const remedies = {
  EIDOVERSE_WORLD_ENROLLMENT_REQUIRED: {
    summary: 'PortOS sets up its own Eidoverse resident automatically once the updated runtime is running, founding the world for it when there is no save yet.',
    detail: 'If this persists, update Eidoverse Worlds first. A legacy save must be converted by the update before the resident can join it.',
  },
  EIDOVERSE_WORLD_GRANT_REQUIRED: {
    summary: 'PortOS grants its resident Owner automatically, as you.',
    detail: grantedAsYou,
  },
  EIDOVERSE_WORLD_PROJECTION_GRANT_REQUIRED: {
    summary: 'The resident needs Owner to refresh this world, and PortOS grants it automatically.',
    detail: grantedAsYou,
  },
};

// The last automatic grant attempt's actual skip reason replaces the generic
// promise above, so the notice never claims a grant PortOS is not making.
const grantSkips = {
  'not-owner': () => ({
    summary: 'Your Eidoverse name is not an owner of this world, so PortOS cannot grant its resident Owner as you.',
    detail: 'An owner of this world can make the resident an Owner in World Settings → Who may come in. PortOS grants it as you once your name is an owner.',
  }),
  'human-present': () => ({
    summary: 'PortOS grants its resident Owner as you once you leave the world.',
    detail: 'You are in the world now, and joining as your Eidoverse name would take over your world tab. Close the world tab, then retry.',
  }),
  'no-sign-in': () => ({
    summary: 'PortOS has no Eidoverse name to grant its resident Owner as.',
    detail: 'Set My Eidoverse name in World controls, then retry.',
  }),
  'imported-owner-unbound': () => ({
    summary: 'This world’s owners came over from the old save without accounts.',
    detail: '',
  }),
};

const GRANT_CODES = new Set(['EIDOVERSE_WORLD_GRANT_REQUIRED', 'EIDOVERSE_WORLD_PROJECTION_GRANT_REQUIRED']);

function remedyFor(code, grant) {
  const skip = GRANT_CODES.has(code) && grant?.status === 'skipped' && Object.hasOwn(grantSkips, grant.reason)
    && (grant.reason !== 'imported-owner-unbound' || grant.importedName) ? grantSkips[grant.reason](grant.importedName) : null;
  return skip ?? remedies[code];
}

function agentPrompt(code, grant, world) {
  return [
    `PortOS could not connect its Eidoverse resident to the selected world "${world}" (${code}${grant?.reason ? `, last grant skip: ${grant.reason}` : ''}).`,
    'On this PortOS instance and its registered local managed Eidoverse runtime, find out why the enrolled PortOS resident is not enrolled or not an Owner of that world, and fix it when a documented local repair applies.',
    'Documented repairs: use the runtime checkout’s `tools/world.ts managed-identity review` then `apply` when that verb exists.',
    'Otherwise, when an imported world owner (kind "imported", no account) carries the human’s Eidoverse name and that name’s typed account `local:<name, lowercased>` has never signed in (it wears no identity), stop the managed Eidoverse app through PortOS, run `WORLDS_DIR=<worlds dir> bun tools/operator/operator-repair.ts bind <world> <imported u-id> local:<name>` from the runtime checkout, start the app again, and retry the projection.',
    'Never read, print, generate, or transmit credentials: no tokens, session cookies, or account strings beyond the identity ids, names and kinds the repair needs. Do not change PortOS settings or world content.',
    'Finish with the repair applied and verified, or quote the runtime’s exact refusal and stop.',
  ].join(' ');
}

export default function EidoverseProjectionNotice({ error, solo, appId, world, residentGrant, onRetry }) {
  const [connecting, setConnecting] = useState(false);
  const [connection, setConnection] = useState(null);
  const [connectError, setConnectError] = useState('');
  const [reclaiming, setReclaiming] = useState(false);
  const [reclaimError, setReclaimError] = useState(null);
  const canConnect = error.code === 'EIDOVERSE_WORLD_ENROLLMENT_REQUIRED' && world && appId;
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
  // The refusal carries the reconcile it just ran; world status is the fallback.
  const grant = error.context?.residentGrant ?? residentGrant;
  const remedy = remedyFor(error.code, grant);
  const reclaimName = grant?.reason === 'imported-owner-unbound' ? grant.importedName : '';
  const verbMissing = reclaimError?.code === 'EIDOVERSE_MANAGED_IDENTITY_UNAVAILABLE';
  const reclaim = async () => {
    setReclaiming(true);
    setReclaimError(null);
    try {
      await reclaimEidoverseWorldOwner({ silent: true });
      onRetry();
    } catch (reason) {
      setReclaimError(reason);
    } finally {
      setReclaiming(false);
    }
  };
  const task = remedy && appId ? {
    app: appId,
    label: 'Resolve with agent',
    description: `Resolve Eidoverse resident setup (${error.code}${grant?.reason ? `, ${grant.reason}` : ''})`,
    prompt: agentPrompt(error.code, grant, world),
  } : null;
  return (
    <div className={`port-media-overlay-strong pointer-events-auto absolute inset-x-3 z-10 mx-auto flex max-w-2xl items-start gap-3 rounded-xl border border-port-error/50 p-3 text-sm text-port-error shadow-xl ${solo ? 'bottom-3' : 'top-3'}`} role="status">
      <AlertTriangle className="mt-0.5 shrink-0" size={17} aria-hidden="true" />
      <div className="min-w-0 flex-1">
        <p><strong>World projection unavailable.</strong> {remedy?.summary || error.message}</p>
        {reclaimName && (
          <div className="mt-2">
            <p>Make your Eidoverse name <em>{reclaimName}</em> its owner again?</p>
            <div className="mt-2 flex flex-wrap items-center gap-2">
              {verbMissing ? (
                <p role="alert">{reclaimError.message}</p>
              ) : (
                <button type="button" className="min-h-[44px] rounded-lg border border-current px-3 text-xs hover:underline" onClick={reclaim} disabled={reclaiming}>
                  {reclaiming ? 'Reclaiming ownership…' : 'Reclaim ownership'}
                </button>
              )}
              {reclaimError && !verbMissing && <p role="alert">{reclaimError.message}</p>}
            </div>
          </div>
        )}
        {remedy && (
          <details className="mt-2" open={canConnect ? true : undefined}>
            <summary className="cursor-pointer font-medium">How to connect PortOS</summary>
            {remedy.detail && <p className="mt-2">{remedy.detail}</p>}
            <div className="mt-2 flex flex-wrap items-center gap-2">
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
