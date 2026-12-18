#!/usr/bin/env node
/**
 * CLI: Create a JIRA ticket using PortOS JIRA service
 *
 * Usage:
 *   node scripts/ops/jira-create-ticket.js --app <appName> --summary "Title" [options]
 *
 * Options:
 *   --app             App name (looks up JIRA config from apps.json)
 *   --summary         Ticket summary/title (required)
 *   --description     Ticket description (defaults to summary)
 *   --type            Issue type: Task, Bug, Story, Spike (default: from app config or Task)
 *   --points          Story points (default: 1)
 *   --sprint          Use current active sprint (default: true)
 *   --no-sprint       Skip sprint assignment
 *   --sprint-pattern  Optional regex to prefer a matching active sprint name
 *   --epic            Epic key (PROJ-123) or search term ("auth refactor") to find by name
 *   --assignee        Override assignee (default: from app config)
 *
 * Example:
 *   node scripts/ops/jira-create-ticket.js --app my-app --summary "Add dark mode toggle" --points 1
 *   node scripts/ops/jira-create-ticket.js --app my-app --summary "Fix login" --epic "auth refactor"
 */

import * as jiraService from '../../server/services/jira.js';
import { isDirectlyInvoked } from '../lib/directInvocation.js';
import { loadAppConfig, parsePoints, requireFlagValue } from '../lib/jiraOps.js';

export const USAGE = `Usage: node scripts/ops/jira-create-ticket.js --app <name> --summary "Title" [options]
  --app             App name (required, looks up JIRA config)
  --summary         Ticket title (required)
  --description     Ticket description
  --type            Issue type (Task, Bug, Story, Spike)
  --points          Story points (default: 1)
  --sprint          Use current active sprint (default: true)
  --no-sprint       Skip sprint assignment
  --sprint-pattern  Optional regex to prefer a matching active sprint name
  --epic            Epic key (PROJ-123) or search term ("auth refactor")
  --assignee        Override assignee`;

export function parseArgs(argv = process.argv.slice(2)) {
  const parsed = { sprint: true, sprintExplicit: false, points: 1 };

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    const nextValue = (flag) => {
      const res = requireFlagValue(argv, i, flag);
      i = res.nextIndex;
      return res.value;
    };
    switch (arg) {
      case '--app': parsed.app = nextValue('--app'); break;
      case '--summary': parsed.summary = nextValue('--summary'); break;
      case '--description': parsed.description = nextValue('--description'); break;
      case '--type': parsed.type = nextValue('--type'); break;
      case '--points': parsed.points = parsePoints(nextValue('--points')); break;
      case '--sprint':
        parsed.sprint = true;
        parsed.sprintExplicit = true;
        break;
      case '--no-sprint':
        parsed.sprint = false;
        parsed.sprintExplicit = false;
        break;
      case '--sprint-pattern': parsed.sprintPattern = nextValue('--sprint-pattern'); break;
      case '--epic': parsed.epic = nextValue('--epic'); break;
      case '--assignee': parsed.assignee = nextValue('--assignee'); break;
      case '--help':
      case '-h':
        return { help: true };
      default:
        throw new Error(`Unknown option: ${arg}`);
    }
  }
  return parsed;
}

const DEFAULT_SPRINT_PATTERN = /^Sprint \d+/;

function compileSprintPattern(sprintPattern) {
  try {
    return new RegExp(sprintPattern);
  } catch (err) {
    throw new Error(`Invalid --sprint-pattern regex "${sprintPattern}": ${err.message}`);
  }
}

export function selectActiveSprint(sprints, sprintPattern) {
  if (!Array.isArray(sprints) || sprints.length === 0) return null;

  const regex = sprintPattern ? compileSprintPattern(sprintPattern) : DEFAULT_SPRINT_PATTERN;
  const matched = sprints.find(sprint => typeof sprint?.name === 'string' && regex.test(sprint.name));
  if (matched) return { sprint: matched, matchedPattern: true };

  return { sprint: sprints[0], matchedPattern: false };
}

export async function getActiveSprintId(instanceId, boardId, { sprintPattern, service = jiraService } = {}) {
  if (!boardId) return null;

  const sprints = await service.getActiveSprints(instanceId, boardId);
  const selection = selectActiveSprint(sprints, sprintPattern);
  if (!selection) {
    console.log('⚠️  No active sprints found');
    return null;
  }

  if (sprintPattern && !selection.matchedPattern) {
    console.log(`⚠️  No active sprint matched "${sprintPattern}"; falling back to "${selection.sprint.name}"`);
  }

  console.log(`📋 Sprint: ${selection.sprint.name} (id: ${selection.sprint.id})`);
  return selection.sprint.id;
}

/**
 * Resolve an epic from either a key (PROJ-123) or a search term ("auth refactor")
 */
export async function resolveEpic(instanceId, projectKey, epicInput, service = jiraService) {
  if (!epicInput) return undefined;

  // If it looks like a JIRA key (e.g. PROJ-123), use it directly
  if (/^[A-Z][A-Z0-9_]*-\d+$/.test(epicInput)) {
    console.log(`📌 Epic: ${epicInput}`);
    return epicInput;
  }

  // Otherwise search for it by name
  const epics = await service.searchEpics(instanceId, projectKey, epicInput);
  if (!epics.length) {
    throw new Error(`No epics found matching "${epicInput}"`);
  }

  if (epics.length === 1) {
    console.log(`📌 Epic: ${epics[0].key} — ${epics[0].summary}`);
    return epics[0].key;
  }

  // Multiple matches — pick the best one (first result, most relevant)
  console.log(`📌 Epic: ${epics[0].key} — ${epics[0].summary} (${epics.length} matches, using best)`);
  return epics[0].key;
}

export async function main(argv = process.argv.slice(2), deps = {}) {
  const args = parseArgs(argv);
  if (args.help) {
    console.log(USAGE);
    return null;
  }

  if (!args.app || !args.summary) {
    throw new Error('--app and --summary are required. Use --help for usage.');
  }

  const service = deps.service || jiraService;
  const loadApp = deps.loadAppConfig || loadAppConfig;
  const app = await loadApp(args.app);
  const jira = app.jira;

  // Resolve sprint ID if needed
  let sprintId = null;
  if (args.sprint && jira.boardId) {
    sprintId = await getActiveSprintId(jira.instanceId, jira.boardId, {
      sprintPattern: args.sprintPattern || jira.sprintPattern,
      service
    });
  }
  if (args.sprintExplicit && !sprintId) {
    const reason = jira.boardId
      ? `no active sprints found on board ${jira.boardId}`
      : `app "${args.app}" has no JIRA boardId configured`;
    throw new Error(`--sprint was explicitly requested, but ${reason}`);
  }

  // Resolve epic — CLI arg overrides app config, both support search terms
  const epicKey = await resolveEpic(
    jira.instanceId,
    jira.projectKey,
    args.epic || jira.epicKey || undefined,
    service
  );

  const ticketData = {
    projectKey: jira.projectKey,
    summary: args.summary,
    description: args.description || args.summary,
    issueType: args.type || jira.issueType || 'Task',
    assignee: args.assignee || jira.assignee || undefined,
    storyPoints: args.points,
    epicKey,
    labels: jira.labels || [],
    sprintId: sprintId || undefined
  };

  console.log(`🎫 Creating ${ticketData.issueType} in ${ticketData.projectKey}...`);

  const result = await service.createTicket(jira.instanceId, ticketData);

  console.log(`✅ ${result.ticketId}`);
  console.log(`🔗 ${result.url}`);
  // Output JSON for programmatic use even if the post-create sprint move failed,
  // so callers still have the created ticket key/URL for recovery.
  console.log(JSON.stringify(result));

  // The sprint move happens after the create and can fail on its own — surface
  // a non-zero exit rather than letting an unsprinted ticket read as a clean success.
  if (result.sprint && !result.sprint.assigned) {
    throw new Error(`Ticket ${result.ticketId} was created, but could not be added to sprint ${result.sprint.id}: ${result.sprint.error}`);
  }

  return result;
}

if (isDirectlyInvoked(import.meta.url)) {
  main().catch(err => {
    console.error(`❌ jira create ticket: ${err.message}`);
    process.exit(1);
  });
}
