import { PROVIDERS_PAGE_BREADCRUMB } from '../../../../server/lib/navManifest.js';
import { useCallback, useMemo, useState } from 'react';
import Modal from '../ui/Modal';
import ListLoadError from '../ui/ListLoadError';
import ProviderModelSelector from '../ProviderModelSelector';
import useProviderModels from '../../hooks/useProviderModels';
import useVisionModelIds from '../../hooks/useVisionModelIds';
import {
  isVisionCapableCodexTuiProvider,
  isVisionCapableCliProvider,
  pickDefaultLocalVisionProvider,
  visionLocalModelFilter,
} from '../../lib/localModelHeuristics';

import { combineMoodBoards } from '../../services/apiMoodBoard';

const visionProviderFilter = provider => provider.enabled && (provider.type === 'api' || isVisionCapableCliProvider(provider) || isVisionCapableCodexTuiProvider(provider));

/** `pair` opens the dialog with two boards chosen. */
export default function CombineMoodBoards({ boards, pair = null, onClose, onCreated }) {
  const sortedBoards = useMemo(() => [...boards].sort((a, b) => a.name.localeCompare(b.name, undefined, { sensitivity: 'base' })), [boards]);
  const [firstId, setFirstId] = useState(pair?.[0].id ?? '');
  const [secondId, setSecondId] = useState(pair?.[1].id ?? '');
  const [name, setName] = useState(pair ? `${pair[0].name} and ${pair[1].name}`.slice(0, 200) : 'Composite board');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [effort, setEffort] = useState('');
  const { idsByProvider: visionIds, defaultBackend } = useVisionModelIds(true);
  const modelFilter = useCallback((id, provider) => visionLocalModelFilter(id, provider, visionIds), [visionIds]);
  const preferInitialProvider = useCallback(
    (list, ctx) => pickDefaultLocalVisionProvider(list, { ...ctx, defaultBackend }),
    [defaultBackend],
  );
  const { providers, selectedProviderId, selectedModel, availableModels, setSelectedProviderId, setSelectedModel, loading, error: providersError, retry: retryProviders } = useProviderModels({
    filter: visionProviderFilter, silent: true, withEffort: true, modelFilter, preferInitialProvider,
  });
  const missing = boards.filter(board => [firstId, secondId].includes(board.id) && !board.hasStyle);
  const canSubmit = !busy && !loading && selectedProviderId && firstId && secondId && firstId !== secondId && name.trim();
  const fieldClass = 'w-full min-h-[44px] rounded border border-port-border bg-port-bg px-3 py-2 text-sm text-white';

  const submit = async (event) => {
    event.preventDefault();
    if (!canSubmit) return;
    setBusy(true);
    setError('');
    const board = await combineMoodBoards({ name: name.trim(), boardIds: [firstId, secondId], providerId: selectedProviderId, model: selectedModel || undefined, effort: effort || undefined, analyzeMissing: missing.length > 0 }, { silent: true })
      .catch((err) => { setError(err.message || 'Could not combine mood boards'); return null; });
    setBusy(false);
    if (board) onCreated(board);
  };

  return (
    <Modal open onClose={onClose} closeOnEsc={!busy} closeOnBackdrop={!busy} ariaLabelledBy="combine-boards-title" panelClassName="bg-port-card border border-port-border rounded-xl shadow-xl">
      <form onSubmit={submit} className="p-4 space-y-4">
        <h2 id="combine-boards-title" className="text-lg font-semibold text-white">Combine mood boards</h2>
        <p className="text-sm text-gray-400">Synthesize a unique style from two boards, ready for generating new images. The new board starts without pins. Choose the model to combine their styles and analyze missing source styles.</p>
        <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
          <div>
            <label htmlFor="combine-first-board" className="block text-sm text-gray-400 mb-1">First board</label>
            <select id="combine-first-board" value={firstId} onChange={event => setFirstId(event.target.value)} disabled={busy} required className={fieldClass}>
              <option value="">Choose a board</option>
              {sortedBoards.map(board => <option key={board.id} value={board.id} disabled={board.id === secondId}>{board.name}</option>)}
            </select>
          </div>
          <div>
            <label htmlFor="combine-second-board" className="block text-sm text-gray-400 mb-1">Second board</label>
            <select id="combine-second-board" value={secondId} onChange={event => setSecondId(event.target.value)} disabled={busy} required className={fieldClass}>
              <option value="">Choose a board</option>
              {sortedBoards.map(board => <option key={board.id} value={board.id} disabled={board.id === firstId}>{board.name}</option>)}
            </select>
          </div>
        </div>
        <div>
          <label htmlFor="combine-board-name" className="block text-sm text-gray-400 mb-1">New board name</label>
          <input id="combine-board-name" value={name} onChange={event => setName(event.target.value)} disabled={busy} maxLength={200} required className={fieldClass} />
        </div>
        {missing.length > 0 ? <p className="text-sm text-port-warning">Missing styles: {missing.map(board => board.name).join(', ')}. Creating this board will analyze unprompted items and save a style on each missing source board first.</p> : null}
        <ProviderModelSelector
          providers={providers} selectedProviderId={selectedProviderId} selectedModel={selectedModel}
          availableModels={availableModels} onProviderChange={setSelectedProviderId} onModelChange={setSelectedModel}
          effort={effort} onEffortChange={setEffort} disabled={busy} loading={loading}
        />
        {!loading && !providers.length && providersError ? <ListLoadError what="AI providers" error={providersError} onRetry={retryProviders} /> : null}
        {!loading && !providers.length && !providersError ? <p role="alert" className="text-sm text-port-warning">Enable a vision-capable provider in {PROVIDERS_PAGE_BREADCRUMB} to combine boards.</p> : null}
        {error ? <p role="alert" className="text-sm text-port-error">{error}</p> : null}
        <div className="flex justify-end gap-2">
          <button type="button" onClick={onClose} disabled={busy} className="min-h-[44px] px-3 text-sm text-gray-400">Cancel</button>
          <button type="submit" disabled={!canSubmit} className="port-btn port-btn-primary min-h-[44px]">
            {busy ? 'Analyzing and combining…' : 'Create composite board'}
          </button>
        </div>
      </form>
    </Modal>
  );
}
