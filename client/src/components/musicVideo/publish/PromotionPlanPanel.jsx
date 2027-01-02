import { inputXsFullClass as inputCls } from '../controlClasses.js';
import { useCallback, useState } from 'react';
import { Link } from '../../../lib/router/index.js';
import { CalendarClock, Sparkles } from '../../icons';
import useDefaultModel, { defaultModelSelection } from '../../../hooks/useDefaultModel';
import { pickedSelection } from '../../../lib/providers/providerModels';
import { DefaultModelRunsOn } from '../../models/DefaultModelWidget';
import { getMusicVideoPromotionPlan, planMusicVideoPromotion, previewMusicVideoPromotionPlan } from '../../../services/apiMusicVideo.js';
import { formatWeekdayTime } from '../../../lib/formatters.js';
import useListResource from '../../../hooks/useListResource.js';
import ListLoadError from '../../ui/ListLoadError.jsx';
import PublishCard from './PublishCard.jsx';
import PromptPreview from './PromptPreview.jsx';

const DAY_CHOICES = [3, 7, 14];

/**
 * Promotion plan: one provider call, asked for here, turns the release into a
 * few dated steps only the artist can take (post a clip, answer replies, join
 * the conversations their audience is having), each with explicit
 * instructions and the exact text to paste. The steps land in Review Hub ›
 * Actions and send a notification when due; PortOS never posts anything.
 */
function PromotionPlanBody({ project }) {
  const projectId = project?.id;
  const [goal, setGoal] = useState('');
  const [audience, setAudience] = useState('');
  const [days, setDays] = useState(7);
  const [planning, setPlanning] = useState(false);
  const defaultModel = useDefaultModel();
  const selection = defaultModelSelection(defaultModel);

  const fetchSteps = useCallback(
    () => getMusicVideoPromotionPlan(projectId, { silent: true }).then((res) => res?.steps || []),
    [projectId],
  );
  const { items: steps, state, error, retry, setItems: setSteps } = useListResource(fetchSteps, { enabled: !!projectId });

  // The preview route takes the plan's own body, minus the provider choice.
  const planInput = {
    ...(goal.trim() ? { goal: goal.trim() } : {}),
    ...(audience.trim() ? { audience: audience.trim() } : {}),
    days,
  };
  const plan = () => {
    if (planning || !projectId || state !== 'ready') return;
    setPlanning(true);
    planMusicVideoPromotion(projectId, {
      ...pickedSelection(selection),
      ...planInput,
    }, ...project?.filmVersion ? [{ headers: { 'x-portos-release-render': project.renderHistoryId } }] : [])
      .then((res) => { if (res?.created) setSteps(res.created); })
      .catch(() => {})
      .finally(() => setPlanning(false));
  };

  const idFor = (name) => `mv-promo-${name}`;
  return (
    <>
      <p className="text-port-text-muted">Schedules the steps only you can take, with the text ready to paste. Each one shows up in <Link to="/review" className="text-port-accent underline">Actions</Link> and notifies you when it&apos;s time. Planning again replaces the open steps.</p>
      <div className="grid gap-2 sm:grid-cols-2">
        <label htmlFor={idFor('goal')} className="space-y-1">
          <span className="text-port-text-muted">What you want (optional)</span>
          <input id={idFor('goal')} value={goal} maxLength={1500} onChange={(e) => setGoal(e.target.value)}
            placeholder="More people seeing it, more followers" className={inputCls} />
        </label>
        <label htmlFor={idFor('audience')} className="space-y-1">
          <span className="text-port-text-muted">Who to reach (optional)</span>
          <input id={idFor('audience')} value={audience} maxLength={1000} onChange={(e) => setAudience(e.target.value)}
            placeholder="People into AI consciousness" className={inputCls} />
        </label>
      </div>
      <PromptPreview summary="What Plan promotion will send" inputKey={JSON.stringify(planInput)} disabled={!projectId}
        load={(options) => previewMusicVideoPromotionPlan(projectId, planInput, options)} />
      <div className="flex flex-wrap items-end gap-2">
        <label htmlFor={idFor('days')} className="space-y-1">
          <span className="block text-port-text-muted">Over</span>
          <select id={idFor('days')} value={days} onChange={(e) => setDays(Number(e.target.value))} className={inputCls}>
            {DAY_CHOICES.map((n) => <option key={n} value={n}>{n} days</option>)}
          </select>
        </label>
        <DefaultModelRunsOn />
        <button type="button" onClick={plan} disabled={planning || !projectId || state !== 'ready'}
          className="port-btn port-btn-tint flex items-center gap-1 disabled:opacity-50 rounded px-2 py-1.5 text-xs min-h-[44px] pointer-fine:sm:min-h-0">
          <Sparkles size={13} /> {planning ? 'Planning…' : (steps.length ? 'Plan again' : 'Plan promotion')}
        </button>
      </div>
      {state === 'error' && <ListLoadError what="the scheduled steps" error={error} onRetry={retry} />}
      {steps.length > 0 && (
        <ol aria-label="Scheduled steps" className="space-y-1">
          {steps.map((step) => (
            <li key={step.id} className="flex flex-wrap items-baseline gap-x-2">
              <span className="text-port-text-muted whitespace-nowrap">{formatWeekdayTime(step.dueAt)}</span>
              <Link to={`/brain/threads?thread=${encodeURIComponent(step.id)}`} className="text-port-accent underline min-w-0 break-words">{step.title}</Link>
            </li>
          ))}
        </ol>
      )}
    </>
  );
}

/** Loads the plan only once the card has been opened, so a folded card makes no request. */
export default function PromotionPlanPanel({ project, defaultOpen = true }) {
  return (
    <PublishCard projectId={project?.id} cardId="promotion" label="Promotion plan" icon={CalendarClock} defaultOpen={defaultOpen} lazy>
      <PromotionPlanBody project={project} />
    </PublishCard>
  );
}
