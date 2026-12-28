import { useState } from 'react';
import Drawer from '../Drawer';
import InlineConfirmRow from '../ui/InlineConfirmRow';
import { isGitHubRepoUrl, parseGitHubUrl } from '../../lib/repoUrl.js';

const normalizeGitHubRepo = (url) => {
  const parsed = parseGitHubUrl(url);
  if (!parsed) return null;
  return /^git@github\.com:/i.test(String(url).trim())
    ? `git@github.com:${parsed.owner}/${parsed.repo}.git`
    : `https://github.com/${parsed.owner}/${parsed.repo}`;
};

const buildEidoverseRepoUrl = (owner, transport) => (
  transport === 'ssh'
    ? `git@github.com:${owner}/eidoverse-worlds.git`
    : `https://github.com/${owner}/eidoverse-worlds`
);

const eidoverseTransport = (url) => (/^git@github\.com:/i.test(String(url).trim()) ? 'ssh' : 'http');

const SourceChoiceButton = ({ active, children, disabled = false, onClick }) => (
  <button
    type="button"
    aria-pressed={active}
    disabled={disabled}
    onClick={onClick}
    className={`min-h-[36px] px-3 py-1.5 text-xs rounded-md transition-colors disabled:opacity-40 disabled:cursor-not-allowed ${active
      ? 'bg-port-accent text-port-on-accent'
      : 'text-port-text-muted hover:text-port-text hover:bg-port-border/70'}`}
  >
    {children}
  </button>
);

export default function EidoverseSetupDrawer({
  open,
  onClose,
  feature,
  saving = false,
  updatingSource = false,
  rechecking = false,
  onInstall,
  onUpdateSource,
  onRecheck,
}) {
  const [repoDraft, setRepoDraft] = useState(null);
  const [branchDraft, setBranchDraft] = useState(null);
  const [confirming, setConfirming] = useState(false);

  const setup = feature?.setup ?? null;
  const needsInstall = setup?.installed !== true;
  const initialRepoUrl = setup?.worldsRepoUrl ?? '';
  const initialBranch = setup?.worldsBranch ?? '';
  const selectedRepoUrl = repoDraft ?? initialRepoUrl;
  const selectedBranch = branchDraft ?? initialBranch;

  const isDirty = (repoDraft !== null && repoDraft !== initialRepoUrl)
    || (branchDraft !== null && branchDraft !== initialBranch);
  const guarded = isDirty && !saving;
  const dismissBlocked = isDirty || saving;

  const resetAndClose = () => {
    setRepoDraft(null);
    setBranchDraft(null);
    setConfirming(false);
    onClose();
  };

  const requestClose = () => {
    if (saving) return;
    if (guarded) setConfirming(true);
    else resetAndClose();
  };

  const selectedRepo = parseGitHubUrl(selectedRepoUrl);
  const selectedTransport = eidoverseTransport(selectedRepoUrl);
  const selfOwner = setup?.sourceOwners?.self || null;
  const upstreamOwner = setup?.sourceOwners?.upstream || 'anima-research';
  const repoIsValid = isGitHubRepoUrl(selectedRepoUrl);
  const canInstall = repoIsValid && setup?.registryAvailable !== false;
  const canUpdateSource = repoIsValid
    && (normalizeGitHubRepo(selectedRepoUrl) !== setup?.worldsRepoUrl
      || (branchDraft !== null && branchDraft.trim() !== initialBranch))
    && setup?.registryAvailable !== false;

  const handleSubmit = async () => {
    if (saving || !feature) return;
    const ok = needsInstall
      ? await onInstall(feature, selectedRepoUrl, selectedBranch)
      : await onUpdateSource(feature, selectedRepoUrl, selectedBranch);
    if (ok) resetAndClose();
  };

  const title = needsInstall
    ? (setup?.partial ? 'Resume Eidoverse Worlds install' : 'Install Eidoverse Worlds')
    : 'Configure Eidoverse source';

  return (
    <Drawer
      open={open && Boolean(feature)}
      onClose={requestClose}
      title={title}
      size="md"
      closeOnEsc={!dismissBlocked}
      closeOnBackdrop={!dismissBlocked}
      closeLabel="Close Eidoverse setup"
      beforeBody={confirming && guarded ? (
        <InlineConfirmRow
          className="shrink-0"
          variant="separator"
          question="Discard unsaved Eidoverse source changes?"
          confirmText="Discard"
          cancelText="Keep editing"
          onConfirm={resetAndClose}
          onCancel={() => setConfirming(false)}
          autoFocus
          dismissOnEscape
        />
      ) : null}
      footer={feature ? (
        <div className="flex flex-wrap items-center justify-end gap-2">
          <button
            type="button"
            onClick={requestClose}
            disabled={saving}
            className="port-btn port-btn-secondary min-h-[44px]"
          >
            Cancel
          </button>
          <button
            type="button"
            onClick={handleSubmit}
            disabled={saving || (needsInstall ? !canInstall : !canUpdateSource)}
            className="port-btn port-btn-primary min-h-[44px]"
          >
            {needsInstall
              ? (saving ? 'Installing…' : (setup?.partial ? 'Resume install' : 'Install & enable'))
              : (updatingSource ? 'Updating source…' : 'Update source')}
          </button>
        </div>
      ) : null}
    >
      {feature && (
        <div className="space-y-4 text-xs text-port-text-muted">
          {needsInstall && (
            <p className="text-sm text-port-text/85">
              PortOS will install Bun if needed, clone your selected Worlds repository and the upstream video runtime as separate AGPL-3.0 repositories, install their dependencies, and register Worlds under Apps. It will not start the server automatically.
            </p>
          )}

          <div>
            <label className="block text-port-text/85 mb-1" htmlFor="eidoverse-worlds-repo">
              Worlds GitHub repository
            </label>
            <div className="flex flex-wrap gap-2 mb-2">
              <SourceChoiceButton
                active={selectedRepo?.owner === 'atomantic' && selectedBranch === 'portos'}
                disabled={saving}
                onClick={() => {
                  setRepoDraft(buildEidoverseRepoUrl('atomantic', selectedTransport));
                  setBranchDraft('portos');
                }}
              >
                Recommended (portos)
              </SourceChoiceButton>
              <span role="group" aria-label="Worlds repository owner" className="inline-flex gap-1 rounded-lg border border-port-border p-1">
                <SourceChoiceButton
                  active={Boolean(selfOwner) && selectedRepo?.owner?.toLowerCase() === selfOwner.toLowerCase()}
                  disabled={saving || !selfOwner}
                  onClick={() => setRepoDraft(buildEidoverseRepoUrl(selfOwner, selectedTransport))}
                >
                  Self
                </SourceChoiceButton>
                <SourceChoiceButton
                  active={selectedRepo?.owner?.toLowerCase() === upstreamOwner.toLowerCase()}
                  disabled={saving}
                  onClick={() => setRepoDraft(buildEidoverseRepoUrl(upstreamOwner, selectedTransport))}
                >
                  Upstream
                </SourceChoiceButton>
              </span>
              <span role="group" aria-label="Worlds repository protocol" className="inline-flex gap-1 rounded-lg border border-port-border p-1">
                <SourceChoiceButton
                  active={selectedTransport === 'http'}
                  disabled={saving || !selectedRepo}
                  onClick={() => setRepoDraft(buildEidoverseRepoUrl(selectedRepo.owner, 'http'))}
                >
                  HTTP
                </SourceChoiceButton>
                <SourceChoiceButton
                  active={selectedTransport === 'ssh'}
                  disabled={saving || !selectedRepo}
                  onClick={() => setRepoDraft(buildEidoverseRepoUrl(selectedRepo.owner, 'ssh'))}
                >
                  SSH
                </SourceChoiceButton>
              </span>
            </div>
            <input
              id="eidoverse-worlds-repo"
              type="text"
              required
              value={selectedRepoUrl}
              onChange={(event) => setRepoDraft(event.target.value)}
              disabled={saving}
              aria-invalid={!repoIsValid}
              aria-describedby={!repoIsValid ? 'eidoverse-worlds-repo-error' : undefined}
              className="w-full px-3 py-2 bg-port-bg border border-port-border rounded-lg text-port-text focus:border-port-accent focus:outline-hidden disabled:opacity-50"
              placeholder="https://github.com/example-owner/eidoverse-worlds"
            />
            {!repoIsValid && (
              <p id="eidoverse-worlds-repo-error" role="alert" className="mt-1.5 text-port-error">
                {selectedRepoUrl === ''
                  ? 'Enter a GitHub repository URL.'
                  : 'Enter a valid GitHub repository URL.'}
              </p>
            )}
          </div>

          <div>
            <label className="block text-port-text/85 mb-1" htmlFor="eidoverse-worlds-branch">
              Worlds runtime / tracking branch
            </label>
            <input
              id="eidoverse-worlds-branch"
              type="text"
              value={selectedBranch}
              onChange={(event) => setBranchDraft(event.target.value)}
              disabled={saving}
              maxLength={255}
              placeholder="Repository default branch"
              aria-describedby="eidoverse-worlds-branch-help"
              className="w-full px-3 py-2 bg-port-bg border border-port-border rounded-lg text-port-text focus:border-port-accent focus:outline-hidden disabled:opacity-50"
            />
            <p id="eidoverse-worlds-branch-help" className="mt-1">
              Select the branch used by app updates. Update source switches a clean checkout to that branch; restart the app to load it. Leave blank to follow the repository default on the next app update.
            </p>
          </div>

          <p>
            {needsInstall
              ? 'Use your own fork if you want PortOS agents to prepare changes and PRs against it.'
              : 'Changing this updates the installed checkout’s Git origin in place. Branch changes require a clean checkout and preserve local commits and world data.'}
          </p>

          {needsInstall && (
            <>
              {setup?.bunAvailable === false && (
                <p className="text-port-warning">
                  Bun is not installed. PortOS will install it automatically when you install and enable Eidoverse Worlds.
                </p>
              )}
              {setup?.registryAvailable === false && (
                <div className="space-y-2">
                  <p role="alert" className="text-port-error">
                    The managed-app registry could not be read. Repair that before installing to avoid a duplicate app record.
                  </p>
                  <button
                    type="button"
                    onClick={onRecheck}
                    disabled={rechecking}
                    className="port-btn port-btn-secondary min-h-[44px]"
                  >
                    {rechecking ? 'Rechecking…' : 'Recheck requirements'}
                  </button>
                </div>
              )}
            </>
          )}
        </div>
      )}
    </Drawer>
  );
}
