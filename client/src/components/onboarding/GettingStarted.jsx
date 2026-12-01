import { useEffect, useState } from 'react';
import { Link } from '../../lib/router/index.js';
import { useSocketResource } from '../../hooks/useSocketResource.js';
import { decideSetupRecipe, getGettingStarted } from '../../services/apiAppShell.js';
import { RecommendedLocalSteps } from '../providers/RecommendedLocalModelCard.jsx';

const EVENTS = ['onboarding:changed', 'providers:changed', 'provider-readiness:changed'];
const BUTTON = 'min-h-[44px] rounded-lg border border-port-border px-3 py-2 text-sm hover:border-port-accent disabled:opacity-50';
const labels = {
  configured: 'Configured', partly_set_up: 'Partly set up', not_set_up: 'Not set up',
  unavailable: 'Unavailable on this machine', check_unavailable: 'Check unavailable',
};
const read = ({ signal }) => getGettingStarted(false, { signal, silent: true, hostControlOptional: true });
export default function GettingStarted({ compact = false, onRecipes }) {
  const { data, error, refetch, updateData } = useSocketResource(read, { events: EVENTS });
  const [saving, setSaving] = useState(null);
  const [saveError, setSaveError] = useState(null);
  async function decide(id, decision) {
    setSaving(id);
    setSaveError(null);
    try {
      const choice = await decideSetupRecipe(id, decision, { silent: true });
      updateData(current => ({ ...current, recipes: current.recipes.map(row => row.id === id
        ? { ...row, decision: choice.decision, suggest: false } : row) }));
    } catch (err) {
      setSaveError(err.message);
    } finally {
      setSaving(null);
    }
  }
  useEffect(() => { if (data?.recipes) onRecipes?.(data.recipes); }, [data, onRecipes]);
  if (error?.code === 'HOST_CONTROL_FORBIDDEN') return null;
  const recipes = [...(data?.recipes || [])].sort((a, b) => Number(b.suggest) - Number(a.suggest));
  return <section aria-label="Getting started" className="space-y-3">
    {!compact && <h2 className="text-lg font-semibold">Getting started</h2>}
    {error && <div role="status">Could not refresh setup. <button type="button" className={BUTTON} onClick={refetch}>Retry</button></div>}
    {!data && !error && <p role="status">Checking this machine…</p>}
    {saveError && <p role="alert">{saveError}</p>}
    {recipes.map(recipe => {
      const skipped = recipe.decision === 'not_interested';
      const later = recipe.decision === 'remind_later';
      const open = recipe.decision === 'interested' || recipe.decision === 'reopen';
      const available = ['not_set_up', 'partly_set_up'].includes(recipe.state);
      if (compact && (skipped || recipe.state === 'unavailable')) return null;
      return <article key={recipe.id} className="min-w-0 space-y-2 rounded-xl border border-port-border bg-port-card p-4">
        <h3 className="font-semibold">{recipe.title}</h3>
        <p className="text-sm text-gray-400">{skipped ? 'Skipped' : later ? 'Remind later' : labels[recipe.state]}
          {recipe.id === 'local-coding' && data.local?.verification && !data.local.verification.running && ' · runtime stopped'}
        </p>
        {recipe.id === 'provider' && !skipped && <p className="text-sm">Use a subscription CLI, an API connection, or a local provider. <Link className="text-port-accent underline" to="/ai/presets">Open Providers</Link></p>}
        {recipe.state === 'check_unavailable' && <button type="button" className={BUTTON} onClick={refetch}>Retry check</button>}
        {recipe.id === 'local-coding' && !skipped && !later && data.local && (open || recipe.state === 'configured') && recipe.state !== 'check_unavailable' &&
          <RecommendedLocalSteps embedded configured={recipe.state === 'configured'} status={data.local} refetch={refetch} />}
        <div className="flex flex-wrap gap-2">
          {(skipped || later) && <button type="button" className={BUTTON} disabled={!!saving} onClick={() => decide(recipe.id, 'reopen')}>Reopen {recipe.title}</button>}
          {available && !skipped && !later && <>
            {!open && <button type="button" className={BUTTON} disabled={!!saving} onClick={() => decide(recipe.id, 'interested')}>Get started</button>}
            <button type="button" className={BUTTON} disabled={!!saving} onClick={() => decide(recipe.id, 'remind_later')}>Later</button>
            <button type="button" className={BUTTON} disabled={!!saving} onClick={() => decide(recipe.id, 'not_interested')}>Not interested</button>
          </>}
        </div>
      </article>;
    })}
    {compact && <Link to="/capabilities" className="inline-block text-port-accent underline">Open Setup for networking and all options</Link>}
  </section>;
}
