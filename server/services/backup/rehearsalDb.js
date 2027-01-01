/** Replays SQL through psql in a disposable, networkless PostgreSQL container with no host mounts. */
import { createHash, randomBytes } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { pipeline } from 'node:stream/promises';
import { PINNED_DB_IMAGE, PINNED_DB_MAJOR } from '../../../scripts/lib/dbImage.js';
import { createScratchDbSql } from '../../../scripts/rehearsal-scratch-db.js';
import { spawn } from '../../lib/childProcess.js';
import { killWithEscalation } from '../../lib/killWithEscalation.js';
import { REQUIRED_DB_EXTENSIONS } from '../../lib/db/extensions.js';
import { resolveDockerEngine, runDocker } from '../dockerEngine.js';
import { watchBackupProcess } from './rsync.js';

const LABEL = 'org.portos.restore-rehearsal';
// The pinned image is digest-addressed, so a pull verifies content; the limit bounds a stalled download.
const PULL_TIMEOUT_MS = 30 * 60_000;
const NO_SUCH_IMAGE = /no such (image|object)/i;
const NEVER_ABORTED = new AbortController().signal;
const NAME_PATTERN = /^portos-restore-rehearsal-(\d{13})-[a-f0-9]{12}$/;
const CONTAINER_ID = /^[a-f0-9]{64}$/;
const MAX_AGE_MS = 5 * 60 * 60 * 1000;
// Docker can inject proxy URLs from the operator's CLI config, even with
// --network=none. Explicit empty values keep any proxy credentials out.
const EMPTY_PROXY_ARGS = ['HTTP_PROXY', 'HTTPS_PROXY', 'FTP_PROXY', 'ALL_PROXY', 'NO_PROXY']
  .flatMap(name => ['--env', `${name}=`, '--env', `${name.toLowerCase()}=`]);
export { PINNED_DB_MAJOR as REHEARSAL_DB_MAJOR };

const BOOTSTRAP = [
  ...REQUIRED_DB_EXTENSIONS.map(name => `CREATE EXTENSION ${name};`),
  'CREATE ROLE rehearsal_replay LOGIN;',
].join('\n');

const SMOKE_SQL = `
BEGIN READ ONLY;
SELECT 1 / (count(*) = 2)::integer
FROM pg_catalog.pg_class c JOIN pg_catalog.pg_namespace n ON c.relnamespace = n.oid
WHERE n.nspname = 'public' AND c.relkind = 'r' AND c.relname IN ('memories', 'memory_links');
SELECT 1 / (public.vector_dims('[1,2]'::public.vector) = 2)::integer;
SELECT count(*) FROM ONLY public.memories;
SELECT count(*) FROM ONLY public.memory_links;
COMMIT;`;

// SQL output and stderr can contain private record values. Only the fixed phase
// marker and numeric smoke results may leave the container. The bootstrap uses
// its own empty cluster, including a local template with provisioned extensions.
const CONTAINER_SCRIPT = `
set -eu
available=$(df -kP "$PGDATA" | awk 'NR==2 {print $4}')
[ "$available" -ge "$2" ] || exit 20
initdb -D "$PGDATA" -U rehearsal_admin --auth=trust --no-locale --encoding=UTF8 >/dev/null 2>&1 || exit 21
pg_ctl -D "$PGDATA" -l /tmp/postgres.log -o "-c listen_addresses= -c unix_socket_directories=/tmp -c shared_buffers=32MB" -w start >/dev/null 2>&1 || exit 21
psql -Xqw -v ON_ERROR_STOP=1 -h /tmp -U rehearsal_admin -d template1 -c "$3" >/dev/null 2>&1 || exit 22
psql -Xqw -v ON_ERROR_STOP=1 -h /tmp -U rehearsal_admin -d postgres -c "$4" >/dev/null 2>&1 || exit 23
psql -Xqw -v ON_ERROR_STOP=1 -h /tmp -U rehearsal_replay -d "$1" --single-transaction -c "\\restrict $6" -f - >/dev/null 2>&1 || exit 24
printf 'replayed\\n'
psql -XqAtw -v ON_ERROR_STOP=1 -h /tmp -U rehearsal_admin -d "$1" -c "$5" 2>/dev/null || exit 25
`;

/** `linux`, `wrong_os`, `missing` (Docker says no such image), or `failed` (any other inspect failure). */
async function pinnedImageState(cli) {
  const image = await cli.capture(['image', 'inspect', '--format', '{{.Os}}', PINNED_DB_IMAGE]);
  if (image.success) return image.stdout.trim() === 'linux' ? 'linux' : 'wrong_os';
  return NO_SUCH_IMAGE.test(image.stderr ?? '') ? 'missing' : 'failed';
}

/** Pulls only the pinned digest. Throws the abort reason on cancel; returns false on a failed or timed-out pull. */
async function pullPinnedImage(cli, { signal, timeoutMs }) {
  const result = await runDocker(cli, ['pull', PINNED_DB_IMAGE], { timeoutMs, signal });
  signal.throwIfAborted();
  if (result.exitCode === 0 && !result.terminated) return true;
  // Docker output can carry proxy credentials, so the log records only the outcome.
  console.error(`❌ Restore rehearsal could not download the PostgreSQL image (${result.terminated ?? `exit ${result.exitCode}`})`);
  return false;
}

export async function prepareRehearsalDb(installRoot, { signal = NEVER_ABORTED, onPull, engine, pullTimeoutMs = PULL_TIMEOUT_MS } = {}) {
  const { ready, cli } = engine ?? await resolveDockerEngine({ allowWindowsLinuxContainers: true });
  if (!ready) return { error: 'docker_unavailable' };
  let state = await pinnedImageState(cli);
  if (state === 'missing') {
    onPull?.();
    if (!await pullPinnedImage(cli, { signal, timeoutMs: pullTimeoutMs })) return { error: 'docker_image_download_failed' };
    state = await pinnedImageState(cli);
    if (state === 'missing' || state === 'failed') return { error: 'docker_image_download_failed' };
  }
  if (state === 'failed') return { error: 'docker_unavailable' };
  if (state === 'wrong_os') return { error: 'docker_image_wrong_os' };
  const owner = createHash('sha256').update(installRoot).digest('hex').slice(0, 24);
  return { cli, owner };
}

async function removeContainer(cli, identity) {
  const result = await cli.capture(['rm', '--force', '--volumes', identity]);
  return result.success || /No such container:/i.test(result.stderr);
}

export async function sweepRehearsalDbs({ cli, owner }) {
  const list = await cli.capture(['ps', '-a', '--filter', `label=${LABEL}=${owner}`, '--format', '{{.Names}} {{.State}}']);
  if (!list.success) return false;
  const stale = list.stdout.trim().split('\n').flatMap(line => {
    const [name, state] = line.trim().split(/\s+/);
    const match = NAME_PATTERN.exec(name);
    // Do not race a different process that just created a stopped container.
    return match && (state === 'exited' || state === 'dead' || Date.now() - Number(match[1]) > MAX_AGE_MS) ? [name] : [];
  });
  const cleaned = await Promise.all(stale.map(name => removeContainer(cli, name)));
  return cleaned.every(Boolean);
}

async function startReplay(cli, id, replayPath, signal, onReplay) {
  signal.throwIfAborted();
  const proc = spawn(cli.bin, [...cli.globalArgs, 'start', '--attach', '--interactive', id], {
    env: cli.env,
    stdio: ['pipe', 'pipe', 'ignore'],
  });
  const watchdog = watchBackupProcess(proc, { label: 'restore rehearsal database', wallOnly: true });
  let killTimer;
  let stdout = '';
  let replayed = false;
  const cancel = () => { killTimer = killWithEscalation(proc, { label: 'restore rehearsal', stillRunning: () => true }); };
  signal.addEventListener('abort', cancel, { once: true });
  const closed = new Promise(resolve => {
    proc.on('error', () => {}); // The close event also follows a failed spawn.
    proc.once('close', resolve);
  });
  proc.stdout.on('data', chunk => {
    if (stdout.length < 256) stdout += chunk.toString().slice(0, 256 - stdout.length);
    if (!replayed && stdout.startsWith('replayed\n')) {
      replayed = true;
      if (!signal.aborted) onReplay();
    }
  });
  const fed = pipeline(createReadStream(replayPath), proc.stdin, { signal }).then(() => true, () => false);
  try {
    const [code, inputComplete] = await Promise.all([closed, fed]);
    signal.throwIfAborted();
    if (code === 0 && inputComplete && replayed) {
      const values = /^replayed\n1\n1\n(\d+)\n(\d+)\s*$/.exec(stdout)?.slice(1).map(Number);
      if (values?.every(Number.isSafeInteger)) {
        return { rowCounts: { memories: values[0], memory_links: values[1] } };
      }
    }
    const error = { 20: 'scratch_space', 21: 'scratch_unavailable', 22: 'scratch_template', 23: 'scratch_createdb' }[code];
    return { error: error ?? (replayed ? 'smoke_failed' : 'replay_failed') };
  } finally {
    signal.removeEventListener('abort', cancel);
    clearTimeout(killTimer);
    watchdog.finish();
  }
}

export async function rehearseDatabase({ cli, owner }, { database, replayPath, sizeBytes, signal, onReplay, onCleanup }) {
  const createSql = `${createScratchDbSql(database)} OWNER rehearsal_replay;`;
  const name = `portos-restore-rehearsal-${Date.now()}-${database.split('_')[2]}`;
  const minimumKiB = Math.ceil(sizeBytes * 2 / 1024) + 64 * 1024;
  const restriction = randomBytes(24).toString('hex');
  signal.throwIfAborted();
  let identity = name;
  try {
    // Override the image's anonymous volume with bounded tmpfs. SQL cannot
    // grow a persistent volume or exhaust the host's Docker storage.
    // No host path, socket, ports or credentials are passed.
    const result = await cli.capture(['create', '-i', '--pull=never', '--name', name, '--label', `${LABEL}=${owner}`,
      '--network=none', '--read-only', ...EMPTY_PROXY_ARGS, '--user=999:999', '--cap-drop=ALL', '--security-opt=no-new-privileges',
      '--pids-limit=64', '--cpus=2', '--memory=3g', '--memory-swap=3g', '--log-driver=none',
      '--tmpfs', '/var/lib/postgresql/data:rw,noexec,nosuid,nodev,size=2g,uid=999,gid=999,mode=0700',
      '--tmpfs', '/tmp:rw,noexec,nosuid,nodev,size=64m,mode=1777',
      '--entrypoint', '/usr/bin/timeout', PINNED_DB_IMAGE, '--kill-after=10s', '4h',
      '/bin/sh', '-c', CONTAINER_SCRIPT, 'sh', database, String(minimumKiB), BOOTSTRAP, createSql, SMOKE_SQL, restriction]);
    const id = result.stdout.trim();
    if (!result.success || !CONTAINER_ID.test(id)) return { error: 'scratch_unavailable' };
    identity = id;
    return await startReplay(cli, id, replayPath, signal, onReplay);
  } finally {
    onCleanup(await removeContainer(cli, identity).catch(() => false));
  }
}
