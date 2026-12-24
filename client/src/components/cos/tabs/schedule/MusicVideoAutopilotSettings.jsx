import LimitedTextarea, { isTextOverLimit } from '../../../ui/LimitedTextarea.jsx';
import { inputClass } from '../../../musicVideo/controlClasses.js';
import CodeAuthoringPicker from '../../../musicVideo/CodeAuthoringPicker.jsx';
import MediaModePicker from '../../../musicVideo/MediaModePicker.jsx';
import MusicVideoLlmStagesPicker from '../../../musicVideo/MusicVideoLlmStagesPicker.jsx';
import AutonomousReviewerPicker from '../../../musicVideo/AutonomousReviewerPicker.jsx';
import { useEffect, useRef, useState } from 'react';
import useMounted from '../../../../hooks/useMounted.js';
import ToggleChip from '../../../ui/ToggleChip';
import ProviderModelSelector from '../../../ProviderModelSelector';
import ToolPicker from '../../../musicVideo/ToolPicker';
import MoodBoardPicker from '../../../musicVideo/MoodBoardPicker';
import SongSourcePicker from '../../../musicVideo/SongSourcePicker';
import useProviderModels from '../../../../hooks/useProviderModels';
import { filterSelectableModels, providerModelList } from '../../../../lib/providers/providerModels.js';
import { isCompositeProviderId } from '../../../../lib/providers/providerRef.js';
import {
  AUTONOMOUS_AUTO_APPROVE_STAGES, AUTONOMOUS_AUTO_APPROVE_LABELS, AUTONOMOUS_CHECKPOINT_IDS, AUTONOMOUS_CHECKPOINT_LABELS, AUTONOMOUS_TARGET_DURATION, autopilotDraftFromParams, autopilotParamsFromDraft,
} from '../../../../lib/musicVideoAutonomous';

const GUIDANCE_LIMIT = 4000;

/**
 * Settings for the `music-video-autopilot` scheduled task, stored in
 * `taskMetadata.musicVideoAutopilot`: the same fields as the Autonomous start
 * drawer (song source, tools, per-tool models, budget, limits, checkpoints, LLM, mood
 * board) plus the Brain idea tags a run may draw from. Saved explicitly — the
 * form holds a draft so a half-edited budget never hits the server.
 */
export default function MusicVideoAutopilotSettings({ taskType, config, onUpdate, updating, setUpdating, onDirtyChange }) {
  const saved = config.taskMetadata?.musicVideoAutopilot;
  const [draft, setDraft] = useState(() => autopilotDraftFromParams(saved));
  const llm = useProviderModels({ allowDefault: true, silent: true, withEffort: true });
  const [effort, setEffort] = useState(saved?.llm?.effort || '');
  const [llmSeeded, setLlmSeeded] = useState(false);
  // What the form last loaded or saved. The writer-LLM picker is seeded
  // asynchronously (and may open on the active provider), so its pin only counts
  // once the user has touched it.
  const [baseline, setBaseline] = useState(() => ({
    draft,
    pin: { providerId: saved?.llm?.providerId || '', model: saved?.llm?.model || '', effort: saved?.llm?.effort || '' },
  }));
  const [llmTouched, setLlmTouched] = useState(false);
  const savingRef = useRef(false);
  const mountedRef = useMounted();
  const patch = (next) => setDraft((d) => ({ ...d, ...next }));

  // Restore the saved writer-LLM pin once the provider catalog has loaded.
  const { setSelectedProviderId, setSelectedModel } = llm;
  const providersLoaded = llm.providers.length > 0;
  const orchestratorProvider = llm.providers.find((provider) => provider.id === draft.orchestrator.providerId);
  const orchestratorModels = filterSelectableModels(providerModelList(orchestratorProvider));
  useEffect(() => {
    if (llmSeeded || !providersLoaded) return;
    if (saved?.llm?.providerId) {
      setSelectedProviderId(saved.llm.providerId);
      setSelectedModel(saved.llm.model || '');
    }
    setLlmSeeded(true);
  }, [llmSeeded, providersLoaded, saved, setSelectedProviderId, setSelectedModel]);

  const toggleCheckpoint = (id) => patch({
    checkpoints: AUTONOMOUS_CHECKPOINT_IDS.filter((c) => (c === id ? !draft.checkpoints.includes(c) : draft.checkpoints.includes(c))),
  });

  const toggleAutoApprove = (id) => patch({
    autoApprove: AUTONOMOUS_AUTO_APPROVE_STAGES.filter((stage) => (
      stage === id ? !draft.autoApprove.includes(stage) : draft.autoApprove.includes(stage)
    )),
  });

  const patchOrchestrator = (next) => setDraft((d) => ({ ...d, orchestrator: { ...d.orchestrator, ...next } }));
  const selectOrchestrator = (providerId) => patchOrchestrator({ providerId, model: '', effort: '' });

  const overLimit = isTextOverLimit(draft.guidance, GUIDANCE_LIMIT);
  const dirty = JSON.stringify(draft) !== JSON.stringify(baseline.draft) || (llmTouched && (
    llm.selectedProviderId !== baseline.pin.providerId || llm.selectedModel !== baseline.pin.model || effort !== baseline.pin.effort
  ));
  // Report unsaved edits to the drawer; clear on unmount so the flag can't stick.
  useEffect(() => {
    onDirtyChange?.(dirty);
    return () => onDirtyChange?.(false);
  }, [dirty, onDirtyChange]);
  const handleSave = async (e) => {
    e.preventDefault();
    // `updating` lags a render behind, so a double submit needs the ref.
    if (savingRef.current || updating || overLimit) return;
    savingRef.current = true;
    setUpdating(true);
    // Until the catalog has seeded the picker, "no selection" means "not loaded
    // yet", not "use the install default" — keep the saved pin untouched.
    const pin = llmSeeded
      ? { providerId: llm.selectedProviderId || undefined, model: llm.selectedModel || undefined, effort: effort || undefined }
      : { providerId: saved?.llm?.providerId, model: saved?.llm?.model || undefined, effort: saved?.llm?.effort || undefined };
    const params = autopilotParamsFromDraft(draft, saved, pin);
    const ok = await onUpdate(taskType, { taskMetadata: { ...config.taskMetadata, musicVideoAutopilot: params } }).catch(() => false);
    savingRef.current = false;
    // The flag lives in the drawer, which outlives this tab.
    setUpdating(false);
    if (ok === false || !mountedRef.current) return;
    setBaseline({ draft, pin: { providerId: llm.selectedProviderId, model: llm.selectedModel, effort } });
    setLlmTouched(false);
  };

  return (
    <form onSubmit={handleSave} className="space-y-4">
      <p className="text-xs text-gray-500">
        Each run turns the oldest unused Brain idea into a music video. Use Run Now under Global defaults to start one immediately.
      </p>

      <div>
        <label htmlFor="mv-ap-idea-tags" className="block text-xs text-port-text-muted mb-1">Brain idea tags (optional)</label>
        <input id="mv-ap-idea-tags" value={draft.ideaTags} onChange={(e) => patch({ ideaTags: e.target.value })} placeholder="song, music — comma separated; blank = any active idea" className={inputClass} />
      </div>

      <SongSourcePicker idPrefix="mv-ap" songSource={draft.songSource} localFallback={draft.localFallback} localMusic={draft.localMusic} onChange={patch} />

      <div className="max-w-[16rem]">
        <label htmlFor="mv-ap-target-duration" className="block text-xs text-port-text-muted mb-1">Target duration (seconds)</label>
        <input id="mv-ap-target-duration" type="number" step="any" min={AUTONOMOUS_TARGET_DURATION.min} max={AUTONOMOUS_TARGET_DURATION.max} value={draft.targetDurationSec} onChange={(e) => patch({ targetDurationSec: e.target.value })} placeholder="Full song" className={inputClass} />
      </div>

      <ToggleChip id="mv-ap-instrumental" label="Instrumental (no vocals)" checked={draft.instrumental} onToggle={() => patch({ instrumental: !draft.instrumental })} />
      <ToggleChip id="mv-ap-transcribe-midi" label="Transcribe the song to MIDI for planning" checked={draft.transcribeMidi} onToggle={() => patch({ transcribeMidi: !draft.transcribeMidi })} />

      <MediaModePicker id="mv-auto-media-mode" value={draft.mediaMode} onChange={(mediaMode) => patch({ mediaMode })} />
      <CodeAuthoringPicker value={draft.authoring} onChange={(authoring) => patch({ authoring })} disabled={updating} />
      <ToolPicker idPrefix="mv-ap" tools={draft.tools} models={draft.models} onChange={patch} />

      <MoodBoardPicker id="mv-ap-mood-board" value={draft.moodBoardId} onChange={(moodBoardId) => patch({ moodBoardId })} />

      <div>
        <label htmlFor="mv-ap-guidance" className="block text-xs text-port-text-muted mb-1">Guidance (optional)</label>
        <LimitedTextarea id="mv-ap-guidance" rows={2} limit={GUIDANCE_LIMIT} value={draft.guidance} onChange={(e) => patch({ guidance: e.target.value })} className={inputClass} />
      </div>

      <div className="grid grid-cols-[repeat(auto-fit,minmax(min(100%,12rem),16rem))] gap-3">
        <div>
          <label htmlFor="mv-ap-budget" className="block text-xs text-port-text-muted mb-1">Budget cap (USD)</label>
          <input id="mv-ap-budget" type="number" min="0" step="1" value={draft.budget} onChange={(e) => patch({ budget: e.target.value })} placeholder="No cap" className={inputClass} />
        </div>
        <div>
          <label htmlFor="mv-ap-generations" className="block text-xs text-port-text-muted mb-1">Max generations</label>
          <input id="mv-ap-generations" type="number" min="1" max="500" step="1" value={draft.maxGenerations} onChange={(e) => patch({ maxGenerations: e.target.value })} className={inputClass} />
        </div>
      </div>

      <fieldset className="min-w-0" aria-labelledby="mv-ap-checkpoints-label">
        <span id="mv-ap-checkpoints-label" className="block text-xs text-port-text-muted mb-1">Pause for my approval after (optional)</span>
        <div className="flex flex-wrap gap-1.5">
          {AUTONOMOUS_CHECKPOINT_IDS.map((id) => (
            <ToggleChip key={id} id={`mv-ap-checkpoint-${id}`} label={AUTONOMOUS_CHECKPOINT_LABELS[id]} checked={draft.checkpoints.includes(id)} onToggle={() => toggleCheckpoint(id)} />
          ))}
        </div>
      </fieldset>

      <fieldset className="min-w-0 space-y-2" disabled={updating}>
        <legend className="text-xs text-port-text-muted">Production review</legend>
        <p className="text-xs text-port-text-muted">Saving grants future runs the selected approvals for private drafts. Public publication still requires you.</p>
        <div className="flex flex-wrap gap-1.5">
          {AUTONOMOUS_AUTO_APPROVE_STAGES.map((id) => (
            <ToggleChip key={id} id={`mv-ap-auto-approve-${id}`} label={`Auto-approve ${AUTONOMOUS_AUTO_APPROVE_LABELS[id].toLowerCase()}`} checked={draft.autoApprove.includes(id)} onToggle={() => toggleAutoApprove(id)} />
          ))}
        </div>
        <ProviderModelSelector
          providers={llm.providers}
          selectedProviderId={draft.orchestrator.providerId}
          selectedModel={draft.orchestrator.model || ''}
          availableModels={orchestratorModels}
          onProviderChange={selectOrchestrator}
          onModelChange={(model) => patchOrchestrator({ model })}
          effort={draft.orchestrator.effort || ''}
          onEffortChange={(nextEffort) => patchOrchestrator({ effort: nextEffort })}
          label="Orchestrator"
          modelLabel="Orchestrator model"
          emptyProviderOption="Orchestrator off"
          emptyModelOption="Provider default"
          disabled={updating}
          loading={llm.loading}
          modelDisabled={orchestratorModels.length === 0 && !isCompositeProviderId(draft.orchestrator.providerId)}
          compact
        />
        {!llm.loading && draft.orchestrator.providerId && !orchestratorProvider && !isCompositeProviderId(draft.orchestrator.providerId) && (
          <div className="flex flex-wrap items-center gap-2">
            <p role="status" className="text-xs text-port-warning break-all">Saved orchestrator {draft.orchestrator.providerId} is unavailable.</p>
            <button type="button" onClick={() => selectOrchestrator('')} className="min-h-[44px] pointer-fine:sm:min-h-0 rounded border border-port-border px-2 py-1 text-xs hover:bg-port-border focus-visible:ring-2 focus-visible:ring-port-accent">Clear orchestrator</button>
          </div>
        )}
        <p className="text-xs text-port-text-muted">An orchestrator reviews each checkpoint and can request revisions.</p>
      </fieldset>

      {llm.providers.length > 0 && (
        <ProviderModelSelector
          providers={llm.providers}
          selectedProviderId={llm.selectedProviderId}
          selectedModel={llm.selectedModel}
          availableModels={llm.availableModels}
          onProviderChange={(id) => { llm.setSelectedProviderId(id); setEffort(''); setLlmTouched(true); }}
          onModelChange={(model) => { llm.setSelectedModel(model); setLlmTouched(true); }}
          effort={effort}
          onEffortChange={(next) => { setEffort(next); setLlmTouched(true); }}
          emptyProviderOption="Auto — an interactive provider when one is eligible"
          emptyModelOption="Provider default"
          label="Direction LLM (brief, lyrics and every stage on Default)"
          disabled={updating}
          modelDisabled={llm.availableModels.length === 0}
          compact
        />
      )}

      <MusicVideoLlmStagesPicker
        idPrefix="mv-ap"
        value={draft.llmStages}
        onChange={(llmStages) => patch({ llmStages })}
        lyricsReview={draft.lyricsReview}
        onLyricsReviewChange={(lyricsReview) => patch({ lyricsReview })}
        disabled={updating}
      />

      <AutonomousReviewerPicker
        value={draft.llmStages.review}
        onChange={(review) => patch({ llmStages: { ...draft.llmStages, review } })}
        orchestrated={Boolean(draft.orchestrator.providerId)}
        disabled={updating}
      />

      <button type="submit" disabled={updating || overLimit} className="port-btn port-btn-primary w-full min-h-[44px] pointer-fine:sm:min-h-0">
        {updating ? 'Saving…' : 'Save settings'}
      </button>
    </form>
  );
}
