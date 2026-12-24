import { useState } from 'react';
import { PROVIDERS_PAGE_PATH } from '../../../../server/lib/navManifest.js';
import { Link } from '../../lib/router/index.js';
import WorldAgentPicker from './WorldAgentPicker';
import useAsyncAction from '../../hooks/useAsyncAction';
import { WORLD_ROLES, agentBody, blockedJobs } from '../../lib/worldBuilder.js';
import { updateWorldProject } from '../../services/apiWorldBuilder.js';

/**
 * Asks who does the work, on every tab, while a job has nobody. PortOS fills in
 * a suggestion, but nothing runs on it until the person takes it.
 */
export default function WorldAgentNotice({ project, onSaved }) {
  const [edited, setEdited] = useState(null);
  const [save, saving] = useAsyncAction(async (agent) => onSaved(await updateWorldProject(project.id, { agent }, { silent: true })),
    { errorMessage: 'Could not save who does the work' });
  // An AI for every job helps only a job without an AI of its own; the others say in Settings what is wrong.
  const open = blockedJobs(project).filter((role) => !project.roles[role]);
  if (open.length === 0) return null;
  const picked = edited ?? project.suggestedAgent;
  return (
    <section aria-labelledby="world-agent-notice" className="mb-3 min-w-0 max-w-3xl space-y-2 rounded border border-port-warning p-3">
      <h2 id="world-agent-notice" className="text-sm font-medium text-port-text">Who should do the work?</h2>
      <p className="text-xs text-port-text-muted">
        {open.length === Object.keys(WORLD_ROLES).length ? 'Choose one AI for every job in this world.' : `These jobs have no AI yet: ${open.map((role) => WORLD_ROLES[role].label).join(', ')}.`}{' '}
        You can change it later in Settings.
      </p>
      <details className="text-xs text-port-text-muted">
        <summary className="cursor-pointer text-port-accent">Why PortOS asks</summary>
        {project.agents[open[0]].error}
      </details>
      <WorldAgentPicker label="AI for every job" value={picked} emptyLabel="Choose an AI" capability="imageReview" disabled={saving} onChange={setEdited} />
      <div className="flex flex-wrap items-center gap-3">
        <button type="button" className="port-btn port-btn-primary" disabled={saving || !agentBody(picked)} onClick={() => save(agentBody(picked))}>Use this AI</button>
        <Link to={PROVIDERS_PAGE_PATH} className="text-xs text-port-accent hover:underline">Open AI Providers</Link>
      </div>
    </section>
  );
}
