// The Suggest edits panel of a Video Timeline: ask a model for edits, compare them with the cut, then apply or dismiss them.
import { useEffect, useId, useState } from 'react';
import Drawer from '../components/Drawer.jsx';
import { Loader2, Sparkles } from '../components/icons';
import SentPromptPanel from '../components/media/SentPromptPanel.jsx';
import { DefaultModelRunsOn } from '../components/models/DefaultModelWidget';
import ProviderModelSelector from '../components/ProviderModelSelector.jsx';
import FormAlert from '../components/ui/FormAlert.jsx';
import LimitedTextarea, { isTextOverLimit } from '../components/ui/LimitedTextarea.jsx';
import ListLoadError from '../components/ui/ListLoadError';
import useDefaultModel from '../hooks/useDefaultModel.js';
import useProviderModels from '../hooks/useProviderModels.js';
import useSwapFocus from '../hooks/useSwapFocus.js';
import { formatCount, formatTimecode, plural, timeAgo } from '../lib/formatters';
import { filterSelectableModels, providerModelList } from '../lib/providers/providerModels.js';
import { strictToolFreeOneShotSelectionPolicy, supportsStrictToolFreeOneShot } from '../lib/providers/providerSelection.js';
import { segmentName } from '../lib/videoTimelineModel';
import { TIMELINE_PROPOSAL_DIRECTION_MAX } from '../../../server/lib/video/videoTimelineConstraints.js';
import TimelineProposalCompare from './TimelineProposalCompare';
import { useTimelineProposals } from './useTimelineProposals';

const LANE_NAMES = { clip: 'Clip', overlay: 'Overlay', audio: 'Audio track', look: 'Scene look' };
const ACTIONS = {
  ask: 'Waiting for the model…', preview: 'Building the prompt…', accept: 'Applying…', dismiss: 'Dismissing…', reload: 'Loading the saved cut…',
};

/** The default model, or `pick` where that one cannot run without tools. */
function useSuggestionModel(pick, onPick, refused) {
  const defaultModel = useDefaultModel();
  const { providers, loading } = useProviderModels({ allowDefault: true, silent: true, filter: Boolean });
  const recordOf = (id) => providers.find((provider) => provider.id === id);
  // The server decides about a provider that this list does not have.
  const usable = (id) => !!id && (!recordOf(id) || supportsStrictToolFreeOneShot(recordOf(id)));
  const settled = !loading && defaultModel.status !== 'loading';
  const picking = !!pick.providerId || refused || (settled && !usable(defaultModel.providerId));
  const choice = picking ? pick : defaultModel;
  return {
    ready: settled && usable(choice.providerId),
    choice,
    picker: picking && (
      <div className="space-y-1">
        <p className="text-xs text-port-text-muted">
          {defaultModel.providerId
            ? `${defaultModel.providerName} cannot suggest edits. Clip names are untrusted text, so this needs an enabled API provider, or a command-line provider that can run without tools.`
            : 'Choose a model to suggest edits.'}
        </p>
        <ProviderModelSelector
          providers={providers} selectedProviderId={pick.providerId} onProviderChange={(providerId) => onPick({ providerId, model: '' })}
          selectedModel={pick.model} onModelChange={(model) => onPick({ ...pick, model })}
          availableModels={filterSelectableModels(providerModelList(recordOf(pick.providerId)))}
          selectionPolicy={strictToolFreeOneShotSelectionPolicy} emptyProviderOption="Choose a provider" emptyModelOption="Provider default"
          compose={false} loading={loading}
        />
      </div>
    ),
  };
}

function EditList({ title, entries, nameOf, onAudition }) {
  const headingId = useId();
  if (!entries.length) return null;
  return (
    <section aria-labelledby={headingId} className="min-w-0">
      <h4 id={headingId} className="text-sm font-medium text-port-text">{title}</h4>
      <ul className="mt-1 divide-y divide-port-border">
        {entries.map((entry, row) => {
          const text = `${nameOf(entry)}: ${entry.text}`;
          return (
            <li key={row} className="flex flex-wrap items-center justify-between gap-2 py-2 text-sm">
              <span className="min-w-0 flex-1 basis-48 break-words">{text}</span>
              {onAudition && (
                <span role="group" aria-label={`Play this edit: ${text}`} className="flex gap-1">
                  {[['original', 'Original', entry.originalAtSec], ['proposed', 'Proposed', entry.proposedAtSec]].map(([side, label, atSec]) => (
                    <button key={side} type="button" onClick={() => onAudition({ side, atSec: atSec ?? entry.atSec })}
                      title={`Play the ${side} cut across this edit`} className="port-btn port-btn-secondary text-xs pointer-coarse:min-h-11">
                      {label}
                    </button>
                  ))}
                </span>
              )}
            </li>
          );
        })}
      </ul>
    </section>
  );
}

function ProposalReview({ proposal, stale, preview }) {
  const [cue, setCue] = useState(null);
  const { lanes, metaFor, imageFor } = preview;
  const nameOf = ({ lane = 'clip', index, part }) => {
    const segment = lane === 'clip' && !stale ? lanes.segments[index] : null;
    const name = segment ? ` (${segmentName(segment, metaFor(segment.clipId), imageFor(segment.assetFile))})` : '';
    return `${LANE_NAMES[lane]} ${index + 1}${name}${part ? `, ${part} part` : ''}`;
  };
  const longer = proposal.proposedSec - proposal.originalSec;
  return (
    <div className="@container/proposal space-y-3">
      <p className="whitespace-pre-wrap break-words text-sm text-port-text">{proposal.reason}</p>
      <p className="text-sm text-port-text">
        Length: {formatTimecode(proposal.originalSec)} to {formatTimecode(proposal.proposedSec)}
        {Math.abs(longer) >= 0.005 && ` (${formatTimecode(Math.abs(longer))} ${longer > 0 ? 'longer' : 'shorter'})`}
      </p>
      <div className={`grid grid-cols-1 items-start gap-4 ${stale ? '' : '@[760px]/proposal:grid-cols-2'}`}>
        {!stale && (
          <div className="min-w-0 @[760px]/proposal:sticky @[760px]/proposal:top-0">
            <TimelineProposalCompare {...preview} segments={proposal.segments} cue={cue} />
          </div>
        )}
        <div className="min-w-0 space-y-3">
          <EditList title="Edits" entries={proposal.changes} nameOf={nameOf} onAudition={stale ? null : setCue} />
          <EditList title="Also affected" entries={proposal.affected} nameOf={nameOf} onAudition={stale ? null : setCue} />
        </div>
      </div>
      <section aria-label="What was asked" className="space-y-2 text-xs text-port-text-muted">
        <p className="whitespace-pre-wrap break-words">You asked for: {proposal.direction}</p>
        <SentPromptPanel prompt={proposal.direction} sentPrompt={proposal.sentPrompt} additions={proposal.promptAdditions} alwaysShowFull />
      </section>
    </div>
  );
}

/**
 * `preview` holds what the compare player needs of the open cut: `lanes`, `resolveLanes`, `canvas`, `finishing`, `metaFor`,
 * `imageFor`, `isSegmentMissing` and `reportBedDuration`. Closing keeps the direction and a running request.
 */
export default function TimelineProposalDrawer({ open, ...props }) {
  const [direction, setDirection] = useState('');
  const [pick, setPick] = useState({ providerId: '', model: '' });
  const proposals = useTimelineProposals(props.project.id, { enabled: open, save: props.save });
  return open && <OpenDrawer {...props} proposals={proposals} direction={direction} setDirection={setDirection} pick={pick} setPick={setPick} />;
}

function OpenDrawer({ onClose, project, save, selectedIndex, preview, proposals, direction, setDirection, pick, setPick }) {
  const directionId = useId();
  const { drafts, selected, state, prompt } = proposals;
  const { ready, choice, picker } = useSuggestionModel(pick, setPick, state.problem?.code === 'PROVIDER_NOT_TOOL_FREE');
  const busy = state.action !== null;
  const asking = state.action === 'ask';
  const askRef = useSwapFocus(asking);
  const { segments } = preview.lanes;
  const stale = !!selected && (selected.stale || save.unsaved || selected.base.updatedAt !== project.updatedAt);
  const promptIsCurrent = prompt?.direction === direction.trim() && prompt.selectedIndex === selectedIndex && prompt.expectedUpdatedAt === project.updatedAt;
  const written = direction.trim().length > 0 && !isTextOverLimit(direction.trim(), TIMELINE_PROPOSAL_DIRECTION_MAX);
  const canAsk = !busy && segments.length > 0;
  const ask = (text) => proposals.ask(text, selectedIndex, choice);
  // Closes from an effect, so a panel the user closed meanwhile does not navigate again.
  const [applied, setApplied] = useState(false);
  const accept = async () => setApplied(await proposals.accept(selected));
  useEffect(() => { if (applied) onClose(); }, [applied]);

  return (
    <Drawer
      open onClose={onClose} title="Suggest edits" subtitle={project.name} size="xl" closeLabel="Close suggested edits"
      beforeBody={(
        <div className="shrink-0 px-4 pt-3 text-sm">
          <p role="status" className="text-port-text-muted">{ACTIONS[state.action] ?? state.status}</p>
          <FormAlert as="p">{state.problem?.message}</FormAlert>
          {state.problem?.code === 'CONFLICT' && (
            <button type="button" className="port-btn port-btn-secondary mt-2" onClick={proposals.reload}>Load the saved cut</button>
          )}
        </div>
      )}
      footer={selected && (
        <div className="flex flex-wrap items-center justify-end gap-2">
          {stale && <p className="min-w-0 flex-1 basis-60 text-sm text-port-warning">The cut changed after these edits were suggested, so they cannot be applied.</p>}
          <button type="button" className="port-btn port-btn-secondary" disabled={busy} onClick={() => proposals.dismiss(selected)}>Dismiss</button>
          {stale
            ? <button type="button" className="port-btn port-btn-primary" disabled={!canAsk || !ready} onClick={() => { setDirection(selected.direction); ask(selected.direction); }}>Ask again</button>
            : <button type="button" className="port-btn port-btn-primary" disabled={busy} onClick={accept}>Apply edits</button>}
        </div>
      )}
    >
      <div className="space-y-4">
        <section aria-label="Ask for edits" className="space-y-2">
          <label htmlFor={directionId} className="block text-sm font-medium text-port-text">What should change?</label>
          <LimitedTextarea id={directionId} rows={3} limit={TIMELINE_PROPOSAL_DIRECTION_MAX} value={direction} onChange={(event) => setDirection(event.target.value)}
            placeholder="e.g. Open on the third shot, cut the pauses and lower the volume of the last clip"
            className="w-full rounded border border-port-border bg-port-bg px-2 py-1.5 text-sm text-port-text" />
          {picker || <DefaultModelRunsOn />}
          <p className="text-xs text-port-text-muted">
            Sends your direction with the names, times, trims, fades and volumes in this timeline{selectedIndex >= 0 && `, and that clip ${selectedIndex + 1} is selected`}.
            No picture or sound is sent. The edits come back for you to review, and the timeline stays as it is.
          </p>
          <div className="flex flex-wrap gap-2">
            {asking
              ? <button ref={askRef} type="button" className="port-btn port-btn-secondary" onClick={proposals.cancel}><Loader2 className="h-4 w-4 animate-spin" aria-hidden="true" /> Cancel</button>
              : <button ref={askRef} type="button" className={`port-btn ${selected ? 'port-btn-secondary' : 'port-btn-primary'}`} disabled={!canAsk || !written || !ready} onClick={() => ask(direction)}><Sparkles className="h-4 w-4" aria-hidden="true" /> Suggest edits</button>}
            <button type="button" className="port-btn port-btn-secondary" disabled={!canAsk || !written} onClick={() => proposals.preview(direction, selectedIndex)}>Show the exact prompt</button>
          </div>
          {segments.length === 0 && <p className="text-xs text-port-text-muted">Add a clip to the timeline first.</p>}
          {promptIsCurrent && (
            <div className="space-y-1 text-xs">
              <p className="text-port-text-muted">{formatCount(prompt.sentPrompt.length)} of at most {formatCount(prompt.limit)} characters</p>
              <SentPromptPanel prompt={prompt.direction} sentPrompt={prompt.sentPrompt} additions={prompt.promptAdditions} alwaysShowFull initiallyExpanded />
            </div>
          )}
        </section>
        {proposals.error && <ListLoadError what="the suggested edits" error={proposals.error} onRetry={proposals.refetch} retrying={proposals.loading} />}
        {selected && (
          <section aria-label="Suggested edits" className="space-y-3 border-t border-port-border pt-4">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <h3 className="text-base font-medium text-port-text">{plural(selected.operations.length, 'suggested edit')}</h3>
              {drafts.length > 1
                ? (
                  <label className="flex min-w-0 items-center gap-2 text-xs text-port-text-muted">
                    Suggestion
                    <select value={selected.id} disabled={busy} onChange={(event) => proposals.select(event.target.value)}
                      className="min-w-0 max-w-60 rounded border border-port-border bg-port-bg p-1 text-port-text pointer-coarse:min-h-11">
                      {drafts.map((draft) => <option key={draft.id} value={draft.id}>{timeAgo(draft.createdAt)}: {draft.direction}</option>)}
                    </select>
                  </label>
                )
                : <span className="text-xs text-port-text-muted">{timeAgo(selected.createdAt)}{selected.model && ` · ${selected.model}`}</span>}
            </div>
            <ProposalReview key={selected.id} proposal={selected} stale={stale} preview={preview} />
          </section>
        )}
      </div>
    </Drawer>
  );
}
