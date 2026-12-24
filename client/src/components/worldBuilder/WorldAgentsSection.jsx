import WorldAgentPicker from './WorldAgentPicker';
import useAsyncAction from '../../hooks/useAsyncAction';
import { WORLD_ROLES, agentBody, blankAgentLabel, workSummary } from '../../lib/worldBuilder.js';
import { setWorldRoles, updateWorldProject } from '../../services/apiWorldBuilder.js';

const JOBS = Object.entries(WORLD_ROLES);

/**
 * Who does the world's work: one AI for every job, who does each job now, and
 * another AI for single jobs. A choice is saved as it is made.
 */
export default function WorldAgentsSection({ project, onSaved }) {
  const { agents } = project;
  const summary = workSummary(agents);
  const [save, saving] = useAsyncAction(async (call) => onSaved(await call()), { errorMessage: 'Could not save who does the work' });
  return (
    <section aria-labelledby="world-agents" className="min-w-0 space-y-3 border-t border-port-border pt-4">
      <h2 id="world-agents" className="text-sm font-medium text-port-text">Who does the work</h2>
      {/* `authoringOneShot` holds for every provider that can do any of the jobs; a job it cannot do goes to the active provider. */}
      <WorldAgentPicker label="AI for every job" value={project.agent} emptyLabel="Active provider" capability="authoringOneShot" disabled={saving}
        onChange={(picked) => save(() => updateWorldProject(project.id, { agent: agentBody(picked) }, { silent: true }))} />
      {summary && <p className="text-xs text-port-text-muted">{summary}</p>}
      <details className="min-w-0">
        <summary className="cursor-pointer text-xs text-port-accent">Choose a different AI for single jobs</summary>
        <div className="mt-2 grid gap-3 md:grid-cols-2">
          {JOBS.map(([role, { label, help, capability }]) => {
            const own = project.roles[role];
            return (
              <div key={role} className="min-w-0 space-y-1 rounded border border-port-border p-2">
                <WorldAgentPicker label={label} value={own} emptyLabel={own ? 'AI for every job' : blankAgentLabel(agents[role])} capability={capability} disabled={saving}
                  onChange={(picked) => save(() => setWorldRoles(project.id, { [role]: agentBody(picked) }, { silent: true }))} />
                <p className="text-[11px] text-port-text-muted">{help}</p>
                {agents[role].error && <p role="status" className="text-xs text-port-error">{agents[role].error}</p>}
              </div>
            );
          })}
        </div>
      </details>
    </section>
  );
}
