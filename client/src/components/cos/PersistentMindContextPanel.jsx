import { overMindLimit } from './MindInputCount.jsx';
import LimitedTextarea from '../ui/LimitedTextarea.jsx';
import { useEffect, useId, useState } from 'react';
import { MIND_CONTEXT_VIEWS } from './mindContextViews.js';
import { Brain, Eye, RefreshCw, Save } from '../icons';
import {
  updateCosConfig,
  getPersistentMindReflection,
  rehearseMindResponsibilities,
} from '../../services/apiAgents.js';
import { SkeletonLines, SkeletonRegion } from '../ui/Skeleton';
import { StackedCardsSkeleton } from '../ui/TabSkeleton';
import GuidedSteps from '../setup/GuidedSteps.jsx';
import Banner from '../ui/Banner';
import TabPills, { tabButtonId } from '../ui/TabPills';
import ToggleSwitch from '../ToggleSwitch';
import PersistentMindMaintainerControls from './PersistentMindMaintainerControls';
import PersistentMindContextBreakdown from './PersistentMindContextBreakdown';
import { Link } from '../../lib/router/index.js';
import { useSocketResource } from '../../hooks/useSocketResource';
import { formatCount, formatDateTime } from '../../lib/formatters';

const promptDraft = (data) => ({
  schemaVersion: data?.prompt?.schemaVersion || 1,
  identity: data?.prompt?.identity || '',
  instructions: data?.prompt?.instructions || '',
});

const playbookDraft = (data) => ({
  schemaVersion: data?.playbook?.schemaVersion || 1,
  mode: data?.playbook?.mode || 'default',
  customInstructions: data?.playbook?.customInstructions || '',
  ...(Array.isArray(data?.playbook?.responsibilities) && { responsibilities: data.playbook.responsibilities }),
});

const samePrompt = (first, second) => first.identity === second.identity && first.instructions === second.instructions;

const samePlaybook = (first, second) => first.mode === second.mode
  && first.customInstructions === second.customInstructions
  && first.responsibilities?.length === second.responsibilities?.length
  && !first.responsibilities?.some(id => !second.responsibilities?.includes(id));

const recoveryLabel = {
  pending: 'Recovery queued', in_progress: 'Recovery running', challenged: 'Recovery needs review',
  blocked: 'Recovery blocked', completed: 'Diagnosis completed', unverified: 'Could not check recovery', 'not-observed': 'No matching recovery observed',
};

function MindResponsibilities({ catalog, selected, saving, onChange, inheritsDefaults }) {
  const [preview, setPreview] = useState(null);
  const [busy, setBusy] = useState(false);
  async function rehearse() {
    setBusy(true);
    setPreview(null);
    try {
      setPreview(await rehearseMindResponsibilities({ silent: true }));
    } catch {
      setPreview({ status: 'unavailable' });
    } finally {
      setBusy(false);
    }
  }
  return <section className="space-y-3 rounded border border-port-border bg-port-card p-4" aria-label="Responsibilities">
    <div>
      <h3 className="text-sm font-semibold">Responsibilities</h3>
      <p className="text-xs text-port-text-muted">Choose what to include in wakes, then save the playbook. Tool grants and schedules are separate.</p>
    </div>
    {inheritsDefaults && <p className="text-xs text-port-text-muted">Existing maintenance inputs stay in place until you save a responsibility selection.</p>}
    {catalog.map(entry => {
      const enabled = selected.includes(entry.id);
      return <div key={entry.id} className="rounded border border-port-border p-3">
        <div className="flex flex-wrap items-start justify-between gap-2">
          <div className="min-w-0 flex-1">
            <h4 className="text-sm font-medium">{entry.label}</h4>
            <p className="mt-1 text-xs text-port-text-muted">{entry.evidence}</p>
            <p className="mt-1 text-xs text-port-text-muted">{entry.action}</p>
          </div>
          <ToggleSwitch size="sm" ariaLabel={entry.label} enabled={enabled} disabled={saving}
            onChange={() => onChange(enabled ? selected.filter(id => id !== entry.id) : [...selected, entry.id])} />
        </div>
      </div>;
    })}
    <button type="button" onClick={rehearse} disabled={busy}
      className="min-h-11 rounded border border-port-border px-3 text-sm hover:border-port-accent">
      {busy ? 'Checking schedules…' : 'Rehearse scheduled failures'}
    </button>
    {preview && <div aria-live="polite" className="space-y-2 text-sm">
      <p>Preview only. No wake, investigation, or retry was started.</p>
      {preview.status === 'not-granted' && <p>Grant PortOS read access to rehearse this responsibility.</p>}
      {preview.status === 'unavailable' && <p>Could not read the scheduler. Try the rehearsal again.</p>}
      {preview.status === 'available' && <>
        {preview.rows.length === 0 && <p>No unresolved failures were observed in this scope.</p>}
        {preview.partial && <p>Results are partial. Check Schedule for the full inventory.</p>}
        <ul className="space-y-2">
          {preview.rows.map(row => <li key={`${row.taskType}:${row.appId || 'global'}`} className="break-words rounded border border-port-border p-2">
            <div className="font-medium">{row.taskType} <span className="text-xs text-port-text-muted">· {row.appName || row.appId || 'Instance-wide'}</span></div>
            <div className="text-xs text-port-text-muted">{row.category} · {row.parked ? 'Parked' : 'Not parked'}{recoveryLabel[row.recovery] ? ` · ${recoveryLabel[row.recovery]}` : ''}</div>
            <p className="mt-1 text-xs">{row.disposition === 'stand-down' ? 'Schedule disabled; stand down.'
              : row.disposition === 'fix-pending' ? 'A fix is recorded; wait for the instance to update.'
              : ['pending', 'in_progress'].includes(row.recovery) ? 'Follow the existing recovery.'
              : ['blocked', 'challenged'].includes(row.recovery) ? 'Review the recovery blocker; don’t start another investigation.'
              : row.recovery === 'completed' ? 'Review the existing diagnosis; do not start another investigation.'
              : row.recovery === 'unverified' ? 'Verify ownership before proposing any action.'
              : 'Check recent outcomes and propose a next step.'}</p>
          </li>)}
        </ul>
      </>}
    </div>}
  </section>;
}

const harnessTone = (recommendation) => recommendation === 'recommended'
  ? 'success'
  : recommendation === 'unavailable' ? 'error' : 'info';

// `active` is false while the drawer shows another panel; the panel then stays mounted only for the role editor.
export default function PersistentMindContextPanel({ context, limits, view, onViewChange, onOpenTools, onAccessSaved, onOpenProfile, runtimeDetails, active = true }) {
  const { data, loading, error, refetch, updateData } = context;
  const [promptEdit, setPromptEdit] = useState(null);
  const [playbookEdit, setPlaybookEdit] = useState(null);
  const [unsavedRoleNotes, setUnsavedRoleNotes] = useState({});
  const [savingPlaybook, setSavingPlaybook] = useState(false);
  const [saving, setSaving] = useState(false);
  const [saveError, setSaveError] = useState(null);
  // The role editor stays mounted once shown so its unsaved draft survives switching to another view.
  const [roleVisited, setRoleVisited] = useState(view === 'role');
  // The identity draft is not guarded, so leaving the panel resets it, as before.
  useEffect(() => {
    if (!active) setPromptEdit(null);
  }, [active]);
  const savedPrompt = promptDraft(data);
  const savedPlaybook = playbookDraft(data);
  const draft = promptEdit ?? savedPrompt;
  const playbook = playbookEdit ?? savedPlaybook;
  const promptDirty = !samePrompt(draft, savedPrompt);
  const playbookDirty = !samePlaybook(playbook, savedPlaybook);
  const changePrompt = (next) => setPromptEdit(samePrompt(next, savedPrompt) ? null : next);
  const changePlaybook = (next) => setPlaybookEdit(samePlaybook(next, savedPlaybook) ? null : next);
  const playbookOverLimit = overMindLimit(playbook.customInstructions, limits?.playbook);
  const promptOverLimit = overMindLimit(draft.identity, limits?.identity) || overMindLimit(draft.instructions, limits?.instructions);
  const canSavePlaybook = data && playbookDirty && !savingPlaybook && !playbookOverLimit;
  const canSavePrompt = data && promptDirty && !saving && !promptOverLimit;
  const playbookOptions = data?.playbookCatalog || [];
  const roleGroup = useId();
  const panelPrefix = `mind-context-panel-${roleGroup}`;
  const roleLabels = {
    'development-maintainer': 'Maintain selected apps',
    'instance-operator': 'Run this PortOS instance',
    'portos-maintainer': 'PortOS Maintainer',
    'operations-briefing': 'Send an operations briefing',
    'continuous-play': 'Steward Eidoverse',
    default: 'Use my own instructions',
  };
  const roleOptions = playbookOptions.length ? playbookOptions : [{ id: playbook.mode, label: 'Current role' }];

  const savePlaybook = async () => {
    if (!canSavePlaybook) return;
    setSavingPlaybook(true);
    setSaveError(null);
    await updateCosConfig({ persistentMindPlaybook: playbook }, { silent: true })
      .then(async (saved) => {
        if (saved?.persistentMindPlaybook) {
          updateData((current) => current && { ...current, playbook: saved.persistentMindPlaybook });
        }
        await refetch();
        setPlaybookEdit((current) => current === playbookEdit ? null : current);
        setUnsavedRoleNotes({});
      })
      .catch((nextError) => setSaveError(nextError?.message || 'Could not save the playbook'))
      .finally(() => setSavingPlaybook(false));
  };

  const savePrompt = async () => {
    if (!canSavePrompt) return;
    setSaving(true);
    setSaveError(null);
    await updateCosConfig({ persistentMindPrompt: draft }, { silent: true })
      .then(async (saved) => {
        if (saved?.persistentMindPrompt) {
          updateData((current) => current && { ...current, prompt: saved.persistentMindPrompt });
        }
        await refetch();
        setPromptEdit((current) => current === promptEdit ? null : current);
      })
      .catch((nextError) => setSaveError(nextError?.message || 'Could not save the prompt'))
      .finally(() => setSaving(false));
  };

  if (loading && !data) return <StackedCardsSkeleton label="Loading mind context" cards={3} />;

  const roleView = view === 'role';
  if (roleView && !roleVisited) setRoleVisited(true);
  const dirty = roleView ? playbookDirty : promptDirty;
  const savingCurrent = roleView ? savingPlaybook : saving;
  const overLimit = roleView ? playbookOverLimit : promptOverLimit;

  return (
    <div className="space-y-4">
      {error && <Banner tone="error" title="Context unavailable">{error.message}</Banner>}
      {saveError && <Banner tone="error" title="Context changes could not be saved">{saveError}</Banner>}

      <TabPills
        variant="pills"
        tabs={MIND_CONTEXT_VIEWS}
        activeTab={view}
        onChange={onViewChange}
        ariaLabel="Mind context sections"
        mobileCompact
        mobileSelectId={`mind-context-sections-${roleGroup}`}
        controlsIdPrefix={panelPrefix}
      />

      <div id={`${panelPrefix}-${view}`} role="tabpanel" aria-labelledby={tabButtonId(panelPrefix, view)} className="space-y-4">
      {roleVisited && <div hidden={!roleView} className="space-y-4">
      <section className="rounded border border-port-border bg-port-card p-4" aria-labelledby="mind-playbook-heading">
        <h3 id="mind-playbook-heading" className="text-sm font-semibold text-port-text">What do you want Mind to do?</h3>
        <p className="mt-1 text-xs text-port-text-muted">Choose a role. Saving starts no wakes and grants no tools.</p>
        <fieldset className="mt-3 grid gap-2 sm:grid-cols-2" disabled={!data || savingPlaybook}>
          <legend className="sr-only">Operating playbook</legend>
          {roleOptions.map(entry => (
            <label key={entry.id} className={`flex min-h-11 cursor-pointer items-start gap-3 rounded-lg border p-3 ${playbook.mode === entry.id ? 'border-port-accent bg-port-accent/10' : 'border-port-border bg-port-bg'}`}>
              <input type="radio" name={roleGroup} value={entry.id} checked={playbook.mode === entry.id}
                onChange={() => {
                  setUnsavedRoleNotes(current => ({ ...current, [playbook.mode]: playbook.customInstructions }));
                  const saved = data?.playbook;
                  const notes = entry.id === saved?.mode ? saved.customInstructions : saved?.roleNotes?.[entry.id];
                  changePlaybook({ ...playbook, mode: entry.id, customInstructions: unsavedRoleNotes[entry.id] ?? notes ?? '',
                    ...(data?.responsibilitiesCatalog?.length && { responsibilities: entry.responsibilities || [] }),
                  });
                }} className="mt-1 accent-port-accent" />
              <span className="text-sm font-medium text-port-text">
                {roleLabels[entry.id] || entry.label}
                {entry.summary && <span className="mt-1 block text-xs font-normal text-port-text-muted">{entry.summary}</span>}
              </span>
            </label>
          ))}
        </fieldset>
        {playbook.mode === 'instance-operator' && <p className="mt-3 text-xs text-port-text-muted">
          This role sets priorities. Choose responsibilities below to add evidence. The Development maintainer role and tool grants are separate.
        </p>}
        <details className="mt-3 rounded-lg border border-port-border p-3" open={playbook.customInstructions ? true : undefined}>
          <summary className="cursor-pointer text-sm text-port-text">Advanced: extra playbook notes</summary>
          <p className="mt-2 text-xs text-port-text-muted">Notes apply only to the selected role. Leave blank to use that role’s built-in instructions.</p>
          <label className="mt-2 block text-xs font-medium text-port-text">
            Extra playbook notes
            <LimitedTextarea requireLimit limit={limits?.playbook} rows={4} disabled={savingPlaybook} value={playbook.customInstructions}
              onChange={(event) => changePlaybook({ ...playbook, customInstructions: event.target.value })}
              className="mt-1 w-full resize-y rounded border border-port-border bg-port-bg px-3 py-2 text-sm font-normal text-port-text" />
          </label>
        </details>
      </section>

      {data?.responsibilitiesCatalog?.length > 0 && <MindResponsibilities
        catalog={data.responsibilitiesCatalog} selected={playbook.responsibilities || []} saving={savingPlaybook}
        inheritsDefaults={!Array.isArray(playbook.responsibilities)}
        onChange={responsibilities => changePlaybook({ ...playbook, responsibilities })} />}

      <GuidedSteps label="Next steps for Mind" steps={[
        { id: 'profile', title: 'Choose a model and wake cadence', status: 'todo', statusLabel: 'Profile', detail: 'Pick when Mind wakes and which provider answers.' },
        { id: 'scope', title: 'Review scope and rehearse', status: 'todo', statusLabel: 'Preview', detail: 'For development maintenance, save the app scope and run the rehearsal below. It queues nothing.' },
        { id: 'permissions', title: 'Review access before turning it on', status: 'todo', statusLabel: 'Optional access', detail: 'Keep recommendations separate from permission to act. Start from the profile. Pause from the Mind header.' },
      ]} renderAction={step => step.id !== 'scope' && <button type="button"
        onClick={step.id === 'profile' ? onOpenProfile : onOpenTools}
        className="min-h-11 shrink-0 rounded-lg border border-port-border px-3 text-sm text-port-text">
        {step.id === 'profile' ? 'Open AI profile' : 'Review tools'}
      </button>} />
      <PersistentMindMaintainerControls onOpenTools={onOpenTools} onAccessSaved={onAccessSaved} />
      </div>}

      {view === 'identity' && (
      <section className="rounded border border-port-border bg-port-card p-4" aria-labelledby="mind-prompt-heading">
        <h3 id="mind-prompt-heading" className="text-sm font-semibold text-port-text">Identity and operating prompt</h3>
        <p className="mt-1 text-xs text-port-text-muted">These are injected verbatim on every wake. Saving changes context only; it never starts inference.</p>
        <div className="mt-3 grid gap-3 lg:grid-cols-2">
          <label className="text-xs font-medium text-port-text" htmlFor="persistent-mind-identity">
            Identity
            <LimitedTextarea requireLimit limit={limits?.identity} id="persistent-mind-identity" rows={7} value={draft.identity} onChange={(event) => changePrompt({ ...draft, identity: event.target.value })} className="mt-1 w-full resize-y rounded border border-port-border bg-port-bg px-3 py-2 text-sm font-normal text-port-text" />
          </label>
          <label className="text-xs font-medium text-port-text" htmlFor="persistent-mind-instructions">
            Operating instructions
            <LimitedTextarea requireLimit limit={limits?.instructions} id="persistent-mind-instructions" rows={7} value={draft.instructions} onChange={(event) => changePrompt({ ...draft, instructions: event.target.value })} className="mt-1 w-full resize-y rounded border border-port-border bg-port-bg px-3 py-2 text-sm font-normal text-port-text" />
          </label>
        </div>
      </section>

      )}

      {view === 'inspect' && active && <div className="space-y-4">
      {runtimeDetails}
      <MemoryReflection />
      <section className="rounded border border-port-border bg-port-card p-4" aria-labelledby="mind-architecture-heading">
        <div className="flex flex-wrap items-start justify-between gap-3">
          <div>
            <h3 id="mind-architecture-heading" className="flex items-center gap-2 text-sm font-semibold text-port-text">
              <Brain size={17} aria-hidden="true" /> How one wake works
            </h3>
            <p className="mt-1 text-xs text-port-text-muted">Every visible result is appended to the machine-local trajectory; the next wake receives a bounded projection of that same record.</p>
          </div>
          <button type="button" onClick={refetch} disabled={loading} className="flex items-center gap-2 rounded border border-port-border px-3 py-1.5 text-xs text-port-text disabled:opacity-50">
            <RefreshCw size={14} className={loading ? 'animate-spin' : ''} aria-hidden="true" /> Refresh
          </button>
        </div>
        <div className="mt-3 grid gap-2 text-xs sm:grid-cols-4">
          {[
            ['1 · Observe', 'Messages, annotations, and scheduled self-wakes enter one FIFO stream.'],
            ['2 · Assemble', 'Identity, instructions, curated memories, rollups, and recent events fill a bounded context.'],
            ['3 · Think', 'The exact pinned provider returns a visible working note, reply, durable memories, and optional follow-up.'],
            ['4 · Persist', 'The append-only trajectory becomes the source for chat, inspection, replay, and later context.'],
          ].map(([title, body]) => (
            <div key={title} className="rounded border border-port-border bg-port-bg/40 p-3">
              <p className="font-semibold text-port-text">{title}</p>
              <p className="mt-1 text-port-text-muted">{body}</p>
            </div>
          ))}
        </div>
      </section>

      {data?.harness && (
        <Banner tone={harnessTone(data.harness.recommendation)} title={`${data.harness.label} · ${data.harness.recommendation}`}>
          {data.harness.detail}
        </Banner>
      )}
      <PersistentMindContextBreakdown breakdown={data?.breakdown} />

      {data?.preview && <ContinuationNote note={data.preview.continuationNote} />}

      <section className="rounded border border-port-border bg-port-card p-4" aria-labelledby="mind-preview-heading">
        <h3 id="mind-preview-heading" className="flex items-center gap-2 text-sm font-semibold text-port-text"><Eye size={16} aria-hidden="true" /> Effective context preview</h3>
        <p className="mt-1 text-xs text-port-text-muted">
          This is the actual bounded text projection used on the next wake: {formatCount(data?.preview?.chars)} characters, about {formatCount(data?.preview?.approximateTokens)} tokens, summary cache {data?.preview?.summaryState || 'unknown'}.
        </p>
        <pre className="mt-3 max-h-[34rem] overflow-auto whitespace-pre-wrap break-words rounded border border-port-border bg-port-bg p-3 text-xs text-port-text">{data?.preview?.text || 'No context available.'}</pre>
        <details className="mt-3 rounded border border-port-border p-3">
          <summary className="cursor-pointer text-xs font-semibold text-port-text">Derived rollups ({data?.rollups?.length || 0})</summary>
          <p className="mt-2 text-xs text-port-text-muted">Rollups are read-only cached projections with provider/model provenance. Edit the source conversation or curated memories, not derived history.</p>
          <div className="mt-2 space-y-2">
            {(data?.rollups || []).map((rollup) => (
              <div key={rollup.id} className="rounded bg-port-bg/50 p-2 text-xs">
                <p className="font-mono text-port-text-muted">events {rollup.source.fromSequence}–{rollup.source.toSequence} · {rollup.provenance.providerId || 'unknown'}/{rollup.provenance.model || 'default'} · prompt v{rollup.provenance.promptVersion}</p>
                <p className="mt-1 whitespace-pre-wrap text-port-text">{rollup.summary || rollup.error || rollup.status}</p>
              </div>
            ))}
          </div>
        </details>
      </section>
      </div>}
      {view !== 'inspect' && (
        <div className={`${dirty ? 'sticky bottom-0 z-10 ' : ''}flex flex-wrap items-center justify-end gap-x-3 gap-y-1 rounded border border-port-border bg-port-card p-2`}>
          <p role="status" className="mr-auto text-xs text-port-text-muted">{dirty ? 'Unsaved changes' : ''}</p>
          <button type="button" onClick={roleView ? savePlaybook : savePrompt} disabled={!(roleView ? canSavePlaybook : canSavePrompt)}
            title={overLimit ? 'Text exceeds the limit or limits are unavailable' : undefined}
            className="port-btn port-btn-primary flex min-h-11 gap-2">
            <Save size={14} aria-hidden="true" /> {savingCurrent ? 'Saving…' : roleView ? 'Save playbook' : 'Save prompt'}
          </button>
        </div>
      )}
      </div>
    </div>
  );
}

function ContinuationNote({ note }) {
  const provenance = note?.provenance;
  const hasNote = typeof note?.content === 'string';
  return (
    <section className="rounded border border-port-border bg-port-card p-4" aria-labelledby="mind-continuation-heading">
      <h3 id="mind-continuation-heading" className="text-sm font-semibold text-port-text">Continuation note</h3>
      <p className="mt-1 text-xs text-port-text-muted">The mind's own note to its next wake, kept word for word across compaction and provider changes. Only the mind can change it; earlier wording stays in the memory's history.</p>
      {!hasNote && <p className="mt-2 text-xs text-port-text-muted">The mind has not left a continuation note.</p>}
      {hasNote && <div className="mt-3 space-y-2 text-xs text-port-text">
        <p className="text-port-text-muted">
          {provenance
            ? `Written by the mind · ${provenance.providerId || 'unknown'} / ${provenance.model || 'default'} · ${formatDateTime(provenance.at)} · turn ${provenance.turnId || 'unknown'}`
            : `Author unknown: no retained runtime event attests this wording · last changed ${note.updatedAt ? formatDateTime(note.updatedAt) : 'at an unknown time'}`}
          {` · version ${note.version}`}
        </p>
        {note.state === 'omitted-budget' && <Banner tone="warning" title="Omitted from this context">The note does not fit this context budget, so the wake is told it was omitted instead of receiving part of it. The stored note is unchanged.</Banner>}
        <pre className="max-h-64 overflow-auto whitespace-pre-wrap break-words rounded border border-port-border p-3">{note.content}</pre>
        <Link className="inline-block text-port-accent underline" to={`/cos/memory/${encodeURIComponent(note.memoryId)}`}>Memory and version history</Link>
      </div>}
    </section>
  );
}

const REFLECTION_EVENTS = ['cos:memory:created', 'cos:memory:updated', 'cos:memory:deleted', 'cos:config:changed', 'cos:mind:event'];

function MemoryReflection() {
  const { data, loading, error, refetch } = useSocketResource(async ({ signal }) => {
    return getPersistentMindReflection({ signal, silent: true });
  }, {
    namespace: 'cos',
    events: REFLECTION_EVENTS,
    matchesEvent: (payload, event) => event !== 'cos:mind:event' || Boolean(payload?.data?.memoryReview?.memoryId),
  });
  const sources = [data?.source, data?.inspected].filter((source, index, all) => source && all.findIndex(item => item?.id === source.id) === index);
  return (
    <section className="rounded border border-port-border bg-port-card p-4" aria-labelledby="mind-reflection-heading">
      <h3 id="mind-reflection-heading" className="text-sm font-semibold text-port-text">Memory reflection</h3>
      <p className="mt-1 text-xs text-port-text-muted">An optional invitation during an authorized wake. Only the mind can review or retire this source here; ignoring it changes nothing.</p>
      {loading && !data ? (
        <SkeletonRegion label="Loading reflection" className="mt-2">
          <SkeletonLines tone="border" widths={['w-2/3', 'w-1/2']} heightClass="h-3.5" />
        </SkeletonRegion>
      ) : null}
      {(error || data?.state === 'unavailable') && <Banner tone="error" title="Reflection unavailable">The memory store could not be inspected. <button type="button" onClick={refetch} className="rounded border border-port-border px-3 py-1.5">Retry</button></Banner>}
      {data?.state === 'disabled' && <p className="mt-2 text-xs text-port-text-muted">Memory management is not granted.</p>}
      {data?.state === 'empty' && sources.length === 0 && <p className="mt-2 text-xs text-port-text-muted">No eligible memory awaiting reflection.</p>}
      {sources.map(source => {
        const review = source.lastReview?.outcomes?.[source.lastReview.latestVerdict];
        const currentReview = review?.expectedVersion === (source.version ?? 1);
        return <div key={source.id} className="mt-3 space-y-2 text-xs text-port-text">
        <p>{currentReview ? `Settled · ${review.verdict}` : source.status === 'active' && source.protection === 'standard' ? 'Pending · optional' : 'Source changed · no longer eligible'} · version {source.version ?? 1}</p>
        <Link className="text-port-accent underline" to={`/cos/memory/${encodeURIComponent(source.id)}`}>Source memory</Link>
        <pre className="max-h-64 overflow-auto whitespace-pre-wrap break-words rounded border border-port-border p-3">{source.content}</pre>
        {review && <div className="space-y-2">
          <p className="text-port-text-muted">{review.providerId} / {review.model} · {formatDateTime(review.reviewedAt)} · turn {review.turnId || 'unknown'}{!currentReview ? ' · previous source version' : ''}</p>
          {review.rationale && <p className="whitespace-pre-wrap break-words">{review.rationale}</p>}
          {review.lessonId && <Link className="inline-block text-port-accent underline" to={`/cos/memory/${encodeURIComponent(review.lessonId)}`}>Linked lesson</Link>}
          {review.lesson && <p className="whitespace-pre-wrap break-words">{review.lesson}</p>}
        </div>}
      </div>;
      })}
    </section>
  );
}
