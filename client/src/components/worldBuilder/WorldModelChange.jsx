/** Change a finished model in the person's own words: the AI edits the model there is, and the model stays in use until the changed one is ready. */
import FormField from '../ui/FormField';
import LimitedTextarea, { isTextOverLimit } from '../ui/LimitedTextarea';
import { inputCls, labelCls } from '../musicVideo/blender/blenderStyles.js';
import { Link } from '../../lib/router/index.js';
import { actionList, runRoleProblem, worldProjectPath } from '../../lib/worldBuilder.js';
import { startWorldRun } from '../../services/apiWorldBuilder.js';

const CHANGE_LIMIT = 2000;
const EXAMPLES = { character: 'Make the legs longer and the hat red', object: 'Make the handle shorter and the paint more worn', place: 'Make the water wider and add two rocks' };

/** `brief` holds the words typed since the last change, or undefined. */
export default function WorldModelChange({ project, subject, act, locked, tone, brief, setBrief }) {
  const { catalogId, type, item: { model } } = subject;
  const last = (project.runs || []).findLast((run) => run.brief && run.target?.catalogId === catalogId);
  // A change that did not finish comes back as typed, to try again or reword.
  const text = brief ?? (last && last.status !== 'complete' ? last.brief : '');
  const problem = project.tool.ready ? runRoleProblem(project, 'build') : 'Blender is not ready on this machine.';
  const suggestions = model.findings.map((f) => `${f.summary} ${f.suggestedFix}`.trim()).join('\n');
  return (
    <form className="space-y-2" onSubmit={(event) => {
      event.preventDefault();
      act(async () => {
        const next = await startWorldRun(project.id, { kind: 'build', target: { type: 'concept', catalogId }, brief: text.trim() }, { silent: true });
        setBrief(undefined);
        return next;
      });
    }}>
      <FormField label="What should change?" labelClassName={labelCls}>
        <LimitedTextarea autoSize value={text} limit={CHANGE_LIMIT} rows={2} disabled={locked} placeholder={`For example: ${EXAMPLES[type]}`}
          className={`${inputCls} pointer-coarse:text-base`} onChange={(event) => setBrief(event.target.value)} />
      </FormField>
      {subject.rigActions?.length > 0 && <p className="text-xs text-port-text-muted">It can {actionList(subject.rigActions)}. You can ask for another movement here.</p>}
      <div className="flex flex-wrap items-center gap-2">
        <button type="submit" className={`port-btn port-btn-${tone}`} disabled={locked || Boolean(problem) || !text.trim() || isTextOverLimit(text, CHANGE_LIMIT)}>Change the model</button>
        {suggestions && !text.includes(suggestions) && <button type="button" className="port-btn port-btn-secondary" disabled={locked}
          onClick={() => setBrief([text.trim(), suggestions].filter(Boolean).join('\n'))}>Use the suggestions</button>}
      </div>
      {problem && <p className="text-port-warning">{problem} <Link className="underline" to={worldProjectPath(project.id, 'settings')}>Open settings</Link></p>}
      <p className="text-xs text-port-text-muted">
        {model.shared ? 'This model was made elsewhere, so the change goes into a copy for this item. ' : 'The rest of the model is kept. '}
        You can use the model you have until the changed one is ready. Blender runs AI-written code with your permissions.
      </p>
    </form>
  );
}
