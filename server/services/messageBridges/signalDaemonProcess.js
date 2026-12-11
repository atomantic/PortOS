// Keeps signal-cli owned by the PortOS process, including when PortOS exits without running shutdown hooks.
import { rmSync } from 'node:fs';
import { spawn } from '../../lib/childProcess.js';

const [, , executable, dataDir, socketDir] = process.argv;
const child = spawn(executable, [
  '--data-dir', dataDir, 'daemon', '--socket', `${socketDir}/rpc`, '--receive-mode=manual', '--ignore-attachments',
], { stdio: 'ignore' });

let killTimer;
function stop() {
  if (killTimer) return;
  child.kill();
  killTimer = setTimeout(() => child.kill('SIGKILL'), 1_000);
  killTimer.unref();
}

child.once('error', () => { process.exitCode = 1; });
child.once('close', (code) => {
  clearTimeout(killTimer);
  process.exitCode = code ?? 1;
  process.removeListener('disconnect', stop);
  if (process.connected) process.disconnect();
  else rmSync(socketDir, { recursive: true, force: true });
});
process.once('disconnect', stop);
process.once('SIGTERM', stop);
