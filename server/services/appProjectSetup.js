/**
 * Builds and queues opt-in CoS agent tasks that perform repo-specific local
 * project setup for a managed app without mutating tracked repository files.
 */

import { PORTOS_APP_ID } from '../lib/appIdentity.js';
import { ServerError } from '../lib/errorHandler.js';
import { pathExists } from '../lib/fileCore.js';
import { usesAppLifecycle, usesAppPm2 } from './appProcessTypes.js';
import { addTask, getTaskView } from './cos/cosTaskStore.js';

export const PROJECT_SETUP_TASK_KIND = 'project-setup';
const ACTIVE_SETUP_STATUSES = new Set(['pending', 'in_progress']);

const isRunnableApp = (app) => usesAppPm2(app) || usesAppLifecycle(app);

function formatProcessSummary(processes) {
  if (!Array.isArray(processes) || processes.length === 0) return null;
  return processes.map((proc) => {
    const parts = [proc.name];
    if (proc.port) parts.push(`port=${proc.port}`);
    if (proc.ports && Object.keys(proc.ports).length > 0) {
      parts.push(`ports=${Object.entries(proc.ports).map(([k, v]) => `${k}:${v}`).join(',')}`);
    }
    if (proc.cwd) parts.push(`cwd=${proc.cwd}`);
    if (proc.command) parts.push(`command=${proc.command}`);
    return `  - ${parts.join(' | ')}`;
  }).join('\n');
}

/**
 * Build a clear, bounded setup prompt for a managed app.
 *
 * @param {object} app - Managed app record
 * @param {{ notes?: string, startAfterSetup?: boolean }} [options]
 * @returns {string}
 */
export function buildProjectSetupPrompt(app, { notes, startAfterSetup = true } = {}) {
  const runnable = isRunnableApp(app);
  const effectiveStartAfterSetup = startAfterSetup !== false && runnable;
  const trimmedNotes = typeof notes === 'string' ? notes.trim() : '';

  const contextLines = [
    `- App ID: \`${app.id}\``,
    `- Name: ${app.name}`,
    `- Repository path: \`${app.repoPath}\``,
    `- Type: \`${app.type || 'unknown'}\``,
    `- Contribution mode: \`${app.contributionMode || 'origin'}\``,
  ];
  if (app.uiPort) contextLines.push(`- UI port: ${app.uiPort}`);
  if (app.devUiPort) contextLines.push(`- Dev UI port: ${app.devUiPort}`);
  if (app.apiPort) contextLines.push(`- API port: ${app.apiPort}`);
  const processSummary = formatProcessSummary(app.processes);
  if (processSummary) contextLines.push(`- Configured processes:\n${processSummary}`);

  const repoMutationRule = app.contributionMode === 'collaborator' || app.contributionMode === 'upstream'
    ? 'This repository is in `collaborator`/`upstream` mode: NEVER modify tracked repository files and NEVER write `ecosystem.config.cjs` into the repository.'
    : 'Do NOT modify tracked repository files or write `ecosystem.config.cjs` into `collaborator`/`upstream` repos. Prefer persisting launch configuration in PortOS rather than modifying tracked files.';

  const startStep = effectiveStartAfterSetup
    ? [
        `5. **Start and verify the app**: Start the app through PortOS (\`POST /api/apps/${app.id}/start\` via \`node scripts/portos-api.js\`), verify the local URL responds, inspect logs, and resolve common local runtime blockers (such as \`NODE_OPTIONS\` heap limits, \`--no-fork\`, or non-TTY flags).`,
        '6. **Report results**: Provide a concise summary of what was installed/provisioned, the local URLs/ports configured, and any optional manual steps remaining (such as third-party API keys that were intentionally left unset).',
      ]
    : [
        '5. **Do not start the app**: Leave the app stopped after setup finishes (starting after setup is disabled or not applicable for this app type).',
        '6. **Report results**: Provide a concise summary of what was installed/provisioned, how launch configuration was recorded in PortOS, and any optional manual steps remaining (such as third-party API keys that were intentionally left unset).',
      ];

  const sections = [
    `# Project Setup: ${app.name}`,
    '',
    'Perform local development setup for this managed app so it is ready to run on this machine.',
    '',
    '## App context',
    ...contextLines,
    '',
    '## Setup instructions',
    '1. **Inspect repo setup docs and manifests**: Read `README.md`, `INSTALL.md`, `.env.example`, `docker-compose*.yml`, `package.json`, migration configs, and any sub-app directories to understand exact local prerequisites.',
    '2. **Install dependencies and provision local backing services**: Install required dependencies, start or provision required local backing services (for example, a local Docker database container bound strictly to `127.0.0.1` with a persistent volume when no local database is already running), and run database migrations or code generation.',
    '3. **Create only gitignored local config files**: Create required gitignored local config files (such as `.env` with `0600` permissions and locally generated random secrets). Do **not** prompt for or require external third-party API keys unless explicitly requested in the operator setup notes below; leave optional external integrations disabled and note what was skipped.',
    `4. **Preserve tracked files and persist PortOS launch config**: ${repoMutationRule} Persist launch configuration (\`type\`, ports, \`startCommands\`, \`pm2ProcessNames\`, and per-process \`cwd\`/\`command\`/\`port\`/\`env\`) in PortOS via \`PUT /api/apps/${app.id}\` (using \`node scripts/portos-api.js\`), avoiding port collisions with already reserved or listening ports.`,
    ...startStep,
  ];

  if (trimmedNotes) {
    sections.push('', '## Operator setup notes', trimmedNotes);
  }

  return sections.join('\n');
}

/**
 * Find an already-queued or in-progress project setup task for the given app.
 *
 * @param {string} appId
 * @returns {Promise<object|null>}
 */
export async function findActiveProjectSetupTask(appId) {
  const queue = await getTaskView({ kind: 'queue' });
  const tasks = [
    ...(queue?.user?.tasks || []),
    ...(queue?.cos?.tasks || []),
  ];
  return tasks.find((task) =>
    ACTIVE_SETUP_STATUSES.has(task.status)
    && task.metadata?.app === appId
    && task.metadata?.taskKind === PROJECT_SETUP_TASK_KIND
  ) ?? null;
}

/**
 * Validate eligibility and queue an agent-driven project setup task for an app.
 *
 * @param {object} app - Managed app record
 * @param {{ notes?: string, providerId?: string, model?: string, startAfterSetup?: boolean }} [options]
 * @returns {Promise<object>} The queued CoS task
 */
export async function queueAppProjectSetup(app, options = {}) {
  if (!app || app.id === PORTOS_APP_ID) {
    throw new ServerError('Project setup cannot be run on PortOS itself', {
      status: 400,
      code: 'PORTOS_SELF_SETUP_NOT_SUPPORTED',
    });
  }
  if (app.archived) {
    throw new ServerError('Archived apps must be unarchived before running project setup', {
      status: 400,
      code: 'APP_ARCHIVED',
    });
  }
  if (!app.repoPath || !(await pathExists(app.repoPath))) {
    throw new ServerError('App repository path does not exist on disk', {
      status: 400,
      code: 'PATH_NOT_FOUND',
    });
  }

  const activeTask = await findActiveProjectSetupTask(app.id);
  if (activeTask) {
    throw new ServerError('A project setup task is already queued or running for this app', {
      status: 409,
      code: 'PROJECT_SETUP_IN_FLIGHT',
      context: { taskId: activeTask.id },
    });
  }

  const runnable = isRunnableApp(app);
  const startAfterSetup = options.startAfterSetup !== false && runnable;
  const trimmedNotes = typeof options.notes === 'string' && options.notes.trim()
    ? options.notes.trim()
    : undefined;

  const prompt = buildProjectSetupPrompt(app, {
    notes: trimmedNotes,
    startAfterSetup,
  });

  const task = await addTask({
    description: `Project setup for ${app.name}`,
    app: app.id,
    prompt,
    ...(options.providerId ? { provider: options.providerId } : {}),
    ...(options.model ? { model: options.model } : {}),
    useWorktree: false,
    openPR: false,
    worktreeChangesExpected: false,
    reviewLoop: false,
    metadata: {
      taskKind: PROJECT_SETUP_TASK_KIND,
      setupMode: 'basic',
      startAfterSetup,
      ...(trimmedNotes ? { setupNotes: trimmedNotes } : {}),
    },
  }, 'user');

  if (task?.duplicate) {
    throw new ServerError('A project setup task is already queued or running for this app', {
      status: 409,
      code: 'PROJECT_SETUP_IN_FLIGHT',
      context: { taskId: task.id },
    });
  }

  console.log(`🧰 Queued project setup task ${task.id} for ${app.name} (startAfterSetup=${startAfterSetup})`);
  return task;
}
