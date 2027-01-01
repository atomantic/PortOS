import { recordingOperatorIo } from '../test/recordingOperatorIo.js';
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import pg from 'pg';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import express from './http/index.js';
import { abortSignalFromResponse } from './requestAbort.js';
import { closeLoopbackServer, startLoopbackServer } from './testHelper.js';
import { query } from './db.js';
import {
  ServerError,
  normalizeError,
  emitErrorEvent,
  errorEvents,
  errorMiddleware,
  createServiceErrorMapper,
  asyncHandler,
  buildErrorEnvelope,
  sendErrorResponse,
  sanitizeContext,
  isSilentRequest,
  SILENT_REQUEST_HEADER,
} from './errorHandler.js';
import { registerEphemeralSecret, clearEphemeralSecrets } from './secretText.js';

// Build a fake Express req/res pair. `res.status()` and `res.json()` are
// chainable (they return `res`) to mirror Express, and `req.app.get('io')`
// resolves to whatever io stub the test supplies (or null for the no-io path).
function makeReqRes(io, headers = {}) {
  const res = { status: vi.fn(() => res), json: vi.fn(() => res) };
  const normalizedHeaders = Object.fromEntries(
    Object.entries(headers).map(([k, v]) => [k.toLowerCase(), v]),
  );
  const req = {
    method: 'GET',
    originalUrl: '/api/thing',
    headers: normalizedHeaders,
    get: (name) => normalizedHeaders[name.toLowerCase()],
    app: { get: vi.fn(() => io) },
  };
  return { req, res };
}

// asyncHandler wires the rejection handling onto a `.catch()` microtask and the
// returned middleware does not itself return that promise — so flush the
// microtask queue before asserting the response/emit happened.
const flushMicrotasks = () => new Promise((r) => setImmediate(r));

describe('errorHandler.js', () => {
  describe('ServerError', () => {
    it('should create error with default options', () => {
      const error = new ServerError('Test error');
      expect(error.message).toBe('Test error');
      expect(error.name).toBe('ServerError');
      expect(error.status).toBe(500);
      expect(error.code).toBe('INTERNAL_ERROR');
      expect(error.severity).toBe('error');
      expect(error.canAutoFix).toBe(false);
      expect(error.timestamp).toBeDefined();
      expect(error.context).toEqual({});
      expect(error.responseMessage).toBeNull();
    });

    it('should create error with custom options', () => {
      const error = new ServerError('Not found', {
        status: 404,
        code: 'NOT_FOUND',
        severity: 'warning',
        canAutoFix: true,
        context: { resource: 'user' },
        responseMessage: 'Resource not found',
      });
      expect(error.status).toBe(404);
      expect(error.code).toBe('NOT_FOUND');
      expect(error.severity).toBe('warning');
      expect(error.canAutoFix).toBe(true);
      expect(error.context).toEqual({ resource: 'user' });
      expect(error.responseMessage).toBe('Resource not found');
    });

    it('should derive code from status when no explicit code is passed', () => {
      expect(new ServerError('nope', { status: 404 }).code).toBe('NOT_FOUND');
      expect(new ServerError('bad', { status: 400 }).code).toBe('BAD_REQUEST');
      expect(new ServerError('conflict', { status: 409 }).code).toBe('CONFLICT');
      expect(new ServerError('down', { status: 503 }).code).toBe('SERVICE_UNAVAILABLE');
    });

    it('should let an explicit code override the status-derived one', () => {
      const error = new ServerError('dup', { status: 409, code: 'DUPLICATE_ENTRY' });
      expect(error.code).toBe('DUPLICATE_ENTRY');
    });

    it('should be an instance of Error', () => {
      const error = new ServerError('Test');
      expect(error instanceof Error).toBe(true);
      expect(error instanceof ServerError).toBe(true);
    });

    it('should have stack trace', () => {
      const error = new ServerError('Test');
      expect(error.stack).toBeDefined();
      expect(error.stack).toContain('ServerError');
    });
  });

  describe('normalizeError', () => {
    it('should return ServerError as-is', () => {
      const serverError = new ServerError('Original', { status: 400 });
      const normalized = normalizeError(serverError);
      expect(normalized).toBe(serverError);
    });

    it('should convert regular Error to ServerError', () => {
      const error = new Error('Regular error');
      const normalized = normalizeError(error);
      expect(normalized instanceof ServerError).toBe(true);
      expect(normalized.message).toBe('Regular error');
      expect(normalized.status).toBe(500);
      expect(normalized.context.originalError).toBe('Error');
    });

    it('should preserve status from Error if present', () => {
      const error = new Error('Not found');
      error.status = 404;
      const normalized = normalizeError(error);
      expect(normalized.status).toBe(404);
      expect(normalized.code).toBe('NOT_FOUND');
    });

    it('reports an escaped AbortSignal.timeout() rejection as a 504 with a readable message', () => {
      const normalized = normalizeError(new DOMException('The operation was aborted due to timeout', 'TimeoutError'));
      expect(normalized).toMatchObject({ status: 504, code: 'GATEWAY_TIMEOUT' });
      expect(normalized.message).toMatch(/did not answer in time/);
      expect(normalized.originalMessage).toBe('The operation was aborted due to timeout');
    });

    it('should preserve code from Error if present', () => {
      const error = new Error('Conflict');
      error.code = 'DUPLICATE_ENTRY';
      const normalized = normalizeError(error);
      expect(normalized.code).toBe('DUPLICATE_ENTRY');
    });

    it.each(['ENOENT', 'EACCES', 'EISDIR', 'ENOTDIR', 'EPERM'])('hides filesystem details for %s errors', (code) => {
      const error = Object.assign(new Error(`${code}: open /private/install/data/example.json`), { code });
      const normalized = normalizeError(error);

      expect(normalized.message).toBe('Filesystem operation failed');
      expect(normalized.originalMessage).toContain('/private/install/data/example.json');
      expect(buildErrorEnvelope(normalized, {})).not.toMatchObject({ error: expect.stringContaining('/private/install') });
    });

    it('keeps the original filesystem detail available to server-side logging', () => {
      const error = Object.assign(new Error('ENOENT: open /private/install/data/example.json'), { code: 'ENOENT' });
      const normalized = normalizeError(error);
      expect(normalized.originalMessage).toBe(error.message);
    });

    it('redacts filesystem-coded ServerErrors created by route services', () => {
      const normalized = normalizeError(new ServerError('EACCES: open /private/install/data/example.json', {
        status: 500,
        code: 'EACCES',
      }));

      expect(normalized.message).toBe('Filesystem operation failed');
      expect(normalized.originalMessage).toContain('/private/install/data/example.json');
    });

    it('maps a raw ZodError to a 400 VALIDATION_ERROR', async () => {
      const { z } = await import('./schema/index.js');
      const parsed = z.object({ a: z.string() }).safeParse({});
      const normalized = normalizeError(parsed.error);
      expect(normalized.status).toBe(400);
      expect(normalized.code).toBe('VALIDATION_ERROR');
      expect(normalized.context.details[0].path).toBe('a');
    });

    it.each([
      ['22008', 400, 'INVALID_VALUE', 'A value in the request is not valid.'],
      ['23505', 409, 'CONFLICT', 'A record with that identifier already exists.'],
      ['23503', 409, 'REFERENCE_NOT_FOUND', 'A referenced record does not exist.'],
      ['42P01', 500, 'INTERNAL_ERROR', 'Database operation failed.'],
    ])('normalizes SQLSTATE %s with a safe message and preserves diagnostics', (sqlState, status, code, message) => {
      const raw = Object.assign(new Error('database detail for sample_table'), { code: sqlState, severity: 'ERROR' });
      const normalized = normalizeError(raw);
      expect(normalized).toMatchObject({ status, code, message, originalMessage: raw.message, originalStack: raw.stack });
      expect(buildErrorEnvelope(normalized)).toEqual({ code, error: message, timestamp: expect.any(Number) });
    });

    it('should convert string to ServerError', () => {
      const normalized = normalizeError('String error');
      expect(normalized instanceof ServerError).toBe(true);
      expect(normalized.message).toBe('String error');
      expect(normalized.status).toBe(500);
    });

    it('should convert other types to ServerError', () => {
      const normalized = normalizeError({ someObject: true });
      expect(normalized instanceof ServerError).toBe(true);
      expect(normalized.message).toBe('[object Object]');
    });

    it('should map status codes to error codes', () => {
      const testCases = [
        { status: 400, code: 'BAD_REQUEST' },
        { status: 401, code: 'UNAUTHORIZED' },
        { status: 403, code: 'FORBIDDEN' },
        { status: 404, code: 'NOT_FOUND' },
        { status: 409, code: 'CONFLICT' },
        { status: 422, code: 'VALIDATION_ERROR' },
        { status: 502, code: 'BAD_GATEWAY' },
        { status: 503, code: 'SERVICE_UNAVAILABLE' }
      ];

      for (const tc of testCases) {
        const error = new Error('Test');
        error.status = tc.status;
        const normalized = normalizeError(error);
        expect(normalized.code).toBe(tc.code);
      }
    });

    it('should default to INTERNAL_ERROR for unknown status', () => {
      const error = new Error('Test');
      error.status = 418; // I'm a teapot
      const normalized = normalizeError(error);
      expect(normalized.code).toBe('INTERNAL_ERROR');
    });

    it('preserves a request-safe response message from a service error', () => {
      const error = Object.assign(new Error('Unreadable JSON file: /private/data.json'), {
        status: 500,
        code: 'UNREADABLE_STORE',
        responseMessage: 'Durable data store is unreadable',
      });

      const normalized = normalizeError(error);

      expect(normalized.message).toContain('/private/data.json');
      expect(normalized.responseMessage).toBe('Durable data store is unreadable');
      expect(buildErrorEnvelope(normalized, {}).error).toBe('Durable data store is unreadable');
    });

    it('should unwrap err.cause chain and capture system fields', () => {
      const root = Object.assign(new Error('getaddrinfo ENOTFOUND foo.example'), {
        code: 'ENOTFOUND',
        errno: -3008,
        syscall: 'getaddrinfo',
        hostname: 'foo.example'
      });
      const wrapped = Object.assign(new TypeError('fetch failed'), { cause: root });
      const normalized = normalizeError(wrapped);
      expect(normalized).toMatchObject({ status: 502, code: 'UPSTREAM_UNREACHABLE', originalMessage: 'fetch failed' });
      expect(normalized.context.causeChain).toContain('getaddrinfo ENOTFOUND foo.example');
      expect(normalized.context.cause[0]).toMatchObject({
        message: 'getaddrinfo ENOTFOUND foo.example',
        code: 'ENOTFOUND',
        errno: -3008,
        syscall: 'getaddrinfo',
        hostname: 'foo.example'
      });
    });

    it('should not loop on self-referential cause chains', () => {
      const a = new Error('a');
      const b = new Error('b');
      a.cause = b;
      b.cause = a;
      const normalized = normalizeError(a);
      expect(normalized.context.cause.length).toBeLessThanOrEqual(5);
    });
  });

  describe('errorMiddleware', () => {
    const makeRes = () => {
      const res = {};
      res.status = vi.fn(() => res);
      res.json = vi.fn(() => res);
      return res;
    };
    const makeReq = () => ({ method: 'GET', originalUrl: '/x', app: { get: () => null } });

    it('emits the standard envelope and includes non-empty sanitized context', () => {
      const res = makeRes();
      errorMiddleware(
        new ServerError('boom', { status: 404, context: { modelId: 'm', apiKey: 'secret' } }),
        makeReq(),
        res,
        () => {}
      );
      expect(res.status).toHaveBeenCalledWith(404);
      const body = res.json.mock.calls[0][0];
      expect(body.error).toBe('boom');
      expect(body.code).toBe('NOT_FOUND');
      expect(body.timestamp).toBeDefined();
      // context is forwarded but sensitive keys are stripped.
      expect(body.context).toEqual({ modelId: 'm' });
    });

    it.each([[412, 'PRECONDITION_FAILED'], [416, 'RANGE_NOT_SATISFIABLE']])('relabels static-mount error responses as JSON for %s', (status, code) => {
      const res = makeRes();
      const headers = { 'Content-Type': 'image/svg+xml' };
      res.getHeader = name => headers[name];
      res.setHeader = vi.fn((name, value) => { headers[name] = value; });
      errorMiddleware(new ServerError('static failure', { status }), makeReq(), res, () => {});
      expect(res.setHeader).toHaveBeenCalledWith('Content-Type', 'application/json; charset=utf-8');
      expect(res.json.mock.calls[0][0].code).toBe(code);
    });

    it.each([
      [null, 'null'],
      [undefined, 'undefined'],
      ['string error', 'string error'],
      [new Error('plain error'), 'plain error'],
    ])('responds with a 500 envelope and emits telemetry for %s', (thrown, message) => {
      const io = recordingOperatorIo();
      const { req, res } = makeReqRes(io);
      const next = vi.fn();
      using errorLog = vi.spyOn(console, 'error').mockImplementation(() => {});

      const listener = vi.fn();
      errorEvents.on('error', listener);
      try {
        errorMiddleware(thrown, req, res, next);
      } finally {
        errorEvents.off('error', listener);
      }

      expect(res.status).toHaveBeenCalledWith(500);
      expect(res.json).toHaveBeenCalledWith(expect.objectContaining({
        error: message,
        code: 'INTERNAL_ERROR',
        timestamp: expect.any(Number),
      }));
      expect(io.emit).toHaveBeenCalledWith('error:occurred', expect.objectContaining({
        message,
        code: 'INTERNAL_ERROR',
      }));
      expect(next).not.toHaveBeenCalled();
      if (thrown instanceof Error) expect(errorLog).toHaveBeenCalledWith(thrown.stack);
    });

    it('omits context when it is empty', () => {
      const res = makeRes();
      errorMiddleware(new ServerError('nope', { status: 400 }), makeReq(), res, () => {});
      const body = res.json.mock.calls[0][0];
      expect(body).not.toHaveProperty('context');
    });

    // A streaming/SSE route that fails mid-response has no envelope left to
    // write — delegate to Express's finalhandler so it destroys the socket
    // rather than leaving the request hanging until a timeout.
    it('delegates to next(err) when the response is already streaming', () => {
      const res = makeRes();
      res.headersSent = true;
      const next = vi.fn();
      const err = new ServerError('mid-stream', { status: 500 });
      errorMiddleware(err, makeReq(), res, next);

      expect(res.json).not.toHaveBeenCalled();
      // The normalized error is forwarded, so a falsy throw can't read as success.
      expect(next).toHaveBeenCalledWith(err);
    });

    it('does not delegate to next when the envelope was written', () => {
      const res = makeRes();
      // Express flips headersSent once the body is written — mirror that so the
      // middleware can't mistake its own write for a mid-stream failure.
      res.json = vi.fn(() => { res.headersSent = true; return res; });
      const next = vi.fn();
      errorMiddleware(new ServerError('nope', { status: 400 }), makeReq(), res, next);

      expect(res.json).toHaveBeenCalled();
      expect(next).not.toHaveBeenCalled();
    });

    it('skips socket broadcasting for non-critical silent requests while still publishing internal errorEvents, logging, and returning the HTTP envelope', () => {
      const io = recordingOperatorIo();
      const { req, res } = makeReqRes(io, { [SILENT_REQUEST_HEADER]: '1' });
      const listener = vi.fn();
      errorEvents.on('error', listener);
      const errorLog = vi.spyOn(console, 'error').mockImplementation(() => {});
      try {
        errorMiddleware(new ServerError('db status down', { status: 503, code: 'DATABASE_STATUS_UNAVAILABLE', severity: 'warning' }), req, res, vi.fn());
        expect(res.status).toHaveBeenCalledWith(503);
        expect(res.json).toHaveBeenCalledWith(expect.objectContaining({
          code: 'DATABASE_STATUS_UNAVAILABLE',
          error: 'db status down',
        }));
        expect(listener).toHaveBeenCalledTimes(1);
        expect(listener).toHaveBeenCalledWith(
          expect.objectContaining({ code: 'DATABASE_STATUS_UNAVAILABLE' }),
          {},
          { silent: true },
        );
        expect(io.emit).not.toHaveBeenCalled();
        expect(errorLog).toHaveBeenCalledWith(expect.stringMatching(/^🗄️ Database unavailable \[GET \/api\/thing\]: db status down$/));
      } finally {
        errorEvents.off('error', listener);
        errorLog.mockRestore();
      }
    });

    it('still broadcasts critical errors over sockets even when X-PortOS-Silent is set', () => {
      const io = recordingOperatorIo();
      const { req, res } = makeReqRes(io, { [SILENT_REQUEST_HEADER]: '1' });
      const listener = vi.fn();
      errorEvents.on('error', listener);
      const errorLog = vi.spyOn(console, 'error').mockImplementation(() => {});
      try {
        errorMiddleware(new ServerError('critical failure', { status: 500, severity: 'critical' }), req, res, vi.fn());
        expect(res.status).toHaveBeenCalledWith(500);
        expect(listener).toHaveBeenCalledTimes(1);
        expect(io.emit).toHaveBeenCalledWith('error:occurred', expect.objectContaining({ severity: 'critical', message: 'critical failure' }));
        expect(io.emit).toHaveBeenCalledWith('system:critical-error', expect.objectContaining({ message: 'critical failure' }));
        expect(errorLog).toHaveBeenCalled();
      } finally {
        errorEvents.off('error', listener);
        errorLog.mockRestore();
      }
    });
  });

  describe('emitErrorEvent', () => {
    it('should emit error event to errorEvents', () => {
      const listener = vi.fn();
      errorEvents.on('error', listener);

      const mockIo = recordingOperatorIo();
      const error = new ServerError('Test error');

      emitErrorEvent(mockIo, error);

      // Listener receives (error, safeContext) — sensitive fields stripped so
      // socket.js subscribers can safely re-broadcast.
      expect(listener).toHaveBeenCalledWith(error, expect.any(Object));
      errorEvents.off('error', listener);
    });

    it('should pass sanitized context to errorEvents listeners', () => {
      const listener = vi.fn();
      errorEvents.on('error', listener);

      const mockIo = recordingOperatorIo();
      const error = new ServerError('Test error', {
        context: { apiKey: 'secret-123', safe: 'visible' },
      });

      emitErrorEvent(mockIo, error);

      const safeContext = listener.mock.calls[0][1];
      expect(safeContext).toEqual({ safe: 'visible' });
      expect(safeContext.apiKey).toBeUndefined();
      errorEvents.off('error', listener);
    });
  });

  describe('createServiceErrorMapper', () => {
    const STATUS = { SVC_NOT_FOUND: 404, SVC_VALIDATION: 400 };

    it('maps a recognized code to a ServerError with the mapped status', () => {
      const map = createServiceErrorMapper(STATUS);
      const mapped = map(Object.assign(new Error('missing'), { code: 'SVC_NOT_FOUND' }));
      expect(mapped).toBeInstanceOf(ServerError);
      expect(mapped.status).toBe(404);
      expect(mapped.code).toBe('SVC_NOT_FOUND');
      expect(mapped.message).toBe('missing');
    });

    it('passes an unrecognized error through untouched', () => {
      const map = createServiceErrorMapper(STATUS);
      const original = Object.assign(new Error('boom'), { code: 'SOMETHING_ELSE' });
      expect(map(original)).toBe(original);
    });

    it('passes a code-less error through untouched', () => {
      const map = createServiceErrorMapper(STATUS);
      const original = new Error('plain');
      expect(map(original)).toBe(original);
    });

    it('attaches a non-empty buildContext result as context', () => {
      const map = createServiceErrorMapper(STATUS, (err) => ({ blockingSeries: err.blockingSeries }));
      const mapped = map(Object.assign(new Error('busy'), { code: 'SVC_VALIDATION', blockingSeries: ['s1'] }));
      expect(mapped.context).toEqual({ blockingSeries: ['s1'] });
    });

    it('omits context when buildContext returns undefined or an empty object', () => {
      const map = createServiceErrorMapper(STATUS, () => undefined);
      const mapped = map(Object.assign(new Error('x'), { code: 'SVC_VALIDATION' }));
      expect(mapped.context).toEqual({});

      const mapEmpty = createServiceErrorMapper(STATUS, () => ({}));
      const mappedEmpty = mapEmpty(Object.assign(new Error('y'), { code: 'SVC_VALIDATION' }));
      expect(mappedEmpty.context).toEqual({});
    });
  });

  describe('asyncHandler', () => {
    // `errorEvents` is a Node EventEmitter: emitting 'error' with zero listeners
    // re-throws the argument (the classic footgun). Production always has
    // subscribers (autoFixer / socket.js); keep a noop attached so emitErrorEvent
    // doesn't throw out of asyncHandler's catch during these tests.
    // Cleanup lives in afterEach (not test bodies) so a failing assertion can't
    // leak the noop listener, any test-registered listener, or the console.error
    // spy into sibling tests.
    let noopErrorListener;
    let errorSpy;
    let logSpy;
    let testListeners;
    // Register an errorEvents 'error' listener that this describe will remove.
    const trackListener = (fn) => { testListeners.push(fn); errorEvents.on('error', fn); };

    beforeEach(() => {
      testListeners = [];
      noopErrorListener = () => {};
      errorEvents.on('error', noopErrorListener);
      errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
      logSpy = vi.spyOn(console, 'log').mockImplementation(() => {});
    });
    afterEach(() => {
      errorEvents.off('error', noopErrorListener);
      for (const fn of testListeners) errorEvents.off('error', fn);
      errorSpy.mockRestore();
      logSpy.mockRestore();
    });

    it('catches a thrown ServerError, emits, and responds with status + body', async () => {
      const io = recordingOperatorIo();
      const { req, res } = makeReqRes(io);
      const events = [];
      trackListener((err, ctx) => events.push({ err, ctx }));

      const handler = asyncHandler(async () => {
        throw new ServerError('nope', { status: 403, code: 'FORBIDDEN', context: { detail: 'x' } });
      });
      await handler(req, res, vi.fn());
      await flushMicrotasks();

      expect(res.status).toHaveBeenCalledWith(403);
      const body = res.json.mock.calls[0][0];
      expect(body.error).toBe('nope');
      expect(body.code).toBe('FORBIDDEN');
      expect(body.timestamp).toBeDefined();
      expect(body.context).toEqual({ detail: 'x' });
      // Both channels fire: the process-local errorEvents emitter and the io broadcast.
      expect(events).toHaveLength(1);
      expect(io.emit).toHaveBeenCalledWith(
        'error:occurred',
        expect.objectContaining({ code: 'FORBIDDEN', status: 403, message: 'nope' })
      );
    });

    it('normalizes a plain thrown Error to a 500 INTERNAL_ERROR response', async () => {
      const io = recordingOperatorIo();
      const { req, res } = makeReqRes(io);

      const handler = asyncHandler(async () => {
        throw new Error('kaboom');
      });
      await handler(req, res, vi.fn());
      await flushMicrotasks();

      expect(res.status).toHaveBeenCalledWith(500);
      const body = res.json.mock.calls[0][0];
      expect(body.code).toBe('INTERNAL_ERROR');
      expect(body.error).toBe('kaboom');
    });

    it.each([
      ['connection refusal', new AggregateError([
        Object.assign(new Error('connect ECONNREFUSED to database.example.com'), { code: 'ECONNREFUSED' }),
      ]), 'ECONNREFUSED'],
      ['pool checkout timeout', new Error('timeout exceeded when trying to connect'), 'timeout exceeded when trying to connect'],
      ['dropped connection', new Error('Connection terminated due to connection timeout'), 'Connection terminated due to connection timeout'],
      ['unexpected termination', new Error('Connection terminated unexpectedly'), 'Connection terminated unexpectedly'],
      ['database restart', Object.assign(new Error('the database system is starting up'), { code: '57P03', severity: 'FATAL' }), '57P03'],
    ])('answers a database %s with a readable 503 and one local diagnostic', async (_case, driverError, diagnostic) => {
      const { req, res } = makeReqRes(recordingOperatorIo());
      // The driver is stubbed; this only passes the test-runner admission gate.
      vi.stubEnv('PGDATABASE', 'portos_test');
      const poolQuery = vi.spyOn(pg.Pool.prototype, 'query').mockRejectedValueOnce(driverError);
      try {
        await asyncHandler(() => query('SELECT 1'))(req, res, vi.fn());
        await vi.waitFor(() => expect(res.json).toHaveBeenCalled());
      } finally {
        poolQuery.mockRestore();
        vi.unstubAllEnvs();
      }

      expect(res.status).toHaveBeenCalledWith(503);
      expect(res.json).toHaveBeenCalledWith({
        code: 'DATABASE_UNAVAILABLE',
        error: 'PostgreSQL is not reachable, so features that use the database are unavailable. Start or repair it in Settings → Database, then retry.',
        timestamp: expect.any(Number),
      });
      expect(errorSpy.mock.calls).toEqual([[expect.stringMatching(new RegExp(`^🗄️ Database unavailable .* ← ${diagnostic}$`))]]);
    });

    it('answers a missing Postgres extension library with a 503 and one log line, no stack', async () => {
      const { req, res } = makeReqRes(recordingOperatorIo());
      // The shape db.js's translateExtensionLibraryError throws.
      const coded = Object.assign(new Error('PostgreSQL cannot load the "vector" extension library. Use Check & repair under Homebrew in Settings → Software.'), {
        status: 503, code: 'DB_EXTENSION_UNAVAILABLE',
      });

      await asyncHandler(async () => { throw coded; })(req, res, vi.fn());
      await flushMicrotasks();

      expect(res.status).toHaveBeenCalledWith(503);
      const body = res.json.mock.calls[0][0];
      expect(body.code).toBe('DB_EXTENSION_UNAVAILABLE');
      expect(body.error).toContain('Settings → Software');
      expect(errorSpy).toHaveBeenCalledTimes(1);
      expect(errorSpy.mock.calls[0]).toHaveLength(1);
      expect(errorSpy.mock.calls[0][0]).toMatch(/^🗄️ Database extension unavailable \[/);
    });

    // Mid-stream the envelope can't land, so the catch hands off to the error
    // chain WITHOUT reporting locally — errorMiddleware logs/emits it once and
    // then lets finalhandler destroy the socket.
    it('delegates to next() without reporting when the handler throws mid-stream', async () => {
      const io = recordingOperatorIo();
      const { req, res } = makeReqRes(io);
      res.headersSent = true;
      const next = vi.fn();
      const boom = new ServerError('mid-stream', { status: 500 });

      await asyncHandler(async () => { throw boom; })(req, res, next);
      await flushMicrotasks();

      expect(res.json).not.toHaveBeenCalled();
      expect(io.emit).not.toHaveBeenCalled();
      expect(next).toHaveBeenCalledWith(boom);
    });

    // `throw null` must not reach next() as a falsy value — Express would read
    // that as "no error" and keep routing, hanging the request.
    it('normalizes a falsy throw before delegating mid-stream', async () => {
      const { req, res } = makeReqRes(null);
      res.headersSent = true;
      const next = vi.fn();

      await asyncHandler(async () => { throw null; })(req, res, next);
      await flushMicrotasks();

      expect(next).toHaveBeenCalledWith(expect.any(ServerError));
    });

    it('does not touch res when the wrapped handler resolves successfully', async () => {
      const { req, res } = makeReqRes(recordingOperatorIo());

      const handler = asyncHandler(async () => 'ok');
      await handler(req, res, vi.fn());
      await flushMicrotasks();

      expect(res.status).not.toHaveBeenCalled();
      expect(res.json).not.toHaveBeenCalled();
    });

    it('still responds when no io is registered on the app', async () => {
      const { req, res } = makeReqRes(null);

      const handler = asyncHandler(async () => {
        throw new ServerError('missing', { status: 404 });
      });
      await handler(req, res, vi.fn());
      await flushMicrotasks();

      expect(res.status).toHaveBeenCalledWith(404);
      // status→code derivation still runs even without an io channel.
      expect(res.json.mock.calls[0][0].code).toBe('NOT_FOUND');
    });

    // `validateRequest` sets `context.details` to the full mapped Zod issue
    // array, so JSON.stringify-ing it emitted a multi-KB blob per 400 —
    // against the single-line logging convention. The log line must summarize;
    // the RESPONSE body must still carry every entry.
    it('summarizes a long details array into one line without stringifying it', async () => {
      const { req, res } = makeReqRes(null);
      const details = Array.from({ length: 12 }, (_, i) => ({
        path: `body.field${i}`,
        message: 'Required'
      }));

      await asyncHandler(async () => {
        throw new ServerError('Validation failed', {
          status: 400,
          code: 'VALIDATION_ERROR',
          context: { details }
        });
      })(req, res, vi.fn());
      await flushMicrotasks();

      expect(logSpy).toHaveBeenCalledTimes(1);
      const [line, ...extraArgs] = logSpy.mock.calls[0];
      expect(extraArgs).toEqual([]);
      expect(line).not.toContain('\n');
      expect(line).not.toContain('[{');
      expect(line).not.toContain('"path"');
      expect(line).toContain('body.field0: Required');
      expect(line).toContain('body.field4: Required');
      expect(line).not.toContain('body.field5');
      expect(line).toContain('(+7 more)');

      // Logging-only change: the envelope still carries the full array.
      expect(res.json.mock.calls[0][0].context.details).toEqual(details);
    });

    // dbAdmin puts raw pg_dump/pg_restore stderr in the same field.
    it('collapses a multi-line string details value to one truncated line', async () => {
      const { req, res } = makeReqRes(null);
      const details = `pg_dump: error: connection to server failed\n${'x'.repeat(500)}\ntrailing`;

      await asyncHandler(async () => {
        throw new ServerError('Export failed', { status: 400, context: { details } });
      })(req, res, vi.fn());
      await flushMicrotasks();

      const line = logSpy.mock.calls[0][0];
      expect(line).not.toContain('\n');
      expect(line).toContain('pg_dump: error: connection to server failed');
      expect(line).not.toContain('trailing');
      expect(line.endsWith('…')).toBe(true);
    });

    // `[]` and `{}` are truthy but summarize to nothing.
    it('omits the details segment entirely when it summarizes to nothing', async () => {
      const { req, res } = makeReqRes(null);

      await asyncHandler(async () => {
        throw new ServerError('Validation failed', { status: 400, context: { details: [] } });
      })(req, res, vi.fn());
      await flushMicrotasks();

      expect(logSpy.mock.calls[0][0]).toBe('🚫 Route refused [GET /api/thing] 400: Validation failed');
    });

    it('logs expected refusals, including isolated sidecar 503s, to stdout', async () => {
      const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
      try {
        const refusals = [{ status: 400 }, { status: 404 }, { status: 409 }, { status: 503, code: 'SIDECAR_UNAVAILABLE' }];
        for (const options of refusals) {
          await asyncHandler(async () => { throw new ServerError('kept', options); })(makeReqRes(null).req, makeReqRes(null).res, vi.fn());
        }
        await flushMicrotasks();
        expect(errorSpy).not.toHaveBeenCalled();
        expect(warnSpy).not.toHaveBeenCalled();
        expect(logSpy.mock.calls.map(([line]) => line)).toEqual([
          '🚫 Route refused [GET /api/thing] 400: kept',
          '🚫 Route refused [GET /api/thing] 404: kept',
          '🚫 Route refused [GET /api/thing] 409: kept',
          '🚫 Route refused [GET /api/thing] 503: kept',
        ]);

        await asyncHandler(async () => { throw new ServerError('bad', { status: 409, severity: 'critical' }); })(makeReqRes(null).req, makeReqRes(null).res, vi.fn());
        await flushMicrotasks();
        expect(errorSpy).toHaveBeenCalledTimes(1);
        expect(errorSpy.mock.calls[0][0]).toBe('❌ Route error [GET /api/thing]: bad');
      } finally {
        warnSpy.mockRestore();
      }
    });

    // The 500 branch logs the stack, not `details` — it must stay untouched.
    it('leaves the 500 stack branch alone', async () => {
      const { req, res } = makeReqRes(null);
      const error = new ServerError('boom', { status: 500, context: { details: [{ path: 'a', message: 'b' }] } });

      await asyncHandler(async () => { throw error; })(req, res, vi.fn());
      await flushMicrotasks();

      expect(errorSpy).toHaveBeenCalledTimes(1);
      const [line, stack] = errorSpy.mock.calls[0];
      expect(line).not.toContain('a: b');
      expect(stack).toBe(error.stack);
    });

    // Regression: a plain Error thrown from a service function must log its
    // original stack location, not the normalizeError wrapper's stack. Use a
    // named synthetic throwing function so the location is stable and visible
    // in the stack trace.
    it('preserves the original Error stack when normalizing a 500 error through asyncHandler', async () => {
      const { req, res } = makeReqRes(null);

      // Define a named function that throws a plain Error (not a ServerError).
      function syntheticServiceFunction() {
        throw new Error('Service error from syntheticServiceFunction');
      }

      await asyncHandler(async () => {
        syntheticServiceFunction();
      })(req, res, vi.fn());
      await flushMicrotasks();

      expect(errorSpy).toHaveBeenCalledTimes(1);
      const [, stack] = errorSpy.mock.calls[0];

      // The logged stack must contain the original throwing function's name,
      // not normalizeError. This proves the originalStack field was captured
      // and used for logging.
      expect(stack).toContain('syntheticServiceFunction');
      expect(stack).not.toContain('normalizeError');
    });

    // --- regression tests for #12586: structured details must render as JSON ---
    it('renders nested object/array details as readable JSON, not [object Object]', async () => {
      const { req, res } = makeReqRes(null);
      const details = {
        ahead: [{ universe: 'core', version: 13 }],
        behind: [],
        senderPortosVersion: '12.4.1',
      };

      await asyncHandler(async () => {
        throw new ServerError('schema version conflict', {
          status: 409,
          code: 'CONFLICT',
          context: { details },
        });
      })(req, res, vi.fn());
      await flushMicrotasks();

      const line = logSpy.mock.calls[0][0];
      expect(line).not.toContain('[object Object]');
      expect(line).toContain('ahead=[{"universe":"core","version":13}]');
      expect(line).toContain('behind=[]');
      expect(line).toContain('senderPortosVersion=12.4.1');
    });

    it('renders a cyclic details value as a bounded placeholder without throwing', async () => {
      const { req, res } = makeReqRes(null);
      const cyclic = {};
      cyclic.self = cyclic;
      const details = { bad: cyclic };

      await asyncHandler(async () => {
        throw new ServerError('cyclic context', {
          status: 409,
          code: 'CONFLICT',
          context: { details },
        });
      })(req, res, vi.fn());
      await flushMicrotasks();

      expect(logSpy).toHaveBeenCalledTimes(1);
      const line = logSpy.mock.calls[0][0];
      expect(line).toContain('bad=[unserializable]');
    });

    it('skips socket broadcasting on silent requests for non-critical errors while preserving internal errorEvents, HTTP envelope, and logs', async () => {
      const io = recordingOperatorIo();
      const { req, res } = makeReqRes(io, { [SILENT_REQUEST_HEADER]: '1' });
      const events = [];
      trackListener((err, ctx, meta) => events.push({ err, ctx, meta }));

      await asyncHandler(async () => {
        throw new ServerError('Provider connection graph is unavailable on this install', {
          status: 503,
          code: 'PROVIDER_GRAPH_UNAVAILABLE',
          severity: 'warning',
        });
      })(req, res, vi.fn());
      await flushMicrotasks();

      expect(res.status).toHaveBeenCalledWith(503);
      expect(res.json).toHaveBeenCalledWith(expect.objectContaining({
        code: 'PROVIDER_GRAPH_UNAVAILABLE',
        error: 'Provider connection graph is unavailable on this install',
      }));
      expect(events).toHaveLength(1);
      expect(events[0].err.code).toBe('PROVIDER_GRAPH_UNAVAILABLE');
      expect(events[0].meta).toEqual({ silent: true });
      expect(io.emit).not.toHaveBeenCalled();
      expect(errorSpy).not.toHaveBeenCalled();
      expect(logSpy).toHaveBeenCalledWith(
        '🔌 Provider graph unavailable [GET /api/thing]: Provider connection graph is unavailable on this install',
      );
    });

    it('logs DATABASE_STATUS_UNAVAILABLE as a single-line outage without stack trace and skips broadcast when silent', async () => {
      const io = recordingOperatorIo();
      const { req, res } = makeReqRes(io, { [SILENT_REQUEST_HEADER]: '1' });
      const events = [];
      trackListener((err, ctx, meta) => events.push({ err, ctx, meta }));

      await asyncHandler(async () => {
        throw new ServerError('Database status could not be read. Retry in Settings.', {
          status: 503,
          code: 'DATABASE_STATUS_UNAVAILABLE',
          severity: 'warning',
        });
      })(req, res, vi.fn());
      await flushMicrotasks();

      expect(res.status).toHaveBeenCalledWith(503);
      expect(res.json).toHaveBeenCalledWith(expect.objectContaining({ code: 'DATABASE_STATUS_UNAVAILABLE' }));
      expect(events).toHaveLength(1);
      expect(events[0].err.code).toBe('DATABASE_STATUS_UNAVAILABLE');
      expect(events[0].meta).toEqual({ silent: true });
      expect(io.emit).not.toHaveBeenCalled();
      expect(errorSpy).toHaveBeenCalledTimes(1);
      expect(errorSpy.mock.calls[0]).toEqual([
        '🗄️ Database unavailable [GET /api/thing]: Database status could not be read. Retry in Settings.',
      ]);
    });

    it('still broadcasts critical errors on silent requests', async () => {
      const io = recordingOperatorIo();
      const { req, res } = makeReqRes(io, { [SILENT_REQUEST_HEADER]: '1' });
      const events = [];
      trackListener((err) => events.push(err));

      await asyncHandler(async () => {
        throw new ServerError('fatal crash', { status: 500, severity: 'critical' });
      })(req, res, vi.fn());
      await flushMicrotasks();

      expect(res.status).toHaveBeenCalledWith(500);
      expect(events).toHaveLength(1);
      expect(io.emit).toHaveBeenCalledWith('error:occurred', expect.objectContaining({ severity: 'critical', message: 'fatal crash' }));
      expect(io.emit).toHaveBeenCalledWith('system:critical-error', expect.objectContaining({ message: 'fatal crash' }));
    });
  });

  describe('isSilentRequest', () => {
    it('recognizes X-PortOS-Silent truthy values case-insensitively and ignores falsey or absent values', () => {
      expect(isSilentRequest({ get: () => '1' })).toBe(true);
      expect(isSilentRequest({ headers: { 'x-portos-silent': '1' } })).toBe(true);
      expect(isSilentRequest({ headers: { 'X-PortOS-Silent': 'true' } })).toBe(true);
      expect(isSilentRequest({ headers: { 'x-portos-silent': '0' } })).toBe(false);
      expect(isSilentRequest({ headers: { 'x-portos-silent': 'false' } })).toBe(false);
      expect(isSilentRequest({ headers: {} })).toBe(false);
      expect(isSilentRequest(null)).toBe(false);
    });
  });

  describe('sendErrorResponse', () => {
    const makeRes = (overrides = {}) => {
      const res = { headersSent: false, ...overrides };
      res.status = vi.fn(() => res);
      res.json = vi.fn(() => res);
      return res;
    };

    it('emits the standard envelope for callers outside a handler catch', () => {
      const res = makeRes();
      sendErrorResponse(res, new ServerError('Sample not found', { status: 404 }));

      expect(res.status).toHaveBeenCalledWith(404);
      const body = res.json.mock.calls[0][0];
      expect(body.error).toBe('Sample not found');
      expect(body.code).toBe('NOT_FOUND');
      expect(typeof body.timestamp).toBe('number');
    });

    it('normalizes a plain Error and returns the ServerError to the caller', () => {
      const res = makeRes();
      const error = sendErrorResponse(res, new Error('kaboom'));

      expect(error).toBeInstanceOf(ServerError);
      expect(res.status).toHaveBeenCalledWith(500);
      expect(res.json.mock.calls[0][0].code).toBe('INTERNAL_ERROR');
    });

    it('does not write once headers are already sent', () => {
      const res = makeRes({ headersSent: true });
      sendErrorResponse(res, new ServerError('too late', { status: 404 }));

      expect(res.status).not.toHaveBeenCalled();
      expect(res.json).not.toHaveBeenCalled();
    });

    it('omits field details and caps socket context while keeping HTTP details', () => {
      const res = makeRes();
      const io = recordingOperatorIo();
      const listener = vi.fn();
      errorEvents.on('error', listener);
      try {
        const details = [{ path: 'title', message: 'Required' }];
        sendErrorResponse(res, new ServerError('Validation failed', {
          status: 400,
          context: { details, issueCount: 12, truncated: true },
        }), { io });
        sendErrorResponse(res, new ServerError('✸'.repeat(1_500), {
          context: { diagnostic: '✸'.repeat(3_000) },
        }), { io });

        const [validation, generic] = io.emit.mock.calls
          .filter(([event]) => event === 'error:occurred').map(([, payload]) => payload);
        expect(validation.context).toEqual({ issueCount: 12, truncated: true });
        expect(res.json.mock.calls[0][0].context.details).toEqual(details);
        expect(generic.context).toEqual({ truncated: true });
        expect(Buffer.byteLength(JSON.stringify(generic))).toBeLessThan(16 * 1024);
      } finally {
        errorEvents.off('error', listener);
      }
    });

    it('emits the socket event with the sanitized context when io is supplied', () => {
      const res = makeRes();
      const io = recordingOperatorIo();
      // `errorEvents` is an EventEmitter — an 'error' emit with no listener
      // re-throws, so subscribe for the duration of this assertion.
      const listener = vi.fn();
      errorEvents.on('error', listener);
      sendErrorResponse(
        res,
        new ServerError('boom for local peer', {
          status: 400,
          context: { modelId: 'm', apiKey: 'secret' },
          responseMessage: 'Request failed',
        }),
        { io }
      );

      const payload = io.emit.mock.calls.find(([event]) => event === 'error:occurred')[1];
      expect(payload.message).toBe('boom for local peer');
      expect(payload.context).toEqual({ modelId: 'm' });
      expect(res.json.mock.calls[0][0].error).toBe('Request failed');
      expect(res.json.mock.calls[0][0].context).toEqual({ modelId: 'm' });
      errorEvents.off('error', listener);
    });

    it('publishes internal errorEvents with sanitized context on silent non-critical errors while suppressing socket emission, and still broadcasts critical errors', () => {
      const res = makeRes();
      const io = recordingOperatorIo();
      const listener = vi.fn();
      errorEvents.on('error', listener);
      try {
        sendErrorResponse(
          res,
          new ServerError('Provider execution failed', {
            status: 500,
            code: 'AI_PROVIDER_EXECUTION_FAILED',
            context: { provider: 'claude', model: 'opus', apiKey: 'sk-secret' },
          }),
          { io, silent: true },
        );
        expect(res.status).toHaveBeenCalledWith(500);
        expect(listener).toHaveBeenCalledTimes(1);
        expect(listener).toHaveBeenCalledWith(
          expect.objectContaining({ code: 'AI_PROVIDER_EXECUTION_FAILED' }),
          { provider: 'claude', model: 'opus' },
          { silent: true },
        );
        expect(io.emit).not.toHaveBeenCalled();

        sendErrorResponse(makeRes(), new ServerError('critical failure', { status: 500, severity: 'critical' }), { io, silent: true });
        expect(listener).toHaveBeenCalledTimes(2);
        expect(io.emit).toHaveBeenCalledWith('error:occurred', expect.objectContaining({ severity: 'critical' }));
        expect(io.emit).toHaveBeenCalledWith('system:critical-error', expect.objectContaining({ message: 'critical failure' }));
      } finally {
        errorEvents.off('error', listener);
      }
    });
  });

  describe('buildErrorEnvelope', () => {
    it('omits context when the sanitized context is empty', () => {
      const body = buildErrorEnvelope(new ServerError('nope', { status: 400 }), {});
      expect(body).toEqual({ error: 'nope', code: 'BAD_REQUEST', timestamp: expect.any(Number) });
    });

    it('can keep a detailed local message out of the HTTP response', () => {
      const error = new ServerError('Disabled for peer "Example Peer"', {
        status: 503,
        code: 'MEDIA_PROVIDER_DISABLED',
        responseMessage: 'Federated media provider is disabled',
      });

      expect(buildErrorEnvelope(error, {})).toEqual({
        error: 'Federated media provider is disabled',
        code: 'MEDIA_PROVIDER_DISABLED',
        timestamp: expect.any(Number),
      });
      expect(error.message).toContain('Example Peer');
    });
  });
  describe('secret scrubbing', () => {
    const GH = 'ghp_' + 'a1B2c3D4e5F6g7H8i9J0k1L2m3N4';
    const SK = 'sk-ant-' + 'abcDEF123456ghiJKL';
    const BEARER = 'Bearer ' + 'abcdef0123456789ZYXWVU';
    const leaky = `fetch failed ${BEARER} key ${SK} at https://user:hunter2pw@example.test/x?access_token=opaque123&ok=1 pasted ${GH} ephemeral-lit-9`;
    const forbidden = [GH, SK, 'abcdef0123456789ZYXWVU', 'hunter2pw', 'opaque123', 'ephemeral-lit-9'];
    const expectClean = (text) => {
      for (const secret of forbidden) expect(text).not.toContain(secret);
    };

    // EventEmitter throws on an unheard 'error' event; keep a noop subscriber attached.
    const noop = () => {};
    beforeEach(() => {
      errorEvents.on('error', noop);
      registerEphemeralSecret('ephemeral-lit-9', { ttlMs: 60_000 });
    });
    afterEach(() => {
      errorEvents.off('error', noop);
      clearEphemeralSecrets();
      vi.restoreAllMocks();
    });

    it('scrubs the HTTP envelope message and context strings, and drops credential keys', () => {
      const error = new ServerError(leaky, { status: 502, code: 'UPSTREAM' });
      const safe = sanitizeContext({
        causeChain: leaky,
        nested: [{ note: leaky }],
        cookie: 'sid=1', 'Set-Cookie': 'sid=2', passphrase: 'p', private_key: 'k', totpCode: '123456', session: 's', api_key: 'x',
        sessionId: 'keep-me',
      });
      const body = buildErrorEnvelope(error, safe);
      expectClean(JSON.stringify(body));
      expect(body.error).toContain('fetch failed');
      expect(body.error).toContain('ok=1');
      expect(Object.keys(safe).sort()).toEqual(['causeChain', 'nested', 'sessionId']);
    });

    it('scrubs logged message, cause chain, stack and summarized details', async () => {
      const logs = [];
      vi.spyOn(console, 'error').mockImplementation((...a) => logs.push(a.join(' ')));
      vi.spyOn(console, 'log').mockImplementation((...a) => logs.push(a.join(' ')));
      const cause = new Error(leaky);
      const err = Object.assign(new Error(leaky, { cause }), { status: 500 });
      err.stack = `Error: ${leaky}\n    at fn (file.js:1:1)`;
      const refused = new ServerError('bad', { status: 400, context: { details: [{ path: 'a', message: leaky }] } });
      const { req, res } = makeReqRes(recordingOperatorIo());
      for (const e of [err, refused]) {
        asyncHandler(() => Promise.reject(e))(req, res, vi.fn());
      }
      errorMiddleware(err, req, res, vi.fn());
      await flushMicrotasks();
      expect(logs.length).toBeGreaterThan(2);
      expectClean(logs.join('\n'));
    });

    it('scrubs the error:occurred socket payload', () => {
      const emit = vi.fn();
      const error = new ServerError(leaky, { status: 500, context: { causeChain: leaky } });
      emitErrorEvent(recordingOperatorIo(emit), error);
      const [event, payload] = emit.mock.calls[0];
      expect(event).toBe('error:occurred');
      expectClean(JSON.stringify(payload));
      expect(payload.message).toContain('fetch failed');
    });

    it('leaves non-secret text unchanged', () => {
      expect(buildErrorEnvelope(new ServerError('Project not found: abc123 (https://example.test/a?page=2)', { status: 404 })).error)
        .toBe('Project not found: abc123 (https://example.test/a?page=2)');
    });
  });
});

describe('client disconnects', () => {
  // A route that stops its work when the browser goes away, before or after its first byte.
  const serve = async (handler) => {
    const app = express();
    app.set('io', recordingOperatorIo());
    app.get('/thing', asyncHandler(handler));
    app.use(errorMiddleware);
    return startLoopbackServer(app);
  };
  const endless = async function* (failure) {
    for (let sent = 0; !failure || sent < 3; sent += 1) {
      yield Buffer.alloc(1024);
      await new Promise((resolve) => setImmediate(resolve));
    }
    throw failure;
  };
  let log, error, event;

  beforeEach(() => {
    log = vi.spyOn(console, 'log').mockImplementation(() => {});
    error = vi.spyOn(console, 'error').mockImplementation(() => {});
    event = vi.fn();
    errorEvents.on('error', event);
  });
  afterEach(() => {
    errorEvents.off('error', event);
    log.mockRestore();
    error.mockRestore();
  });

  it.each(['before', 'after'])('reports nothing when the client leaves %s the headers are sent', async (when) => {
    const working = Promise.withResolvers();
    const server = await serve(async (req, res) => {
      const signal = abortSignalFromResponse(res);
      if (when === 'after') return pipeline(Readable.from(endless()), res, { signal });
      working.resolve();
      await new Promise((resolve) => signal.addEventListener('abort', resolve, { once: true }));
      signal.throwIfAborted();
    });
    try {
      const client = new AbortController();
      const pending = fetch(`http://127.0.0.1:${server.address().port}/thing`, { signal: client.signal })
        .then((response) => response.body.getReader().read())
        .catch(() => {});
      await (when === 'after' ? pending : working.promise);
      client.abort();
      await vi.waitFor(() => expect(log).toHaveBeenCalledWith('🛑 Request canceled [GET /thing]: the client disconnected'));
      expect(error).not.toHaveBeenCalled();
      expect(event).not.toHaveBeenCalled();
    } finally {
      await closeLoopbackServer(server);
    }
  });

  it('answers an abort as a 500 while the client is still connected', async () => {
    const server = await serve(async () => { AbortSignal.abort().throwIfAborted(); });
    try {
      const response = await fetch(`http://127.0.0.1:${server.address().port}/thing`);
      expect(response.status).toBe(500);
      expect(error).toHaveBeenCalled();
      expect(event).toHaveBeenCalled();
    } finally {
      await closeLoopbackServer(server);
    }
  });

  // `pipeline` destroys the response on its own failure, and may report that as a premature close.
  it.each([
    ['a full disk', Object.assign(new Error('no space left'), { code: 'ENOSPC' })],
    ['an internal abort', Object.assign(new Error('stopped'), { name: 'AbortError' })],
  ])('still reports %s that tears down a streaming response', async (_label, failure) => {
    const server = await serve(async (req, res) => pipeline(Readable.from(endless(failure)), res, { signal: abortSignalFromResponse(res) }));
    try {
      await fetch(`http://127.0.0.1:${server.address().port}/thing`).then((response) => response.arrayBuffer()).catch(() => {});
      await vi.waitFor(() => expect(event).toHaveBeenCalled());
      expect(error).toHaveBeenCalled();
    } finally {
      await closeLoopbackServer(server);
    }
  });
});
