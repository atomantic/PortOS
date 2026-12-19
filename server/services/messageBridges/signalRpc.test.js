// Validate multiplexing and cancellation without a linked Signal account.
import { PassThrough } from 'node:stream';
import { expect, it, vi } from 'vitest';
import { createSignalRpcTransport, SIGNAL_RPC_CLOSED_BEFORE_WRITE } from './signalRpc.js';
import { signalNativeDockerArgs } from './signalDaemon.js';

it('routes out-of-order responses to separate clients and cancels only the closed client', async () => {
  const output = new PassThrough();
  const input = new PassThrough();
  const transport = createSignalRpcTransport(output, input, () => input.end());
  const requests = [];
  input.on('data', chunk => requests.push(JSON.parse(chunk)));
  const alphaReceive = vi.fn();
  const betaReceive = vi.fn();
  const alpha = transport.open({ onReceive: alphaReceive });
  const beta = transport.open({ onReceive: betaReceive });
  const first = alpha.call('listAccounts');
  const second = beta.call('listAccounts');
  output.write(`${JSON.stringify({ id: requests[1].id, result: ['second'] })}\n`);
  output.write(`${JSON.stringify({ id: requests[0].id, result: ['first'] })}\n`);
  await expect(Promise.all([first, second])).resolves.toEqual([['first'], ['second']]);
  const abandoned = alpha.call('listAccounts');
  alpha.close();
  await expect(abandoned).rejects.toThrow('disconnected');
  output.write('{"method":"receive","params":{"result":{"account":"fixture"}}}\n');
  expect(alphaReceive).not.toHaveBeenCalled();
  expect(betaReceive).toHaveBeenCalledOnce();
  await expect(alpha.call('listAccounts')).rejects.toMatchObject({ code: SIGNAL_RPC_CLOSED_BEFORE_WRITE });
  const pending = beta.call('listAccounts');
  transport.close();
  await expect(pending).rejects.toThrow('disconnected');
});

it('passes JSON over pipes and mounts only the verified binary and Signal state', () => {
  const options = { name: 'portos-signal-fixture', uid: 501, gid: 20, executable: '/fixture/bin', dataDir: '/fixture/state' };
  const args = signalNativeDockerArgs(options);
  expect(args).toContain('jsonRpc');
  expect(args).toEqual(expect.arrayContaining(['--log-driver', 'none', '--read-only', 'no-new-privileges', '--pull', 'never', '501:20']));
  expect(args.filter(arg => arg.startsWith('type=bind'))).toEqual([
    'type=bind,src=/fixture/bin,dst=/signal-cli,readonly', 'type=bind,src=/fixture/state,dst=/signal-data',
  ]);
  expect(args).not.toContain('--publish');
  expect(args).not.toContain('--privileged');
  expect(() => signalNativeDockerArgs({ ...options, dataDir: '/fixture/state,source=/extra' })).toThrow('cannot mount safely');
});
