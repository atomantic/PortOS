import { Download } from '../../icons';
import Modal from '../../ui/Modal';

export default function RepositoryUpdateModal({
  open, appName, syncFork, runtimeBranch, canRecoverWorldSave, companionCount, restartsApp, confirmDisabled, onClose, onConfirm,
}) {
  return (
    <Modal
      open={open}
      onClose={onClose}
      size="md"
      align="none"
      backdropClassName="bg-black/50"
      panelClassName="bg-port-card border border-port-border rounded-xl overflow-hidden"
      ariaLabelledBy="repository-source-update-title"
    >
      <div className="flex items-center justify-between border-b border-port-border p-4">
        <h3 id="repository-source-update-title" className="flex items-center gap-2 font-medium text-white">
          <Download size={18} className="text-port-accent" />
          Update {appName || 'this app'}?
        </h3>
        <button
          onClick={onClose}
          aria-label="Close"
          className="flex min-h-[44px] min-w-[44px] items-center justify-center text-gray-400 hover:text-white"
        >×</button>
      </div>
      <div className="space-y-3 p-4">
        <p className="text-sm text-gray-300">This managed update will:</p>
        <ul className="ml-4 list-disc space-y-1.5 text-sm text-gray-400">
          {syncFork && <li>Fast-forward the origin fork from canonical upstream without forcing</li>}
          {syncFork && runtimeBranch && <li>Merge {runtimeBranch.source} into {runtimeBranch.target} on the GitHub fork. If GitHub refuses, stop without changing the checkout.</li>}
          {canRecoverWorldSave && <li>Check the selected world and recover an eligible legacy save with a verified backup</li>}
          <li>Pull the application checkout from its configured origin</li>
          {companionCount > 0 && <li>Pull {companionCount} independent companion checkout{companionCount === 1 ? '' : 's'}</li>}
          <li>Install dependencies and run the app&apos;s setup script when configured</li>
          <li>Rebuild the production UI when a build script is configured</li>
          {restartsApp && <li>Restart the app&apos;s managed processes</li>}
        </ul>
      </div>
      <div className="flex justify-end gap-3 border-t border-port-border p-4">
        <button onClick={onClose} className="px-4 py-2 text-sm text-gray-400 hover:text-white">Cancel</button>
        <button
          onClick={onConfirm}
          disabled={confirmDisabled}
          className="flex items-center gap-2 rounded-lg bg-port-accent px-4 py-2 text-sm text-white hover:bg-port-accent/80"
        >
          <Download size={16} />
          {syncFork ? 'Sync fork and update' : 'Update app'}
        </button>
      </div>
    </Modal>
  );
}
