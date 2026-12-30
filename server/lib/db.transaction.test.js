import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { EventEmitter } from 'node:events';

const pool = vi.hoisted(() => ({
  client: null,
  connect: vi.fn(),
  on: vi.fn(),
  query: vi.fn(),
}));

vi.mock('pg', async (importOriginal) => ({
  default: {
    Client: (await importOriginal()).default.Client,
    Pool: vi.fn(function Pool() { return pool; }),
    types: { setTypeParser: vi.fn() },
  },
}));

import { withTransaction, query, withDatabaseMaintenance, afterTransactionCommitOnce } from './db.js';

function makeClient(query) {
  const client = new EventEmitter();
  client.query = query;
  client.release = vi.fn();
  return client;
}

afterEach(() => {
  vi.unstubAllEnvs();
});

beforeEach(() => {
  // pg is stubbed; a test database name passes the test-runner admission gate.
  vi.stubEnv('PGDATABASE', 'portos_test');
  vi.clearAllMocks();
  pool.connect.mockImplementation(async () => pool.client);
});

describe('afterTransactionCommitOnce', () => {
  it('notifies once per transaction after commit, again for a later transaction on the same pooled client, and never after rollback', async () => {
    const client = makeClient(vi.fn().mockResolvedValue({}));
    pool.client = client;
    const notify = vi.fn();
    const register = async (guarded) => {
      afterTransactionCommitOnce(guarded, 'example', notify);
      afterTransactionCommitOnce(guarded, 'example', notify);
    };

    await withTransaction(async (guarded) => {
      await register(guarded);
      expect(notify).not.toHaveBeenCalled();
    });
    expect(notify).toHaveBeenCalledTimes(1);

    await expect(withTransaction(async (guarded) => { await register(guarded); throw new Error('rolled back'); })).rejects.toThrow('rolled back');
    expect(notify).toHaveBeenCalledTimes(1);

    await withTransaction(register);
    expect(notify).toHaveBeenCalledTimes(2);
  });
});

describe('withTransaction', () => {
  it('releases the checked-out client when BEGIN fails', async () => {
    const beginError = new Error('connection reset during BEGIN');
    const client = makeClient(vi.fn().mockRejectedValueOnce(beginError));
    pool.client = client;

    await expect(withTransaction(vi.fn())).rejects.toBe(beginError);

    expect(client.query.mock.calls).toEqual([['BEGIN']]);
    expect(client.release).toHaveBeenCalledWith(beginError);
  });

  it('rolls back and releases the client when the handler throws', async () => {
    const handlerError = new Error('handler failed');
    const client = makeClient(vi.fn().mockResolvedValue({}));
    pool.client = client;

    await expect(withTransaction(async () => { throw handlerError; })).rejects.toBe(handlerError);

    expect(client.query.mock.calls).toEqual([['BEGIN'], ['ROLLBACK']]);
    expect(client.release).toHaveBeenCalledWith(handlerError);
  });

  it('commits, releases, and returns the handler result on success', async () => {
    const client = makeClient(vi.fn().mockResolvedValue({}));
    pool.client = client;

    await expect(withTransaction(async () => 'saved')).resolves.toBe('saved');

    expect(client.query.mock.calls).toEqual([['BEGIN'], ['COMMIT']]);
    expect(client.release).toHaveBeenCalledWith(undefined);
  });

  it('keeps savepoint queries available to transaction handlers', async () => {
    const client = makeClient(vi.fn().mockResolvedValue({}));
    pool.client = client;

    await withTransaction(async (transaction) => {
      await transaction.query('SAVEPOINT nested_work');
      await transaction.query('ROLLBACK TO SAVEPOINT nested_work');
    });

    expect(client.query.mock.calls).toEqual([
      ['BEGIN'],
      ['SAVEPOINT nested_work'],
      ['ROLLBACK TO SAVEPOINT nested_work'],
      ['COMMIT'],
    ]);
    expect(client.release).toHaveBeenCalledWith(undefined);
  });

  it('rethrows the original error when ROLLBACK also fails', async () => {
    const handlerError = new Error('statement timeout');
    const rollbackError = new Error('Connection terminated unexpectedly');
    const client = makeClient(
      vi.fn()
        .mockResolvedValueOnce({})
        .mockRejectedValueOnce(rollbackError),
    );
    pool.client = client;

    await expect(withTransaction(async () => { throw handlerError; })).rejects.toBe(handlerError);

    expect(client.query.mock.calls).toEqual([['BEGIN'], ['ROLLBACK']]);
    expect(client.release).toHaveBeenCalledWith(handlerError);
  });

  it('passes a connection-drop error to release so pg evicts the client', async () => {
    const dropError = new Error('Connection terminated unexpectedly');
    const client = makeClient(
      vi.fn()
        .mockResolvedValueOnce({})
        .mockRejectedValueOnce(new Error('ROLLBACK on closed socket')),
    );
    pool.client = client;

    await expect(withTransaction(async () => { throw dropError; })).rejects.toMatchObject({
      status: 503, code: 'DATABASE_UNAVAILABLE', cause: dropError,
    });

    expect(client.release).toHaveBeenCalledWith(dropError);
  });

  it('handles a checked-out client socket error and removes the listener before reuse', async () => {
    const socketError = new Error('Connection terminated unexpectedly');
    const client = makeClient(vi.fn()
      .mockResolvedValueOnce({})
      .mockRejectedValueOnce(socketError)
      .mockRejectedValueOnce(new Error('ROLLBACK on closed socket')));
    pool.client = client;
    const log = vi.spyOn(console, 'error').mockImplementation(() => {});

    await expect(withTransaction(async (transaction) => {
      expect(client.listenerCount('error')).toBe(1);
      expect(() => client.emit('error', socketError)).not.toThrow();
      await transaction.query('SELECT 1');
    })).rejects.toMatchObject({ status: 503, code: 'DATABASE_UNAVAILABLE', cause: socketError });

    expect(log).toHaveBeenCalledWith(`🗄️ Checked-out database client error: ${socketError.message}`);
    expect(client.listenerCount('error')).toBe(0);
    expect(client.release).toHaveBeenCalledWith(socketError);

    client.query.mockResolvedValue({});
    await expect(withTransaction(async () => 'reused')).resolves.toBe('reused');
    expect(client.listenerCount('error')).toBe(0);
    expect(client.release).toHaveBeenLastCalledWith(undefined);
  });
});

describe('withTransaction on a non-test database under the runner', () => {
  it('rejects before checking out a client or running the callback', async () => {
    vi.stubEnv('PGDATABASE', 'portos');
    vi.stubEnv('TEST_DB_OK', '');
    const client = makeClient(vi.fn().mockResolvedValue({}));
    pool.client = client;
    const work = vi.fn();

    await expect(withTransaction(work)).rejects.toThrow(/Refusing to access non-test database/);

    expect(work).not.toHaveBeenCalled();
    expect(client.query).not.toHaveBeenCalled();
  });
});

describe('database restore admission', () => {
  it('applies one drain deadline even when a held transaction starts nested work', async () => {
    pool.client = makeClient(vi.fn().mockResolvedValue({}));
    const releaseParent = Promise.withResolvers();
    const releaseNested = Promise.withResolvers();
    const entered = Promise.withResolvers();
    const nestedEntered = Promise.withResolvers();
    pool.query.mockImplementationOnce(() => {
      nestedEntered.resolve();
      return releaseNested.promise;
    });
    let nested;
    const parent = withTransaction(async () => {
      entered.resolve();
      await releaseParent.promise;
      nested = query('SELECT nested');
    });
    await entered.promise;

    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const replay = vi.fn();
    let outcome;
    const attempted = Promise.allSettled([withDatabaseMaintenance(replay)]).then(([result]) => { outcome = result; });
    try {
      await vi.advanceTimersByTimeAsync(119_999);
      expect(outcome).toBeUndefined();
      await expect(query('SELECT ordinary')).rejects.toMatchObject({ code: 'DATABASE_MAINTENANCE', status: 503 });
      releaseParent.resolve();
      await parent;
      // Admission reads the disk, so the held query can still be on its way to the
      // pool here. Ending maintenance first would let the ordinary query below take
      // the held reply and wait on it forever.
      await nestedEntered.promise;
      await vi.advanceTimersByTimeAsync(1);
      expect(outcome).toMatchObject({ status: 'rejected', reason: { code: 'DATABASE_RESTORE_BUSY', status: 409 } });
      expect(replay).not.toHaveBeenCalled();
      await expect(query('SELECT ordinary')).resolves.toBeUndefined();
    } finally {
      vi.useRealTimers();
      releaseParent.resolve();
      releaseNested.resolve();
      await parent;
      await Promise.allSettled([nested, attempted]);
    }
    await withDatabaseMaintenance(replay);
    expect(replay).toHaveBeenCalledOnce();
  });

  it('drains detached nested work that outlives its admitted parent', async () => {
    pool.client = makeClient(vi.fn().mockResolvedValue({}));
    let releaseQuery;
    pool.query.mockImplementationOnce(() => new Promise(resolve => { releaseQuery = resolve; }));
    let nestedQuery;
    let releaseParent;
    let enteredParent;
    const entered = new Promise(resolve => { enteredParent = resolve; });
    const parent = withTransaction(async () => {
      enteredParent();
      await new Promise(resolve => { releaseParent = resolve; });
      nestedQuery = query('SELECT 1');
    });
    await entered;
    const replay = vi.fn();
    const maintenance = withDatabaseMaintenance(replay);
    releaseParent();
    await parent;
    await Promise.resolve();
    await Promise.resolve();
    expect(replay).not.toHaveBeenCalled();
    await vi.waitFor(() => expect(releaseQuery).toBeTypeOf('function'));
    expect(replay).not.toHaveBeenCalled();
    releaseQuery();
    await nestedQuery;
    await maintenance;
    expect(replay).toHaveBeenCalledOnce();
  });

  it('drains whole transactions, rejects new work, permits recovery, and releases after failure', async () => {
    pool.client = makeClient(vi.fn().mockResolvedValue({}));
    let finishTransaction;
    let enteredTransaction;
    const entered = new Promise(resolve => { enteredTransaction = resolve; });
    const transaction = withTransaction(async client => {
      enteredTransaction();
      await new Promise(resolve => { finishTransaction = resolve; });
      await client.query('SELECT 1');
    });
    await entered;
    let enteredMaintenance = false;
    let finishMaintenance;
    const maintenance = withDatabaseMaintenance(async () => {
      enteredMaintenance = true;
      await query('SELECT 2');
      await withTransaction(client => client.query('SELECT 3'));
      await new Promise(resolve => { finishMaintenance = resolve; });
      throw new Error('replay failed');
    });
    const rejected = expect(maintenance).rejects.toThrow('replay failed');
    await expect(query('SELECT 4')).rejects.toMatchObject({ code: 'DATABASE_MAINTENANCE', status: 503 });
    await expect(withTransaction(() => {})).rejects.toMatchObject({ code: 'DATABASE_MAINTENANCE' });
    await expect(withDatabaseMaintenance(() => {})).rejects.toMatchObject({ code: 'DATABASE_MAINTENANCE' });
    expect(enteredMaintenance).toBe(false);
    finishTransaction();
    await transaction;
    await vi.waitFor(() => expect(finishMaintenance).toBeTypeOf('function'));
    finishMaintenance();
    await rejected;
    await expect(query('SELECT 5')).resolves.toBeUndefined();
    await expect(withDatabaseMaintenance(async () => 'recovered')).resolves.toBe('recovered');
  });
});
