import { Download } from '../../icons';
import { eidoverseUpgradeInvestigation } from '../../../lib/eidoverseUpgradeInvestigation.js';
import QueueInvestigationButton from '../../ui/QueueInvestigationButton';

export default function UpdatePreflightActions({ appId, showSaveRecovery, errorCode, waitingForWork, isOperating, disabled, onRetry }) {
  return (
    <>
      {showSaveRecovery && (
        <div className="mt-2">
          <QueueInvestigationButton key={appId} task={eidoverseUpgradeInvestigation(appId)} className="min-h-[44px]" />
        </div>
      )}
      {/* Refusals PortOS's shared update preflight raises (server/services/updatePreflight.js)
          carry an explicit acknowledgement the user can opt into and retry with. */}
      {errorCode === 'FORK_SYNC_REQUIRED' && (
        <button
          onClick={() => onRetry({ acknowledgeFork: true })}
          disabled={isOperating || disabled}
          className="mt-2 flex min-h-[40px] items-center gap-1.5 rounded-lg border border-port-border px-3 py-2 text-sm text-gray-300 hover:border-port-accent hover:text-white disabled:opacity-50"
        >
          <Download size={15} />
          Update from fork as-is
        </button>
      )}
      {(errorCode === 'UPDATE_INTERRUPTION_REQUIRED' || waitingForWork) && (
        <div role="alert">
          {waitingForWork && <p className="mt-2 text-sm text-port-warning">Updating restarts PortOS and Chrome. Active work may fail or lose unsaved progress. Save your work before continuing.</p>}
          <button
            onClick={() => onRetry({ acknowledgeInterruption: true })}
            disabled={(isOperating && !waitingForWork) || disabled}
            className="mt-2 min-h-[40px] rounded-lg bg-port-warning px-3 py-2 text-sm text-black disabled:opacity-50"
          >
            Update now and interrupt active work
          </button>
        </div>
      )}
      {errorCode === 'PERSISTENT_MIND_IMAGES_IN_FLIGHT' && (
        <button
          onClick={() => onRetry({ acknowledgePersistentMindImageBackup: true })}
          disabled={isOperating || disabled}
          className="mt-2 flex min-h-[40px] items-center gap-1.5 rounded-lg border border-port-border px-3 py-2 text-sm text-gray-300 hover:border-port-accent hover:text-white disabled:opacity-50"
        >
          <Download size={15} />
          Update anyway (back up first)
        </button>
      )}
    </>
  );
}
