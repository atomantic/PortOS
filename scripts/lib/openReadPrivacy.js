/**
 * Boot-smoke check that no open read gives another device a private value of an install without a password.
 *
 * `seedPrivateFiles` writes a recognizable text into every setting that GET /api/settings keeps for an operator, and
 * `checkOpenReads` adds a CoS task, a job prompt, a scheduled task prompt, the Persistent Mind instructions and a birth
 * date. Then it calls each open GET as another device and fails with the name of every route that returns one of them,
 * or the path of the data folder. The settings come from the table that the route uses, so a setting that becomes
 * private fails here until it has a text of its own.
 *
 * It cannot see a read with a path parameter or a required query, data that is in PostgreSQL (the smoke server has
 * none), an agent, or a local model runtime. Cover those with a route test: `expectHostDetailsHidden` in
 * server/test/helpers/hostControlTestHarness.js.
 */
import { mkdirSync, readFileSync, writeFileSync } from 'fs';
import { basename, dirname, join } from 'path';
import { DEV_PROXY_CLIENT_ADDRESS_HEADER } from '../../lib/portosAuthCore.js';
import { getApiRouteCatalog } from '../../server/lib/apiRouteGraph.js';
import { isHostControlRoute } from '../../server/lib/hostControlRoutes.js';
import { deepMerge } from '../../server/lib/objects.js';
import { SETTINGS_READ_ACCESS } from '../../server/lib/settings/readAccess.js';

const SEED = 'private-seed-';
const SEED_RE = new RegExp(`${SEED}[\\w.-]*\\w`, 'g');
const LATITUDE = 12.345671;
const BIRTH_DATE = '1931-07-23';
const TASK_TYPE = 'feature-ideas';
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
  '/api/rapid-reader/accelerando',
  '/api/video-gen/higgsfield-models/unsupported',
];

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
  voice: { stt: { modelPath: `${SEED}voice.stt` }, llm: { systemPrompt: `${SEED}voice.llm` }, facetime: { targetHandle: `${SEED}voice.facetime` } },
});

/** Settings in which every value that an open read leaves out is recognizable. */
export function privateSettings(blender, access = SETTINGS_READ_ACCESS) {
  const shaped = shapedSettings(blender);
  const paths = Object.entries(access).filter(([, rule]) => rule !== 'open')
    .flatMap(([key, rule]) => rule.hidden?.map((path) => `${key}.${path}`) ?? key);
  const unknown = paths.filter((path) => !path.includes('.') && !shaped[path]);
  if (unknown.length) throw new Error(`Add ${unknown.join(', ')} to shapedSettings in scripts/lib/openReadPrivacy.js, so the open reads are checked for it.`);
  return paths.reduce((settings, path) => deepMerge(settings, nest(path, shaped[path] ?? `${SEED}${path}`)), {});
}

/** Before boot: the private settings and one tool record, in the disposable install root. */
export function seedPrivateFiles(root) {
  const data = join(root, 'data');
  const write = (path, value, options) => {
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, value, options);
  };
  // In a folder of its own, because PortOS refuses a tool that is directly in the home folder.
  const blender = join(root, 'home', `${SEED}blender`, 'bin', 'blender');
  write(blender, '#!/bin/sh\nexit 1\n', { mode: 0o755 });
  const settingsFile = join(data, 'settings.json');
  write(settingsFile, JSON.stringify(deepMerge(JSON.parse(readFileSync(settingsFile, 'utf8')), privateSettings(blender)), null, 2));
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

  await operator('POST /api/cos/tasks', { description: `${SEED}task` });
  await operator('POST /api/cos/jobs', { name: 'Example', enabled: false, promptTemplate: `${SEED}job` });
  await operator(`PUT /api/cos/schedule/task/${TASK_TYPE}`, { prompt: `${SEED}schedule` });
  await operator('PUT /api/cos/config', { persistentMindPrompt: { instructions: `${SEED}mind` } });
  await operator('PUT /api/meatspace/birth-date', { birthDate: BIRTH_DATE });
  await operator('POST /api/character/event', { description: `${SEED}character` });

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
    'GET /api/cos/tasks': [`${SEED}task`],
    'GET /api/cos/jobs': [`${SEED}job`],
    [`GET /api/cos/schedule/task/${TASK_TYPE}/prompt`]: [`${SEED}schedule`],
    'GET /api/cos/config': [`${SEED}mind`],
    'GET /api/meatspace/birth-date': [named[BIRTH_DATE]],
    'GET /api/character': [`${SEED}character`, named[age]],
  };
  for (const [route, expected] of Object.entries(readable)) {
    const found = privateValues(await operator(route));
    const missing = expected.filter((value) => !found.includes(value));
    if (missing.length) throw new Error(`Open read check: ${route} no longer shows ${missing.join(', ')} to this machine. Update the seeds in scripts/lib/openReadPrivacy.js.`);
  }

  const open = getApiRouteCatalog().routes
    .filter(({ method, path }) => method === 'GET' && !/[:*]/.test(path) && !isHostControlRoute('GET', path) && !SKIPPED.includes(path));
  const queue = open.values();
  const leaks = [];
  let answered = 0;
  await Promise.all(Array.from({ length: CONCURRENCY }, async () => {
    for (const { path } of queue) {
      const { status, body } = await call(path, { headers: OTHER_DEVICE }).catch(() => ({ status: 0, body: '' }));
      if (status === 200) answered += 1;
      const found = privateValues(body);
      if (found.length) leaks.push(`  GET ${path} returns ${found.join(', ')}`);
    }
  }));
  if (leaks.length) {
    throw new Error(`Another device on the network can read private values without a password:\n${leaks.sort().join('\n')}\nLeave them out when requestHasHostControl(req) is false, or refuse the read in server/lib/hostControlRoutes.js.`);
  }
  if (answered < open.length / 2) throw new Error(`Open read check: only ${answered} of ${open.length} open reads answered another device.`);
  console.log(`🔒 Another device can read no private value: ${answered} of ${open.length} open reads answered with data.`);
}
