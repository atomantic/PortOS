/**
 * Boot-smoke check that no open read gives another device a private value of an install without a password.
 *
 * `seedPrivateFiles` writes a recognizable text into every setting and app field that GET /api/settings and
 * GET /api/apps keep for an operator, and `checkOpenReads` adds a CoS task, a task template, a job prompt, a scheduled
 * task prompt, the Persistent Mind instructions, a birth date, an artist and a music video. A learning failure sample and a
 * stored branch-reconcile outcome, both of which quote the data folder, are seeded on disk. Then it calls each open GET
 * as another device and fails with the name of every route that returns one of them, or the path of the data folder.
 * The settings and app fields come from the tables that the routes use, so one that becomes private fails here until it
 * has a text of its own.
 *
 * Of the reads with a path parameter it calls only SEEDED_READS. It cannot see a required query, data that is in
 * PostgreSQL (the smoke server has none), an agent, or a local model runtime. Cover those with a route test:
 * `expectHostDetailsHidden` in server/test/helpers/hostControlTestHarness.js.
 */
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { basename, dirname, join } from 'node:path';
import { DEV_PROXY_CLIENT_ADDRESS_HEADER } from '../../lib/portosAuthCore.js';
import { getApiRouteCatalog } from '../../server/lib/apiRouteGraph.js';
import { APP_READ_ACCESS } from '../../server/lib/apps/readAccess.js';
import { isHostControlRoute } from '../../server/lib/hostControlRoutes.js';
import { deepMerge } from '../../server/lib/objects.js';
import { SETTINGS_READ_ACCESS } from '../../server/lib/settings/readAccess.js';

const SEED = 'private-seed-';
const SEED_RE = new RegExp(`${SEED}[\\w.-]*\\w`, 'g');
const LATITUDE = 12.345671;
const BIRTH_DATE = '1931-07-23';
const TASK_TYPE = 'feature-ideas';
const APP_ID = 'example-app';
const CONCURRENCY = 8;
const READ_TIMEOUT_MS = 30000;
const OTHER_DEVICE = { [DEV_PROXY_CLIENT_ADDRESS_HEADER]: '192.0.2.1' };

/** Reads that call an outside service each time, so a smoke run leaves them alone. All return public catalogs or versions. */
const SKIPPED = [
  '/api/image-gen/fal-models',
  '/api/image-gen/runway-models',
  '/api/local-llm/status',
  '/api/loras/search/video',
  '/api/loras/suggestions',
  '/api/video-gen/higgsfield-models/unsupported',
];

/** Reads of one seeded record, by the kind of record whose id they take. */
const SEEDED_READS = {
  app: ['/api/apps/:id/task-types'],
  artist: ['/api/artists/:id/submission-profile'],
  musicVideo: ['/api/music-video/:id', '/api/music-video/:id/blender'],
  // Answers for any well-formed id, so it needs no Catalog record.
  place: ['/api/catalog/ingredients/:id/photoreal'],
};

const nest = (path, value) => path.split('.').reduceRight((inner, key) => ({ [key]: inner }), value);

/** Private settings that are not one text. `blender` is the path of an executable that exists. */
const shapedSettings = (blender) => ({
  'backup.excludePaths': [`${SEED}backup.excludePaths`],
  codeAnimationExecution: { blender: { executable: blender, executionMode: 'contained', engine: 'CYCLES' } },
  codeAnimationExecutionArmed: { executable: blender, fingerprint: `${SEED}codeAnimationExecutionArmed`, executionMode: 'contained', engine: 'CYCLES' },
  credentialBootstraps: {
    example: {
      label: 'Example', command: `${SEED}credentialBootstraps.command`, args: [`${SEED}credentialBootstraps.args`],
      envCommand: [`${SEED}credentialBootstraps.envCommand`], setupCommand: `${SEED}credentialBootstraps.setupCommand`,
    },
  },
  location: { lat: LATITUDE, lon: 23.456781, label: `${SEED}location` },
  musicVideoPublishing: { platforms: { youtube: { enabled: true, account: `${SEED}musicVideoPublishing` } } },
  portosMetricsStitch: { workspaceId: `${SEED}portosMetricsStitch.workspace`, contextId: `${SEED}portosMetricsStitch.context` },
  privacy: { recheck: { enabled: false, cronExpression: '0 3 * * 1' }, note: `${SEED}privacy` },
  'skills.externalDirs': [`${SEED}skills.externalDirs`],
  voice: { stt: { modelPath: `${SEED}voice.stt` }, llm: { systemPrompt: `${SEED}voice.llm`, personality: { customPrompt: `${SEED}voice.personality` } }, facetime: { targetHandle: `${SEED}voice.facetime` } },
});

const appText = (field) => `${SEED}app.${field}`;

/** Private app fields. With a `lifecycle` the app list starts no PM2 read for the app, and without a status port no probe. */
const SHAPED_APP = {
  ...Object.fromEntries(['repoPath', 'pm2Home', 'appIconPath', 'envFile', 'buildCommand', 'updateCommand', 'editorCommand', 'forgeAccount', 'deploymentModel', 'privateLaunchHost']
    .map((field) => [field, appText(field)])),
  ...Object.fromEntries(['companionRepoPaths', 'startCommands', 'prReviewerAuthors', 'trustedIssueAuthors', 'issueFilingLabels'].map((field) => [field, [appText(field)]])),
  privateLaunchPolicy: { token: appText('privateLaunchPolicy') },
  processes: [{
    name: 'example',
    cwd: appText('processes.cwd'),
    command: appText('processes.command'),
    env: { EXAMPLE: appText('processes.env') },
  }],
  lifecycle: { start: appText('lifecycle.start'), stop: appText('lifecycle.stop'), restart: appText('lifecycle.restart') },
  nativeLaunch: { label: 'Example', command: appText('nativeLaunch'), processName: 'example' },
  jira: { enabled: true, instanceId: appText('jira.instanceId'), projectKey: appText('jira.projectKey'), assignee: appText('jira.assignee') },
  datadog: { enabled: true, instanceId: appText('datadog.instanceId'), serviceName: appText('datadog.serviceName') },
  prReviewerAuthorPolicy: { repository: 'example/example', logins: [appText('prReviewerAuthorPolicy')] },
  trustedIssueAuthorPolicy: { repository: 'example/example', logins: [appText('trustedIssueAuthorPolicy')] },
  featurePriorities: [{ id: 'example', label: 'Example', paths: ['src'], priority: 'P0', note: appText('featurePriorities') }],
  taskTypeOverrides: { [TASK_TYPE]: { enabled: false, taskMetadata: { issueExcludeLabels: [appText('taskTypeOverrides')] } } },
  referenceRepos: [{ id: 'example', name: appText('referenceRepos') }],
  issueWatcherState: { approvedPullRequests: { example: appText('issueWatcherState') } },
  pendingMergePrs: [{ prNumber: 1, sourceTask: { description: appText('pendingMergePrs') } }],
};

/** A record in which every value that `access` keeps out of an open read is recognizable. */
function privateRecord(access, shaped, shapedName) {
  const paths = Object.entries(access).filter(([, rule]) => rule !== 'open')
    .flatMap(([key, rule]) => rule.hidden?.map((path) => `${key}.${path}`) ?? key);
  const unknown = paths.filter((path) => !path.includes('.') && !shaped[path]);
  if (unknown.length) throw new Error(`Add ${unknown.join(', ')} to ${shapedName} in scripts/lib/openReadPrivacy.js, so the open reads are checked for it.`);
  return paths.reduce((record, path) => deepMerge(record, nest(path, shaped[path] ?? `${SEED}${path}`)), {});
}

/** Settings in which every value that an open read leaves out is recognizable. */
export const privateSettings = (blender, access = SETTINGS_READ_ACCESS) => privateRecord(access, shapedSettings(blender), 'shapedSettings');

/** The app record that an open read of the app list has to strip. */
export const privateApp = (access = APP_READ_ACCESS) => ({ name: 'Example', ...privateRecord(access, SHAPED_APP, 'SHAPED_APP') });

/** Before boot: the private settings, one app and one tool record, in the disposable install root. */
export function seedPrivateFiles(root) {
  const data = join(root, 'data');
  const write = (path, value, options) => {
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, value, options);
  };
  // In a folder of its own, because PortOS refuses a tool that is directly in the home folder.
  const blender = join(root, 'home', `${SEED}blender`, 'bin', 'blender');
  write(blender, '#!/bin/sh\nexit 1\n', { mode: 0o755 });
  const extend = (name, patch, initial) => {
    const file = join(data, name);
    const current = initial && !existsSync(file) ? initial : JSON.parse(readFileSync(file, 'utf8'));
    write(file, JSON.stringify(deepMerge(current, patch), null, 2));
  };
  extend('settings.json', privateSettings(blender));
  // No row in SETTINGS_READ_ACCESS, but the open avatar library reads the channels.
  extend('settings.json', { voiceAvatarChannels: { channels: [{ label: 'Example', agent: { customPrompt: `${SEED}channel.customPrompt` } }] } });
  // Stored text from a failed run or an older version can quote a host path.
  const bucket = { completed: 1, succeeded: 0, failed: 1, totalDurationMs: 1000 };
  extend('cos/learning.json', {
    byTaskType: { [TASK_TYPE]: bucket },
    failureSignatures: { unknown: { recent: [{ taskType: TASK_TYPE, recordedAt: '2026-01-01T00:00:00.000Z', messageSnippet: `Could not read ${data}` }] } },
    totals: bucket,
  }, { version: 2, byTaskType: {}, errorPatterns: {} });
  extend('cos/task-schedule.json', {
    executions: { 'task:branch-reconcile': { perApp: { [APP_ID]: {
      lastRun: null, count: 0, branchReconcileOutcome: { status: 'incomplete', supersededSourceEvidence: { release: data } },
    } } } },
  }, { version: 2, tasks: {}, executions: {} });
  extend('apps.json', { apps: { [APP_ID]: privateApp() } });
  write(join(data, 'tools', 'example.json'), JSON.stringify({
    id: 'example', name: 'Example', category: 'example', enabled: true, config: { path: `${SEED}tool.config` },
  }));
}

/** After boot, before a password is set. Throws with one line for each route that gives a private value away. */
export async function checkOpenReads(port, root) {
  const call = async (path, options) => {
    const response = await fetch(`http://127.0.0.1:${port}${path}`, { redirect: 'manual', signal: AbortSignal.timeout(READ_TIMEOUT_MS), ...options });
    return { status: response.status, body: await response.text() };
  };
  const operator = async (route, body) => {
    const [method, path] = route.split(' ');
    const answer = await call(path, { method, headers: { 'Content-Type': 'application/json' }, body: body && JSON.stringify(body) });
    if (answer.status >= 300) throw new Error(`Open read check: ${route} from this machine got ${answer.status}: ${answer.body.slice(0, 200)}`);
    return answer.body;
  };

  const create = async (route, body) => JSON.parse(await operator(route, body)).id;

  await operator('POST /api/cos/tasks', { description: `${SEED}task` });
  await operator('POST /api/cos/templates', { name: `${SEED}template.name`, description: `${SEED}template`, context: `${SEED}template.context` });
  await operator('POST /api/cos/jobs', { name: 'Example', enabled: false, promptTemplate: `${SEED}job` });
  await operator(`PUT /api/cos/schedule/task/${TASK_TYPE}`, { prompt: `${SEED}schedule` });
  await operator('PUT /api/cos/config', { persistentMindPrompt: { instructions: `${SEED}mind` } });
  await operator('PUT /api/meatspace/birth-date', { birthDate: BIRTH_DATE });
  await operator('POST /api/character/event', { description: `${SEED}character` });
  const seededIds = {
    app: APP_ID,
    artist: await create('POST /api/artists', {
      name: 'Example', contactEmail: `${SEED}artist.contactEmail`, location: `${SEED}artist.location`, submissionNotes: `${SEED}artist.submissionNotes`,
    }),
    musicVideo: await create('POST /api/music-video', { name: 'Example' }),
    place: 'example-place',
  };
  const seededReads = Object.entries(SEEDED_READS)
    .flatMap(([kind, routes]) => routes.map((route) => ({ route, path: route.replace(':id', seededIds[kind]) })));
  const seededPath = (wanted) => seededReads.find(({ route }) => route === wanted).path;
  const film = seededPath('/api/music-video/:id/blender');

  const age = String(JSON.parse(await operator('GET /api/character')).ageYears).slice(0, 6);
  const named = {
    [LATITUDE]: 'the location', [BIRTH_DATE]: 'the birth date', [age]: 'the exact age',
    // Every spelling of the path holds the name of the disposable root.
    [basename(root)]: 'the path of the data folder',
  };
  const privateValues = (text) => [...new Set([
    ...(text.match(SEED_RE) ?? []), ...Object.keys(named).filter((value) => text.includes(value)).map((value) => named[value]),
  ])];

  // A text that not even this machine can read back would make the check below pass for nothing.
  const readable = {
    'GET /api/settings': privateValues(JSON.stringify(privateSettings(`${SEED}blender`))),
    'GET /api/tools': [`${SEED}tool.config`],
    'GET /api/voice/avatar/library': [`${SEED}channel.customPrompt`],
    'GET /api/cos/tasks': [`${SEED}task`],
    'GET /api/cos/jobs': [`${SEED}job`],
    [`GET /api/cos/schedule/task/${TASK_TYPE}/prompt`]: [`${SEED}schedule`],
    'GET /api/cos/config': [`${SEED}mind`],
    'GET /api/meatspace/birth-date': [named[BIRTH_DATE]],
    'GET /api/character': [`${SEED}character`, named[age]],
    'GET /api/cos/templates/popular': ['template.name', 'template', 'template.context'].map((name) => `${SEED}${name}`),
    // The stored launch host is deliberately untrusted: the app list replaces it
    // with a verified runtime-derived host or null. An independent presentation
    // test verifies an actual positive receipt, without exposing a smoke listener.
    'GET /api/apps': privateValues(JSON.stringify(privateApp())).filter(value => value !== appText('privateLaunchHost')),
    'GET /api/artists': ['contactEmail', 'location', 'submissionNotes'].map((name) => `${SEED}artist.${name}`),
    [`GET ${film}`]: [named[basename(root)]],
    [`GET ${seededPath('/api/catalog/ingredients/:id/photoreal')}`]: [named[basename(root)]],
    'GET /api/cos/learning/dashboard': [named[basename(root)]],
    // The operator-only full inventory keeps the stored evidence, so it shows that the seed is there.
    'GET /api/cos/schedule/branch-reconcile': [named[basename(root)]],
  };
  for (const [route, expected] of Object.entries(readable)) {
    const found = privateValues(await operator(route));
    if (route === 'GET /api/apps' && found.includes(appText('privateLaunchHost'))) throw new Error('Open read check: GET /api/apps trusts an unverified stored private launch host.');
    const missing = expected.filter((value) => !found.includes(value));
    if (missing.length) throw new Error(`Open read check: ${route} no longer shows ${missing.join(', ')} to this machine. Update the seeds in scripts/lib/openReadPrivacy.js.`);
  }

  const open = getApiRouteCatalog().routes
    .filter(({ method, path }) => method === 'GET' && !/[:*]/.test(path) && !isHostControlRoute('GET', path) && !SKIPPED.includes(path))
    .map(({ path }) => ({ route: path, path }))
    .concat(seededReads.filter(({ path }) => !isHostControlRoute('GET', path)));
  const queue = open.values();
  const leaks = [];
  let answered = 0;
  await Promise.all(Array.from({ length: CONCURRENCY }, async () => {
    for (const { route, path } of queue) {
      const { status, body } = await call(path, { headers: OTHER_DEVICE }).catch(() => ({ status: 0, body: '' }));
      if (status === 200) answered += 1;
      const found = privateValues(body);
      if (found.length) leaks.push(`  GET ${route} returns ${found.join(', ')}`);
    }
  }));
  if (leaks.length) {
    throw new Error(`Another device on the network can read private values without a password:\n${leaks.sort().join('\n')}\nLeave them out when requestHasHostControl(req) is false, or refuse the read in server/lib/hostControlRoutes.js.`);
  }
  if (answered < open.length / 2) throw new Error(`Open read check: only ${answered} of ${open.length} open reads answered another device.`);
  console.log(`🔒 Another device can read no private value: ${answered} of ${open.length} open reads answered with data.`);
}
