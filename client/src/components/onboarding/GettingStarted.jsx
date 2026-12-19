import { Suspense, useEffect, useId, useState } from 'react';
import { lazyWithReload } from '../../lib/lazyWithReload';
import { Link, useNavigate } from '../../lib/router/index.js';
import { useSocketResource } from '../../hooks/useSocketResource.js';
import { decideSetupRecipe, getGettingStarted, recordRecoveryCoverage } from '../../services/apiAppShell.js';
import { RecommendedLocalSteps } from '../providers/RecommendedLocalModelCard.jsx';
import { formatDate } from '../../lib/formatters.js';
import { CheckCircle2 } from '../icons';
import QuickStart from './QuickStart.jsx';

// The guided Voice setup is the same stateful VoiceTab the Voice settings page
// uses, so choices, installs and status stay owned by one implementation.
const VoiceTab = lazyWithReload(() => import('../settings/VoiceTab.jsx'));

const EVENTS = ['onboarding:changed', 'providers:changed', 'provider-readiness:changed', 'voice:config:changed'];
const BUTTON = 'min-h-[44px] rounded-lg border border-port-border px-3 py-2 text-sm hover:border-port-accent disabled:opacity-50';
const RECIPE_GRID = 'grid min-w-0 grid-cols-1 gap-3 lg:grid-cols-2';
const labels = {
  configured: 'Configured', partly_set_up: 'Partly set up', not_set_up: 'Not set up', ready_to_try: 'Ready to try',
  unavailable: 'Unavailable on this machine', check_unavailable: 'Check unavailable',
};
const INTERESTS = { health: 'Health', planning: 'Planning', communication: 'Communication', development: 'Development' };
const unresolved = recipe => ['not_set_up', 'partly_set_up'].includes(recipe.state);
const configuredRecipe = recipe => recipe.state === 'configured';
const skippedRecipe = recipe => recipe.decision === 'not_interested';
const matches = (recipe, query) => !query || [recipe.title, recipe.group, recipe.requirements, recipe.keywords, recipe.explore]
  .some(text => text?.toLowerCase().includes(query));
const read = ({ signal }) => getGettingStarted(false, { signal, silent: true, hostControlOptional: true });

const PORTOS_COVERAGE = {
  verified: lastRun => `PortOS snapshots: verified by the last successful run${lastRun ? ` on ${formatDate(lastRun)}` : ''}`,
  scheduled: () => 'PortOS snapshots: scheduled, not yet verified by a successful run',
  failed: () => 'PortOS snapshots: the last run failed',
  off: () => 'PortOS snapshots: off',
};
const EXTERNAL_LABELS = { 'time-machine': 'Time Machine', other: 'another backup tool' };

function RecoveryCoverage({ coverage, onSaved }) {
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState(null);
  async function record(kind) {
    setSaving(true);
    setError(null);
    try {
      await recordRecoveryCoverage(kind, { silent: true });
      onSaved();
    } catch (err) {
      setError(err.message);
    } finally {
      setSaving(false);
    }
  }
  const choices = coverage.platform === 'darwin'
    ? [['time-machine', 'I use Time Machine'], ['other', 'I use another backup tool'], ['none', 'No external backup']]
    : [['other', 'I use another backup tool'], ['none', 'Not now']];
  return <div className="space-y-2 text-sm">
    <ul className="space-y-1">
      <li>{PORTOS_COVERAGE[coverage.portos](coverage.lastSuccessfulRun)}{coverage.excludeCount > 0 && ` · ${coverage.excludeCount} excluded paths`}</li>
      <li>{coverage.external ? `External backup: you reported ${EXTERNAL_LABELS[coverage.externalKind]} (not verified by PortOS)`
        : coverage.externalKind === 'none' ? 'External backup: you reported none' : 'External backup: not recorded'}</li>
    </ul>
    <p className="text-gray-400">Restores and snapshot history stay in Backup settings. Nothing is restored from here.</p>
    <div className="flex flex-wrap gap-2">
      {choices.map(([kind, label]) => <button key={kind} type="button" className={BUTTON} disabled={saving}
        aria-pressed={coverage.externalKind === kind} onClick={() => record(kind)}>{label}</button>)}
    </div>
    {error && <p role="alert">{error}</p>}
  </div>;
}

function RecipeBody({ recipe, data, refetch, open, onCoverage }) {
  const navigate = useNavigate();
  if (recipe.id === 'provider') return <p className="text-sm">Use a subscription CLI, an API connection, or a local provider. <Link className="text-port-accent underline" to="/ai/presets">Open Providers</Link></p>;
  if (recipe.id === 'local-coding') {
    return data.local && (open || recipe.state === 'configured') && recipe.state !== 'check_unavailable'
      ? <RecommendedLocalSteps embedded configured={recipe.state === 'configured'} status={data.local} refetch={refetch} /> : null;
  }
  if (recipe.id === 'voice-call' && open) {
    return <Suspense fallback={<p role="status">Loading Voice setup…</p>}>
      <VoiceTab startGuided showCallLink={false} onCloseGuide={() => navigate('/settings/voice')} />
    </Suspense>;
  }
  if (recipe.id === 'recovery-plan' && recipe.coverage) return <RecoveryCoverage coverage={recipe.coverage} onSaved={onCoverage} />;
  return <>
    {recipe.id === 'federation' && <p className="text-sm">Pair only machines you own on your private network. Pairing does not turn on sharing, client access or GPU hosting; choose each one separately.</p>}
    {['calendar', 'messages'].includes(recipe.id) && <p className="text-sm">Connecting an account never imports history, sends messages or schedules agents by itself.</p>}
  </>;
}

function RecipeCard({ recipe, compact, data, refetch, saving, decide, onCoverage, markConfigured }) {
  const skipped = skippedRecipe(recipe);
  const later = recipe.decision === 'remind_later';
  const open = recipe.decision === 'interested' || recipe.decision === 'reopen';
  const available = unresolved(recipe);
  const checked = markConfigured && configuredRecipe(recipe);
  const preference = skipped ? 'Skipped' : later ? 'Remind later' : '';
  return <article className="min-w-0 space-y-2 rounded-xl border border-port-border bg-port-card p-4">
    <h3 className="flex items-center gap-2 font-semibold">
      {checked && <CheckCircle2 size={16} className="shrink-0 text-port-success" aria-hidden="true" />}
      {recipe.title}
    </h3>
    <p className="text-sm text-gray-400">{checked
      ? <><span className="text-port-success">Configured</span>{preference && ` · ${preference}`}</>
      : preference || labels[recipe.state]}
      {recipe.id === 'local-coding' && data.local?.verification && !data.local.verification.running && ' · runtime stopped'}
      {!skipped && recipe.detail && ` · ${recipe.detail}`}
    </p>
    {!compact && !skipped && recipe.requirements && <p className="text-xs text-gray-500">{recipe.requirements}</p>}
    {!skipped && !later && <RecipeBody recipe={recipe} data={data} refetch={refetch} open={open} onCoverage={onCoverage} />}
    {recipe.state === 'check_unavailable' && <button type="button" className={BUTTON} onClick={refetch}>Retry check</button>}
    <div className="flex flex-wrap gap-2">
      {(skipped || later) && <button type="button" className={BUTTON} disabled={!!saving} onClick={() => decide([recipe.id], 'reopen')}>Reopen {recipe.title}</button>}
      {available && !skipped && !later && <>
        {!open && <button type="button" className={BUTTON} disabled={!!saving} onClick={() => decide([recipe.id], 'interested')}>Get started</button>}
        <button type="button" className={BUTTON} disabled={!!saving} onClick={() => decide([recipe.id], 'remind_later')}>Later</button>
        <button type="button" className={BUTTON} disabled={!!saving} onClick={() => decide([recipe.id], 'not_interested')}>Not interested</button>
      </>}
      {!compact && !recipe.proactive && !skipped && recipe.state !== 'unavailable' && <Link className={`${BUTTON} inline-flex items-center`} to={recipe.route}>
        {recipe.guideLabel || (recipe.state === 'ready_to_try' ? `Try ${recipe.title}` : `Open ${recipe.title} settings`)}
      </Link>}
    </div>
  </article>;
}

export default function GettingStarted({ compact = false, onRecipes, showAccessError = false, groupConfigured = false, quickStart = false, onOpenSetup }) {
  const { data, error, refetch, updateData } = useSocketResource(read, { namespace: 'provider-readiness', events: EVENTS });
  const [saving, setSaving] = useState(null);
  const [saveError, setSaveError] = useState(null);
  const [query, setQuery] = useState('');
  const [interests, setInterests] = useState(() => new Set());
  const searchId = useId();
  async function decide(ids, decision) {
    setSaving(ids.join(','));
    setSaveError(null);
    // A category action is several writes; show each saved one even when another fails.
    const results = await Promise.allSettled(ids.map(id => decideSetupRecipe(id, decision, { silent: true })));
    const saved = Object.fromEntries(results.flatMap((result, index) => result.status === 'fulfilled' ? [[ids[index], result.value.decision]] : []));
    if (Object.keys(saved).length) {
      updateData(current => ({ ...current, recipes: current.recipes.map(row => row.id in saved
        ? { ...row, decision: saved[row.id], suggest: false } : row) }));
    }
    const failed = results.find(result => result.status === 'rejected');
    if (failed) setSaveError(failed.reason?.message || 'Could not save the setup choice');
    setSaving(null);
  }
  // Coverage changes the server-derived state, so read the recipe again.
  const onCoverage = () => refetch();
  useEffect(() => { if (data?.recipes) onRecipes?.(data.recipes); }, [data, onRecipes]);
  if (error?.code === 'HOST_CONTROL_FORBIDDEN') {
    return showAccessError ? <p role="alert">{error.message}</p> : null;
  }
  const needle = query.trim().toLowerCase();
  // The dashboard modal keeps to the recipes it presents; Setup lists all.
  const recipes = (data?.recipes || []).filter(recipe => (compact ? recipe.proactive
    : matches(recipe, needle) && (!recipe.explore || needle || interests.has(recipe.explore)
      || (groupConfigured && configuredRecipe(recipe)))))
    .sort((a, b) => Number(b.suggest) - Number(a.suggest));
  const card = recipe => <RecipeCard key={recipe.id} recipe={recipe} compact={compact} data={data} refetch={refetch}
    saving={saving} decide={decide} onCoverage={onCoverage} markConfigured={groupConfigured} />;
  const configured = groupConfigured ? recipes.filter(configuredRecipe) : [];
  const remaining = groupConfigured ? recipes.filter(recipe => !configuredRecipe(recipe)) : recipes;
  const groups = [...new Set(remaining.map(recipe => recipe.group))];
  const groupSection = group => {
    const rows = remaining.filter(recipe => recipe.group === group);
    // Category actions cover the whole category, not just the cards a search shows.
    const members = data.recipes.filter(recipe => recipe.group === group);
    const allSkipped = members.length > 1 && members.every(skippedRecipe);
    // Skipping a category records the guide preference for every card in it;
    // it never turns off something already configured.
    const skippable = members.filter(recipe => !skippedRecipe(recipe));
    return <section key={group} aria-label={group} className="space-y-2">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h3 className="text-base font-semibold">{group}{allSkipped ? ' — skipped' : ''}</h3>
        <div className="flex flex-wrap gap-2">
          {!members.some(recipe => recipe.proactive) && members.some(unresolved) && skippable.length > 0 && <button type="button" className={BUTTON} disabled={!!saving}
            onClick={() => decide(skippable.map(recipe => recipe.id), 'not_interested')}>Skip {group}</button>}
          {allSkipped && <button type="button" className={BUTTON} disabled={!!saving} onClick={() => decide(members.map(recipe => recipe.id), 'reopen')}>Reopen {group}</button>}
        </div>
      </div>
      <div className={RECIPE_GRID}>{rows.map(card)}</div>
    </section>;
  };
  const toggleInterest = interest => setInterests(current => {
    const next = new Set(current);
    if (!next.delete(interest)) next.add(interest);
    return next;
  });
  return <section aria-label="Getting started" className="space-y-3">
    {!compact && <h2 className="text-lg font-semibold">Getting started</h2>}
    {error && <div role="status">Could not refresh setup. <button type="button" className={BUTTON} onClick={refetch}>Retry</button></div>}
    {!data && !error && <p role="status">Checking this machine…</p>}
    {saveError && <p role="alert">{saveError}</p>}
    {quickStart && <QuickStart recipes={data?.recipes} onOpenSetup={onOpenSetup} />}
    {compact && !quickStart && recipes.filter(recipe => !skippedRecipe(recipe) && recipe.state !== 'unavailable').map(card)}
    {!compact && data && <>
      <div className="flex flex-wrap items-center gap-2">
        <label htmlFor={searchId} className="text-sm">Search setup</label>
        <input id={searchId} type="search" value={query} onChange={event => setQuery(event.target.value)}
          className="min-h-[44px] w-full max-w-sm rounded-lg border border-port-border bg-port-bg px-3 text-sm" placeholder="Voice, local models, automation…" />
      </div>
      {groupConfigured && remaining.length > 0 && <h3 className="text-base font-semibold">Set up or explore</h3>}
      {groups.filter(group => group !== 'Explore').map(groupSection)}
      <section aria-label="Explore more" className="space-y-2">
        <h3 className="text-base font-semibold">Explore more</h3>
        <p className="text-sm text-gray-400">Pick an interest or search to see related integrations. None of them is required.</p>
        <div className="flex flex-wrap gap-2">
          {Object.entries(INTERESTS).map(([interest, label]) => <button key={interest} type="button" className={BUTTON}
            aria-pressed={interests.has(interest)} onClick={() => toggleInterest(interest)}>{label}</button>)}
        </div>
        {groups.includes('Explore') && groupSection('Explore')}
      </section>
      {configured.length > 0 && <section aria-label="Already configured" className="space-y-2">
        <h3 className="text-base font-semibold">Already configured</h3>
        <div className={RECIPE_GRID}>{configured.map(card)}</div>
      </section>}
      {needle && !recipes.length && <p role="status">No setup options match “{query.trim()}”.</p>}
    </>}
    {compact && !quickStart && <Link to="/capabilities" className="inline-block text-port-accent underline">Open Setup for networking and all options</Link>}
  </section>;
}
