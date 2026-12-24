import LimitedTextarea, { isTextOverLimit } from '../../ui/LimitedTextarea.jsx';
import { useEffect, useMemo, useRef, useState } from 'react';
import { Loader2, Music, Sparkles, Wand2 } from '../../icons';
import { musicEngineReadinessMessage } from '../../../../../server/lib/generationModes.js';
import { generatePipelineAudioCues, patchPipelineAudioCuePrompt, renderPipelineAudioCue, renderPipelineAudioCueBatch } from '../../../services/apiPipeline.js';
import toast from '../../ui/Toast';
import { CaptionedAudio } from '../../media/CaptionedMedia.jsx';
import AudioRenderProgress, { isAudioRenderActive } from './AudioRenderProgress';
import { generatorUnavailableReason } from './audioGeneratorReadiness.js';
import useSwapFocus from '../../../hooks/useSwapFocus.js';

const CUE_PROMPT_LIMIT = 2000;

export default function AudioCuesSection({ issueId, cues: stageCues, audioMode, audioModeSaving, generatorStatus, jobsByCue, registerJobs, refreshJobs, onStageUpdate }) {
  const { generators, generatorsError, genEngines, loadGenerators } = generatorStatus;
  const cues = useMemo(() => (Array.isArray(stageCues) ? stageCues : []), [stageCues]);
  // Generated-cue state: deriving the list, rendering each / all cues, and
  // per-cue prompt drafts (committed on blur via the cue write queue below).
  const [derivingCues, setDerivingCues] = useState(false);
  const [renderingCues, setRenderingCues] = useState(() => new Set());
  const [renderingAllCues, setRenderingAllCues] = useState(false);
  const [cuePromptDrafts, setCuePromptDrafts] = useState({});
  // Inline confirm row (user-preferred over a two-click arm) for the
  // destructive re-derive that replaces an existing cues[].
  const [confirmRederive, setConfirmRederive] = useState(false);
  const deriveRef = useSwapFocus(confirmRederive);
  // Drain pending prompt saves before submitting renders so every queued job
  // snapshots the latest committed cue text.
  const cueSaveTailRef = useRef(Promise.resolve());
  const latestCuesRef = useRef(cues);
  // Sync the ref from props only when the lifted cues[] actually changes
  // identity — NOT on every render. A bare per-render assignment would clobber
  // the in-tail update a chained save just wrote (the `setSavingCueIdxs`
  // re-render fires before the lifted prop arrives).
  useEffect(() => { latestCuesRef.current = cues; }, [cues]);
  const [savingCueIdxs, setSavingCueIdxs] = useState(() => new Set());

  useEffect(() => {
    if (audioMode !== 'generated') setConfirmRederive(false);
  }, [audioMode]);

  // The readiness of the generator engines drives whether the cue Generate /
  // Render affordances are enabled. Reuse the same generators list the music
  // panel fetches; lazily load it the first time the user lands on 'generated'.
  const defaultEngineId = generators?.defaultEngine
    || generators?.engines?.[0]?.id
    || 'musicgen';
  const cueEngine = genEngines.find((e) => e.id === defaultEngineId) || genEngines[0] || null;
  const cueEngineReason = generatorUnavailableReason(cueEngine);
  const enginesLoaded = generators !== null;
  // The render route uses the engine's default checkpoint when no model ID
  // is sent. A stamped engine must be present in the route's allowed set.
  const engineForCue = (cue) => cue?.engine
    ? genEngines.find((engine) => engine.id === cue.engine)
    : cueEngine;
  const renderableCueIndices = cues.flatMap((cue, i) => {
    const prompt = cuePromptDrafts[i] ?? cue.prompt ?? '';
    const busy = isAudioRenderActive(jobsByCue.get(i)?.status) || renderingCues.has(i);
    return !busy && !isTextOverLimit(prompt, CUE_PROMPT_LIMIT) && prompt.trim() && !generatorUnavailableReason(engineForCue(cue)) ? [i] : [];
  });
  const hasRenderableCue = renderableCueIndices.length > 0;

  const runGenerateCues = async (replacing) => {
    setConfirmRederive(false);
    setDerivingCues(true);
    const result = await generatePipelineAudioCues(
      issueId,
      { engine: defaultEngineId, force: replacing },
      { silent: true },
    ).catch((err) => {
      toast.error(err.message || 'Cue derivation failed');
      return null;
    });
    setDerivingCues(false);
    if (!result) return;
    onStageUpdate?.('audio', result.stage, result.issue);
    setCuePromptDrafts({});
    toast.success(`Derived ${result.cueCount} cue${result.cueCount === 1 ? '' : 's'}`);
  };

  // First derive runs immediately; a re-derive (which replaces an existing
  // list) reveals an inline confirm row instead.
  const handleGenerateCues = () => {
    if (cues.length > 0) { setConfirmRederive(true); return; }
    void runGenerateCues(false);
  };

  const saveCuePrompt = (cueIdx, prompt) => {
    if (isTextOverLimit(prompt, CUE_PROMPT_LIMIT)) return Promise.resolve(false);
    setSavingCueIdxs((prev) => new Set(prev).add(cueIdx));
    const run = cueSaveTailRef.current.then(async () => {
      const cue = latestCuesRef.current[cueIdx];
      if (!cue || cue.prompt === prompt) return true;
      const updated = await patchPipelineAudioCuePrompt(issueId, cueIdx, prompt, { silent: true }).catch((err) => {
        toast.error(err.message || 'Failed to save cue prompt');
        return null;
      });
      if (!updated) return false;
      latestCuesRef.current = updated.stage.cues;
      onStageUpdate?.('audio', updated.stage, updated.issue);
      return true;
    }).finally(() => {
      setSavingCueIdxs((prev) => { const next = new Set(prev); next.delete(cueIdx); return next; });
    });
    cueSaveTailRef.current = run.then(() => undefined, () => undefined);
    return run;
  };

  const clearSavedDraft = (cueIdx, draft) => {
    setCuePromptDrafts((prev) => {
      if (prev[cueIdx] !== draft) return prev;
      const next = { ...prev };
      delete next[cueIdx];
      return next;
    });
  };

  const handleCuePromptBlur = async (cueIdx) => {
    const draft = cuePromptDrafts[cueIdx];
    if (draft !== undefined && await saveCuePrompt(cueIdx, draft)) clearSavedDraft(cueIdx, draft);
  };

  const prepareCue = async (cueIdx) => {
    const draft = cuePromptDrafts[cueIdx];
    if (draft !== undefined) {
      if (!await saveCuePrompt(cueIdx, draft)) return null;
      clearSavedDraft(cueIdx, draft);
    }
    await cueSaveTailRef.current;
    const cue = latestCuesRef.current[cueIdx];
    const engine = engineForCue(cue);
    if (isTextOverLimit(cue?.prompt, CUE_PROMPT_LIMIT) || !cue?.prompt?.trim() || generatorUnavailableReason(engine)) return null;
    return { cueIdx, engine: engine.id };
  };

  const handleRenderCue = async (cueIdx) => {
    setRenderingCues((prev) => new Set(prev).add(cueIdx));
    try {
      const cue = await prepareCue(cueIdx);
      if (!cue) return;
      const { jobId } = await renderPipelineAudioCue(issueId, cueIdx, { engine: cue.engine }, { silent: true });
      registerJobs([{ cueIdx, jobId }]);
    } catch (err) {
      toast.error(err.message || `Cue ${cueIdx + 1} could not be queued`);
    } finally {
      setRenderingCues((prev) => { const next = new Set(prev); next.delete(cueIdx); return next; });
    }
  };

  const handleRenderAllCues = async () => {
    setRenderingAllCues(true);
    try {
      const ready = (await Promise.all(renderableCueIndices.map(prepareCue))).filter(Boolean);
      if (ready.length === 0) return;
      const { jobs } = await renderPipelineAudioCueBatch(issueId, ready, { silent: true });
      registerJobs(jobs);
    } catch (err) {
      toast.error(err.message || 'Could not queue all cues');
      void refreshJobs();
    } finally {
      setRenderingAllCues(false);
    }
  };

  if (audioMode !== 'generated') return null;
  return (
    <section className="p-3 bg-port-card border border-port-border rounded-lg space-y-3">
      <div className="flex items-start justify-between flex-wrap gap-3">
        <div>
          <h3 className="text-base font-semibold text-white flex items-center gap-2">
            <Music className="w-4 h-4 text-port-accent" /> Music cues
          </h3>
          <p className="text-xs text-gray-500 mt-0.5">
            One cue per arc beat, laid across the episode timeline. Derive the list from the
            episode's beats, then render each cue's music.
          </p>
        </div>
        <div className="flex items-center gap-2 flex-wrap">
          {confirmRederive ? (
            <span className="inline-flex flex-wrap items-center gap-2 text-xs text-gray-300">
              <span className="italic">Replace {cues.length} cue{cues.length === 1 ? '' : 's'}? (rendered audio is kept by label)</span>
              <button
                ref={deriveRef}
                type="button"
                onClick={() => setConfirmRederive(false)}
                className="px-2 py-1 rounded border border-port-border text-gray-300 hover:border-gray-500"
              >
                Cancel
              </button>
              <button
                type="button"
                onClick={() => void runGenerateCues(true)}
                className="inline-flex items-center gap-1 px-2 py-1 rounded bg-port-warning text-black font-medium"
              >
                <Wand2 size={14} /> Re-derive
              </button>
            </span>
          ) : (
            <button
              ref={deriveRef}
              type="button"
              onClick={handleGenerateCues}
              disabled={derivingCues || renderingAllCues || audioModeSaving}
              title="Derive the cue list from the episode's beats + storyboard scene order"
              className="inline-flex items-center gap-2 px-3 py-1.5 rounded-lg bg-port-card border border-port-border text-white text-sm hover:border-port-accent/50 disabled:opacity-40"
            >
              {derivingCues ? <Loader2 size={14} className="animate-spin" /> : <Wand2 size={14} />}
              {cues.length > 0 ? 'Re-derive cues' : 'Generate cues'}
            </button>
          )}
          {cues.length > 0 ? (
            <button
              type="button"
              onClick={handleRenderAllCues}
              disabled={renderingAllCues || derivingCues || audioModeSaving || !hasRenderableCue}
              title={generatorsError
                ? "Couldn't check the music engine — Retry above"
                : !enginesLoaded
                  ? 'Checking generator engine…'
                  : (hasRenderableCue
                    ? 'Render every cue with a prompt and a ready engine'
                    : 'No cue has both a prompt and a ready engine')}
              className="port-btn port-btn-primary gap-2"
            >
              {renderingAllCues ? <Loader2 size={14} className="animate-spin" /> : <Sparkles size={14} />}
              Render all cues
            </button>
          ) : null}
        </div>
      </div>

      {generatorsError ? (
        <p className="text-xs text-port-error flex items-center gap-2">
          Couldn't check the music engine — render is unavailable until it loads.
          <button
            type="button"
            onClick={() => void loadGenerators(true)}
            className="px-2 py-0.5 rounded border border-port-border text-gray-300 hover:border-port-accent/50"
          >
            Retry
          </button>
        </p>
      ) : enginesLoaded && cueEngineReason ? (
        <p className="text-xs text-port-warning">
          {musicEngineReadinessMessage(cueEngine, cueEngineReason)} You can still derive and edit cue prompts.
        </p>
      ) : null}

      {cues.length === 0 ? (
        <p className="text-sm text-gray-400 italic">
          No cues yet. Click <strong>Generate cues</strong> to derive them from the episode's beats.
        </p>
      ) : (
        <ul className="space-y-2">
          {cues.map((cue, i) => {
            const job = jobsByCue.get(i);
            const isRendering = renderingCues.has(i) || isAudioRenderActive(job?.status);
            const promptValue = cuePromptDrafts[i] !== undefined ? cuePromptDrafts[i] : (cue.prompt || '');
            const cuePromptSaving = savingCueIdxs.has(i);
            const placed = Number.isFinite(cue.startSec) && Number.isFinite(cue.endSec);
            const thisCueEngine = engineForCue(cue);
            const thisCueEngineReason = generatorUnavailableReason(thisCueEngine);
            const cueReadinessMessage = enginesLoaded && musicEngineReadinessMessage(thisCueEngine, thisCueEngineReason);
            return (
              <li key={cue.id || i} className="p-3 bg-port-bg border border-port-border rounded-lg">
                <div className="flex flex-col gap-3 @min-[32rem]/audio-stage:flex-row @min-[32rem]/audio-stage:items-start">
                  <span className="text-[10px] text-gray-500 font-mono pt-1.5 @min-[32rem]/audio-stage:w-8 @min-[32rem]/audio-stage:shrink-0">{i + 1}</span>
                  <div className="flex-1 min-w-0">
                    <div className="flex items-center gap-2 mb-1.5 flex-wrap">
                      <span className="text-xs uppercase tracking-wider text-port-accent font-medium [overflow-wrap:anywhere]">
                        {cue.label || `Cue ${i + 1}`}
                      </span>
                      {placed ? (
                        <span className="text-[10px] text-gray-500 font-mono" title="Timeline placement (seconds)">
                          {cue.startSec.toFixed(1)}s–{cue.endSec.toFixed(1)}s
                        </span>
                      ) : (
                        <span className="text-[10px] text-gray-600 italic" title="Placed onto the timeline at stitch time">
                          placed at stitch
                        </span>
                      )}
                      {cue.engine ? (
                        <span className="text-[10px] text-gray-600 font-mono">{cue.engine}</span>
                      ) : null}
                    </div>
                    <label htmlFor={`cue-prompt-${i}`} className="sr-only">Music prompt for cue {i + 1}</label>
                    <LimitedTextarea
                      id={`cue-prompt-${i}`}
                      value={promptValue}
                      onChange={(e) => setCuePromptDrafts((prev) => ({ ...prev, [i]: e.target.value }))}
                      onBlur={() => void handleCuePromptBlur(i)}
                      rows={2}
                      limit={CUE_PROMPT_LIMIT}
                      placeholder="e.g. warm ambient pads, slow build"
                      className="w-full px-2 py-1.5 bg-port-card border border-port-border rounded text-white text-sm"
                    />
                    {cueReadinessMessage && thisCueEngine !== cueEngine ? (
                      <p className="mt-1 text-xs text-port-warning">{cueReadinessMessage}</p>
                    ) : null}
                    {cue.trackFilename ? (
                      <CaptionedAudio
                        aria-label="Cue track audio"
                        controls
                        src={`/data/music/${encodeURIComponent(cue.trackFilename)}`}
                        captions={promptValue?.trim() || cue.prompt?.trim() || undefined}
                        className="mt-2 w-full max-w-md"
                      />
                    ) : null}
                  </div>
                  <div className="w-full flex flex-col gap-1.5 @min-[32rem]/audio-stage:w-28 @min-[32rem]/audio-stage:shrink-0">
                    <button
                      type="button"
                      onClick={() => handleRenderCue(i)}
                      disabled={isRendering || renderingAllCues || derivingCues || cuePromptSaving || !!thisCueEngineReason || !promptValue.trim() || isTextOverLimit(promptValue, CUE_PROMPT_LIMIT)}
                      title={generatorsError
                        ? "Couldn't check the music engine — Retry above"
                        : !enginesLoaded
                          ? 'Checking generator engine…'
                          : (cueReadinessMessage || (promptValue.trim() ? 'Render this cue as music' : 'Add a prompt first'))}
                      className="port-studio-btn port-studio-btn-primary gap-1"
                    >
                      {isRendering ? <Loader2 size={12} className="animate-spin" /> : <Sparkles size={12} />}
                      {cue.trackFilename ? 'Re-render' : 'Render'}
                    </button>
                    <AudioRenderProgress key={job?.id} job={job} />
                  </div>
                </div>
              </li>
            );
          })}
        </ul>
      )}
    </section>
  );
}
