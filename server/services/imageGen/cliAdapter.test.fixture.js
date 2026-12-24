// Shared doubles for the CLI image adapter contract suite
// (cliAdapterContract.test.js). Pure helpers only: vi.mock registrations stay in
// the suite, because Vitest applies them per test file.
import { EventEmitter } from 'node:events';
import { readdirSync } from 'node:fs';
import { vi } from 'vitest';

export const flush = () => new Promise(resolve => setImmediate(resolve));

export const sseClient = () => Object.assign(new EventEmitter(), { writeHead: vi.fn(), write: vi.fn(), end: vi.fn() });

export const firstSseFrame = client => JSON.parse(client.write.mock.calls[0][0].replace(/^data: /, ''));

// A spawned child every CLI adapter accepts. `ChildProcess` is passed in so this
// module never imports the mocked childProcess module (which imports this one).
// killProcessTree tells a spawned child from a node-pty session by
// `instanceof ChildProcess`, so the fake carries that prototype.
export const makeFakeChild = ChildProcess => {
  const child = new EventEmitter();
  Object.setPrototypeOf(child, ChildProcess.prototype);
  child.unref = vi.fn();
  child.stdout = new EventEmitter();
  child.stderr = new EventEmitter();
  child.stdin = { written: '', on: vi.fn(), write: vi.fn(function (s) { child.stdin.written += s; }), end: vi.fn() };
  child.kill = vi.fn();
  child.exitCode = null;
  child.signalCode = null;
  return child;
};

// Entries in `dir` whose name starts with `prefix`: the adapter's scratch dirs.
// A read error propagates so an unreadable directory can never pass as "clean".
export const scratchEntries = (dir, prefix) => readdirSync(dir).filter(name => name.startsWith(prefix));
