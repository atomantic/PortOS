// Exits the owned Docker sidecar on host IPC disconnect; the container has no published RPC port.
import { spawn } from '../../lib/childProcess.js';

const [, , docker, name, globalArgsJson, ...args] = process.argv;
const globalArgs = JSON.parse(globalArgsJson);
const child = spawn(docker, [...globalArgs, 'run', ...args], { stdio: ['inherit', 'inherit', 'ignore'] });
let stopping = false;
let finished = false;

function stop() {
  if (stopping || finished) return;
  stopping = true;
  // Stop data input and remove this exact, random container even if the client lost its attachment.
  const cleanup = spawn(docker, [...globalArgs, 'rm', '-f', name], { stdio: 'ignore' });
  cleanup.on('error', () => child.kill());
  cleanup.on('close', () => child.kill());
}

child.on('error', () => { process.exitCode = 1; });
child.once('close', code => {
  finished = true;
  process.exitCode = code ?? 1;
  process.removeListener('disconnect', stop);
  if (process.connected) process.disconnect();
});
process.once('disconnect', stop);
process.once('SIGTERM', stop);
