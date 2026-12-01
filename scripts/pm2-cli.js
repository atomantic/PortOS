/** Runs the server-owned PM2 CLI for the root npm scripts with PortOS's privacy env, and adds it to the boot service `pm2 startup` generates. */
import { spawn } from 'node:child_process';
import { constants } from 'node:os';
import { ensureBootEnv } from './lib/pm2BootService.js';
import { PM2_BIN } from './lib/pm2Resolve.js';

function runPm2(args) {
  const child = spawn(process.execPath, [PM2_BIN, ...args], { stdio: 'inherit', windowsHide: true });
  // Stay alive until PM2 exits, so `logs` interrupts cleanly.
  for (const signal of ['SIGINT', 'SIGTERM', 'SIGHUP']) process.on(signal, () => child.kill(signal));
  return new Promise((resolve, reject) => {
    child.once('error', reject);
    child.once('close', (code, signal) => resolve(signal ? 128 + constants.signals[signal] : code ?? 1));
  });
}

function reportBootEnv(args) {
  const { ok, message } = ensureBootEnv(args);
  console.log(message);
  return ok;
}

const [command, ...rest] = process.argv.slice(2);
if (command === 'boot-env') {
  // PortOS's own subcommand: edit an existing boot service without regenerating it.
  process.exitCode = reportBootEnv(rest) ? 0 : 1;
} else {
  process.exitCode = await runPm2(process.argv.slice(2));
  // Unprivileged `startup` exits nonzero after printing its sudo command; the
  // boot-service guidance belongs beside that too.
  if (command === 'startup') reportBootEnv(rest);
}
