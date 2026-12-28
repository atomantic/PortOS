/**
 * Machine-local, cached observations for the Review Hub's software updates.
 *
 * Storage: `ephemeral-file` — machine-local, never federated or seeded.
 * `data/cache/runtime-update-review.json` holds regenerable Node/pm2/harness update
 * observations that keep the last known action across a restart or failed check;
 * it carries no executable paths and the local update monitor refreshes it.
 */
import { join } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { PATHS, atomicWrite, readJSONFile } from '../lib/fileUtils.js';
import { PORTOS_APP_ID } from '../lib/appIdentity.js';
import { compareHarnessVersions } from '../lib/harnessOutput.js';
import { compareVersions } from '../../scripts/checkNodeVersion.js';
import { reviewEvents } from './review.js';
import { runtimeUpdateEvents } from './runtimeUpdateEvents.js';

const UPDATE_LINK = `/apps/${PORTOS_APP_ID}/update`;
const CACHE_FILE = join(PATHS.data, 'cache', 'runtime-update-review.json');
const CHECK_INTERVAL_MS = 6 * 60 * 60 * 1000;
const RETRY_INTERVAL_MS = 15 * 60 * 1000;
const MISSING_DIAGNOSTIC_GRACE_MS = 2 * RETRY_INTERVAL_MS;
const BROWSER_FOLLOWUP_MS = 12_000;

const row = (id, title, summary, drillTo, revision, severity = 'normal') => ({
  id, title, summary, drillTo, revision, severity,
  priority: severity === 'high' ? 'HIGH' : 'MEDIUM',
  drillLabel: id.startsWith('harness:') ? 'Open harness' : 'Open PortOS update',
  nextAction: id.startsWith('harness:') ? 'Review harness update' : 'Review runtime update',
  operations: [], required: true,
});

function unknown(previous, fallback) {
  return { ...(previous || fallback), unverified: true, unverifiedPrevious: Boolean(previous && (!previous.unverified || previous.unverifiedPrevious)) };
}

const setUnknown = (rows, id, fallback) => rows.set(id, unknown(rows.get(id), fallback));

/** The newest security target in evidence: the indexed security release, or the floor a non-compliant runtime is below. */
function securityTarget(releases, baseline, minimum) {
  return [releases?.latestSecurity?.version, baseline.compliant === false ? minimum : null]
    .filter(Boolean).sort((a, b) => compareVersions(b, a))[0] || null;
}

function readNodeEvidence(node, releases) {
  const baseline = node.securityBaseline || {};
  const latest = releases?.latestInLine?.version;
  const minimum = baseline.minimum ? `v${baseline.minimum}` : null;
  return {
    latest,
    // An index whose newest release is below the known security floor is stale.
    indexVerified: Boolean(latest && releases.securityVerified !== false
      && !(baseline.compliant === false && minimum && compareVersions(latest, minimum) < 0)),
    outdated: latest && compareVersions(latest, node.version) > 0,
    security: baseline.compliant === false || releases?.securityUpdate === true,
    unsupported: node.inSupportedRange === false,
    complianceUnknown: baseline.compliant === null,
    securityRevision: securityTarget(releases, baseline, minimum),
  };
}

/**
 * An unverified index keeps the last known row unless it brings unsupported or
 * security evidence that row does not already carry: an older, milder row must
 * not hide either.
 */
function holdsPreviousNodeRow(previous, { security, unsupported, securityRevision }) {
  if (!previous || (previous.unverified && !previous.unverifiedPrevious)) return false;
  if (unsupported && previous.severity !== 'high') return false;
  if (!security) return true;
  const previousSecurity = previous.revision?.startsWith('security:') ? previous.revision.slice('security:'.length) : null;
  if (!previousSecurity) return false;
  return !securityRevision || compareVersions(securityRevision, previousSecurity) <= 0;
}

function nodeUpdateRow({ node, releases, canUpdate, job }, { latest, outdated, security, unsupported, securityRevision }) {
  const candidate = outdated && (!securityRevision || compareVersions(latest, securityRevision) >= 0) ? latest : securityRevision;
  const offer = candidate ? releases?.offers?.find(({ version }) => version === candidate)
    : unsupported ? releases?.offers?.[0] : null;
  const target = offer?.version || candidate;
  const reason = security ? 'Security update' : unsupported ? 'Unsupported runtime' : 'Update available';
  const description = `${reason}: PortOS runs ${node.version}${target ? `; target ${target}` : ''}. Updating Node requires a PortOS restart.`;
  return { ...row('node', security ? 'Node.js security update needed' : 'Node.js update available', description, UPDATE_LINK,
    security ? `security:${securityRevision || target}` : `update:${target || node.version}`, security || unsupported ? 'high' : 'normal'),
    ...(canUpdate && !job && offer ? { nodeUpdateVersion: offer.version } : {}),
  };
}

function reconcileNodeRow(rows, status) {
  const { node, releases } = status;
  const evidence = readNodeEvidence(node, releases);
  const previous = rows.get('node');
  if (!evidence.indexVerified && holdsPreviousNodeRow(previous, evidence)) {
    rows.set('node', unknown(previous));
  } else if (evidence.security || evidence.unsupported || evidence.outdated) {
    const entry = nodeUpdateRow(status, evidence);
    rows.set('node', evidence.indexVerified ? entry : unknown(entry));
  } else if (!evidence.indexVerified || evidence.complianceUnknown) {
    setUnknown(rows, 'node', row('node', 'Node.js update status unverified', `PortOS runs ${node.version}; the security and release status could not be verified.`, UPDATE_LINK, 'unverified'));
  } else rows.delete('node');
}

function pm2AlignmentRow(pm2, nodeVersion, nodeMismatch) {
  const daemonNode = pm2.daemon?.nodeVersion;
  const action = pm2.daemonStale ? 'Synchronizing the daemon requires a restart.'
    : nodeMismatch ? 'Review the differing Node versions; the pm2 sync action cannot fix this mismatch on its own.'
      : 'The terminal CLI can be synchronized without a restart.';
  const summary = `PortOS bundles pm2 ${pm2.shipped}; terminal ${pm2.cli || 'not installed'}, daemon ${pm2.daemon?.pm2Version || 'unknown'} on Node ${daemonNode || 'unknown'}; PortOS runs ${nodeVersion}. ${action}`;
  return row('pm2-sync', 'Review pm2 runtime alignment', summary, UPDATE_LINK,
    `${pm2.shipped}:${pm2.cli || ''}:${pm2.daemon?.pm2Version || ''}:${daemonNode || ''}:${nodeVersion}`);
}

function reconcilePm2SyncRow(rows, pm2, nodeVersion) {
  const daemonNode = pm2.daemon?.nodeVersion;
  const daemonComparison = compareHarnessVersions(typeof daemonNode === 'string' ? daemonNode.replace(/^v/, '') : null, nodeVersion.replace(/^v/, ''));
  const daemonUnreadable = !pm2.daemon?.pm2Version || daemonComparison === null;
  const nodeMismatch = daemonComparison !== null && daemonComparison !== 0;
  if (pm2.shipped && (pm2.cliBehind || pm2.daemonStale || nodeMismatch)) {
    const entry = pm2AlignmentRow(pm2, nodeVersion, nodeMismatch);
    rows.set('pm2-sync', daemonUnreadable ? unknown(entry) : entry);
  } else if (!pm2.shipped || daemonUnreadable || ['unverified', 'unsupported'].includes(pm2.cliState)) {
    const entry = unknown(rows.get('pm2-sync'), row('pm2-sync', 'pm2 runtime status unverified', `PortOS bundles pm2 ${pm2.shipped || 'unknown'}; its daemon or terminal CLI could not be verified.`, UPDATE_LINK, 'unverified'));
    rows.set('pm2-sync', { ...entry, retrySoon: pm2.cliState !== 'unsupported' || daemonUnreadable });
  } else rows.delete('pm2-sync');
}

function reconcilePm2UpstreamRow(rows, pm2) {
  if (!pm2.shipped || !pm2.latest) {
    setUnknown(rows, 'pm2-upstream', row('pm2-upstream', 'pm2 release status unverified', `PortOS bundles pm2 ${pm2.shipped || 'unknown'}; the npm release could not be checked.`, UPDATE_LINK, 'unverified'));
    return;
  }
  const comparison = compareHarnessVersions(pm2.shipped, pm2.latest);
  if (comparison === -1) {
    rows.set('pm2-upstream', row('pm2-upstream', 'A newer pm2 release is available', `PortOS bundles pm2 ${pm2.shipped}; npm has ${pm2.latest}. The pm2 sync action installs the bundled version, so a newer bundle requires a PortOS dependency update.`, UPDATE_LINK, `${pm2.shipped}:${pm2.latest}`));
  } else if (comparison === null) {
    setUnknown(rows, 'pm2-upstream', row('pm2-upstream', 'pm2 release status unverified', 'The bundled and published pm2 versions could not be compared.', UPDATE_LINK, 'unverified'));
  } else rows.delete('pm2-upstream');
}

function reconcilePm2StartupRow(rows, startup, nodeVersion) {
  if (startup?.configured && startup.current === false) {
    rows.set('pm2-startup', row('pm2-startup', 'pm2 start-on-boot uses another Node', `PortOS runs ${nodeVersion}; review the startup configuration so the correct Node is used after boot.`, UPDATE_LINK, nodeVersion));
  } else if (startup?.current !== true && rows.has('pm2-startup')) rows.set('pm2-startup', unknown(rows.get('pm2-startup')));
  else rows.delete('pm2-startup');
}

function reconcileRuntime(rows, status) {
  if (!status?.node?.version || !status.pm2) {
    const prior = [...rows.keys()].filter((id) => ['node', 'pm2-sync', 'pm2-upstream', 'pm2-startup', 'runtime-check'].includes(id));
    if (prior.length) prior.forEach((id) => rows.set(id, unknown(rows.get(id))));
    else setUnknown(rows, 'runtime-check', row('runtime-check', 'Runtime update check unavailable', 'Node.js and pm2 updates could not be checked.', UPDATE_LINK, 'unverified'));
    return;
  }
  rows.delete('runtime-check');
  reconcileNodeRow(rows, status);
  reconcilePm2SyncRow(rows, status.pm2, status.node.version);
  reconcilePm2UpstreamRow(rows, status.pm2);
  reconcilePm2StartupRow(rows, status.startup, status.node.version);
}

function reconcileBrowser(rows, status) {
  const id = 'browser-chrome';
  if (['older', 'channel-changed'].includes(status?.restartVerification?.state)) {
    const expected = status.restartVerification.expectedVersion;
    rows.set(id, {
      ...row(id, 'Chrome restart loaded a different browser',
        `The reviewed version was ${expected}; Chrome ${status.runningVersion} is running. Review the installed app and browser configuration.`,
        UPDATE_LINK, `restart:${expected}:${status.runningVersion}:${status.channel}`, 'high'),
      nextAction: 'Review Chrome installation',
    });
  } else if (status?.state === 'restart-required') {
    rows.set(id, {
      ...row(id, 'Chrome update is ready to use',
        `The browser is running ${status.runningVersion}; ${status.installedVersion} is installed. Review open work before restarting.`,
        '/browser', `${status.runningVersion}:${status.installedVersion}`),
      drillLabel: 'Open browser controls', nextAction: 'Review and restart Chrome',
    });
  } else if (status?.state === 'downgrade-risk') {
    rows.set(id, {
      ...row(id, 'Installed Chrome is older than the running browser',
        `Chrome ${status.runningVersion} is running, but ${status.installedVersion} is installed. Update the installed app before restarting.`,
        UPDATE_LINK, `downgrade:${status.runningVersion}:${status.installedVersion}`, 'high'),
      nextAction: 'Update installed Chrome',
    });
  } else rows.delete(id);
}

function reconcileHarnesses(rows, harnesses, removedHarnesses, removalsBeforeRead) {
  const priorIds = new Set([...rows.keys()].filter((id) => id.startsWith('harness:')));
  if (!Array.isArray(harnesses)) {
    if (priorIds.size) priorIds.forEach((id) => rows.set(id, unknown(rows.get(id))));
    else rows.set('harness:check', unknown(null, row('harness:check', 'Harness update check unavailable', 'Coding-agent harness updates could not be checked.', '/ai/harnesses', 'unverified')));
    return;
  }
  rows.delete('harness:check');
  priorIds.delete('harness:check');
  for (const harness of harnesses) {
    if (!harness?.id) continue;
    const id = `harness:${harness.id}`;
    priorIds.delete(id);
    if (harness.enabled === false) { rows.delete(id); continue; }
    const link = `/ai/harnesses/${encodeURIComponent(harness.id)}`;
    if (harness.installed && removalsBeforeRead.has(harness.id)) removedHarnesses.delete(harness.id);
    // A PATH lookup cannot distinguish removal from an inaccessible binary or
    // changed PATH. It is not proof that a previous update was installed.
    if (harness.probeState === 'missing') {
      if (removalsBeforeRead.has(harness.id)) { removedHarnesses.delete(harness.id); rows.delete(id); }
      else if (rows.has(id)) {
        const previous = rows.get(id);
        if (previous.unverified && !previous.unverifiedPrevious) {
          const now = Date.now();
          const since = Number.isFinite(previous.missingSince) && previous.missingSince <= now ? previous.missingSince : now;
          // After sustained absence, a diagnostic with no known action is the
          // same as a cold missing probe; it never means an update was installed.
          if (!harness.package || now - since >= MISSING_DIAGNOSTIC_GRACE_MS) rows.delete(id);
          else rows.set(id, { ...unknown(previous), retrySoon: true, missingSince: since });
        } else rows.set(id, { ...unknown(previous), retrySoon: true });
      }
      continue;
    }
    if (rows.get(id)?.missingSince !== undefined) {
      const previous = { ...rows.get(id) };
      delete previous.missingSince;
      rows.set(id, previous);
    }
    if (harness.probeState === 'unavailable' || harness.probeState === 'unprobed') {
      rows.set(id, { ...unknown(rows.get(id), row(id, `${harness.label} status unverified`, 'The installed harness could not report its version.', link, 'unverified')), retrySoon: true });
      continue;
    }
    if (!harness.installed) { rows.delete(id); continue; }
    const compared = compareHarnessVersions(harness.version, harness.latestVersion);
    if (compared === null) {
      const reason = harness.package ? 'The installed or latest version could not be verified.' : 'No automatic release comparison is available for this harness.';
      const entry = unknown(rows.get(id), row(id, `${harness.label} update status unverified`, `Installed ${harness.version || 'version unknown'}. ${reason}`, link, 'unverified'));
      rows.set(id, { ...entry, retrySoon: Boolean(harness.package) });
    } else if (compared === -1) {
      rows.set(id, {
        ...row(id, `${harness.label} update available`, `Installed ${harness.version}; latest ${harness.latestVersion}. Review the harness updater before updating.`, link, `${harness.version}:${harness.latestVersion}`),
        required: false,
        harnessUpdate: { id: harness.id, label: harness.label, installedVersion: harness.version,
          candidateVersion: harness.latestVersion, package: harness.package, updatable: harness.updatable === true,
          ...(harness.latestVersionSource === 'grok-unified' ? { managedGrok: true } : {}) },
      });
    } else rows.delete(id);
  }
  for (const id of priorIds) rows.set(id, { ...unknown(rows.get(id)), retrySoon: true });
}

const SOFTWARE_REVIEW_STATES = new Set(['update', 'security', 'attention']);
const SOFTWARE_PAGE = '/settings/software';
const BLENDER_REVIEW_ID = 'software:blender';
const SUPERCOLLIDER_REVIEW_ID = 'software:supercollider';

function softwareReviewRow(component) {
  const security = component.state === 'security';
  const attention = component.state === 'attention';
  const versionSummary = `Installed ${component.version || 'version unknown'}${component.latest ? `; target ${component.latest}` : ''}.`;
  const id = `software:${component.id}`;
  // The same SuperCollider version inside an out-of-date image: only the summary says what is behind.
  const staleImage = id === SUPERCOLLIDER_REVIEW_ID && component.state === 'update';
  return {
    ...row(id, staleImage ? 'SuperCollider runtime needs a rebuild' : `${component.name} ${security ? 'security update needed' : attention ? 'needs attention' : 'update available'}`,
      attention || staleImage ? (component.summary || versionSummary) : versionSummary,
      component.home?.path || SOFTWARE_PAGE, `${component.version}:${component.latest}:${component.state}`, security ? 'high' : 'normal'),
    required: security,
    ...(id === BLENDER_REVIEW_ID && component.state === 'update' && component.action?.kind === 'blender-install' && component.latest
      ? { blenderUpdateVersion: component.latest } : {}),
    // Stays through a running rebuild: the control shows that job's progress.
    ...(staleImage ? { superColliderRebuild: true } : {}),
    drillLabel: component.home?.label ? `Open ${component.home.label}` : 'Open Software',
    nextAction: attention ? `Review ${component.name}` : `Review ${component.name} update`,
  };
}

function reconcileSoftware(rows, components) {
  const prior = new Set([...rows.keys()].filter(id => id.startsWith('software:')));
  for (const component of components || []) {
    const id = `software:${component.id}`;
    prior.delete(id);
    if (component.state === 'unknown') {
      if (rows.has(id)) rows.set(id, unknown(rows.get(id)));
      continue;
    }
    if (component.installed !== true || !SOFTWARE_REVIEW_STATES.has(component.state)) {
      rows.delete(id);
      continue;
    }
    rows.set(id, softwareReviewRow(component));
  }
  // Failed reads keep the last known offer, without claiming it is current.
  for (const id of prior) rows.set(id, unknown(rows.get(id)));
}

function homebrewProblemRow(problem) {
  const id = `homebrew:problem:${problem.id}`;
  return {
    ...row(id, problem.label, problem.repair || `${problem.label}. Repair it from Software settings.`,
      SOFTWARE_PAGE, problem.id, 'high'),
    drillLabel: 'Open Software',
    nextAction: 'Repair Homebrew fallout',
  };
}

function homebrewOutdatedRow(packages) {
  const breaking = packages.filter((pkg) => pkg.risk === 'breaking').length;
  const count = packages.length;
  return {
    ...row('homebrew:outdated', `${count} Homebrew package ${count === 1 ? 'update' : 'updates'} available`,
      breaking ? `${breaking} breaking ${breaking === 1 ? 'upgrade' : 'upgrades'} among them.` : 'Outdated Homebrew packages are ready to review.',
      SOFTWARE_PAGE, `${count}:${breaking}:${packages.map((pkg) => pkg.name).sort().join(',')}`),
    required: false,
    drillLabel: 'Open Software',
    nextAction: 'Review Homebrew updates',
  };
}

/** macOS Homebrew problems and one outdated-package rollup. `fresh: false` never runs `brew update`. */
function reconcileHomebrew(rows, result) {
  const prior = [...rows.keys()].filter((id) => id.startsWith('homebrew:'));
  if (!result || result.status === 'rejected') {
    for (const id of prior) rows.set(id, { ...unknown(rows.get(id)), retrySoon: true });
    return;
  }
  const status = result.value;
  if (!status?.supported) {
    for (const id of prior) rows.delete(id);
    return;
  }
  const next = new Map();
  for (const problem of status.problems || []) {
    if (!problem?.id || typeof problem.label !== 'string' || !problem.label) continue;
    const entry = homebrewProblemRow(problem);
    next.set(entry.id, entry);
  }
  const packages = Array.isArray(status.packages) ? status.packages.filter((pkg) => pkg?.name) : [];
  if (packages.length) {
    const entry = homebrewOutdatedRow(packages);
    next.set(entry.id, entry);
  }
  for (const id of prior) if (!next.has(id)) rows.delete(id);
  for (const [id, entry] of next) rows.set(id, entry);
}

function reconcileRelease(rows, result) {
  const id = 'portos-release';
  if (result.status === 'rejected') {
    if (rows.has(id)) rows.set(id, unknown(rows.get(id)));
    return;
  }
  const release = result.value;
  if (!release) { rows.delete(id); return; }
  rows.set(id, row(id, 'PortOS update available',
    `Installed v${release.currentVersion}; target v${release.version}.`, UPDATE_LINK, release.version));
}

/** One refresh at a time; a mutation during a refresh forces another observation. */
function createRuntimeUpdateReviewMonitor({ readRuntime, readHarnesses, readBrowser, readSoftware, readHomebrew, readRelease, notify, load, save } = {}) {
  let rows = new Map();
  let inflight = null;
  let again = false;
  let started = false;
  let ready = false;
  let checked = false;
  let sourceReadIncomplete = false;
  let timer = null;
  let browserFollowup = null;
  let browserStatus = { state: 'checking' };
  let browserRevision = 0;
  const removedHarnesses = new Set();
  // Unknown checks and a newer upstream pm2 release are diagnostic. Keep them
  // for caching and retry; the bundled pm2 changes with a PortOS dependency update.
  const items = () => [...rows.values()]
    .filter((entry) => entry.id !== 'pm2-upstream' && (!entry.unverified || entry.unverifiedPrevious))
    .map((entry) => ({
      ...entry,
      // Cached alerts from older versions also need the working updater link.
      ...(entry.id === BLENDER_REVIEW_ID ? { drillTo: SOFTWARE_PAGE, drillLabel: 'Open Software' } : {}),
      ...(entry.id.startsWith('harness:') && entry.id !== 'harness:check' ? { required: false } : {}),
      ...(entry.unverified ? { summary: `Status unverified; last known result: ${entry.summary}` } : {}),
    }));
  const snapshot = () => ({
    items: items(),
    // An unsupported comparison is not a failed check and cannot be retried.
    incomplete: !checked || sourceReadIncomplete || [...rows.values()].some((entry) => entry.id !== 'pm2-upstream' && entry.unverified && entry.retrySoon !== false),
  });
  const browserSnapshot = () => browserStatus;
  const refresh = () => {
    if (inflight) { again = true; return inflight; }
    inflight = (async () => {
      do {
        again = false;
        const before = [...rows.values()];
        const previousReadIncomplete = sourceReadIncomplete;
        const previousBrowserStatus = browserStatus;
        const browserReadRevision = browserRevision;
        const removalsBeforeRead = new Set(removedHarnesses);
        const [runtime, harnesses, browser, software, homebrew, release] = await Promise.allSettled([
          Promise.resolve().then(readRuntime), Promise.resolve().then(readHarnesses),
          readBrowser ? Promise.resolve().then(readBrowser) : Promise.resolve(null),
          readSoftware ? Promise.resolve().then(readSoftware) : Promise.resolve(null),
          readHomebrew ? Promise.resolve().then(readHomebrew) : Promise.resolve(null),
          readRelease ? Promise.resolve().then(readRelease) : Promise.resolve(null),
        ]);
        const runtimeValue = runtime.status === 'fulfilled' ? runtime.value : null;
        const harnessValues = harnesses.status === 'fulfilled' ? harnesses.value : null;
        if (readBrowser) {
          browserStatus = browserReadRevision !== browserRevision ? { state: 'checking' }
            : browser.status === 'fulfilled' && browser.value?.state ? browser.value : { state: 'unverified' };
          if (browserReadRevision !== browserRevision) again = true;
        }
        sourceReadIncomplete = !runtimeValue?.node?.version || !runtimeValue?.pm2 || !Array.isArray(harnessValues)
          || (Boolean(readBrowser) && browserStatus.state === 'unverified')
          || software.status === 'rejected' || (Boolean(readHomebrew) && homebrew.status === 'rejected')
          || release.status === 'rejected';
        reconcileRuntime(rows, runtimeValue);
        reconcileHarnesses(rows, harnessValues, removedHarnesses, removalsBeforeRead);
        if (readBrowser) reconcileBrowser(rows, browserStatus);
        if (readSoftware) reconcileSoftware(rows, software.value);
        if (readHomebrew) reconcileHomebrew(rows, homebrew);
        if (readRelease) reconcileRelease(rows, release);
        const wasChecked = checked;
        checked = true;
        if (!wasChecked || previousReadIncomplete !== sourceReadIncomplete || !isDeepStrictEqual(before, [...rows.values()])
          || !isDeepStrictEqual(previousBrowserStatus, browserStatus)) {
          notify();
          await save([...rows.values()]).catch((error) => console.error(`❌ Runtime update cache write failed: ${error.message}`));
        }
      } while (again);
    })().finally(() => { inflight = null; });
    return inflight;
  };
  const tick = () => {
    refresh().catch((error) => console.error(`❌ Runtime update check failed: ${error.message}`)).finally(() => {
      if (!started) return;
      clearTimeout(timer);
      const retry = sourceReadIncomplete || [...rows.values()].some((entry) => entry.unverified && entry.retrySoon !== false);
      timer = setTimeout(tick, retry ? RETRY_INTERVAL_MS : CHECK_INTERVAL_MS);
      timer.unref?.();
    });
  };
  const onChange = ({ removedHarness, browserChanged } = {}) => {
    if (removedHarness) removedHarnesses.add(removedHarness);
    if (browserChanged) {
      browserRevision += 1;
      browserStatus = { state: 'checking' };
      rows.delete('browser-chrome');
      notify();
      clearTimeout(browserFollowup);
      browserFollowup = setTimeout(() => {
        try { if (started && ready) tick(); }
        catch (error) { console.error(`❌ Browser update follow-up failed: ${error.message}`); }
      }, BROWSER_FOLLOWUP_MS);
      browserFollowup.unref?.();
    }
    if (ready) tick();
  };
  const start = async () => {
    if (started) return;
    started = true;
    runtimeUpdateEvents.on('changed', onChange);
    const cached = await load().catch(() => []);
    if (!started) return;
    if (Array.isArray(cached)) {
      rows = new Map(cached.filter((entry) => entry && entry.id !== 'browser-chrome' && typeof entry.id === 'string' && typeof entry.summary === 'string')
        .map((entry) => [entry.id, unknown(entry)]));
      if (rows.size) notify();
    }
    ready = true;
    tick();
  };
  const stop = () => { started = false; ready = false; clearTimeout(timer); clearTimeout(browserFollowup); runtimeUpdateEvents.off('changed', onChange); };
  return { items, snapshot, browserSnapshot, refresh, start, stop };
}

async function readReviewHarnesses({ listHarnesses, listEnablement } = {}) {
  const harnesses = await (listHarnesses || (await import('./harnesses.js')).listHarnesses)({ fresh: true });
  const enablement = await (listEnablement || (await import('./harnessEnablement.js')).listHarnessEnablement)();
  return harnesses.map(harness => ({
    ...harness,
    // Only an explicit disable clears prior evidence; a failed PATH probe
    // must still retain an enabled harness's last known update.
    enabled: harness.providers.some(provider => provider.enabled)
      && !enablement.some(entry => entry.id === harness.vendor && entry.source === 'setting' && !entry.enabled),
  }));
}

const monitor = createRuntimeUpdateReviewMonitor({
  readRuntime: async () => (await import('./nodeRuntime.js')).getNodeRuntimeStatus(),
  readHarnesses: () => readReviewHarnesses(),
  readSoftware: async () => (await import('./softwareInventory.js')).getAdditionalSoftwareUpdateEvidence(),
  // `fresh: false` reuses Homebrew's status TTL and never runs `brew update` on the 6h tick.
  readHomebrew: async () => (await import('./homebrewUpgrades.js')).getHomebrewStatus({ fresh: false }),
  readRelease: async () => (await import('./updateChecker.js')).getReleaseActionEvidence(),
  readBrowser: async () => {
    const status = await (await import('./browserUpdateStatus.js')).readBrowserUpdateStatus({ includeProof: true });
    return (await import('./browserUpdateRestart.js')).annotateBrowserRestartStatus(status);
  },
  notify: () => reviewEvents.emit('queue:changed'),
  load: async () => readJSONFile(CACHE_FILE, []),
  save: async (entries) => atomicWrite(CACHE_FILE, entries),
});

export const getRuntimeUpdateReviewSnapshot = () => monitor.snapshot();
export const getBrowserUpdateSnapshot = () => monitor.browserSnapshot();
export const startRuntimeUpdateReview = () => monitor.start();
export const __testing = { createRuntimeUpdateReviewMonitor, readReviewHarnesses };
