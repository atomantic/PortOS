/**
 * Series-level FableLoom planning, intentionally separate from episode scene
 * graphs. One explicit save persists the whole ordered plan so moving a beat
 * and editing its copy cannot race as independent PATCH requests.
 */

import { useCallback, useEffect, useRef, useState } from 'react';
import { Link } from '../../lib/router/index.js';
import TabPills, { tabButtonId } from '../ui/TabPills';
import useDrawerTab from '../../hooks/useDrawerTab';
import { BrainCircuit, CheckCircle2, ChevronDown, ChevronUp, Compass, Film, Loader2, Map as MapIcon, Plus, Save, Send, Sparkles, Swords, Trash2, Users } from '../icons';
import ConfirmButtonPair from '../ui/ConfirmButtonPair';
import toast from '../ui/Toast';
import { FormField } from '../ui/FormField.jsx';
import UnsavedChangesConfirm from '../ui/UnsavedChangesConfirm.jsx';
import { DefaultModelRunsOn } from '../models/DefaultModelWidget';
import { useAsyncAction } from '../../hooks/useAsyncAction';
import { useConfirmDelete } from '../../hooks/useConfirmDelete';
import useFableLoomAiRun from '../../hooks/useFableLoomAiRun';
import useDefaultModel, { defaultModelSelection } from '../../hooks/useDefaultModel';
import useUnsavedChangesGuard from '../../hooks/useUnsavedChangesGuard';
import {
  feedbackLoomSeriesPlan,
  generateLoomSeriesPlan,
  reviewLoomSeriesPlan,
  reviewLoomTeleplay,
  updateLoom,
  validateLoomSeriesOutlines,
} from '../../services/apiFableLoom.js';
import { uuidv4 } from '../../lib/uuid.js';
import { fieldClass, labelClass } from './fieldStyles';
import LoomAiRunStatus from './LoomAiRunStatus';
import LoomEditorialAutomation from './LoomEditorialAutomation';
import { fableLoomPlotPointKind } from '../../../../server/lib/fableLoom/fableLoomOutline.js';
import CharacterEvolutionLens, { evolutionTextOverLimit } from '../character/CharacterEvolutionLens';
import SeriesDesignEditor from '../pipeline/arcCanvas/SeriesDesignEditor.jsx';
import { EVOLUTION_STAGES, isDeclaredEvolution } from '../../lib/characterEvolution.js';

const PLAN_SECTIONS = [
  { id: 'arc', label: 'Story arc', icon: MapIcon },
  { id: 'challenges', label: 'Plot & challenges', icon: Swords },
  { id: 'quests', label: 'Side quests', icon: Compass },
  { id: 'cast', label: 'Cast evolution', icon: Users },
  { id: 'episodes', label: 'Episode outlines', icon: Film },
  { id: 'editorial', label: 'AI editor', icon: BrainCircuit },
  { id: 'handoffs', label: 'Viewer handoffs', icon: Send },
];

const newItemId = (prefix) => `${prefix}-${uuidv4()}`;
const CHALLENGE_DESCRIPTION_TEMPLATE = 'SETUP: Establish the blockade and plant the clue. VIEWER DECISION LOOP: Offer 2–4 actionable options with escalating feedback. SUCCESS: Advance with an earned advantage. FAILURE: Continue with a visible cost. RECOVERY / PAYOFF: Converge without erasing the choice.';

const normalizeDeliveryOptions = (options) => ({
  overnightVoicemails: options?.overnightVoicemails === true,
  nextSeasonTeaser: options?.nextSeasonTeaser === true,
});

const normalizePlan = (plan) => ({
  seriesDesign: plan?.seriesDesign || null,
  storyArc: plan?.storyArc || '',
  plotPoints: Array.isArray(plan?.plotPoints)
    ? plan.plotPoints.map((item) => ({ ...item, kind: fableLoomPlotPointKind(item) }))
    : [],
  sideQuests: Array.isArray(plan?.sideQuests) ? plan.sideQuests : [],
  deliveryOptions: normalizeDeliveryOptions(plan?.deliveryOptions),
  interEpisodeVoicemails: Array.isArray(plan?.interEpisodeVoicemails)
    ? plan.interEpisodeVoicemails : [],
  nextSeasonTeaser: plan?.nextSeasonTeaser || null,
  // The OPTIONAL five-stage lens per cast member (#6440). Normalized to an
  // array so the draft round-trips it through the single seriesPlan save; the
  // save payload drops it again when empty (see planSavePayload).
  characterEvolutions: Array.isArray(plan?.characterEvolutions) ? plan.characterEvolutions : [],
});

/**
 * The plan body the save PATCH actually sends.
 *
 * Optional author-owned fields are OMITTED when nothing is authored, so a
 * legacy plan produces the same request body as before either field existed.
 * An absent key on this WHOLESALE-`seriesPlan` PATCH is itself the clear, so
 * removing the last lens or series brief persists as a clear rather than a
 * no-op.
 */
const planSavePayload = ({ characterEvolutions, seriesDesign, ...rest }) => ({
  ...rest,
  ...(characterEvolutions?.length ? { characterEvolutions } : {}),
  ...(seriesDesign?.mode ? { seriesDesign } : {}),
});

const episodeBoundaryKey = (fromEpisodeId, toEpisodeId) => `${fromEpisodeId}::${toEpisodeId}`;

const voicemailDraft = (fromEpisode, toEpisode, index) => ({
  id: newItemId('voicemail'),
  fromEpisodeId: fromEpisode.id,
  toEpisodeId: toEpisode.id,
  title: `Overnight voicemail: Episode ${fromEpisode.number || index + 1} → ${toEpisode.number || index + 2}`,
  transcript: '',
});

const withVoicemailDrafts = (plan, episodes) => {
  const current = new Map((plan.interEpisodeVoicemails || [])
    .filter((item) => item?.fromEpisodeId && item?.toEpisodeId)
    .map((item) => [episodeBoundaryKey(item.fromEpisodeId, item.toEpisodeId), item]));
  return episodes.slice(0, -1).map((fromEpisode, index) => {
    const toEpisode = episodes[index + 1];
    return current.get(episodeBoundaryKey(fromEpisode.id, toEpisode.id)) || voicemailDraft(fromEpisode, toEpisode, index);
  });
};

export default function LoomSeriesPlan({ loom, universe, onLoomUpdate }) {
  const [requestedSection, setSection] = useDrawerTab('section', 'arc', PLAN_SECTIONS.map(({ id }) => id));
  const [visitedSections, setVisitedSections] = useState(() => new Set([requestedSection]));
  useEffect(() => {
    setVisitedSections((prev) => (prev.has(requestedSection) ? prev : new Set(prev).add(requestedSection)));
  }, [requestedSection]);
  const sectionMounted = (id) => requestedSection === id || visitedSections.has(id);
  const contentRef = useRef(null);
  const [plan, setPlan] = useState(() => normalizePlan(loom.seriesPlan));
  const [dirty, setDirty] = useState(false);
  const revisionRef = useRef(0);
  const savedRevisionRef = useRef(0);
  const loomIdRef = useRef(loom.id);
  const routeGuard = useUnsavedChangesGuard(dirty);

  useEffect(() => {
    contentRef.current?.scrollTo?.({ top: 0 });
  }, [requestedSection]);

  useEffect(() => {
    if (loomIdRef.current !== loom.id) {
      loomIdRef.current = loom.id;
      revisionRef.current = 0;
      savedRevisionRef.current = 0;
      setPlan(normalizePlan(loom.seriesPlan));
      setDirty(false);
      return;
    }
    // A save response may arrive after the author has continued typing. Keep
    // that newer draft instead of replacing it with the just-saved snapshot.
    if (revisionRef.current > savedRevisionRef.current) {
      setDirty(true);
      return;
    }
    setPlan(normalizePlan(loom.seriesPlan));
    setDirty(false);
  }, [loom.id, loom.seriesPlan]);

  const changePlan = (updater) => {
    setPlan((current) => (typeof updater === 'function' ? updater(current) : updater));
    revisionRef.current += 1;
    setDirty(true);
  };

  const updateItem = (collection, id, patch) => changePlan((current) => ({
    ...current,
    [collection]: current[collection].map((item) => (item.id === id ? { ...item, ...patch } : item)),
  }));

  const removeItem = (collection, id) => changePlan((current) => ({
    ...current,
    [collection]: current[collection].filter((item) => item.id !== id),
  }));

  const moveItem = (collection, index, direction) => changePlan((current) => {
    const next = [...current[collection]];
    const target = index + direction;
    if (target < 0 || target >= next.length) return current;
    [next[index], next[target]] = [next[target], next[index]];
    return { ...current, [collection]: next };
  });

  const overLimit = plan.characterEvolutions.some(({ evolution }) => evolutionTextOverLimit(evolution));
  const [save, saving] = useAsyncAction(async () => {
    if (overLimit) return;
    const submittedRevision = revisionRef.current;
    const updated = await updateLoom(loom.id, { seriesPlan: planSavePayload(plan) }, { silent: true });
    savedRevisionRef.current = submittedRevision;
    onLoomUpdate(updated);
    setDirty(revisionRef.current > submittedRevision);
    toast.success('Series plan saved');
  }, { errorMessage: 'Could not save series plan' });

  // AI generation/feedback replaces the saved series plan as one server-owned
  // result. Make that response authoritative over any typing that happened
  // while the provider call was in flight; otherwise the revision guard would
  // keep the stale local plan on screen and a later Save would undo the AI run.
  const adoptServerPlan = useCallback((updated) => {
    revisionRef.current = 0;
    savedRevisionRef.current = 0;
    onLoomUpdate(updated);
  }, [onLoomUpdate]);

  const episodeOptions = loom.episodes.map((episode) => ({
    id: episode.id,
    label: `${episode.number}. ${episode.title || 'Untitled'}`,
  }));

  const discardAndExit = () => {
    setPlan(normalizePlan(loom.seriesPlan));
    setDirty(false);
    routeGuard.proceed();
  };

  return (
    <section className="flex min-h-0 flex-1 flex-col" aria-label="Series plan">
      <UnsavedChangesConfirm
        guard={routeGuard}
        when={!saving}
        question="Discard your unsaved series-plan changes?"
        label={`Discard unsaved changes to ${loom.name}`}
        onDiscard={discardAndExit}
      />
      <div className="shrink-0 border-b border-port-border bg-port-bg p-3 space-y-3">
        <div className="flex items-center justify-between gap-3">
          <div><h2 className="font-semibold">Series plan</h2><p className="text-xs text-port-text-muted">{dirty ? 'Unsaved changes' : 'All changes saved'}</p></div>
          <button type="button" onClick={save} disabled={!dirty || saving || overLimit} className="flex min-h-[44px] items-center gap-2 rounded bg-port-accent px-3 text-sm text-white disabled:opacity-50">
            {saving ? <Loader2 size={14} className="animate-spin" /> : <Save size={14} />}{saving ? 'Saving…' : 'Save plan'}
          </button>
        </div>
        <TabPills tabs={PLAN_SECTIONS} activeTab={requestedSection} onChange={setSection} mobileCompact ariaLabel="Series plan section" controlsIdPrefix="series-section" />
      </div>
      <div ref={contentRef} className="min-h-0 flex-1 overflow-y-auto p-4 md:p-6">
        <div className="max-w-5xl mx-auto">
          <div hidden={requestedSection !== 'arc'} role="tabpanel" aria-labelledby={tabButtonId('series-section', 'arc')} id="series-section-arc" tabIndex={-1} className="rounded-lg border border-port-border bg-port-card p-4 focus:outline-none">
            {sectionMounted('arc') && (
              <>
                <SeriesDesignEditor
                  value={plan.seriesDesign}
                  onChange={(seriesDesign) => changePlan((current) => ({ ...current, seriesDesign }))}
                />
                <FormField
                  label="Story arc"
                  hint="The beginning-to-end dramatic movement, central conflict, and intended resolution."
                  className="mt-4"
                  labelClassName={labelClass}
                >
                  <textarea
                    rows={7}
                    className={fieldClass}
                    value={plan.storyArc}
                    placeholder="What changes across the series, why it matters, and where the story lands…"
                    onChange={(event) => changePlan((current) => ({ ...current, storyArc: event.target.value }))}
                  />
                </FormField>
              </>
            )}
          </div>

          <div hidden={requestedSection !== 'challenges'} role="tabpanel" aria-labelledby={tabButtonId('series-section', 'challenges')} id="series-section-challenges" tabIndex={-1} className="focus:outline-none">
            {sectionMounted('challenges') && (
              <PlanCollection
                title="Plot points"
                description="Order tentpoles and playable challenges, then assign each one to the episode where it must appear."
                items={plan.plotPoints}
                episodes={episodeOptions}
                onAdd={() => changePlan((current) => ({ ...current, plotPoints: [...current.plotPoints, {
                  id: newItemId('plot'), kind: 'beat', title: '', description: '', episodeId: null,
                }] }))}
                onUpdate={(id, patch) => updateItem('plotPoints', id, patch)}
                onAddChallenge={() => changePlan((current) => ({ ...current, plotPoints: [...current.plotPoints, {
                  id: newItemId('plot'), kind: 'challenge', title: '', description: CHALLENGE_DESCRIPTION_TEMPLATE, episodeId: null,
                }] }))}
                onRemove={(id) => removeItem('plotPoints', id)}
                onMove={(index, direction) => moveItem('plotPoints', index, direction)}
              />
            )}
          </div>

          <div hidden={requestedSection !== 'quests'} role="tabpanel" aria-labelledby={tabButtonId('series-section', 'quests')} id="series-section-quests">
            {sectionMounted('quests') && (
              <PlanCollection
                title="Side quests"
                description="Track supporting threads without letting them disappear inside a single episode."
                items={plan.sideQuests}
                episodes={episodeOptions}
                sideQuests
                onAdd={() => changePlan((current) => ({ ...current, sideQuests: [...current.sideQuests, {
                  id: newItemId('quest'), title: '', description: '', status: 'idea', startEpisodeId: null, endEpisodeId: null,
                }] }))}
                onUpdate={(id, patch) => updateItem('sideQuests', id, patch)}
                onRemove={(id) => removeItem('sideQuests', id)}
                onMove={(index, direction) => moveItem('sideQuests', index, direction)}
              />
            )}
          </div>
          <div hidden={requestedSection !== 'cast'} role="tabpanel" aria-labelledby={tabButtonId('series-section', 'cast')} id="series-section-cast" tabIndex={-1} className="focus:outline-none">
            {sectionMounted('cast') && (
              <CastEvolutionPlan
                loom={loom}
                universe={universe}
                entries={plan.characterEvolutions}
                onChange={(characterEvolutions) => changePlan((current) => ({ ...current, characterEvolutions }))}
              />
            )}
          </div>

          <div hidden={requestedSection !== 'episodes'} role="tabpanel" aria-labelledby={tabButtonId('series-section', 'episodes')} id="series-section-episodes">
            {sectionMounted('episodes') && <EpisodeBeatReadiness loom={loom} />}
          </div>

          <div hidden={requestedSection !== 'editorial'} role="tabpanel" aria-labelledby={tabButtonId('series-section', 'editorial')} id="series-section-editorial" tabIndex={-1} className="focus:outline-none">
            {sectionMounted('editorial') && (
              <>
                <LoomEditorialAutomation loom={loom} dirty={dirty || saving} onLoomUpdate={adoptServerPlan} />
                <details className="mt-4 rounded border border-port-border p-3"><summary className="min-h-11 cursor-pointer">Manual AI plan tools</summary>
                  <SeriesAiEditor loom={loom} dirty={dirty || saving} onLoomUpdate={adoptServerPlan} />
                </details>
              </>
            )}
          </div>

          <div hidden={requestedSection !== 'handoffs'} role="tabpanel" aria-labelledby={tabButtonId('series-section', 'handoffs')} id="series-section-handoffs" tabIndex={-1} className="focus:outline-none">
            {sectionMounted('handoffs') && (
              <SeriesDeliveryPlan
                plan={plan}
                episodes={loom.episodes}
                onChange={changePlan}
              />
            )}
          </div>
        </div>
      </div>
    </section>
  );
}

function EpisodeBeatReadiness({ loom }) {
  const episodes = loom.episodes || [];
  const readyCount = episodes.filter((episode) => episode.storyOutline?.validation?.status === 'valid').length;
  const [validation, setValidation] = useState(null);

  useEffect(() => {
    setValidation(null);
  }, [loom.id, loom.updatedAt]);

  const [validateArc, validating] = useAsyncAction(async () => {
    const result = await validateLoomSeriesOutlines(loom.id, { silent: true });
    setValidation(result);
  }, { errorMessage: 'Full beat-arc validation failed' });

  const validationIssues = validation?.issues || [];
  const validationReady = validation?.stats?.ready === true;
  return (
    <section className="rounded-lg border border-port-accent/30 bg-port-accent/5 p-4 space-y-3" aria-label="Episode beat outlines">
      <div className="flex items-start justify-between gap-3">
        <div>
          <h3 className="font-semibold">Episode beat outlines</h3>
          <p className="mt-1 text-xs text-port-text-muted">
            Draft the full series as scene log-lines first. Open episodes in order, review each arc, and validate every outline before expanding any teleplay.
          </p>
        </div>
        <span className={`shrink-0 text-xs ${readyCount === episodes.length && episodes.length ? 'text-port-success' : 'text-port-warning'}`}>
          {readyCount}/{episodes.length} ready
        </span>
      </div>
      <div className="flex flex-wrap items-center gap-2">
        <button
          type="button"
          onClick={validateArc}
          disabled={validating || !episodes.length}
          className="flex items-center gap-1.5 rounded border border-port-accent px-3 py-2 text-xs text-port-accent hover:bg-port-accent/10 disabled:opacity-50"
        >
          {validating ? <Loader2 size={13} className="animate-spin" /> : <CheckCircle2 size={13} />}
          {validating ? 'Validating full beat arc…' : 'Validate full beat arc'}
        </button>
        {validation ? (
          <span className={`text-xs ${validationReady ? 'text-port-success' : 'text-port-error'}`} role="status">
            {validationReady ? 'Series beat arc is structurally ready' : `${validation.stats?.errorCount || validationIssues.length} blocking issue${(validation.stats?.errorCount || validationIssues.length) === 1 ? '' : 's'}`}
          </span>
        ) : null}
      </div>
      {episodes.length ? (
        <ol className="space-y-1.5">
          {episodes.map((episode) => {
            const status = episode.storyOutline?.validation?.status || 'missing';
            const statusClass = status === 'valid' ? 'text-port-success' : 'text-port-warning';
            return (
              <li key={episode.id} className="flex items-center justify-between gap-3 text-sm">
                <Link to={`/fableloom/${encodeURIComponent(loom.id)}/${encodeURIComponent(episode.id)}`} className="min-w-0 truncate text-port-accent hover:underline">
                  Episode {episode.number}: {episode.title || 'Untitled'}
                </Link>
                <span className={`shrink-0 text-xs ${statusClass}`}>{status}</span>
              </li>
            );
          })}
        </ol>
      ) : (
        <p className="text-xs text-port-warning">Add episodes before drafting the beat arc.</p>
      )}
      {validation && validationIssues.length ? (
        <div className="space-y-1.5 rounded border border-port-error/30 bg-port-error/5 p-3" aria-label="Full beat arc validation results">
          <p className="text-xs font-semibold text-port-error">Resolve these before expanding any teleplay:</p>
          <ul className="space-y-1 text-xs text-port-text-muted">
            {validationIssues.slice(0, 12).map((issue, index) => {
              const episode = episodes.find((candidate) => candidate.id === issue.episodeId);
              return (
                <li key={`${issue.code || 'issue'}-${issue.episodeId || 'series'}-${index}`}>
                  {episode ? (
                    <Link className="text-port-accent hover:underline" to={`/fableloom/${encodeURIComponent(loom.id)}/${encodeURIComponent(episode.id)}`}>
                      Episode {episode.number}
                    </Link>
                  ) : <span>Series</span>}
                  {': '}{issue.message}
                </li>
              );
            })}
          </ul>
          {validationIssues.length > 12 ? <p className="text-[11px] text-port-text-muted">Showing the first 12 issues.</p> : null}
        </div>
      ) : validation ? (
        <p className="text-xs text-port-success" role="status">Every episode outline and configured delivery handoff passes deterministic checks.</p>
      ) : null}
      {readyCount === episodes.length && episodes.length ? (
        <p className="text-xs text-port-success">The complete episode beat arc is ready for ordered teleplay expansion.</p>
      ) : (
        <p className="text-xs text-port-text-muted">The expansion gate also checks any configured overnight voicemail and finale teaser handoffs.</p>
      )}
    </section>
  );
}

function SeriesAiEditor({ loom, dirty, onLoomUpdate }) {
  const [feedback, setFeedback] = useState('');
  const [analysis, setAnalysis] = useState(null);
  const regenerateConfirm = useConfirmDelete();
  const reviewRun = useFableLoomAiRun();
  const teleplayReviewRun = useFableLoomAiRun();
  const generateRun = useFableLoomAiRun();
  const feedbackRun = useFableLoomAiRun();
  const defaultModel = useDefaultModel();
  const selection = defaultModelSelection(defaultModel);
  const routeBody = {
    ...(selection.providerId ? { providerId: selection.providerId } : {}),
    ...(selection.model ? { model: selection.model } : {}),
    ...(selection.effort ? { effort: selection.effort } : {}),
  };

  const [runReview, reviewing] = useAsyncAction(async () => {
    const operationId = reviewRun.begin();
    const result = await reviewLoomSeriesPlan(loom.id, { ...routeBody, operationId }, { silent: true })
      .catch((error) => { reviewRun.fail(error.message); throw error; });
    setAnalysis(result.analysis);
  }, { errorMessage: 'Series analysis failed' });

  const [generatePlan, generating] = useAsyncAction(async () => {
    const operationId = generateRun.begin();
    const result = await generateLoomSeriesPlan(loom.id, { ...routeBody, operationId }, { silent: true })
      .catch((error) => { generateRun.fail(error.message); throw error; });
    onLoomUpdate(result.loom);
    setAnalysis(null);
    toast.success('Full series plan drafted');
  }, { errorMessage: 'Series-plan drafting failed' });

  const [applyFeedback, applying] = useAsyncAction(async () => {
    const operationId = feedbackRun.begin();
    const result = await feedbackLoomSeriesPlan(loom.id, {
      feedback: feedback.trim(), ...routeBody, operationId,
    }, { silent: true }).catch((error) => { feedbackRun.fail(error.message); throw error; });
    onLoomUpdate(result.loom);
    setFeedback('');
    setAnalysis(null);
    toast.success(result.changes?.[0] || 'Series plan updated');
  }, { errorMessage: 'Series-plan feedback failed' });

  const [reviewTeleplay, reviewingTeleplay] = useAsyncAction(async () => {
    const operationId = teleplayReviewRun.begin();
    const result = await reviewLoomTeleplay(loom.id, { ...routeBody, operationId }, { silent: true })
      .catch((error) => { teleplayReviewRun.fail(error.message); throw error; });
    setTeleplayAnalysis(result.analysis);
  }, { errorMessage: 'Full teleplay review failed' });

  const [teleplayAnalysis, setTeleplayAnalysis] = useState(null);
  const fullTeleplayReady = loom.episodes.length > 0 && loom.episodes.every((episode) => episode.nodes?.length > 0);
  const busy = generating || reviewing || applying || reviewingTeleplay;
  const hasPlan = !!loom.seriesPlan?.storyArc?.trim()
    || !!loom.seriesPlan?.plotPoints?.length
    || !!loom.seriesPlan?.sideQuests?.length;
  const confirmRegeneration = () => {
    regenerateConfirm.cancelDelete();
    if (!dirty && !busy) generatePlan();
  };
  return (
    <div className="rounded-lg border border-port-border bg-port-card p-4 space-y-4">
      <div>
        <h3 className="font-semibold flex items-center gap-2"><BrainCircuit size={16} className="text-port-accent" /> AI outline editor</h3>
        <p className="text-xs text-port-text-muted mt-1">
          Draft, analyze, and edit the story arc, plot points, and side quests across the entire series.
        </p>
      </div>
      <DefaultModelRunsOn />
      {hasPlan && regenerateConfirm.isConfirming('series-plan') ? (
        <ConfirmButtonPair
          prompt="Replace the saved plan?"
          confirmText="Regenerate"
          confirmIcon={Sparkles}
          onConfirm={confirmRegeneration}
          onCancel={regenerateConfirm.cancelDelete}
          tone="warning"
          className="justify-end"
          largeTouchTargets
        />
      ) : (
        <button
          type="button"
          onClick={() => (hasPlan ? regenerateConfirm.requestDelete('series-plan') : generatePlan())}
          disabled={busy || dirty}
          className="flex items-center justify-center gap-2 w-full px-3 py-2 rounded bg-port-accent text-white text-sm disabled:opacity-50"
        >
          {generating ? <Loader2 size={14} className="animate-spin" /> : <Sparkles size={14} />}
          {generating ? 'Drafting full plan…' : hasPlan ? 'Regenerate full plan' : 'Draft full plan'}
        </button>
      )}
      <LoomAiRunStatus run={generateRun.run} />
      {hasPlan ? (
        <p className="text-xs text-port-text-muted">
          Regenerating replaces the saved arc, plot points, and side quests. Episode titles,
          synopses, scenes, and paths stay untouched.
        </p>
      ) : null}
      <div className="flex flex-wrap gap-2">
        <button
          type="button"
          onClick={runReview}
          disabled={busy || dirty}
          className="flex items-center gap-2 px-3 py-2 rounded border border-port-border text-sm hover:border-port-accent disabled:opacity-50"
        >
          {reviewing ? <Loader2 size={14} className="animate-spin" /> : <BrainCircuit size={14} />}
          {reviewing ? 'Analyzing…' : 'Analyze series'}
        </button>
        <button
          type="button"
          onClick={reviewTeleplay}
          disabled={busy || dirty || !fullTeleplayReady}
          className="flex items-center gap-2 px-3 py-2 rounded border border-port-border text-sm hover:border-port-accent disabled:opacity-50"
        >
          {reviewingTeleplay ? <Loader2 size={14} className="animate-spin" /> : <BrainCircuit size={14} />}
          {reviewingTeleplay ? 'Reviewing teleplay…' : 'Review full teleplay'}
        </button>
      </div>
      <LoomAiRunStatus run={reviewRun.run} />
      <LoomAiRunStatus run={teleplayReviewRun.run} />
      {!fullTeleplayReady ? <p className="text-xs text-port-text-muted">Expand every episode before reviewing the complete teleplay series.</p> : null}
      <FormField
        label="Edit outline & plot points"
        hint="Ask the AI to refine or restructure plot points, story beats, or side quests across the entire series."
        labelClassName={labelClass}
      >
        <textarea
          rows={4}
          className={fieldClass}
          value={feedback}
          placeholder="Describe how to revise the arc, plot points, or side quests across the series…"
          onChange={(event) => setFeedback(event.target.value)}
          disabled={busy}
        />
      </FormField>
      <button
        type="button"
        onClick={applyFeedback}
        disabled={busy || dirty || !feedback.trim()}
        className="flex items-center justify-center gap-2 w-full px-3 py-2 rounded bg-port-accent text-white text-sm disabled:opacity-50"
      >
        {applying ? <Loader2 size={14} className="animate-spin" /> : <Sparkles size={14} />}
        {applying ? 'Updating series plan…' : 'Apply guidance to plan'}
      </button>
      <LoomAiRunStatus run={feedbackRun.run} />
      {dirty ? <p className="text-xs text-port-warning">Save the plan before running AI so it reads the edits on screen.</p> : null}
      {analysis ? <SeriesAnalysis analysis={analysis} /> : null}
      {teleplayAnalysis ? <SeriesAnalysis title="Full teleplay review" analysis={teleplayAnalysis} /> : null}
    </div>
  );
}

function SeriesAnalysis({ analysis, title = 'Series analysis' }) {
  const groups = [
    ['Strengths', analysis.strengths],
    ['Story risks', analysis.risks],
    ['Recommended edits', analysis.recommendations],
  ];
  return (
    <div className="rounded border border-port-accent/30 bg-port-bg p-3 space-y-3" aria-live="polite">
      <h4 className="text-sm font-semibold">{title}</h4>
      {analysis.summary ? <p className="text-sm text-port-text-muted">{analysis.summary}</p> : null}
      {groups.map(([label, items]) => items?.length ? (
        <div key={label}>
          <h5 className="text-xs font-semibold uppercase tracking-wide text-port-text-muted">{label}</h5>
          <ul className="mt-1 space-y-1 text-sm list-disc pl-5">
            {items.map((item) => <li key={item}>{item}</li>)}
          </ul>
        </div>
      ) : null)}
    </div>
  );
}

function SeriesDeliveryPlan({ plan, episodes, onChange }) {
  const options = normalizeDeliveryOptions(plan.deliveryOptions);
  const boundaries = episodes.slice(0, -1).map((fromEpisode, index) => ({
    fromEpisode,
    toEpisode: episodes[index + 1],
  }));
  const voicemails = plan.interEpisodeVoicemails || [];
  const voicemailFor = (fromEpisodeId, toEpisodeId) => voicemails.find((item) => (
    item.fromEpisodeId === fromEpisodeId && item.toEpisodeId === toEpisodeId
  )) || null;
  const missingVoicemails = boundaries.filter(({ fromEpisode, toEpisode }) => {
    const item = voicemailFor(fromEpisode.id, toEpisode.id);
    return !item?.transcript?.trim();
  }).length;

  const toggle = (key, enabled) => onChange((current) => {
    const next = {
      ...current,
      deliveryOptions: { ...normalizeDeliveryOptions(current.deliveryOptions), [key]: enabled },
    };
    if (key === 'overnightVoicemails' && enabled) {
      next.interEpisodeVoicemails = withVoicemailDrafts(current, episodes);
    }
    if (key === 'nextSeasonTeaser' && enabled && !next.nextSeasonTeaser) {
      next.nextSeasonTeaser = { title: 'A signal beyond the corridor', transcript: '' };
    }
    return next;
  });

  // A boundary created after the toggle was enabled has no stored record yet; patch-or-insert so typing is never dropped.
  const updateVoicemail = (fromEpisode, toEpisode, patch) => onChange((current) => {
    const existing = current.interEpisodeVoicemails || [];
    const matches = (item) => item.fromEpisodeId === fromEpisode.id && item.toEpisodeId === toEpisode.id;
    if (existing.some(matches)) {
      return { ...current, interEpisodeVoicemails: existing.map((item) => (matches(item) ? { ...item, ...patch } : item)) };
    }
    const index = episodes.findIndex((episode) => episode.id === fromEpisode.id);
    return {
      ...current,
      interEpisodeVoicemails: [...existing, { ...voicemailDraft(fromEpisode, toEpisode, index), ...patch }],
    };
  });

  return (
    <section className="rounded-lg border border-port-border bg-port-card p-4 space-y-4" aria-label="Series delivery">
      <div>
        <h3 className="font-semibold">Viewer handoffs</h3>
        <p className="text-xs text-port-text-muted mt-1">
          Optional authored beats that carry the viewer from one episode to the next and leave the season looking forward.
        </p>
      </div>

      <label className="flex items-start gap-2 text-sm" htmlFor="series-delivery-overnight-voicemails">
        <input
          id="series-delivery-overnight-voicemails"
          type="checkbox"
          checked={options.overnightVoicemails}
          onChange={(event) => toggle('overnightVoicemails', event.target.checked)}
          className="mt-0.5"
        />
        <span>
          <span className="font-medium block">Overnight voicemail between episodes</span>
          <span className="text-xs text-port-text-muted">The protagonist leaves a personal handoff after each episode to motivate the next watch.</span>
        </span>
      </label>

      {options.overnightVoicemails && (
        <div className="space-y-3 pl-5 border-l-2 border-port-accent/30">
          {!boundaries.length ? (
            <p className="text-xs text-port-warning">Add a second episode to author the first overnight voicemail.</p>
          ) : boundaries.map(({ fromEpisode, toEpisode }) => {
            const item = voicemailFor(fromEpisode.id, toEpisode.id);
            return (
              <div key={episodeBoundaryKey(fromEpisode.id, toEpisode.id)} className="rounded border border-port-border p-3 space-y-3">
                <div className="text-xs font-medium text-port-text-muted">
                  Episode {fromEpisode.number} → Episode {toEpisode.number}
                </div>
                <FormField label="Voicemail title" labelClassName={labelClass}>
                  <input
                    className={fieldClass}
                    value={item?.title || ''}
                    onChange={(event) => updateVoicemail(fromEpisode, toEpisode, { title: event.target.value })}
                  />
                </FormField>
                <FormField
                  label="Voicemail transcript"
                  hint="Write what the protagonist says overnight. Voice rendering can be attached later without losing this authored text."
                  labelClassName={labelClass}
                >
                  <textarea
                    rows={4}
                    className={`${fieldClass} ${item?.transcript?.trim() ? '' : 'border-port-warning/60'}`}
                    value={item?.transcript || ''}
                    onChange={(event) => updateVoicemail(fromEpisode, toEpisode, { transcript: event.target.value })}
                    placeholder="I kept the receiver warm through the night…"
                  />
                </FormField>
              </div>
            );
          })}
          <p className={`text-xs ${missingVoicemails ? 'text-port-warning' : 'text-port-success'}`} role="status">
            {missingVoicemails
              ? `${missingVoicemails} voicemail${missingVoicemails === 1 ? '' : 's'} still needs a transcript.`
              : 'Every episode boundary has an authored voicemail.'}
          </p>
        </div>
      )}

      <label className="flex items-start gap-2 text-sm" htmlFor="series-delivery-next-season-teaser">
        <input
          id="series-delivery-next-season-teaser"
          type="checkbox"
          checked={options.nextSeasonTeaser}
          onChange={(event) => toggle('nextSeasonTeaser', event.target.checked)}
          className="mt-0.5"
        />
        <span>
          <span className="font-medium block">Next-season teaser after the finale</span>
          <span className="text-xs text-port-text-muted">Leave a final image-preview/player beat that opens the next season’s question.</span>
        </span>
      </label>

      {options.nextSeasonTeaser && (
        <div className="pl-5 border-l-2 border-port-accent/30 space-y-3">
          <FormField label="Teaser title" labelClassName={labelClass}>
            <input
              className={fieldClass}
              value={plan.nextSeasonTeaser?.title || ''}
              onChange={(event) => onChange((current) => ({
                ...current,
                nextSeasonTeaser: { ...(current.nextSeasonTeaser || {}), title: event.target.value },
              }))}
            />
          </FormField>
          <FormField
            label="Teaser / cliffhanger"
            hint="This plays after the final episode ending in the one-device walkthrough."
            labelClassName={labelClass}
          >
            <textarea
              rows={4}
              className={`${fieldClass} ${plan.nextSeasonTeaser?.transcript?.trim() ? '' : 'border-port-warning/60'}`}
              value={plan.nextSeasonTeaser?.transcript || ''}
              onChange={(event) => onChange((current) => ({
                ...current,
                nextSeasonTeaser: { ...(current.nextSeasonTeaser || {}), transcript: event.target.value },
              }))}
              placeholder="Beyond the frozen relay, something answers in the protagonist’s own voice…"
            />
          </FormField>
          <p className={`text-xs ${plan.nextSeasonTeaser?.transcript?.trim() ? 'text-port-success' : 'text-port-warning'}`} role="status">
            {plan.nextSeasonTeaser?.transcript?.trim() ? 'Next-season teaser authored.' : 'Teaser transcript still needs to be authored.'}
          </p>
        </div>
      )}
    </section>
  );
}

// Stable per-entry key. The canon `chr-` pointer is the identity the lens is
// stored under; a name-only entry (a peer that authored one before linking the
// cast) falls back to its name, and the index keeps two blanks distinct.
const castEntryKey = (entry, index) => entry.characterId || `name:${entry.characterName || index}`;

/**
 * "Cast evolution" — one OPTIONAL five-stage lens per cast member, stored in
 * `seriesPlan.characterEvolutions[]` and saved through the same single
 * `updateLoom({ seriesPlan })` request as every other plan section, so a lens
 * edit rides the existing dirty/unsaved-changes affordance instead of racing
 * its own PATCH.
 *
 * Cast members are PICKED from the linked universe, never invented here — the
 * lens links by canon `chr-` id and denormalizes the name only for display, so
 * a rename in the universe never orphans the lens. The universe-level
 * psychology profile rides along as read-only baseline context.
 */
function CastEvolutionPlan({ loom, universe, entries, onChange }) {
  const cast = Array.isArray(universe?.characters) ? universe.characters : [];
  // Open a just-added card so the lens is ready to author, the same affordance
  // PlanCollection gives a new plot point.
  const collectionRef = useRef(null);
  const previousKeys = useRef(new Set(entries.map(castEntryKey)));
  useEffect(() => {
    const keys = entries.map(castEntryKey);
    const added = keys.find((key) => !previousKeys.current.has(key));
    previousKeys.current = new Set(keys);
    if (!added) return;
    const row = Array.from(collectionRef.current?.querySelectorAll('[data-cast-entry]') || [])
      .find((element) => element.dataset.castEntry === added);
    if (row) row.open = true;
    row?.scrollIntoView?.({ block: 'nearest' });
  }, [entries]);
  const episodes = loom.episodes.map((episode) => ({
    id: episode.id,
    label: `${episode.number}. ${episode.title || 'Untitled'}`,
  }));
  // Outline scene keys resolve loom-wide (matching fableLoomEvolutionEvidenceRefs
  // on the server), so a key reused across two episodes is ONE anchor — dedupe
  // it rather than rendering two options that mean the same thing.
  const scenes = [];
  const seenSceneKeys = new Set();
  for (const episode of loom.episodes) {
    for (const scene of episode.storyOutline?.scenes || []) {
      if (!scene?.key || seenSceneKeys.has(scene.key)) continue;
      seenSceneKeys.add(scene.key);
      scenes.push({ id: scene.key, label: `${episode.number}. ${scene.key}`, episodeId: episode.id });
    }
  }
  const claimed = new Set(entries.map((entry) => entry.characterId).filter(Boolean));
  const available = cast.filter((character) => !claimed.has(character.id));

  const addCharacter = (characterId) => {
    const character = cast.find((candidate) => candidate.id === characterId);
    if (!character) return;
    onChange([...entries, { characterId: character.id, characterName: character.name || '', evolution: null }]);
  };
  const patchEntry = (index, evolution) => onChange(entries
    .map((entry, i) => (i === index ? { ...entry, evolution } : entry)));
  const removeEntry = (index) => onChange(entries.filter((_, i) => i !== index));
  const moveEntry = (index, direction) => {
    const next = [...entries];
    const target = index + direction;
    if (target < 0 || target >= next.length) return;
    [next[index], next[target]] = [next[target], next[index]];
    onChange(next);
  };

  return (
    <div ref={collectionRef} className="rounded-lg border border-port-border bg-port-card p-4 space-y-4">
      <div className="flex flex-col sm:flex-row items-start justify-between gap-3">
        <div>
          <h3 className="font-semibold">Cast evolution</h3>
          <p className="text-xs text-port-text-muted mt-1">
            The belief each cast member has under test, the pressure on it, and what their choices cause.
            Optional per character — an unset lens changes nothing about the plan.
          </p>
        </div>
        {available.length ? (
          <FormField label="Add cast member" labelClassName={labelClass} className="w-full sm:w-64 shrink-0">
            <select
              id="series-cast-add"
              className={fieldClass}
              value=""
              onChange={(event) => addCharacter(event.target.value)}
            >
              <option value="">Pick a character…</option>
              {available.map((character) => (
                <option key={character.id} value={character.id}>{character.name || character.id}</option>
              ))}
            </select>
          </FormField>
        ) : null}
      </div>

      {!cast.length ? (
        <p className="text-xs text-port-text-muted">
          {universe
            ? 'The linked universe has no cast yet. Add characters there to author their evolution here.'
            : 'Link a universe to this loom to pick the cast whose evolution you want to plan.'}
        </p>
      ) : null}

      {!entries.length ? (
        <p className="text-xs text-port-text-muted">No character evolution authored yet.</p>
      ) : entries.map((entry, index) => {
        const character = cast.find((candidate) => candidate.id === entry.characterId);
        const name = character?.name || entry.characterName || entry.characterId || 'Unnamed character';
        const authoredStages = entry.evolution?.stages?.length || 0;
        return (
          <details key={castEntryKey(entry, index)} data-cast-entry={castEntryKey(entry, index)} className="rounded border border-port-border p-3">
            <summary className="min-h-[44px] cursor-pointer text-sm leading-6">
              <span className="font-medium">{name}</span>
              <span className="ml-2 text-xs text-port-text-muted">
                {isDeclaredEvolution(entry.evolution) ? entry.evolution.outcome : 'outcome not declared'}
                {' · '}{authoredStages}/{EVOLUTION_STAGES.length} stages
              </span>
            </summary>
            <div className="space-y-3 pt-3">
              <div className="flex justify-end gap-1.5">
                <button type="button" aria-label={`Move ${name} up`} disabled={index === 0} onClick={() => moveEntry(index, -1)} className="min-h-[44px] min-w-[44px] inline-flex items-center justify-center p-1 text-port-text-muted hover:text-port-text disabled:opacity-30"><ChevronUp size={15} /></button>
                <button type="button" aria-label={`Move ${name} down`} disabled={index === entries.length - 1} onClick={() => moveEntry(index, 1)} className="min-h-[44px] min-w-[44px] inline-flex items-center justify-center p-1 text-port-text-muted hover:text-port-text disabled:opacity-30"><ChevronDown size={15} /></button>
                <button type="button" aria-label={`Remove ${name} evolution lens`} onClick={() => removeEntry(index)} className="min-h-[44px] min-w-[44px] inline-flex items-center justify-center p-1 text-port-text-muted hover:text-port-error"><Trash2 size={15} /></button>
              </div>
              <CharacterEvolutionLens
                idPrefix={`series-cast-${entry.characterId || index}`}
                host="fableLoom"
                evolution={entry.evolution}
                anchors={{ episodes, scenes }}
                psychology={character?.psychology}
                onChange={(evolution) => patchEntry(index, evolution)}
              />
            </div>
          </details>
        );
      })}
    </div>
  );
}

function PlanCollection({
  title, description, items, episodes, sideQuests = false,
  onAdd, onAddChallenge, onUpdate, onRemove, onMove,
}) {
  const collectionRef = useRef(null);
  const previousIds = useRef(new Set(items.map((item) => item.id)));
  useEffect(() => {
    const added = items.find((item) => !previousIds.current.has(item.id));
    previousIds.current = new Set(items.map((item) => item.id));
    if (!added) return;
    const row = Array.from(collectionRef.current?.querySelectorAll('[data-plan-item]') || [])
      .find((element) => element.dataset.planItem === added.id);
    if (row) row.open = true;
    row?.scrollIntoView?.({ block: 'nearest' });
    row?.querySelector('input')?.focus({ preventScroll: true });
  }, [items]);
  const challenges = sideQuests ? [] : items.filter((item) => fableLoomPlotPointKind(item) === 'challenge');
  const assignedChallenges = challenges.filter((item) => item.episodeId);
  return (
    <div ref={collectionRef} className="rounded-lg border border-port-border bg-port-card p-4 space-y-4">
      <div className="flex flex-col sm:flex-row items-start justify-between gap-3">
        <div>
          <h3 className="font-semibold">{title}</h3>
          <p className="text-xs text-port-text-muted mt-1">{description}</p>
        </div>
        <div className="flex shrink-0 flex-wrap justify-end gap-1.5">
          {onAddChallenge ? (
            <button type="button" onClick={onAddChallenge} className="flex items-center gap-1 rounded border border-port-accent px-2.5 py-1.5 text-xs text-port-accent hover:bg-port-accent/10">
              <Plus size={13} /> Challenge
            </button>
          ) : null}
          <button type="button" onClick={onAdd} className="flex items-center gap-1 rounded border border-port-border px-2.5 py-1.5 text-xs hover:border-port-accent">
            <Plus size={13} /> Add
          </button>
        </div>
      </div>

      {onAddChallenge && challenges.length ? (
        <p className={`text-xs ${assignedChallenges.length === challenges.length ? 'text-port-success' : 'text-port-warning'}`} role="status">
          {assignedChallenges.length}/{challenges.length} playable challenges mapped to episodes
        </p>
      ) : null}

      {!items.length ? (
        <button type="button" onClick={onAdd} className="w-full rounded border border-dashed border-port-border p-5 text-sm text-port-text-muted hover:border-port-accent hover:text-port-accent">
          Add the first {sideQuests ? 'side quest' : 'plot point'}
        </button>
      ) : items.map((item, index) => (
        <details key={item.id} data-plan-item={item.id} className="rounded border border-port-border p-3">
          <summary className="min-h-[44px] cursor-pointer text-sm leading-6">
            <span className="font-medium">{index + 1}. {item.title || (sideQuests ? 'New side quest' : 'New plot point')}</span>
            <span className="ml-2 text-xs text-port-text-muted">{episodes.find((episode) => episode.id === (sideQuests ? item.startEpisodeId : item.episodeId))?.label || 'Unassigned'}</span>
            {!sideQuests && fableLoomPlotPointKind(item) === 'challenge' ? <span className="ml-2 text-xs text-port-accent">Challenge</span> : null}
          </summary>
          <div className="space-y-3 pt-3">
          {!sideQuests && fableLoomPlotPointKind(item) === 'challenge' ? (
            <span className="inline-flex rounded bg-port-accent/10 px-2 py-0.5 text-[10px] font-medium uppercase tracking-wide text-port-accent">
              Playable challenge
            </span>
          ) : null}
          <div className="flex flex-wrap items-center gap-2">
            <span className="text-xs font-medium text-port-text-muted w-6">{index + 1}.</span>
            <input
              aria-label={`${title} ${index + 1} title`}
              className={`${fieldClass} min-w-0 flex-1 basis-40`}
              value={item.title}
              placeholder={sideQuests ? 'Side quest title' : 'Plot point title'}
              onChange={(event) => onUpdate(item.id, { title: event.target.value })}
            />
            <button type="button" aria-label={`Move ${title.toLowerCase()} ${index + 1} up`} disabled={index === 0} onClick={() => onMove(index, -1)} className="min-h-[44px] min-w-[44px] inline-flex items-center justify-center p-1 text-port-text-muted hover:text-port-text disabled:opacity-30"><ChevronUp size={15} /></button>
            <button type="button" aria-label={`Move ${title.toLowerCase()} ${index + 1} down`} disabled={index === items.length - 1} onClick={() => onMove(index, 1)} className="min-h-[44px] min-w-[44px] inline-flex items-center justify-center p-1 text-port-text-muted hover:text-port-text disabled:opacity-30"><ChevronDown size={15} /></button>
            <button type="button" aria-label={`Remove ${title.toLowerCase()} ${index + 1}`} onClick={() => onRemove(item.id)} className="min-h-[44px] min-w-[44px] inline-flex items-center justify-center p-1 text-port-text-muted hover:text-port-error"><Trash2 size={15} /></button>
          </div>
          <textarea
            aria-label={`${title} ${index + 1} description`}
            rows={3}
            className={fieldClass}
            value={item.description}
            placeholder="What happens, why it matters, and what it changes…"
            onChange={(event) => onUpdate(item.id, { description: event.target.value })}
          />
          {sideQuests ? (
            <div className="grid sm:grid-cols-3 gap-3">
              <PlanSelect label="Status" value={item.status} onChange={(status) => onUpdate(item.id, { status })} options={[
                { id: 'idea', label: 'Idea' }, { id: 'planned', label: 'Planned' },
                { id: 'active', label: 'Active' }, { id: 'resolved', label: 'Resolved' },
              ]} />
              <PlanSelect label="Starts" value={item.startEpisodeId || ''} onChange={(value) => onUpdate(item.id, { startEpisodeId: value || null })} options={episodes} emptyLabel="Unassigned" />
              <PlanSelect label="Ends" value={item.endEpisodeId || ''} onChange={(value) => onUpdate(item.id, { endEpisodeId: value || null })} options={episodes} emptyLabel="Unassigned" />
            </div>
          ) : (
            <PlanSelect label="Episode" value={item.episodeId || ''} onChange={(value) => onUpdate(item.id, { episodeId: value || null })} options={episodes} emptyLabel="Unassigned" />
          )}
          </div>
        </details>
      ))}
    </div>
  );
}

function PlanSelect({ label, value, options, emptyLabel, onChange }) {
  return (
    <FormField label={label} labelClassName={labelClass}>
      <select className={fieldClass} value={value} onChange={(event) => onChange(event.target.value)}>
        {emptyLabel ? <option value="">{emptyLabel}</option> : null}
        {options.map((option) => <option key={option.id} value={option.id}>{option.label}</option>)}
      </select>
    </FormField>
  );
}
