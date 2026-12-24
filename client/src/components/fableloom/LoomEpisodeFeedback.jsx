import { useEffect, useState } from 'react';
import { Loader2, MessageSquareText, Sparkles } from '../icons';
import { DefaultModelRunsOn } from '../models/DefaultModelWidget';
import { FormField } from '../ui/FormField.jsx';
import toast from '../ui/Toast';
import { useAsyncAction } from '../../hooks/useAsyncAction';
import useFableLoomAiRun from '../../hooks/useFableLoomAiRun';
import useDefaultModel, { defaultModelSelection } from '../../hooks/useDefaultModel';
import { feedbackLoomEpisode } from '../../services/apiFableLoom.js';
import { fieldClass, labelClass } from './fieldStyles';
import LoomAiRunStatus from './LoomAiRunStatus';

const feedbackMessage = ({ changedScenes, appliedEdits, skippedEdits, droppedPathEdits }) => {
  const summary = changedScenes
    ? `Episode updated — ${changedScenes} scene${changedScenes === 1 ? '' : 's'} changed`
    : appliedEdits === 0 ? 'No edits applied' : 'Episode updated';
  return [
    summary,
    skippedEdits ? `${skippedEdits} edit${skippedEdits === 1 ? ' was' : 's were'} left out because the text had changed` : '',
    droppedPathEdits ? `${droppedPathEdits} path edit${droppedPathEdits === 1 ? '' : 's'} could not be applied` : '',
  ].filter(Boolean).join('. ');
};

/**
 * Conversational editor for one episode. The route selection is deliberately
 * per submission rather than persisted on the loom: feedback is an explicit
 * one-off author action, and the provider/model/effort can change for the next
 * instruction without changing how readers play the story.
 */
export default function LoomEpisodeFeedback({
  loom,
  episode,
  onLoomUpdate,
  onFeedbackStarted,
  disabled = false,
  onRunningChange,
}) {
  const [feedback, setFeedback] = useState('');
  const { run: aiRun, begin: beginAiRun, fail: failAiRun } = useFableLoomAiRun();
  const defaultModel = useDefaultModel();
  const selection = defaultModelSelection(defaultModel);

  useEffect(() => {
    setFeedback('');
  }, [episode.id]);

  const [runFeedback, submitting] = useAsyncAction(async () => {
    const operationId = beginAiRun();
    onFeedbackStarted?.();
    const result = await feedbackLoomEpisode(loom.id, episode.id, {
      feedback: feedback.trim(),
      operationId,
      ...(selection.providerId ? { providerId: selection.providerId } : {}),
      ...(selection.model ? { model: selection.model } : {}),
      ...(selection.effort ? { effort: selection.effort } : {}),
    }, { silent: true }).catch((error) => {
      failAiRun(error.message);
      throw error;
    });
    onLoomUpdate(result.loom);
    setFeedback('');
    toast.success(feedbackMessage(result));
  }, { errorMessage: 'Episode feedback failed' });

  useEffect(() => {
    onRunningChange?.(submitting);
  }, [onRunningChange, submitting]);

  return (
    <section className="border-t border-port-border pt-4 space-y-3">
      <h4 className="text-sm font-semibold flex items-center gap-1.5">
        <MessageSquareText size={14} className="text-port-accent" /> AI feedback
      </h4>
      <p className="text-xs text-port-text-muted">
        Tell the editor what to change in plain language. It can revise the title,
        synopsis, existing scene text, and path labels without adding or removing
        scene records.
      </p>
      <FormField
        label="What should change?"
        labelClassName={labelClass}
        hint="For example: Make the opening more tense, and give the hopeful ending a clearer cost."
      >
        <textarea
          rows={5}
          className={fieldClass}
          placeholder="Describe the rewrite or update you want…"
          value={feedback}
          onChange={(event) => setFeedback(event.target.value)}
          disabled={disabled || submitting}
        />
      </FormField>
      <DefaultModelRunsOn />
      <button
        type="button"
        onClick={runFeedback}
        disabled={disabled || submitting || !feedback.trim()}
        className="port-btn port-btn-primary w-full flex gap-2"
      >
        {submitting ? <Loader2 size={14} className="animate-spin" /> : <Sparkles size={14} />}
        {submitting ? 'Updating episode…' : 'Apply AI feedback'}
      </button>
      <LoomAiRunStatus run={aiRun} />
    </section>
  );
}
