import { useEffect, useId } from 'react';
import { useAsyncAction } from '../../hooks/useAsyncAction';
import { useSocketResource } from '../../hooks/useSocketResource';
import { plural } from '../../lib/formatters';
import { Link } from '../../lib/router/index.js';
import { getProductionRules, setHouseRulesOffForProject } from '../../services/apiProductionRules';
import RuleSuggestion from './RuleSuggestion.jsx';

const EVENTS = ['production-rules:changed', 'production-rules:reasons'];
const NOUNS = { 'music-video': 'video', film: 'film' };

/**
 * One line on a video's or film's shots: whether its renders get the house rules, and the first rule its
 * owner's reasons suggest. Empty until a rule is on or suggested. `revision` is a Film draft's saved version: its reasons are in the script.
 */
export default function HouseRulesLine({ kind, projectId, revision = null }) {
  const id = useId();
  const { data, updateData, refetch } = useSocketResource(() => getProductionRules({ silent: true }), { events: EVENTS, immediate: false });
  useEffect(() => { refetch(); }, [revision, refetch]);
  const project = `${kind}:${projectId}`;
  const [setOff, saving] = useAsyncAction(async (off) => {
    await setHouseRulesOffForProject(kind, projectId, off, { silent: true });
    updateData((current) => ({ ...current, projectsOff: [...current.projectsOff.filter((key) => key !== project), ...(off ? [project] : [])] }));
  }, { errorMessage: 'Could not switch the house rules' });
  const enabled = data?.rules.filter((rule) => rule.enabled).length ?? 0;
  const suggestion = data?.suggestions[0];
  if (!enabled && !suggestion) return null;
  return (
    <div className="flex flex-wrap items-center gap-x-2 gap-y-2 text-xs">
      {enabled > 0 && (
        <>
          <label htmlFor={id} className="flex min-h-[44px] items-center gap-1 pointer-fine:sm:min-h-0">
            <input id={id} type="checkbox" className="h-4 w-4" checked={!data.projectsOff.includes(project)} disabled={saving}
              onChange={(event) => setOff(!event.target.checked)} />
            House rules in this {NOUNS[kind]}
          </label>
          <Link to="/settings/house-rules" className="text-port-accent hover:underline">{plural(enabled, 'rule')}</Link>
        </>
      )}
      {suggestion && <RuleSuggestion key={suggestion.reason} suggestion={suggestion} onDone={refetch} />}
    </div>
  );
}
