// Only the worker imports candidate code. The test runner owns assertions and
// requires a result from the worker, even when candidate code exits with 0.
import { isMainThread, MessageChannel, parentPort, receiveMessageOnPort, Worker, workerData } from 'node:worker_threads';

if (!isMainThread) {
  const { path, name, args, port, signal } = workerData;
  try {
    const candidate = await import(path);
    port.postMessage({ result: await candidate[name](...args) });
  } catch {
    port.postMessage({ failed: true });
  } finally {
    Atomics.store(signal, 0, 1);
    Atomics.notify(signal, 0);
    parentPort.close();
    port.close();
  }
}

// The fixture APIs include synchronous calls. A bounded worker round trip
// keeps their test sources identical to the copies the agent sees.
export function invoke(path, name, args) {
  const { port1, port2 } = new MessageChannel();
  const signal = new Int32Array(new SharedArrayBuffer(4));
  const worker = new Worker(new URL(import.meta.url), {
    workerData: { path, name, args, port: port2, signal },
    transferList: [port2],
    stdout: true,
    stderr: true,
  });
  // Worker output is never treated as a verdict.
  worker.on('error', () => {});
  try {
    const arrived = Atomics.wait(signal, 0, 0, 1500);
    const message = receiveMessageOnPort(port1)?.message;
    if (arrived === 'timed-out' || !message || message.failed) throw new Error('Candidate did not return a result');
    return message.result;
  } finally {
    port1.close();
    void worker.terminate();
  }
}
