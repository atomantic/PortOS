/**
 * One read-only inventory of the additional software PortOS manages, for
 * Settings › Software. Every row reuses the status service that the component's
 * own page already uses, so this page and that home cannot disagree, and every
 * update action is one of those homes' existing endpoints (the client maps
 * `action.kind` to it). A slow or failing probe degrades only its own rows.
 *
 * Storage: `ephemeral-file` — `data/cache/software-inventory.json` is a
 * regenerable, machine-local snapshot (never federated or seeded). Settings ›
 * Software paints it immediately and revalidates in the background. An
 * unreadable cache is probed live and is not rewritten from the failed read.
 */
import { readFile } from 'node:fs/promises';
import { isDeepStrictEqual } from 'node:util';
import { join } from 'node:path';
import { PORTOS_APP_ID } from '../lib/appIdentity.js';
import { atomicWrite, readJSONFile } from '../lib/fileUtils.js';
import { PATHS } from '../lib/paths.js';
import { emitToOperators } from './socketIo.js';
import { resolveCondaEnvPython } from '../lib/condaEnv.js';
import { resolveRiggingPython } from './rigging/runtime.js';
import { compareHarnessVersions } from '../lib/harnessOutput.js';
import { softwareChangedAt } from '../lib/softwareJobLog.js';
import { isSupportedBlenderVersion, LATEST_BLENDER_VERSION } from '../lib/blenderVersion.js';
import { DECISION_CLASSIFIER_ENGINES, reduceEmbeddingHeadStatus, reduceJevStatus, reduceLayaStatus } from '../lib/decisionClassifiers.js';
import { LOCAL_MODEL_ENGINES } from '../lib/ui/copyGlossary.js';
import { ABUSE_GUARD_PAGE_PATH } from '../lib/navManifest.js';

const PROBE_TIMEOUT_MS = 20_000;
// Short enough that a return visit rechecks, long enough that painting the page
// does not re-run every probe. Older snapshots still paint, tagged stale.
const INVENTORY_TTL_MS = 15 * 60 * 1000;
const CACHE_FILE = join(PATHS.data, 'cache', 'software-inventory.json');
const UPDATE_HOME = { path: `/apps/${PORTOS_APP_ID}/update`, label: 'PortOS update' };
const HOMES = Object.freeze({
  update: UPDATE_HOME,
  browser: { path: '/browser', label: 'Browser' },
  database: { path: '/settings/database', label: 'Database' },
  harnesses: { path: '/ai/harnesses', label: 'Harnesses' },
  localLlm: { path: '/models/llms-runtimes', label: 'Model runtimes' },
  ytdlp: { path: '/devtools/video-download', label: 'Video download' },
  github: { path: '/devtools/github', label: 'GitHub' },
  codeAnimation: { path: '/code-animation/production', label: 'Code animation' },
  supercollider: { path: '/music/generate/render?engine=code&lang=supercollider', label: 'SuperCollider' },
  models3d: { path: '/models/3d', label: '3D models' },
  promptGuard: { path: ABUSE_GUARD_PAGE_PATH, label: 'Abuse Guard' },
  // Each engine's own page owns Install and Repair.
  ...Object.fromEntries(DECISION_CLASSIFIER_ENGINES.map((engine) => [engine.id, { path: engine.managePath, label: engine.name }])),
});

const SOFTWARE_GROUPS = Object.freeze([
  'Runtime', 'Browser', 'Agent harnesses', 'Local AI', 'Media tools', 'Environments',
]);


const USED_BY = Object.freeze({
  node: 'PortOS server',
  nvm: 'Node installs',
  pm2: 'Process manager',
  'pm2-boot-privacy': 'Boot service',
  browser: 'Browsing',
  postgresql: 'PortOS database',
  ollama: 'Local models',
  lmstudio: 'Local models',
  splash: 'Local models',
  omlx: 'Local models',
  jev: 'Decisions',
  'laya-mlx': 'Decisions',
  'embedding-head': 'Decisions',
  'prompt-guard': 'Untrusted content',
  'prompt-guard-candidate': 'Shadow scoring',
  ffmpeg: 'Film, Music Video, Video Gen and DAW',
  gh: 'GitHub, pull requests and agent runs',
  'yt-dlp': 'Video download',
  blender: 'Code animation',
  supercollider: 'Music',
  docker: 'Contained runs and SuperCollider',
});

const usedByFor = (id) => USED_BY[id] || (id?.startsWith('harness:') ? 'Agent runs' : id?.startsWith('conda:') ? '3D and rigging' : null);

const entry = (fields) => ({
  installed: null, version: null, latest: null, summary: null, hint: null, action: null, busy: null, home: null, ...fields,
  usedBy: fields.usedBy ?? usedByFor(fields.id),
});

const unknownRow = (id, name, group, home, error) => entry({
  id, name, group, home, state: 'unknown', summary: `Status could not be read${error ? `: ${error}` : '.'}`,
});

const withTimeout = (promise, ms) => {
  let timer;
  return Promise.race([
    promise,
    new Promise((_, reject) => { timer = setTimeout(() => reject(new Error(`timed out after ${ms / 1000}s`)), ms); }),
  ]).finally(() => clearTimeout(timer));
};

const jobLines = (job, lastJob) => ({
  activeJobId: job?.id ?? null,
  activeJobLines: job?.lines ?? [],
  recentJobLines: job ? [] : lastJob?.lines ?? [],
});

const nodeJobLines = ({ job, lastJob }, kind) => jobLines(
  job?.kind === kind ? job : null,
  lastJob?.kind === kind ? lastJob : null,
);

const nodeBusyLabel = (job) => (job ? `${job.kind === 'pm2-update' ? 'pm2' : 'Node'} update running` : null);
const ytDlpBusyLabel = (job) => (job ? (job.kind === 'ytdlp-install' ? 'Installing yt-dlp' : 'Updating yt-dlp') : null);
const ffmpegBusyLabel = (job) => (job ? 'Installing FFmpeg' : null);
const ghCliBusyLabel = (job) => (job ? 'Installing the GitHub CLI' : null);
const dockerBusyLabel = (job) => (job ? `${job.kind === 'docker-uninstall' ? 'Removing' : 'Installing'} Docker` : null);
const ollamaBusyLabel = (job) => (job ? 'Updating Ollama' : null);
const blenderBusyLabel = (job) => (job ? `Installing Blender ${job.version}` : null);
const managedRuntimeBusyLabel = (busy) => (busy ? 'Runtime operation in progress' : null);

function nodeRows(runtime) {
  const { node, nvm, pm2, releases } = runtime;
  // One Node/pm2 job runs at a time; while it does, neither row offers an action.
  const busy = nodeBusyLabel(runtime.job);
  const offer = releases?.offers?.[0] || null;
  const security = node.securityBaseline?.compliant === false || releases?.securityUpdate === true;
  const nodeState = !releases ? 'unknown'
    : security ? 'security'
      : node.inSupportedRange === false ? 'attention'
        : releases.latestInLine && compareHarnessVersions(node.version.replace(/^v/, ''), releases.latestInLine.version.replace(/^v/, '')) === -1 ? 'update'
          : 'current';
  const nodeRow = entry({
    ...nodeJobLines(runtime, 'node-update'),
    id: 'node', name: 'Node.js', group: 'Runtime', home: HOMES.update, installed: true,
    version: node.version, latest: releases?.latestInLine?.version || null, state: nodeState,
    summary: !releases ? runtime.releasesError
      : node.inSupportedRange === false ? `Outside the supported range ${node.supportedRange}.`
        : security ? 'A security release is available for this Node line.'
          : node.pinned ? 'PortOS is pinned to this Node.' : null,
    busy,
    action: !busy && runtime.canUpdate && offer && nodeState !== 'current'
      ? { kind: 'node-update', label: `Update to ${offer.version}`, version: offer.version, restarts: true }
      : null,
  });

  const nvmRow = entry({
    id: 'nvm', name: 'nvm', group: 'Runtime', home: HOMES.update,
    installed: Boolean(nvm), state: nvm ? 'current' : 'missing',
    version: nvm?.defaultVersion ? `default ${nvm.defaultVersion}` : null,
    summary: nvm ? `${nvm.installed?.length || 0} Node versions installed.` : runtime.blockedReason,
  });

  const privacy = pm2.daemon?.privacy;
  const applyPrivacy = Boolean(privacy?.missing.length);
  const restarts = pm2.daemonStale || applyPrivacy;
  const pm2NeedsAttention = pm2.cliBehind || restarts;
  const pm2Row = entry({
    ...nodeJobLines(runtime, 'pm2-update'),
    id: 'pm2', name: 'pm2', group: 'Runtime', home: HOMES.update, installed: Boolean(pm2.daemon || pm2.cli),
    version: pm2.daemon?.pm2Version || pm2.cli || null, latest: pm2.shipped || null,
    state: pm2NeedsAttention ? 'attention' : !pm2.shipped || !pm2.daemon?.pm2Version || !privacy ? 'unknown' : 'current',
    summary: [
      pm2.shipped && `PortOS ships ${pm2.shipped}`,
      `terminal ${pm2.cli || 'not installed'}`,
      `daemon ${pm2.daemon?.pm2Version || 'unknown'}`,
      pm2.latest && pm2.shipped && compareHarnessVersions(pm2.shipped, pm2.latest) === -1 && `npm has ${pm2.latest}; it arrives with a PortOS release`,
    ].filter(Boolean).join(', ') + '.',
    detail: [
      !privacy ? 'Daemon privacy status is unavailable.'
        : applyPrivacy ? `Daemon privacy settings missing — ${privacy.missing.join(', ')}.`
          : 'Both daemon privacy settings are configured.',
      privacy?.overrides.length ? `Existing overrides are preserved — ${privacy.overrides.join(', ')}.` : null,
      restarts ? 'Restarting the PM2 daemon restarts every app it manages, including apps outside PortOS.' : null,
    ].filter(Boolean).join(' '),
    busy,
    action: !busy && pm2.shipped && pm2NeedsAttention
      ? {
        kind: 'pm2-sync',
        label: applyPrivacy ? 'Apply privacy settings and restart' : restarts ? 'Sync and restart pm2' : 'Sync terminal pm2',
        restarts,
        ...(applyPrivacy ? { applyPrivacy } : {}),
      }
      : null,
  });
  const boot = pm2.bootPrivacy;
  if (!boot) return [nodeRow, nvmRow, pm2Row];
  const bootSummary = {
    current: 'Both privacy settings are configured in the boot service.',
    attention: 'The boot service is missing privacy settings. Repairing its file leaves the running daemon and apps up.',
    missing: 'No default PM2 boot service was found.',
    unknown: 'The PM2 boot service could not be read.',
    unsupported: 'PM2 boot service inspection is unavailable on this platform.',
  };
  const bootRow = entry({
    id: 'pm2-boot-privacy', name: 'PM2 boot privacy', group: 'Runtime', state: boot.state,
    summary: bootSummary[boot.state],
    detail: boot.state === 'current' && boot.system === 'systemd'
      ? 'After editing the unit, run sudo systemctl daemon-reload to load the new settings without restarting PM2.'
      : boot.repairable ? null : boot.instructions,
    action: !busy && boot.repairable ? { kind: 'pm2-boot-privacy', label: 'Repair boot service' } : null,
  });
  return [nodeRow, nvmRow, pm2Row, bootRow];
}

const BROWSER_STATES = Object.freeze({
  current: ['current', null],
  'restart-required': ['update', 'An installed update needs a browser restart.'],
  'downgrade-risk': ['attention', 'The installed Chrome is older than the running browser.'],
  'configuration-mismatch': ['attention', 'The connected browser differs from the configured app.'],
  stopped: ['unknown', 'The browser supervisor is stopped.'],
  unsupported: ['unsupported', 'Update comparison is available for Google Chrome on macOS.'],
  checking: ['unknown', 'Checking Chrome…'],
});

function browserRow(status, arch = process.arch) {
  const [state, summary] = BROWSER_STATES[status?.state] || ['unknown', 'Chrome update status could not be verified.'];
  const published = status?.publishedVersions?.[arch === 'arm64' ? 'mac_arm64' : 'mac'] || null;
  return entry({
    id: 'browser', name: 'PortOS Browser (Chrome)', group: 'Browser', home: HOMES.browser,
    installed: status?.installedVersion ? true : null, version: status?.runningVersion || null,
    latest: published || status?.installedVersion || null, state, summary,
    action: status?.state === 'restart-required'
      ? { kind: 'restart-browser', label: 'Restart browser', restarts: false } : null,
  });
}

const DAY_MS = 24 * 60 * 60 * 1000;
const EOL_WARNING_DAYS = 365;

function postgresUpdateHow({ mode, major, build }) {
  if (mode === 'docker') return 'Update PortOS. The update brings the pinned image and recreates the container on the existing volume.';
  if (/homebrew/i.test(build || '')) return `Upgrade postgresql@${major} and pgvector in the Homebrew section below, which checks that pgvector still loads afterwards.`;
  return `Update the system PostgreSQL ${major} package and pgvector together, then restart the server.`;
}

/** A minor release keeps the on-disk format; a new major needs a dump and restore (docs/STORAGE.md). */
function postgresRow(status, now = Date.now()) {
  const { version, major, line, releasesError } = status;
  const base = { id: 'postgresql', name: 'PostgreSQL', group: 'Runtime', home: HOMES.database, installed: version ? true : null, version };
  if (!version) return entry({ ...base, state: 'unknown', summary: 'The server version could not be read.' });
  if (!line) return entry({ ...base, state: 'unknown', summary: releasesError });
  const latest = `${major}.${line.latestMinor}`;
  const behind = versionBehind(version, latest);
  const eolMs = Date.parse(line.eolDate);
  const ended = !line.supported || eolMs <= now;
  const endingSoon = !ended && eolMs - now <= EOL_WARNING_DAYS * DAY_MS;
  const majorUpgrade = 'Moving to a newer major needs a dump and restore; see docs/STORAGE.md.';
  const summary = [
    ended ? `PostgreSQL ${major} reached end of life on ${line.eolDate} and gets no more security fixes. ${majorUpgrade}`
      : endingSoon ? `PostgreSQL ${major} reaches end of life on ${line.eolDate}. ${majorUpgrade}`
        : `Supported until ${line.eolDate}.`,
    behind && `${latest} carries this line's latest security and bug fixes; a minor update needs no data migration. ${postgresUpdateHow(status)}`,
  ].filter(Boolean).join(' ');
  return entry({ ...base, latest, state: ended ? 'security' : behind ? 'update' : endingSoon ? 'attention' : 'current', summary });
}

/** Who supplies a Homebrew copy, and the upstream release Homebrew has not published yet. */
function homebrewSummary(channel, upstream, aheadVersion) {
  const lag = aheadVersion ? ` ${upstream} has ${aheadVersion}; it can be installed once Homebrew publishes it.` : '';
  return `Homebrew ${channel.kind} ${channel.name}.${lag}`;
}

function harnessRows(harnesses) {
  return harnesses.map((harness) => entry({
    id: `harness:${harness.id}`, name: harness.label, group: 'Agent harnesses', home: HOMES.harnesses,
    installed: harness.installed === true, version: harness.version || null, latest: harness.latestVersion || null,
    state: harness.installed !== true ? 'missing' : harness.updateAvailable ? 'update' : harness.version ? 'current' : 'unknown',
    summary: harness.latestVersionSource === 'homebrew' && harness.installChannel
      ? homebrewSummary(harness.installChannel, 'npm', harness.npmAheadVersion)
      : harness.package ? `npm ${harness.package}` : null,
    action: harness.installed === true && harness.updateAvailable && harness.latestVersion
      ? { kind: 'harness-update', runtime: harness.id, label: `Update to ${harness.latestVersion}`, restarts: false }
      : null,
  }));
}

function ytDlpRow(status) {
  return entry({
    ...jobLines(status.job, status.lastJob),
    busy: ytDlpBusyLabel(status.job),
    id: 'yt-dlp', name: 'yt-dlp', group: 'Media tools', home: HOMES.ytdlp,
    installed: status.installed, version: status.version, latest: status.latestVersion,
    state: !status.installed ? 'missing' : status.updateAvailable ? 'update' : status.version ? 'current' : 'unknown',
    summary: status.installed ? (status.blockedReason || (status.methodLabel ? `Updates with ${status.methodLabel}.` : null)) : status.blockedReason,
    action: status.job
      ? null
      : status.installed && status.updateAvailable && status.canUpdate
        ? { kind: 'ytdlp-update', label: `Update to ${status.latestVersion}`, restarts: false }
        : !status.installed && status.canInstall
          ? { kind: 'ytdlp-install', label: 'Install yt-dlp', restarts: false }
          : null,
  });
}

// Required by the GitHub page, pull requests and agent runs, so the client lists it even while missing.
function ghCliRow(status) {
  return entry({
    id: 'gh', name: 'GitHub CLI', group: 'Runtime', home: HOMES.github, required: true,
    installed: status.installed, version: status.version,
    state: !status.installed ? 'missing' : status.version ? 'current' : 'unknown',
    summary: status.installed
      ? (status.version ? null : 'gh was found but its version could not be read.')
      : status.blockedReason || 'GitHub features need the GitHub CLI.',
    action: status.canInstall ? { kind: 'gh-install', label: 'Install GitHub CLI', restarts: false } : null,
  });
}

// Required by the media features, so the client lists it even while missing.
function ffmpegRow(status) {
  return entry({
    id: 'ffmpeg', name: 'FFmpeg', group: 'Media tools', required: true,
    installed: status.installed, version: status.version,
    state: !status.installed ? 'missing' : status.version ? 'current' : 'unknown',
    summary: status.installed
      ? (status.version ? null : 'FFmpeg was found but its version could not be read.')
      : status.blockedReason || 'Media features need FFmpeg.',
    action: status.canInstall ? { kind: 'ffmpeg-install', label: 'Install FFmpeg', restarts: false } : null,
  });
}

function localLlmRows(status) {
  const { ollama, lmstudio } = status;
  return [
    entry({
      ...jobLines(ollama.job, ollama.lastJob),
      busy: ollamaBusyLabel(ollama.job),
      id: 'ollama', name: 'Ollama', group: 'Local AI', home: HOMES.localLlm,
      installed: Boolean(ollama.installed), version: ollama.version, latest: ollama.latestVersion,
      state: !ollama.installed ? 'missing' : ollama.updateAvailable ? 'update' : ollama.version ? 'current' : 'unknown',
      summary: !ollama.installed ? null : [
        ollama.available ? `${ollama.modelCount || 0} models.` : 'Installed but not running, so its version is unknown.',
        ollama.latestVersionSource === 'homebrew' && ollama.installChannel && homebrewSummary(ollama.installChannel, 'GitHub', ollama.upstreamAheadVersion),
      ].filter(Boolean).join(' '),
      action: !ollama.job && ollama.updateAvailable && ollama.canUpgrade
        ? { kind: 'ollama-upgrade', label: `Update to ${ollama.latestVersion}`, restarts: false } : null,
    }),
    entry({
      id: 'lmstudio', name: 'LM Studio', group: 'Local AI', home: HOMES.localLlm,
      installed: Boolean(lmstudio.installed), state: lmstudio.installed ? 'current' : 'missing',
      summary: lmstudio.installed ? `${lmstudio.available ? 'Server running' : 'Server stopped'}; LM Studio updates itself.` : null,
    }),
  ];
}

// A managed model has no release line to compare against: its version is the pinned revision it was installed from.
const shortRevision = (revision) => (typeof revision === 'string' && revision ? revision.slice(0, 7) : null);
const issueText = (issue) => [issue?.message, issue?.action].filter((part) => typeof part === 'string' && part).join(' ') || null;

const DECISION_ENGINE_ROWS = Object.freeze({
  jev: { name: LOCAL_MODEL_ENGINES.jev.name, reduce: reduceJevStatus },
  'laya-mlx': { name: LOCAL_MODEL_ENGINES['laya-mlx'].name, reduce: reduceLayaStatus },
  'embedding-head': { name: LOCAL_MODEL_ENGINES['embedding-head'].name, reduce: reduceEmbeddingHeadStatus },
});
const DECISION_ENGINE_STATES = Object.freeze({
  ready: 'current', incomplete: 'attention', 'not-installed': 'missing', installing: 'missing', unsupported: 'unsupported', unavailable: 'unknown',
});

/** A decision-classifier engine row, read-only: `status` is the engine's own status read and its page owns Install and Repair. */
function decisionEngineRow(engineId, status) {
  const engine = DECISION_CLASSIFIER_ENGINES.find((entry) => entry.id === engineId);
  const reduced = DECISION_ENGINE_ROWS[engineId].reduce(status);
  const state = reduced.ready ? 'current' : DECISION_ENGINE_STATES[reduced.setupState] || 'unknown';
  return entry({
    id: engineId, name: DECISION_ENGINE_ROWS[engineId].name, group: 'Local AI', home: HOMES[engineId],
    installed: state === 'unknown' ? null : reduced.ready || state === 'attention',
    version: reduced.ready ? shortRevision(status?.revision) : null, state,
    summary: issueText(reduced.issue) || (reduced.ready ? `${engine.model}. ${engine.summary}` : engine.footprint),
    busy: reduced.setupState === 'installing' ? 'Installing' : null,
  });
}

function promptGuardRow(status) {
  const state = status.ready ? 'current' : status.selfTestFailed || status.setupState === 'incomplete' ? 'attention' : 'missing';
  return entry({
    id: 'prompt-guard', name: 'Prompt Guard', group: 'Local AI', home: HOMES.promptGuard,
    installed: state !== 'missing', version: status.ready ? shortRevision(status.revision) : null, state,
    summary: status.ready ? 'Screens untrusted content before a decision classifier or chat model reads it.'
      : status.selfTestFailed ? 'The installed classifier failed its self-test. Repair it on the Abuse Guard page.'
        : state === 'attention' ? issueText(status.runtimeIssue || status.lastInstallFailure) || 'Setup is incomplete. Repair it on the Abuse Guard page.'
          : 'Needs a Hugging Face read token with access to the gated model.',
  });
}

/** The shadow guard candidate, read-only: the Abuse Guard page owns Install and Remove. It is measured, never acting. */
function guardCandidateRow(status) {
  const state = status.ready ? 'current' : status.setupState === 'incomplete' ? 'attention' : 'missing';
  return entry({
    id: 'prompt-guard-candidate', name: 'Injection guard candidate', group: 'Local AI', home: HOMES.promptGuard,
    installed: state !== 'missing', version: status.ready ? shortRevision(status.revision) : null, state,
    summary: status.ready ? `${status.name}. Scored in shadow beside Prompt Guard; its verdict changes nothing.`
      : state === 'attention' ? issueText(status.lastInstallFailure) || 'Setup is incomplete. Repair or remove it on the Abuse Guard page.'
        : 'Optional. Installed on request to compare a second classifier with Prompt Guard.',
    busy: status.installing ? 'Installing' : null,
  });
}

/** Blender's own version, read from the app bundle or install directory without running it. */
async function readBlenderVersion(executable, { read = readFile } = {}) {
  if (!executable) return null;
  const bundle = executable.match(/^(.*?\.app)\/Contents\//);
  if (bundle) {
    const plist = await read(`${bundle[1]}/Contents/Info.plist`, 'utf8').catch(() => '');
    const version = plist.match(/<key>CFBundleShortVersionString<\/key>\s*<string>([^<]+)<\/string>/);
    if (version) return version[1].trim();
  }
  return executable.match(/blender-(\d+\.\d+(?:\.\d+)?)/i)?.[1] || null;
}

/** Find installed macOS Blender apps without launching them or changing the selected tool. */
export async function getInstalledBlenderCandidates({ platform = process.platform, roots } = {}) {
  if (platform !== 'darwin') return [];
  const { findInstalledBlenderApps } = await import('./blenderInstaller.js');
  return findInstalledBlenderApps({ roots, readVersion: (path) => readBlenderVersion(path) });
}

const versionBehind = (version, target) => {
  const [x, y] = [version, target].map((v) => v.split('.').map(Number));
  for (let i = 0; i < 3; i += 1) if ((x[i] || 0) !== (y[i] || 0)) return (x[i] || 0) < (y[i] || 0);
  return false;
};

/**
 * @param {object} execution `getCodeAnimationExecution()`
 * @param {{offer?: object|null, job?: object|null, lastJob?: object|null, candidates?: Array<{executable: string, version: string}>,
 *   checkedVersion?: string|null, platform?: string, read?: Function}} [context]
 */
async function blenderRow(execution, { offer = null, job = null, lastJob = null, candidates = [], checkedVersion = null, platform = process.platform, read } = {}) {
  const blender = execution.tools?.blender || {};
  const lane = execution.lanes?.blender || {};
  const version = (await readBlenderVersion(blender.executable, { read })) || checkedVersion;
  const latest = offer?.version || LATEST_BLENDER_VERSION;
  const unsupported = Boolean(version) && !isSupportedBlenderVersion(version);
  const behind = Boolean(version) && versionBehind(version, latest);
  const found = !blender.executable ? candidates[0] : null;
  const state = !blender.executable ? (found ? 'attention' : 'missing')
    : unsupported ? 'attention'
      : behind ? 'update'
        : lane.ready ? 'current' : 'attention';
  // A newer series PortOS has not been checked against is information, not a fault: a separate hint, never the state.
  const hint = offer?.newestSeries && offer.newestSeries !== offer.series && !versionBehind(offer.newestSeries, offer.series)
    ? `Blender ${offer.newestSeries} is out; PortOS is checked against ${offer.series}.` : null;
  const summary = !blender.executable
    ? (found ? `Blender ${found.version} is installed at ${found.executable}, but Code Animation has no Blender selected.` : blender.problem)
    : unsupported ? `Blender ${version} is older than the 4.2 series Code Animation supports.`
      : lane.ready ? `Renders in ${blender.executionMode} mode.` : lane.reason;
  const offerable = platform === 'darwin' && offer && !job && (!blender.executable || unsupported || behind);
  const checkable = Boolean(blender.executable) && !unsupported && !job && lane.checkable === true;
  return entry({
    ...jobLines(job, lastJob),
    id: 'blender', name: 'Blender', group: 'Media tools', home: HOMES.codeAnimation,
    installed: blender.executable || found ? true : null, version: version || found?.version || null, latest, state, summary, hint,
    busy: blenderBusyLabel(job),
    action: offerable
      ? { kind: 'blender-install', label: blender.executable ? `Update to ${offer.version}` : `Install Blender ${offer.version}`, restarts: false }
      : checkable ? { kind: 'blender-check', label: 'Run check', restarts: false } : null,
  });
}

async function readBlender({ fresh }) {
  const [execution, installer] = await Promise.all([import('./codeAnimation/execution.js'), import('./blenderInstaller.js')]);
  const darwin = process.platform === 'darwin';
  const [status, offer, candidates] = await Promise.all([
    execution.getCodeAnimationExecution(),
    darwin ? installer.getBlenderOffer({ fresh }) : null,
    darwin ? installer.findInstalledBlenderApps({ readVersion: (path) => readBlenderVersion(path) }) : [],
  ]);
  return blenderRow(status, { offer, candidates, job: installer.getBlenderJob(), lastJob: installer.getLastBlenderJob(), checkedVersion: execution.lastCheckedBlenderVersion() });
}

const superColliderBusyLabel = (job) => job ? 'Rebuilding SuperCollider' : null;

const SUPERCOLLIDER_STATES = Object.freeze({
  ready: 'current', 'image-missing': 'missing', 'image-stale': 'update', 'docker-missing': 'missing',
  'docker-stopped': 'attention', 'docker-unsupported': 'unsupported', unverified: 'attention', 'smoke-failed': 'attention',
});

function dockerRow(docker, { canInstall = false, blockedReason = null } = {}) {
  return entry({
    id: 'docker', name: 'Docker', group: 'Environments', required: true, installed: Boolean(docker.installed),
    version: docker.serverVersion || docker.clientVersion || null,
    state: !docker.installed ? 'missing' : docker.running ? 'current' : 'attention',
    summary: !docker.installed ? blockedReason || 'PortOS installs Docker when an app first needs it.' : docker.running ? null : 'Installed, but the engine is not running.',
    action: !docker.installed && canInstall ? { kind: 'docker-install', label: 'Install Docker', restarts: false } : null,
  });
}

function superColliderRows(status, { job = null, lastJob = null, dockerInstall, dockerJobs = {} } = {}) {
  const docker = status.docker || {};
  // A stale image is a PortOS runtime revision behind, usually with the same
  // SuperCollider inside, so its row compares runtime versions.
  const stale = status.state === 'image-stale';
  return [
    entry({
      id: 'supercollider', name: 'SuperCollider', group: 'Media tools', home: HOMES.supercollider,
      installed: Boolean(status.image),
      version: stale ? status.image.runtimeVersion : status.image ? status.runtime?.supercollider : null,
      latest: (stale ? status.runtime?.version : status.runtime?.supercollider) || null,
      state: SUPERCOLLIDER_STATES[status.state] || 'unknown',
      summary: status.message,
      hint: stale ? 'The rebuild compiles SuperCollider in Docker and can take 10–30 minutes.' : null,
      ...jobLines(job, lastJob),
      busy: superColliderBusyLabel(job),
      action: stale && !job ? { kind: 'supercollider-rebuild', label: 'Rebuild SuperCollider', restarts: false } : null,
    }),
    applyJobOverlay(dockerBusyLabel)(dockerRow(docker, dockerInstall), dockerJobs),
  ];
}

const CONDA_ENVS = Object.freeze([
  { env: 'rigging', name: 'Rigging (bpy)', home: null, platforms: ['darwin', 'linux'] },
  { env: 'trellis2', name: 'TRELLIS.2 (CUDA)', home: HOMES.models3d, platforms: ['linux'] },
  { env: 'pixal3d', name: 'Pixal3D (CUDA)', home: HOMES.models3d, platforms: ['linux'] },
]);

// Rigging installs to a PortOS-owned prefix before any named env (rigging/runtime.js).
const resolveInventoryCondaEnv = (env) => (env === 'rigging' ? resolveRiggingPython() : resolveCondaEnvPython(env));

function condaRows({ resolve = resolveInventoryCondaEnv, platform = process.platform } = {}) {
  return CONDA_ENVS.flatMap(({ env, name, home, platforms }) => {
    const python = resolve(env);
    if (!python && !platforms.includes(platform)) return [];
    return [entry({
      id: `conda:${env}`, name: `conda env: ${name}`, group: 'Environments', home,
      installed: Boolean(python), state: python ? 'current' : 'missing',
      summary: python ? `Environment "${env}" is present.` : `Environment "${env}" has not been created.`,
    })];
  });
}

const managedRuntimeHome = (id) => ({ ...HOMES.localLlm, path: `${HOMES.localLlm.path}/${id}` });

const MANAGED_SOFTWARE_RUNTIMES = [
  { id: 'splash', name: 'Splash', home: managedRuntimeHome('splash'),
    readStatus: async () => (await import('./splashRuntimeStatus.js')).getSplashRuntimeStatus({ includeLogs: false }) },
  { id: 'omlx', name: 'oMLX', home: managedRuntimeHome('omlx'),
    readStatus: async () => (await import('./omlxServerManager.js')).getOmlxRuntimeStatus() },
];

function managedRuntimeRow({ id, name, home }, runtime) {
  const { supported, version, targetVersion, installed, updateAvailable, managed } = runtime;
  const busy = managedRuntimeBusyLabel(runtime.operation || runtime.installing);
  const external = runtime.state === 'external';
  const unknown = ['unavailable', 'unknown'].includes(runtime.state);
  const state = unknown ? 'unknown' : !supported ? 'unsupported' : updateAvailable ? 'update'
    : external ? 'attention' : installed ? 'current' : 'missing';
  const canAutoRestartUpgrade = id === 'splash' && updateAvailable;
  const verb = (!managed || canAutoRestartUpgrade) && (updateAvailable ? 'upgrade' : !installed ? 'install' : null);
  const label = verb === 'upgrade' ? `Update to ${targetVersion}` : `Install ${name}`;
  const summary = runtime.reason || (external ? 'An external server is using this port. PortOS will not replace it.'
    : busy ? null
    : updateAvailable && managed
      ? (canAutoRestartUpgrade
        ? 'Managed server running. Updating stops Splash and restarts it when ready.'
        : 'Stop this runtime in Model runtimes before applying the update.')
    : id === 'omlx' && !installed ? 'Installs the pinned vendor bundle. Models are added separately.'
    : managed ? 'Managed server running.' : installed ? 'Managed server stopped.' : null);
  return entry({
    id, name, group: 'Local AI', home, installed, version, latest: targetVersion, busy, state, summary,
    action: verb && supported && !unknown && !busy && !external ? { kind: 'managed-local-runtime', runtime: id, verb, label, restarts: false } : null,
  });
}

const COLLECTORS = [
  { id: 'node', name: 'Node.js', group: 'Runtime', home: HOMES.update,
    read: async () => nodeRows(await (await import('./nodeRuntime.js')).getNodeRuntimeStatus()) },
  { id: 'postgresql', name: 'PostgreSQL', group: 'Runtime', home: HOMES.database,
    read: async ({ fresh }) => [postgresRow(await (await import('./postgresRuntime.js')).getPostgresRuntimeStatus({ fresh }))] },
  { id: 'gh', name: 'GitHub CLI', group: 'Runtime', home: HOMES.github,
    read: async () => {
      const { getGhCliStatus, ghCliJobs } = await import('./ghCliInstall.js');
      return [applyJobOverlay(ghCliBusyLabel)(ghCliRow(await getGhCliStatus()), ghCliJobs.status())];
    } },
  { id: 'browser', name: 'PortOS Browser (Chrome)', group: 'Browser', home: HOMES.browser,
    read: async () => [browserRow((await import('./runtimeUpdateReview.js')).getBrowserUpdateSnapshot())] },
  { id: 'harnesses', name: 'Agent harnesses', group: 'Agent harnesses', home: HOMES.harnesses,
    read: async ({ fresh }) => harnessRows(await (await import('./harnesses.js')).listHarnesses({ fresh })) },
  { id: 'local-llm', name: 'Ollama / LM Studio', group: 'Local AI', home: HOMES.localLlm,
    read: async () => localLlmRows(await (await import('./localLlm.js')).getStatus()) },
  ...MANAGED_SOFTWARE_RUNTIMES.map(({ id, name, home, readStatus }) => ({
    id, name, group: 'Local AI', home, read: async () => [managedRuntimeRow({ id, name, home }, await readStatus())],
  })),
  // `reuseProbe`: a runtime whose package probe just failed answers from that verdict instead of importing torch on every page load.
  { id: 'jev', name: DECISION_ENGINE_ROWS.jev.name, group: 'Local AI', home: HOMES.jev,
    read: async ({ fresh }) => [decisionEngineRow('jev', await (await import('./jev.js')).getJevStatus({ reuseProbe: !fresh }))] },
  { id: 'laya-mlx', name: DECISION_ENGINE_ROWS['laya-mlx'].name, group: 'Local AI', home: HOMES['laya-mlx'],
    read: async () => [decisionEngineRow('laya-mlx', await (await import('./layaMlx.js')).getLayaStatus())] },
  { id: 'embedding-head', name: DECISION_ENGINE_ROWS['embedding-head'].name, group: 'Local AI', home: HOMES['embedding-head'],
    read: async () => [decisionEngineRow('embedding-head', await (await import('./embeddingHeads.js')).getEmbeddingHeadStatus())] },
  { id: 'prompt-guard', name: 'Prompt Guard', group: 'Local AI', home: HOMES.promptGuard,
    read: async ({ fresh }) => [promptGuardRow(await (await import('./modelAbuseGuard.js')).getModelAbuseGuardStatus({ reuseProbe: !fresh }))] },
  { id: 'prompt-guard-candidate', name: 'Injection guard candidate', group: 'Local AI', home: HOMES.promptGuard,
    read: async () => [guardCandidateRow(await (await import('./modelAbuseGuardCandidate.js')).getModelAbuseGuardCandidateStatus())] },
  { id: 'ffmpeg', name: 'FFmpeg', group: 'Media tools', home: null,
    read: async () => {
      const { getFfmpegStatus, ffmpegJobs } = await import('./ffmpegInstall.js');
      const status = await getFfmpegStatus();
      return [applyJobOverlay(ffmpegBusyLabel)(ffmpegRow(status), ffmpegJobs.status())];
    } },
  { id: 'yt-dlp', name: 'yt-dlp', group: 'Media tools', home: HOMES.ytdlp,
    read: async () => [ytDlpRow(await (await import('./ytdlpUpdate.js')).getYtDlpUpdateStatus())] },
  { id: 'blender', name: 'Blender', group: 'Media tools', home: HOMES.codeAnimation,
    read: async ({ fresh }) => [await readBlender({ fresh })] },
  { id: 'supercollider', name: 'SuperCollider / Docker', group: 'Media tools', home: HOMES.supercollider,
    read: async ({ fresh }) => {
      const [{ getSuperColliderStatus }, { superColliderJobs }, { dockerInstallJobs, getDockerInstallStatus }] = await Promise.all([
        import('./superColliderRuntime.js'), import('./superColliderRebuild.js'), import('./dockerInstall.js'),
      ]);
      const [status, dockerInstall] = await Promise.all([getSuperColliderStatus({ fresh }), getDockerInstallStatus()]);
      return superColliderRows(status, { ...superColliderJobs.status(), dockerInstall, dockerJobs: dockerInstallJobs.status() });
    } },
  { id: 'conda', name: 'conda environments', group: 'Environments', home: null,
    read: async () => condaRows() },
];

const withoutJobLogs = (components) => components.map(({ activeJobId, activeJobLines, recentJobLines, ...row }) => row);

/**
 * @param {{fresh?: boolean, includeJobLogs?: boolean, collectors?: typeof COLLECTORS, timeoutMs?: number}} [options]
 * `fresh` bypasses cached collector results and the page snapshot (Refresh, `?fresh=1`).
 * Job log lines stay out of responses that are not host-control sessions.
 */
async function collectInventory(collectors, timeoutMs, fresh, now, includeJobLogs = true) {
  // The start, not the end: a job that finishes during the probes may be missing from them.
  const checkedAt = new Date(now()).toISOString();
  const results = await Promise.allSettled(collectors.map((collector) => withTimeout(Promise.resolve().then(() => collector.read({ fresh })), timeoutMs)));
  const components = results.flatMap((result, index) => {
    if (result.status === 'fulfilled') return includeJobLogs ? result.value : withoutJobLogs(result.value);
    const { id, name, group, home } = collectors[index];
    console.log(`⏭️ Software inventory: ${name} status unavailable: ${result.reason?.message || result.reason}`);
    return [unknownRow(id, name, group, home, result.reason?.message)];
  });
  return { components, groups: SOFTWARE_GROUPS, checkedAt };
}

function inventorySnapshot(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  if (!Array.isArray(value.components) || !value.components.every((row) => row && typeof row === 'object' && !Array.isArray(row))) return null;
  if (!Array.isArray(value.groups) || typeof value.checkedAt !== 'string' || Number.isNaN(Date.parse(value.checkedAt))) return null;
  // Older snapshots may still offer lifecycle controls before the next probe.
  const components = value.components.map((row) => (
    row.action?.kind === 'managed-local-runtime' && ['start', 'stop'].includes(row.action.verb)
      ? { ...row, action: null, home: managedRuntimeHome(row.id) }
      : row
  ));
  return { components, groups: value.groups, checkedAt: value.checkedAt };
}

const snapshotIsStale = (snapshot, now, ttlMs, changedAt) => {
  const checked = Date.parse(snapshot.checkedAt);
  return !Number.isFinite(checked) || checked > now + 1000 || now - checked > ttlMs || changedAt > checked;
};

let inventoryRefresh = null;

function presentInventory(snapshot, includeJobLogs) {
  if (includeJobLogs || !snapshot) return snapshot;
  return { ...snapshot, components: withoutJobLogs(snapshot.components) };
}

function beginInventoryRefresh({ collectors, timeoutMs, fresh, now, write, previous, emit, changedAt }) {
  // Join an in-flight probe when it is already fresh, or when this caller can
  // accept a cached-collector read. `?fresh=1` does not wait behind that read,
  // and nobody joins a probe that began before the software last changed.
  if (inventoryRefresh && inventoryRefresh.startedAt >= changedAt && (inventoryRefresh.fresh || !fresh)) return inventoryRefresh.promise;
  const startedAt = now();
  const promise = (async () => {
    const snapshot = await collectInventory(collectors, timeoutMs, fresh, now, true);
    let wrote = true;
    await write(snapshot).catch((error) => {
      wrote = false;
      console.error(`❌ Software inventory cache write failed: ${error.message}`);
    });
    // A failed write must not announce: the client would refetch the same stale
    // snapshot and schedule another refresh.
    if (wrote && previous && !isDeepStrictEqual(previous, snapshot.components)) {
      try { emit(); }
      catch (error) { console.error(`❌ Software inventory change notify failed: ${error.message}`); }
    }
    return snapshot;
  })().finally(() => { if (inventoryRefresh?.promise === promise) inventoryRefresh = null; });
  inventoryRefresh = { fresh, promise, startedAt };
  return promise;
}

const applyJobOverlay = (busyLabel) => (row, { job, lastJob }) => ({
  ...row,
  ...jobLines(job, lastJob),
  busy: busyLabel(job),
  action: job ? null : row.action,
});

const applyOperationOverlay = (row, { operation }) => ({
  ...row,
  busy: managedRuntimeBusyLabel(operation),
  action: operation ? null : row.action,
});

const JOB_OVERLAY_SOURCES = [
  {
    ids: ['docker'],
    read: async () => (await import('./dockerInstall.js')).dockerInstallJobs.status(),
    apply: applyJobOverlay(dockerBusyLabel),
  },
  {
    ids: ['gh'],
    read: async () => {
      const { ghCliJobs, getLastGhCliInstallProbe } = await import('./ghCliInstall.js');
      return { ...ghCliJobs.status(), probe: getLastGhCliInstallProbe() };
    },
    apply: (row, state, checkedAt) => applyJobOverlay(ghCliBusyLabel)(
      state.probe && state.probe.at >= Date.parse(checkedAt) ? ghCliRow(state.probe.status) : row,
      state,
    ),
  },
  {
    ids: ['ffmpeg'],
    read: async () => {
      const { ffmpegJobs, getLastFfmpegInstallProbe } = await import('./ffmpegInstall.js');
      return { ...ffmpegJobs.status(), probe: getLastFfmpegInstallProbe() };
    },
    // An install run that finished after the snapshot was taken is newer evidence.
    apply: (row, state, checkedAt) => applyJobOverlay(ffmpegBusyLabel)(
      state.probe && state.probe.at >= Date.parse(checkedAt) ? ffmpegRow(state.probe.status) : row,
      state,
    ),
  },
  {
    ids: ['node', 'pm2', 'pm2-boot-privacy'],
    read: async () => {
      const { getNodeRuntimeJobs } = await import('./nodeRuntime.js');
      return typeof getNodeRuntimeJobs === 'function' ? getNodeRuntimeJobs() : null;
    },
    apply: (row, state) => {
      const busy = nodeBusyLabel(state.job);
      if (row.id === 'pm2-boot-privacy') return { ...row, action: busy ? null : row.action };
      const kind = row.id === 'pm2' ? 'pm2-update' : 'node-update';
      return { ...row, ...nodeJobLines(state, kind), busy, action: busy ? null : row.action };
    },
  },
  {
    ids: ['yt-dlp'],
    read: async () => (await import('./ytdlpUpdate.js')).ytDlpJobs?.status() ?? null,
    apply: applyJobOverlay(ytDlpBusyLabel),
  },
  {
    ids: ['ollama'],
    read: async () => (await import('./localLlmBackendInstall.js')).ollamaUpgradeJobs?.status() ?? null,
    apply: applyJobOverlay(ollamaBusyLabel),
  },
  {
    ids: ['blender'],
    read: async () => {
      const { getBlenderJob, getLastBlenderJob } = await import('./blenderInstaller.js');
      return typeof getBlenderJob === 'function'
        ? { job: getBlenderJob(), lastJob: typeof getLastBlenderJob === 'function' ? getLastBlenderJob() : null }
        : null;
    },
    apply: applyJobOverlay(blenderBusyLabel),
  },
  {
    ids: ['supercollider'],
    read: async () => (await import('./superColliderRebuild.js')).superColliderJobs.status(),
    apply: applyJobOverlay(superColliderBusyLabel),
  },
  {
    ids: ['splash'],
    read: async () => {
      const { getSplashOperation } = await import('./splashServerManager.js');
      return typeof getSplashOperation === 'function' ? { operation: getSplashOperation() } : null;
    },
    apply: applyOperationOverlay,
  },
  {
    ids: ['omlx'],
    read: async () => {
      const { getOmlxOperation } = await import('./omlxServerManager.js');
      return typeof getOmlxOperation === 'function' ? { operation: getOmlxOperation() } : null;
    },
    apply: applyOperationOverlay,
  },
];

async function readLiveJobStates(components, sources = JOB_OVERLAY_SOURCES) {
  const presentIds = new Set(components.map((row) => row.id));
  const activeSources = sources.filter((source) => source.ids.some((id) => presentIds.has(id)));
  if (!activeSources.length) return new Map();
  const entries = await Promise.all(activeSources.map(async (source) => {
    const state = await source.read().catch(() => null);
    return [source, state];
  }));
  const overlays = new Map();
  for (const [source, state] of entries) {
    if (!state) continue;
    for (const id of source.ids) overlays.set(id, (row, checkedAt) => source.apply(row, state, checkedAt));
  }
  return overlays;
}

async function overlayJobStates(snapshot, readJobs = readLiveJobStates) {
  if (!snapshot) return snapshot;
  const overlays = await readJobs(snapshot.components);
  if (!overlays?.size) return snapshot;
  return {
    ...snapshot,
    components: snapshot.components.map((row) => {
      const apply = overlays.get(row.id);
      return apply ? apply(row, snapshot.checkedAt) : row;
    }),
  };
}

const readInventoryCache = () => readJSONFile(CACHE_FILE, null);
const writeInventoryCache = (snapshot) => atomicWrite(CACHE_FILE, snapshot);
const emitInventoryChanged = () => emitToOperators('software:changed', { reason: 'inventory' });

export async function getSoftwareInventory({ fresh = false, includeJobLogs = true, collectors = COLLECTORS, timeoutMs = PROBE_TIMEOUT_MS, deps = {} } = {}) {
  const cacheable = deps.cache === true || (deps.cache !== false && collectors === COLLECTORS);
  if (!cacheable) return collectInventory(collectors, timeoutMs, fresh, deps.now || Date.now, includeJobLogs);
  const now = deps.now || Date.now;
  const ttlMs = deps.ttlMs ?? INVENTORY_TTL_MS;
  const read = deps.readCache || readInventoryCache;
  const write = deps.writeCache || writeInventoryCache;
  const emit = deps.emitChange || emitInventoryChanged;
  const readJobs = deps.readJobs || readLiveJobStates;
  const changedAt = (deps.softwareChangedAt || softwareChangedAt)();
  if (!fresh) {
    const cached = inventorySnapshot(await read().catch(() => null));
    if (cached) {
      const stale = snapshotIsStale(cached, now(), ttlMs, changedAt);
      if (stale) {
        beginInventoryRefresh({ collectors, timeoutMs, fresh: true, now, write, previous: cached.components, emit, changedAt })
          .catch((error) => console.error(`❌ Software inventory refresh failed: ${error.message}`));
      }
      const current = await overlayJobStates(cached, readJobs);
      const painted = presentInventory(current, includeJobLogs);
      return stale ? { ...painted, stale: true } : painted;
    }
  }
  const previous = fresh ? inventorySnapshot(await read().catch(() => null)) : null;
  const snapshot = await beginInventoryRefresh({
    collectors, timeoutMs, fresh, now, write, previous: previous?.components, emit, changedAt,
  });
  return presentInventory(snapshot, includeJobLogs);
}

// Probes the runtime update monitor does not already cover. The page snapshot
// is a paint cache; this read always probes so Review Hub is not a stale page.
const UPDATE_COLLECTOR_IDS = new Set([
  'postgresql', 'local-llm', 'splash', 'omlx', 'yt-dlp', 'blender', 'supercollider',
  'prompt-guard', 'jev', 'laya-mlx', 'embedding-head',
]);

export async function getAdditionalSoftwareUpdateEvidence() {
  const { components } = await getSoftwareInventory({
    deps: { cache: false },
    includeJobLogs: false,
    collectors: COLLECTORS.filter(({ id }) => UPDATE_COLLECTOR_IDS.has(id)),
  });
  return components
    .filter(({ id }) => id !== 'lmstudio')
    // A failed Local AI collector stands for unverified Ollama evidence.
    .map(component => component.id === 'local-llm' ? { ...component, id: 'ollama' } : component);
}

export const __testing = {
  COLLECTORS, HOMES, UPDATE_COLLECTOR_IDS, managedRuntimeRow, nodeRows, browserRow, postgresRow, harnessRows, localLlmRows,
  decisionEngineRow, promptGuardRow, guardCandidateRow, ghCliRow, ffmpegRow, superColliderRows, ytDlpRow, readBlenderVersion, blenderRow, condaRows,
  inventoryRefresh: () => inventoryRefresh?.promise || null,
};
