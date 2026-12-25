// Today's Brain question, then every active project nobody has touched for 60 days with the same one-click answers.

import { Link } from '../../../lib/router/index.js';
import { useSocketResource } from '../../../hooks/useSocketResource';
import useSwapFocus from '../../../hooks/useSwapFocus.js';
import { formatCount } from '../../../lib/formatters';
import { getBrainQuestion } from '../../../services/apiBrain.js';
import { StackedCardsSkeleton } from '../../ui/TabSkeleton';
import ListLoadError from '../../ui/ListLoadError';
import BrainQuestionCard from '../BrainQuestionCard';
import QuestionActions from '../QuestionActions';

const EVENTS = ['review:queue:changed', 'brain:threads:changed', 'goals:changed', 'brain:changed'];
const ASKED_ABOUT = new Set(['ideas', 'projects']);
const matchesEvent = (payload, event) => event !== 'brain:changed' || ASKED_ABOUT.has(payload?.type);
const readQuestion = ({ signal }) => getBrainQuestion({ signal, silent: true });

export default function QuestionTab() {
  const { data, loading, error, refetch, updateData } = useSocketResource(readQuestion, { events: EVENTS, matchesEvent });
  const pageRef = useSwapFocus(`${data?.question?.id} ${data?.staleProjects.length}`);
  if (loading && !data) return <StackedCardsSkeleton label="Loading today’s question" cards={2} />;
  if (!data) return <ListLoadError what="today’s question" error={error} onRetry={refetch} />;

  const { question, staleProjects } = data;
  const quiet = staleProjects.filter(({ id }) => question?.id !== `project:${id}`);
  const answered = (questionId) => updateData((current) => ({
    question: current.question?.id === questionId ? null : current.question,
    staleProjects: current.staleProjects.filter(({ id }) => `project:${id}` !== questionId),
  }));

  return (
    <div ref={pageRef} role="group" aria-label="Brain questions" className="max-w-3xl space-y-6">
      <section aria-labelledby="brain-question-today">
        <h2 id="brain-question-today" className="mb-2 text-lg font-semibold text-port-text">Today’s question</h2>
        {question
          ? <BrainQuestionCard question={question} onAnswered={answered} onUndone={refetch} />
          : <p className="text-sm text-port-text-muted">Nothing to ask today.</p>}
      </section>
      {quiet.length > 0 && (
        <section aria-labelledby="brain-quiet-projects">
          <h2 id="brain-quiet-projects" className="text-lg font-semibold text-port-text">Quiet projects</h2>
          <p className="mb-2 text-sm text-port-text-muted">Active, but untouched for 60 days or more. You can leave them as they are.</p>
          <ul className="divide-y divide-port-border rounded-lg border border-port-border bg-port-card">
            {quiet.map(({ id, name, nextAction, daysUntouched }) => (
              <li key={id} className="flex flex-col gap-2 p-3 sm:flex-row sm:items-center sm:justify-between">
                <div className="min-w-0">
                  <Link to={`/brain/memory/projects/${encodeURIComponent(id)}`} className="text-sm text-port-text hover:text-port-accent hover:underline break-words">{name}</Link>
                  <p className="text-xs text-port-text-muted line-clamp-2 break-words">{formatCount(daysUntouched)} days{nextAction && `. Next was: ${nextAction}`}</p>
                </div>
                <div className="flex shrink-0 flex-wrap gap-2">
                  <QuestionActions questionId={`project:${id}`} answersOnly plain about={name} onSettled={answered} onUndone={refetch} />
                </div>
              </li>
            ))}
          </ul>
        </section>
      )}
    </div>
  );
}
