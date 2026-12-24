import useListResource from '../../../../hooks/useListResource';
import { listCodeAnimationTasks } from '../../../../services/apiCodeAnimation';
import { CODE_ANIMATION_BENCHMARK_DURATIONS, CODE_ANIMATION_FIXED_BENCHMARK_ID } from '../../../../../../server/lib/codeAnimation/benchmarkParams.js';
import ListLoadError from '../../../ui/ListLoadError';
import TaskSettingSelect from './TaskSettingSelect';

const loadBriefs = () => listCodeAnimationTasks({ silent: true }).then(({ tasks }) => tasks);

/** Settings of the scheduled Last Resort benchmark: which brief, at which length. */
export default function BenchmarkTaskSettings({ settings, providerId, onChange }) {
  const { taskId = CODE_ANIMATION_FIXED_BENCHMARK_ID, durationSec, models, routes } = settings ?? {};
  const { items: briefs, state, error, retry } = useListResource(loadBriefs);
  const brief = briefs.find(({ id }) => id === taskId);
  const briefGone = state === 'ready' && !brief;
  const durations = brief?.durations ?? CODE_ANIMATION_BENCHMARK_DURATIONS;
  // A brief of your own runs at its own length, whatever length was saved before.
  const seconds = brief?.custom ? brief.defaultDurationSec : durationSec ?? brief?.defaultDurationSec ?? durations[0];

  const chooseBrief = (id) => onChange((saved) => {
    const next = briefs.find((item) => item.id === id);
    const { durationSec: savedLength, seed, ...rest } = saved;
    return {
      ...rest, taskId: id,
      ...(!next?.custom && next?.durations.includes(savedLength) ? { durationSec: savedLength } : {}),
      // The server refuses a seed beside a brief that takes none.
      ...(seed && next?.acceptsSeed ? { seed } : {}),
    };
  });

  const hasTarget = Boolean(providerId || models?.length || routes?.length);
  return (
    <section aria-label="Benchmark settings" className="space-y-3">
      <TaskSettingSelect id="benchmark-task-brief" label="Brief" value={taskId}
        options={briefs.map(({ id, label }) => [id, label])}
        missingText={briefGone ? 'Saved brief (unavailable)' : 'Saved brief'}
        onChange={chooseBrief} />
      {state === 'error' && <ListLoadError what="benchmark briefs" error={error} onRetry={retry} />}
      <TaskSettingSelect id="benchmark-task-seconds" label="Seconds" value={String(seconds)}
        options={durations.map((length) => [String(length), String(length)])}
        onChange={(value) => onChange((saved) => ({ ...saved, taskId, durationSec: Number(value) }))} />
      {briefGone ? <p role="status" className="text-xs text-port-warning">The saved brief no longer exists, so a run does nothing. Choose another one.</p>
        : !hasTarget ? <p className="text-xs text-port-warning">Choose a provider above. Until then a run does nothing.</p>
        : <p className="text-xs text-port-text-muted">Next run: {brief?.label ?? 'the saved brief'}, {seconds} seconds.</p>}
    </section>
  );
}
