/** Fixed paths survive deletion/recreation; never derive these from Spotlight's archive exclusions. */
import { spawnSync } from 'node:child_process';
import { closeSync, existsSync, mkdirSync, openSync, readFileSync, readSync, writeFileSync, writeSync } from 'node:fs';
import { dirname, relative, resolve } from 'node:path';

// Separate from rsync's glob policy: tmutil cannot exclude regenerable files
// inside a creative directory without also losing its irreplaceable contents.
export const TIME_MACHINE_EXCLUDED_DIRS = [
  'data/browser-profile',
  'data/cache',
  'data/browser-downloads',
  'data/code-animation-workspaces',
  'data/code-animation-exports',
  'data/composition-proofs',
  'data/music-video-compositions',
  'data/music-video-film-look',
  'data/music-video-stats-outro',
  'data/music-video-segments',
  'data/music-video-song-renders',
  'data/supercollider',
  'data/federated-media-inbox',
  'data/cos/slashdo-resolved',
  'data/cos/reference-repos',
  'data/cos/worktrees',
  'data/cos/initialized-checkout-fixtures',
  'data/autofixer/worktrees',
  'data/backup-admission',
  'data/model-tests/sandboxes',
  'data/image-thumbnails',
  'data/image-covers',
  'data/video-poster-thumbnails',
  'data/python',
  'data/repos',
  // Deployed adapters live in data/loras, which deliberately stays backed up.
  'data/training-runs',
  'data/venvs',
  'data/jev/corpora',
  'data/jev/embeddings',
  'tmp',
  'models',
  'node_modules',
  'client/node_modules',
  'server/node_modules',
  'autofixer/node_modules',
  'scripts/node_modules',
  'browser/node_modules',
];

// Paths PortOS once excluded and has since found to hold irreplaceable files. An exclusion
// outlives the list above, so setup removes it.
export const VIDEO_THUMBNAILS_DIR = 'data/video-thumbnails';
const WITHDRAWN_DIRS = [VIDEO_THUMBNAILS_DIR];

const PREFERENCE_FILE = 'data/time-machine-exclusions.json';

/**
 * Machine-local answer to "exclude these from Time Machine?": 'accepted' | 'declined' | null (never asked),
 * plus the fixed paths already added. `tmutil isexcluded` reports [UNKNOWN] for a path that no longer
 * exists even though its fixed-path exclusion persists, so without this record a directory that is
 * deleted between runs would re-trigger the sudo prompt on every update.
 */
export function createFilePreference(installRoot) {
  const file = resolve(installRoot, PREFERENCE_FILE);
  const read = () => {
    try {
      return JSON.parse(readFileSync(file, 'utf8')) ?? {};
    } catch {
      return {};
    }
  };
  const write = (state) => {
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, `${JSON.stringify(state, null, 2)}\n`);
  };
  return {
    get() {
      const { decision } = read();
      return decision === 'accepted' || decision === 'declined' ? decision : null;
    },
    set(decision) {
      write({ ...read(), decision, decidedAt: new Date().toISOString() });
    },
    added() {
      const { added } = read();
      return new Set(Array.isArray(added) ? added : []);
    },
    markAdded(relativePaths) {
      write({ ...read(), added: [...new Set([...this.added(), ...relativePaths])].sort() });
    },
    unmarkAdded(relativePaths) {
      write({ ...read(), added: [...this.added()].filter(path => !relativePaths.includes(path)) });
    },
  };
}

/**
 * Ask on the controlling terminal. update.sh routes stdout/stderr to its log, so
 * the question goes to /dev/tty directly; with no terminal (UI-driven update, CI)
 * it returns null and the caller neither prompts nor records a decision.
 */
export function confirmOnTty(count, { open = openSync, write = writeSync, read = readSync, close = closeSync } = {}) {
  let fd;
  try {
    fd = open('/dev/tty', 'r+');
    write(fd, `\n💾 PortOS can exclude ${count} regenerable directories (node_modules, caches, render scratch) from Time Machine.\n   Creates any that are missing; needs sudo once. Your answer is remembered. Exclude them? [Y/n] `);
    const buf = Buffer.alloc(64);
    const bytes = read(fd, buf, 0, buf.length, null);
    if (bytes === 0) return null; // Ctrl-D: cancelled, not consent
    const answer = buf.toString('utf8', 0, bytes).trim().toLowerCase();
    return answer === 'n' || answer === 'no' ? 'no' : 'yes';
  } catch {
    return null;
  } finally {
    if (fd !== undefined) close(fd);
  }
}

/**
 * Parses `tmutil isexcluded` output, one `[Excluded]  <path>` line per argument, space-padded after the tag.
 * The whole path is compared, so an excluded path that merely ends with a checked path cannot match it.
 */
function excludedPaths(stdout = '') {
  const excluded = new Set();
  for (const line of stdout.split('\n')) {
    const match = /^\[Excluded\] +(.+)$/.exec(line.replace(/\r$/, ''));
    if (match) excluded.add(match[1]);
  }
  return excluded;
}

/** Best-effort setup: no install failure; asks once, creates missing dirs only after consent. */
export function excludeFromTimeMachine(installRoot, {
  platform = process.platform,
  run = spawnSync,
  env = process.env,
  exists = existsSync,
  mkdir = mkdirSync,
  preference = createFilePreference(installRoot),
  confirm = confirmOnTty,
} = {}) {
  if (platform !== 'darwin') return { status: 'unsupported' };
  if (env.PORTOS_SKIP_TIMEMACHINE_EXCLUDE === '1') return { status: 'skipped' };
  const result = { status: 'present', added: 0, removed: 0, excluded: 0, created: 0, failures: [] };
  const options = { encoding: 'utf8', stdio: ['inherit', 'pipe', 'pipe'], timeout: 30_000 };
  const pending = [];
  const recorded = preference.added?.() ?? new Set();
  const paths = TIME_MACHINE_EXCLUDED_DIRS.map(relativePath => resolve(installRoot, relativePath));
  const present = paths.filter(path => exists(path));

  let authenticated = false;
  let authenticationError = null;
  // Changes one fixed-path exclusion with a single shared sudo authentication.
  const changeExclusion = (verb, path) => {
    if (authenticationError) {
      result.failures.push({ path, error: authenticationError });
      return false;
    }
    const failure = outcome => outcome.error?.message || outcome.stderr?.trim() || `sudo exited with status ${outcome.status}`;
    try {
      // tmutil cannot change a path that does not exist; the fixed-path exclusion
      // then survives the directory being deleted and recreated.
      if (!exists(path)) {
        mkdir(path, { recursive: true });
        result.created++;
      }
      if (!authenticated) {
        const auth = run('sudo', ['-v'], options);
        if (auth.status !== 0) {
          authenticationError = failure(auth);
          result.failures.push({ path, error: authenticationError });
          return false;
        }
        authenticated = true;
      }
      const change = run('sudo', ['--', 'tmutil', verb, '-p', path], options);
      if (change.status === 0) return true;
      result.failures.push({ path, error: failure(change) });
    } catch (error) {
      result.failures.push({ path, error: error.message });
    }
    return false;
  };

  const checkExcluded = targets => {
    const check = run('tmutil', ['isexcluded', ...targets], options);
    return check.status === 0 ? excludedPaths(check.stdout) : new Set();
  };
  const isExcluded = path => checkExcluded([path]).has(path);

  // macOS, not the record, says what is excluded: the record is missing on early installs and
  // never held folder-attached exclusions. Only a Mac that accepted is asked about these.
  const withdrawn = WITHDRAWN_DIRS.map(relativePath => resolve(installRoot, relativePath));
  const queried = preference.get() === 'accepted' ? [...present, ...withdrawn.filter(path => exists(path))] : present;
  // One tmutil process answers for every existing folder. A nonzero exit leaves
  // all of them pending; a thrown call records them as failures instead.
  let excludedNow = new Set();
  const unchecked = new Set();
  if (queried.length) {
    try {
      excludedNow = checkExcluded(queried);
    } catch (error) {
      // An unavailable process runner is also a best-effort setup failure.
      for (const path of queried) {
        unchecked.add(path);
        result.failures.push({ path, error: error.message });
      }
    }
  }

  // A failed removal is tried again on the next setup.
  const forgotten = [];
  for (const path of withdrawn) {
    const relativePath = relative(installRoot, path);
    const wasRecorded = recorded.has(relativePath);
    const found = excludedNow.has(path);
    if (unchecked.has(path) || (!found && !wasRecorded)) continue;
    try {
      // Without -p or sudo this clears a folder-attached exclusion, also with no terminal.
      if (found) run('tmutil', ['removeexclusion', path], options);
      if (wasRecorded || isExcluded(path)) {
        if (!changeExclusion('removeexclusion', path)) continue;
        if (exists(path) && isExcluded(path)) {
          result.failures.push({ path, error: 'still excluded; remove it in System Settings > Time Machine > Options' });
          continue;
        }
      }
      result.removed++;
      if (wasRecorded) forgotten.push(relativePath);
    } catch (error) {
      result.failures.push({ path, error: error.message });
    }
  }
  if (forgotten.length) {
    try { preference.unmarkAdded?.(forgotten); } catch (error) { result.failures.push({ path: PREFERENCE_FILE, error: error.message }); }
  }
  const settledStatus = () => result.failures.length ? 'partial' : result.added || result.removed ? 'updated' : 'present';

  for (const path of paths) {
    const relativePath = relative(installRoot, path);
    if (!exists(path) && recorded.has(relativePath)) {
      result.excluded++;
    } else if (excludedNow.has(path)) {
      result.excluded++;
    } else if (!unchecked.has(path)) {
      pending.push(path);
    }
  }
  if (!pending.length) return { ...result, status: settledStatus() };

  let decision = preference.get();
  if (!decision) {
    const answer = confirm(pending.length);
    if (!answer) return { ...result, status: 'undecided', pending: pending.length };
    decision = answer === 'no' ? 'declined' : 'accepted';
    try { preference.set(decision); } catch (error) { result.failures.push({ path: PREFERENCE_FILE, error: error.message }); }
  }
  if (decision === 'declined') return { ...result, status: 'declined', pending: pending.length };

  const addedRelative = [];
  for (const path of pending) {
    if (!changeExclusion('addexclusion', path)) continue;
    result.added++;
    addedRelative.push(relative(installRoot, path));
  }
  if (addedRelative.length) {
    try { preference.markAdded?.(addedRelative); } catch (error) { result.failures.push({ path: PREFERENCE_FILE, error: error.message }); }
  }
  result.status = settledStatus();
  return result;
}
