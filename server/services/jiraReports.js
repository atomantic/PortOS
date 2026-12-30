/**
 * JIRA Status Report Service
 * Generates weekly status reports from JIRA for JIRA-enabled projects
 */

import { readdir, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { atomicWrite, ensureDir, PATHS, readJSONFile } from '../lib/fileUtils.js';
import { isPrivateNetworkEndpoint } from '../lib/localEndpoint.js';
import { isLocalOnlyModel } from '../lib/provider/localOnlyModel.js';
import { getInstances, createJiraClient, resolveCustomFieldIds, escapeJql, runWhileInstanceExists } from './jira.js';
import { getActiveApps } from './apps.js';
import { callProviderAISimple } from './aiProvider.js';
import { getActiveProvider, getAllProviders } from './provider/providers.js';
import { getUserTimezone } from './userTimezone.js';
import { purgeStoredRunsBySource } from './privacy/runPurge.js';
import { todayInTimezone } from '../lib/timezone.js';
import { ServerError } from '../lib/errorHandler.js';

const REPORTS_DIR = join(PATHS.data, 'jira-reports');
const isEnabledApiProvider = (p) => p?.type === 'api' && p.enabled !== false;
const summaryModel = (p) => p.lightModel || p.defaultModel;
const reportSubjectRef = (instanceId) => `jira-instance:${instanceId}`;
const instanceGone = (instanceId) => new ServerError(`JIRA instance ${instanceId} not found. Choose another instance in this app's JIRA settings.`, { status: 404, code: 'JIRA_INSTANCE_NOT_FOUND' });

function mapIssue(issue, baseUrl, storyPointsField) {
  return {
    key: issue.key,
    summary: issue.fields.summary,
    status: issue.fields.status.name,
    statusCategory: issue.fields.status.statusCategory?.name,
    priority: issue.fields.priority?.name,
    issueType: issue.fields.issuetype?.name,
    assignee: issue.fields.assignee?.displayName || 'Unassigned',
    storyPoints: issue.fields[storyPointsField],
    updated: issue.fields.updated,
    url: `${baseUrl}/browse/${issue.key}`
  };
}

async function getSprintTickets(instance, projectKey) {
  const client = createJiraClient(instance);
  const { storyPoints: storyPointsField } = resolveCustomFieldIds(instance);
  const jql = `project = "${escapeJql(projectKey)}" AND assignee = currentUser() AND sprint in openSprints() ORDER BY status ASC, priority DESC, updated DESC`;

  const response = await client.search({
    jql,
    fields: `summary,status,priority,issuetype,assignee,updated,created,${storyPointsField},resolution`,
    maxResults: 100
  });

  return (response.data?.issues || []).map(issue => ({
    ...mapIssue(issue, instance.baseUrl, storyPointsField),
    created: issue.fields.created,
    resolved: issue.fields.resolution?.name || null
  }));
}

async function getRecentlyCompleted(instance, projectKey) {
  const client = createJiraClient(instance);
  const { storyPoints: storyPointsField } = resolveCustomFieldIds(instance);
  // The status CATEGORY, not a status named "Done": projects also finish in "Closed" or "Released".
  const search = (finishedSince) => client.search({
    jql: `project = "${escapeJql(projectKey)}" AND assignee = currentUser() AND statusCategory = Done AND ${finishedSince} >= -7d ORDER BY updated DESC`,
    fields: `summary,status,priority,issuetype,assignee,updated,${storyPointsField},resolutiondate`,
    maxResults: 50
  });

  // Some servers have no `statusCategoryChangedDate` and reject the query with a 400.
  const response = await search('statusCategoryChangedDate').catch(err => {
    if (err?.status !== 400) throw err;
    console.log('📊 JIRA rejected statusCategoryChangedDate, using resolutiondate for completed work');
    return search('resolutiondate');
  });

  return (response.data?.issues || []).map(issue => ({
    ...mapIssue(issue, instance.baseUrl, storyPointsField),
    resolvedAt: issue.fields.resolutiondate
  }));
}

const TICKET_SUMMARY_FIELDS = ['key', 'summary', 'priority', 'assignee', 'storyPoints', 'url'];
function ticketSummary(ticket, extraFields = []) {
  const obj = {};
  for (const f of [...TICKET_SUMMARY_FIELDS, ...extraFields]) {
    if (ticket[f] !== undefined) obj[f] = ticket[f];
  }
  return obj;
}

/**
 * Generate a narrative status summary using AI.
 * Produces a human-readable summary suitable for status calls/emails,
 * with ticket keys inline so the UI can link them.
 * Falls back to a plain bullet list if AI is unavailable.
 */
async function generateNarrativeSummary(appName, completed, inProgress, blocked, todo, appId, instanceId) {
  const sections = [];
  if (completed.length > 0) {
    sections.push(`COMPLETED (last 7 days):\n${completed.map(t => `- ${t.key}: ${t.summary}`).join('\n')}`);
  }
  if (inProgress.length > 0) {
    sections.push(`IN PROGRESS:\n${inProgress.map(t => `- ${t.key}: ${t.summary}`).join('\n')}`);
  }
  if (blocked.length > 0) {
    sections.push(`BLOCKED:\n${blocked.map(t => `- ${t.key}: ${t.summary} [${t.status}]`).join('\n')}`);
  }
  if (todo.length > 0) {
    sections.push(`UP NEXT:\n${todo.slice(0, 10).map(t => `- ${t.key}: ${t.summary}`).join('\n')}`);
  }

  if (sections.length === 0) return '';

  const ticketData = sections.join('\n\n');

  // Tickets go only to the active provider and its fallbacks: with no enabled API provider active, to nobody.
  // An active endpoint on this machine or its private network never falls back to anything that is not local-only.
  const active = await getActiveProvider().catch(() => null);
  const candidates = [];
  let privateActive = false;
  if (isEnabledApiProvider(active)) {
    privateActive = isPrivateNetworkEndpoint(active.endpoint);
    const providersResult = await getAllProviders().catch(() => ({ providers: [] }));
    const allProviders = Array.isArray(providersResult) ? providersResult : (providersResult?.providers || []);
    candidates.push(active, ...allProviders.filter(p =>
      p.id !== active.id
      && isEnabledApiProvider(p)
      && (!privateActive || isLocalOnlyModel(p, summaryModel(p)))
    ));
  }

  if (candidates.length === 0) {
    console.log('📊 No API provider available, using plain ticket list');
    return buildPlainSummary(completed, inProgress, blocked, todo);
  }

  const prompt = `You are writing a personal weekly status update for a status call or email about the ${appName} project. Given the JIRA tickets below, write a concise narrative summary organized into sections.

Rules:
- Use these exact section headers with markdown bold: **Completed:**, **In Progress:**, **Blocked:**, **Up Next:**
- Only include sections that have tickets
- Write each item as a bullet point (- ) that describes what was actually done or is being worked on in plain language
- Include the JIRA ticket key (e.g., PROJ-1234) at the end of each bullet in parentheses so it can be linked
- Combine related tickets into single bullets when they're clearly part of the same effort
- Be concise — this is for a quick status update, not a detailed report
- Write in first person plural ("we") or passive voice, not "I"
- Don't add commentary, intros, or sign-offs — just the bulleted sections

Tickets:
${ticketData}`;

  // Try each provider until one succeeds
  for (const provider of candidates) {
    const aiResult = await callProviderAISimple(provider, summaryModel(provider), prompt, {
      source: 'jira-status-report',
      subjectRef: reportSubjectRef(instanceId),
      // Model recovery may pick any installed model, including an Ollama cloud one.
      allowModelRecovery: !privateActive,
      temperature: 0.3,
      max_tokens: 1500,
      // Associate this call with the app it's reporting on so the OpenWorld AI Core aims
      // its activity beam at that building.
      appId
    }).catch(err => ({ error: err.message }));

    if (!aiResult.error) return aiResult.text.trim();
    // Stopped from the Runs page: trying the next provider would start another
    // (possibly billed) request the operator just declined.
    if (aiResult.canceled) {
      console.log('📊 Status summary stopped, using plain ticket list');
      return buildPlainSummary(completed, inProgress, blocked, todo);
    }
    console.log(`📊 Provider ${provider.id} failed: ${aiResult.error}`);
  }

  console.log('📊 All API providers failed, using plain ticket list');
  return buildPlainSummary(completed, inProgress, blocked, todo);
}

function buildPlainSummary(completed, inProgress, blocked, todo) {
  const lines = [];
  if (completed.length > 0) {
    lines.push('**Completed:**');
    for (const t of completed) lines.push(`- ${t.summary} (${t.key})`);
  }
  if (inProgress.length > 0) {
    lines.push('', '**In Progress:**');
    for (const t of inProgress) lines.push(`- ${t.summary} (${t.key})`);
  }
  if (blocked.length > 0) {
    lines.push('', '**Blocked:**');
    for (const t of blocked) lines.push(`- ${t.summary} [${t.status}] (${t.key})`);
  }
  if (todo.length > 0) {
    lines.push('', '**Up Next:**');
    for (const t of todo.slice(0, 10)) lines.push(`- ${t.summary} (${t.key})`);
    if (todo.length > 10) lines.push(`- ...and ${todo.length - 10} more`);
  }
  return lines.join('\n');
}

/**
 * Generate a status report for a single app
 */
export async function generateReport(appId, app) {
  const jiraConfig = app.jira;
  if (!jiraConfig?.enabled || !jiraConfig.instanceId || !jiraConfig.projectKey) {
    return null;
  }

  const config = await getInstances();
  const instance = config.instances[jiraConfig.instanceId];
  if (!Object.hasOwn(config.instances, jiraConfig.instanceId) || !instance) {
    console.log(`📊 JIRA instance ${jiraConfig.instanceId} not found for app ${appId}; skipping report`);
    throw instanceGone(jiraConfig.instanceId);
  }

  const [sprintTickets, recentlyCompleted] = await Promise.all([
    getSprintTickets(instance, jiraConfig.projectKey),
    getRecentlyCompleted(instance, jiraConfig.projectKey)
  ]);

  const todo = sprintTickets.filter(t => t.statusCategory === 'To Do');
  const inProgress = sprintTickets.filter(t => t.statusCategory === 'In Progress');
  const done = sprintTickets.filter(t => t.statusCategory === 'Done');

  const totalPoints = sprintTickets.reduce((sum, t) => sum + (t.storyPoints || 0), 0);
  const completedPoints = done.reduce((sum, t) => sum + (t.storyPoints || 0), 0);
  const inProgressPoints = inProgress.reduce((sum, t) => sum + (t.storyPoints || 0), 0);

  // Generate AI-powered narrative status summary
  const blocked = sprintTickets.filter(t =>
    t.status?.toLowerCase().includes('block') ||
    (t.priority === 'Highest' && t.statusCategory === 'To Do')
  );
  // Deleted while JIRA answered: send nothing, so no run is saved after the erasure.
  if (!await runWhileInstanceExists(jiraConfig.instanceId, () => true)) throw instanceGone(jiraConfig.instanceId);
  const statusSummary = await generateNarrativeSummary(app.name, recentlyCompleted, inProgress, blocked, todo, appId, jiraConfig.instanceId);

  const report = {
    appId,
    appName: app.name,
    projectKey: jiraConfig.projectKey,
    instanceId: jiraConfig.instanceId,
    generatedAt: new Date().toISOString(),
    date: todayInTimezone(await getUserTimezone()),
    statusSummary,
    summary: {
      totalTickets: sprintTickets.length,
      todo: todo.length,
      inProgress: inProgress.length,
      done: done.length,
      totalPoints,
      completedPoints,
      inProgressPoints,
      remainingPoints: totalPoints - completedPoints,
      completionRate: sprintTickets.length > 0
        ? Math.round((done.length / sprintTickets.length) * 100)
        : 0,
      recentlyCompletedCount: recentlyCompleted.length
    },
    tickets: {
      todo: todo.map(t => ticketSummary(t)),
      inProgress: inProgress.map(t => ticketSummary(t)),
      done: done.map(t => ticketSummary(t)),
      recentlyCompleted: recentlyCompleted.map(t => ticketSummary(t, ['resolvedAt']))
    }
  };

  const saved = await runWhileInstanceExists(jiraConfig.instanceId, async () => {
    await ensureDir(REPORTS_DIR);
    await atomicWrite(join(REPORTS_DIR, `${appId}-${report.date}.json`), report);
    return true;
  });
  if (!saved) {
    // Deleted during the model call: a run it made may have landed after the delete's purge.
    await purgeStoredRunsBySource('jira-status-report', { subjectRef: reportSubjectRef(jiraConfig.instanceId) });
    throw instanceGone(jiraConfig.instanceId);
  }
  console.log(`📊 JIRA status report generated for ${app.name} (${jiraConfig.projectKey})`);

  return report;
}

/**
 * Generate status reports for all JIRA-enabled active apps.
 * Returns the reports plus every app that was left out and why, so the caller
 * can name it instead of guessing from a count.
 */
export async function generateAllReports() {
  const apps = await getActiveApps();
  const jiraApps = apps.filter(app => app.jira?.enabled && app.jira?.instanceId && app.jira?.projectKey);

  if (jiraApps.length === 0) {
    console.log(`📊 No JIRA-enabled apps found for status report generation`);
    return { reports: [], skipped: [] };
  }

  const results = await Promise.allSettled(
    jiraApps.map(app => generateReport(app.id, app))
  );
  const reports = [];
  const skipped = [];
  const skipCodes = [];
  results.forEach((result, index) => {
    const app = jiraApps[index];
    if (result.status === 'fulfilled') {
      if (result.value) reports.push(result.value);
      return;
    }
    const reason = result.reason?.message || String(result.reason);
    if (result.reason?.code !== 'JIRA_INSTANCE_NOT_FOUND') console.error(`❌ JIRA status report failed for ${app.name}: ${reason}`);
    skipped.push({ appId: app.id, appName: app.name, reason });
    skipCodes.push(result.reason?.code);
  });
  if (reports.length === 0 && skipped.length > 0) {
    const message = `No JIRA report could be generated: ${skipped.map(s => `${s.appName}: ${s.reason}`).join('; ')}`;
    // Only deleted instances is a handled configuration state, not an upstream fault.
    if (skipCodes.every(code => code === 'JIRA_INSTANCE_NOT_FOUND')) throw new ServerError(message, { status: 404, code: 'JIRA_INSTANCE_NOT_FOUND' });
    throw new ServerError(message, { status: 502, code: 'JIRA_REPORTS_FAILED' });
  }

  console.log(`📊 Generated ${reports.length} JIRA status reports`);
  return { reports, skipped };
}

/** Split `<appId>-<YYYY-MM-DD>.json`; an app id may itself contain dashes. */
function parseReportFilename(filename) {
  const match = /^(.+)-(\d{4}-\d{2}-\d{2})\.json$/.exec(filename);
  return match ? { appId: match[1], date: match[2], filename } : null;
}

async function reportFiles(appId) {
  await ensureDir(REPORTS_DIR);
  return (await readdir(REPORTS_DIR))
    .map(parseReportFilename)
    .filter(entry => entry && (!appId || entry.appId === appId))
    .sort((a, b) => b.date.localeCompare(a.date));
}

/**
 * Erase the reports stored for one JIRA instance, judged by each report's own `instanceId`. A file that cannot
 * be attributed is kept and counted. The instance's report runs carry its `subjectRef`; older runs carry none,
 * so every report run is purged once no instance remains.
 */
export async function deleteReportsForInstance(instanceId, { noInstancesRemain = false } = {}) {
  const names = await readdir(REPORTS_DIR).catch(err => {
    if (err.code === 'ENOENT') return [];
    throw err;
  });
  let removed = 0;
  let unattributed = 0;
  for (const { filename } of names.map(parseReportFilename).filter(Boolean)) {
    const filepath = join(REPORTS_DIR, filename);
    const report = await readJSONFile(filepath, null, { logError: false });
    if (typeof report?.instanceId !== 'string') {
      unattributed++;
      continue;
    }
    if (report.instanceId !== instanceId) continue;
    await rm(filepath, { force: true });
    removed++;
  }
  if (unattributed > 0) console.warn(`⚠️ Kept ${unattributed} unreadable JIRA report file(s) during instance deletion`);
  const runs = await purgeStoredRunsBySource('jira-status-report',
    noInstancesRemain ? {} : { subjectRef: reportSubjectRef(instanceId) });
  console.log(`🧹 Removed ${removed} JIRA status report(s) and ${runs} report run(s)`);
  return { removed, unattributed, runs };
}

/**
 * Get a stored report by app and date
 */
export async function getReport(appId, date) {
  const filename = `${appId}-${date}.json`;
  const filepath = join(REPORTS_DIR, filename);
  return readJSONFile(filepath, null);
}

/**
 * List all reports, optionally filtered by appId.
 * Returns summary data from each report for display in lists.
 */
export async function listReports(appId = null) {
  const entries = await reportFiles(appId);

  const results = await Promise.all(
    entries.map(async entry => {
      const filepath = join(REPORTS_DIR, entry.filename);
      const report = await readJSONFile(filepath, null);
      if (!report) return null;
      return {
        appId: entry.appId,
        date: entry.date,
        appName: report.appName,
        projectKey: report.projectKey,
        generatedAt: report.generatedAt,
        summary: report.summary
      };
    })
  );

  return results.filter(Boolean);
}
