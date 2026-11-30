import { describe, it, expect, vi, beforeEach } from 'vitest';
import express from '../lib/http/index.js';
import { request as httpRequest } from 'node:http';
import { request, startLoopbackServer, closeLoopbackServer, waitForAbort } from '../lib/testHelper.js';
import openclawRoutes, { sendMessageSchema } from './openclaw.js';

vi.mock('../integrations/openclaw/api.js', () => ({
  isConfigured: vi.fn(),
  getRuntimeStatus: vi.fn(),
  listSessions: vi.fn(),
  getSessionMessages: vi.fn(),
  sendSessionMessage: vi.fn(),
  streamSessionMessage: vi.fn()
}));

import * as openclawApi from '../integrations/openclaw/api.js';

const CONFIGURED_STATUS = {
  configured: true,
  enabled: true,
  reachable: true,
  label: 'OpenClaw Runtime',
  defaultSession: 'main',
  message: null,
  runtime: null
};

const UNCONFIGURED_STATUS = {
  configured: false,
  enabled: true,
  reachable: false,
  label: 'OpenClaw Runtime',
  defaultSession: null,
  message: 'OpenClaw is not configured'
};

describe('OpenClaw Routes', () => {
  let app;

  beforeEach(() => {
    app = express();
    // Match the 55mb body limit used in production (server/index.js)
    app.use(express.json({ limit: '55mb' }));
    app.use('/api/openclaw', openclawRoutes);
    vi.clearAllMocks();
  });

  // ===========================================================================
  // GET /api/openclaw/status
  // ===========================================================================

  describe('GET /api/openclaw/status', () => {
    it('should return configured status when OpenClaw is set up', async () => {
      openclawApi.getRuntimeStatus.mockResolvedValue(CONFIGURED_STATUS);

      const response = await request(app).get('/api/openclaw/status');

      expect(response.status).toBe(200);
      expect(response.body.configured).toBe(true);
      expect(response.body.reachable).toBe(true);
      expect(openclawApi.getRuntimeStatus).toHaveBeenCalledTimes(1);
    });

    it('should return unconfigured status when OpenClaw is not set up', async () => {
      openclawApi.getRuntimeStatus.mockResolvedValue(UNCONFIGURED_STATUS);

      const response = await request(app).get('/api/openclaw/status');

      expect(response.status).toBe(200);
      expect(response.body.configured).toBe(false);
      expect(response.body.reachable).toBe(false);
    });
  });

  // ===========================================================================
  // GET /api/openclaw/sessions
  // ===========================================================================

  describe('GET /api/openclaw/sessions', () => {
    it('should return sessions list when configured', async () => {
      openclawApi.listSessions.mockResolvedValue({
        configured: true,
        reachable: true,
        label: 'OpenClaw Runtime',
        defaultSession: 'main',
        sessions: [
          { id: 'main', title: 'Main Session', status: 'active' },
          { id: 'work', title: 'Work Session', status: 'idle' }
        ]
      });

      const response = await request(app).get('/api/openclaw/sessions');

      expect(response.status).toBe(200);
      expect(response.body.sessions).toHaveLength(2);
      expect(response.body.configured).toBe(true);
      expect(openclawApi.listSessions).toHaveBeenCalledTimes(1);
    });

    it('should return empty sessions when unconfigured', async () => {
      openclawApi.listSessions.mockResolvedValue({
        configured: false,
        reachable: false,
        sessions: [],
        defaultSession: null,
        label: 'OpenClaw Runtime'
      });

      const response = await request(app).get('/api/openclaw/sessions');

      expect(response.status).toBe(200);
      expect(response.body.configured).toBe(false);
      expect(response.body.sessions).toHaveLength(0);
    });
  });

  // ===========================================================================
  // GET /api/openclaw/sessions/:id/messages
  // ===========================================================================

  describe('GET /api/openclaw/sessions/:id/messages', () => {
  it('rejects a repeated query key with 400 (session messages, #16428)', async () => {
    const res = await request(app).get('/api/openclaw/sessions/main/messages?limit=1&limit=2');
    expect(res.status).toBe(400);
  });

    it('should return messages for a session', async () => {
      openclawApi.isConfigured.mockResolvedValue({ configured: true, enabled: true });
      openclawApi.getSessionMessages.mockResolvedValue({
        configured: true,
        reachable: true,
        sessionId: 'main',
        messages: [
          { id: 'msg-1', role: 'user', content: 'Hello', createdAt: '2026-01-01T00:00:00.000Z' },
          { id: 'msg-2', role: 'assistant', content: 'Hi there', createdAt: '2026-01-01T00:00:01.000Z' }
        ]
      });

      const response = await request(app).get('/api/openclaw/sessions/main/messages');

      expect(response.status).toBe(200);
      expect(response.body.messages).toHaveLength(2);
      expect(response.body.sessionId).toBe('main');
      expect(openclawApi.getSessionMessages).toHaveBeenCalledWith('main', { limit: 50 });
    });

    it('should respect limit query param', async () => {
      openclawApi.isConfigured.mockResolvedValue({ configured: true, enabled: true });
      openclawApi.getSessionMessages.mockResolvedValue({
        configured: true,
        reachable: true,
        sessionId: 'main',
        messages: []
      });

      await request(app).get('/api/openclaw/sessions/main/messages?limit=10');

      expect(openclawApi.getSessionMessages).toHaveBeenCalledWith('main', { limit: 10 });
    });

    it('should cap limit at 200', async () => {
      openclawApi.isConfigured.mockResolvedValue({ configured: true, enabled: true });
      openclawApi.getSessionMessages.mockResolvedValue({
        configured: true,
        reachable: true,
        sessionId: 'main',
        messages: []
      });

      await request(app).get('/api/openclaw/sessions/main/messages?limit=999');

      expect(openclawApi.getSessionMessages).toHaveBeenCalledWith('main', { limit: 200 });
    });

    it('should return unconfigured response without calling getSessionMessages when not configured', async () => {
      openclawApi.isConfigured.mockResolvedValue({ configured: false, enabled: true });

      const response = await request(app).get('/api/openclaw/sessions/main/messages');

      expect(response.status).toBe(200);
      expect(response.body.configured).toBe(false);
      expect(response.body.messages).toHaveLength(0);
      expect(openclawApi.getSessionMessages).not.toHaveBeenCalled();
    });

    it('should use default limit of 50 when limit is invalid', async () => {
      openclawApi.isConfigured.mockResolvedValue({ configured: true, enabled: true });
      openclawApi.getSessionMessages.mockResolvedValue({
        configured: true,
        reachable: true,
        sessionId: 'main',
        messages: []
      });

      await request(app).get('/api/openclaw/sessions/main/messages?limit=notanumber');

      expect(openclawApi.getSessionMessages).toHaveBeenCalledWith('main', { limit: 50 });
    });
  });

  // ===========================================================================
  // POST /api/openclaw/sessions/:id/messages
  // ===========================================================================

  describe('POST /api/openclaw/sessions/:id/messages', () => {
    it('should send a message and return the reply', async () => {
      openclawApi.isConfigured.mockResolvedValue({ configured: true, enabled: true });
      openclawApi.sendSessionMessage.mockResolvedValue({
        ok: true,
        configured: true,
        reachable: true,
        sessionId: 'main',
        message: {
          id: 'resp-1',
          role: 'assistant',
          content: 'Hello back!',
          createdAt: '2026-01-01T00:00:01.000Z',
          status: 'completed'
        }
      });

      const response = await request(app)
        .post('/api/openclaw/sessions/main/messages')
        .send({ message: 'Hello!' });

      expect(response.status).toBe(200);
      expect(response.body.ok).toBe(true);
      expect(response.body.message.role).toBe('assistant');
      expect(openclawApi.sendSessionMessage).toHaveBeenCalledWith('main', expect.objectContaining({ message: 'Hello!' }));
    });

    it('should return 400 when message is missing', async () => {
      const response = await request(app)
        .post('/api/openclaw/sessions/main/messages')
        .send({ context: { appName: 'myapp' } });

      expect(response.status).toBe(400);
      expect(openclawApi.sendSessionMessage).not.toHaveBeenCalled();
    });

    it('should return 400 when message is empty string', async () => {
      const response = await request(app)
        .post('/api/openclaw/sessions/main/messages')
        .send({ message: '   ' });

      expect(response.status).toBe(400);
      expect(openclawApi.sendSessionMessage).not.toHaveBeenCalled();
    });

    it('should return 503 when OpenClaw is not configured', async () => {
      openclawApi.isConfigured.mockResolvedValue({ configured: false, enabled: true });

      const response = await request(app)
        .post('/api/openclaw/sessions/main/messages')
        .send({ message: 'Hello' });

      expect(response.status).toBe(503);
      expect(response.body.code).toBe('OPENCLAW_UNCONFIGURED');
      expect(openclawApi.sendSessionMessage).not.toHaveBeenCalled();
    });

    it('should return 400 when attachment count exceeds 8', async () => {
      openclawApi.isConfigured.mockResolvedValue({ configured: true, enabled: true });

      const attachments = Array.from({ length: 9 }, (_, i) => ({
        sourceType: 'url',
        url: `https://example.com/image${i}.png`,
        kind: 'image'
      }));

      const response = await request(app)
        .post('/api/openclaw/sessions/main/messages')
        .send({ message: 'Too many', attachments });

      expect(response.status).toBe(400);
      expect(openclawApi.sendSessionMessage).not.toHaveBeenCalled();
    });

    it('should return 400 when attachment has neither data nor url', async () => {
      openclawApi.isConfigured.mockResolvedValue({ configured: true, enabled: true });

      const response = await request(app)
        .post('/api/openclaw/sessions/main/messages')
        .send({
          message: 'Bad attachment',
          attachments: [{ kind: 'image', sourceType: 'base64' }]
        });

      expect(response.status).toBe(400);
      expect(openclawApi.sendSessionMessage).not.toHaveBeenCalled();
    });

    it('should return 400 when a base64 attachment exceeds the 10 MB per-attachment limit', async () => {
      openclawApi.isConfigured.mockResolvedValue({ configured: true, enabled: true });

      // 13,333,334 chars > ATTACHMENT_BASE64_MAX_CHARS (13,333,333)
      const oversizedData = 'A'.repeat(13_333_334);

      const response = await request(app)
        .post('/api/openclaw/sessions/main/messages')
        .send({
          message: 'Big attachment',
          attachments: [{ sourceType: 'base64', data: oversizedData, mediaType: 'image/png', kind: 'image' }]
        });

      expect(response.status).toBe(400);
      expect(response.body.code).toBe('VALIDATION_ERROR');
      expect(openclawApi.sendSessionMessage).not.toHaveBeenCalled();
    });

    it('should reject combined attachments exceeding the 50 MB total limit (schema-level)', () => {
      // Use 6 attachments each at 9,000,000 chars (each individually under the ~13.3M per-attachment cap)
      // Combined = 54,000,000 chars > ATTACHMENTS_TOTAL_BASE64_MAX_CHARS (50,000,000).
      // Validated directly against the schema to avoid sending a ~54MB HTTP body in CI.
      const data = 'A'.repeat(9_000_000);
      const attachments = Array.from({ length: 6 }, () => ({
        sourceType: 'base64',
        data,
        mediaType: 'image/png',
        kind: 'image'
      }));

      const result = sendMessageSchema.safeParse({ message: 'Combined too large', attachments });

      expect(result.success).toBe(false);
      expect(result.error.issues.some(i => i.path.includes('attachments'))).toBe(true);
    });

    it('should accept a valid base64 attachment within size limits', async () => {
      openclawApi.isConfigured.mockResolvedValue({ configured: true, enabled: true });
      openclawApi.sendSessionMessage.mockResolvedValue({
        ok: true,
        configured: true,
        reachable: true,
        sessionId: 'main',
        message: { id: 'r1', role: 'assistant', content: 'ok', createdAt: '2026-01-01T00:00:00.000Z', status: 'completed' }
      });

      // 100 chars — well within any limit
      const response = await request(app)
        .post('/api/openclaw/sessions/main/messages')
        .send({
          message: 'Small attachment',
          attachments: [{ sourceType: 'base64', data: 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==', mediaType: 'image/png', kind: 'image' }]
        });

      expect(response.status).toBe(200);
      expect(openclawApi.sendSessionMessage).toHaveBeenCalledTimes(1);
    });
  });

  // ===========================================================================
  // POST /api/openclaw/sessions/:id/messages/stream
  // ===========================================================================

  describe('POST /api/openclaw/sessions/:id/messages/stream', () => {
    it('should return 503 when OpenClaw is not configured', async () => {
      openclawApi.isConfigured.mockResolvedValue({ configured: false, enabled: true });

      const response = await request(app)
        .post('/api/openclaw/sessions/main/messages/stream')
        .send({ message: 'Stream this' });

      expect(response.status).toBe(503);
      expect(response.body.code).toBe('OPENCLAW_UNCONFIGURED');
      expect(openclawApi.streamSessionMessage).not.toHaveBeenCalled();
    });

    it('should return 400 when message is missing', async () => {
      const response = await request(app)
        .post('/api/openclaw/sessions/main/messages/stream')
        .send({});

      expect(response.status).toBe(400);
      expect(openclawApi.streamSessionMessage).not.toHaveBeenCalled();
    });

    it('should return 400 when a base64 attachment exceeds the per-attachment size limit', async () => {
      openclawApi.isConfigured.mockResolvedValue({ configured: true, enabled: true });

      const oversizedData = 'A'.repeat(13_333_334);

      const response = await request(app)
        .post('/api/openclaw/sessions/main/messages/stream')
        .send({
          message: 'Stream big',
          attachments: [{ sourceType: 'base64', data: oversizedData, mediaType: 'image/png', kind: 'image' }]
        });

      expect(response.status).toBe(400);
      expect(openclawApi.streamSessionMessage).not.toHaveBeenCalled();
    });

    it('should stream SSE events when configured and upstream is available', async () => {
      openclawApi.isConfigured.mockResolvedValue({ configured: true, enabled: true });

      const sseChunks = ['data: {"type":"text_delta","text":"Hello"}\n\n', 'data: [DONE]\n\n'];
      let chunkIndex = 0;
      const mockReader = {
        read: vi.fn().mockImplementation(async () => {
          if (chunkIndex < sseChunks.length) {
            const encoder = new TextEncoder();
            return { done: false, value: encoder.encode(sseChunks[chunkIndex++]) };
          }
          return { done: true, value: undefined };
        }),
        cancel: vi.fn().mockResolvedValue(undefined)
      };
      const mockBody = { getReader: vi.fn().mockReturnValue(mockReader) };
      const mockResponse = { ok: true, body: mockBody };

      let upstreamSignal;
      openclawApi.streamSessionMessage.mockImplementation((_sessionId, _payload, { signal }) => {
        upstreamSignal = signal;
        return Promise.resolve({ response: mockResponse });
      });

      const response = await request(app)
        .post('/api/openclaw/sessions/main/messages/stream')
        .send({ message: 'Stream this' });

      expect(response.status).toBe(200);
      expect(response.headers['content-type']).toContain('text/event-stream');
      expect(openclawApi.streamSessionMessage).toHaveBeenCalledWith(
        'main',
        expect.objectContaining({ message: 'Stream this' }),
        expect.objectContaining({ signal: expect.any(AbortSignal) })
      );
      await new Promise((resolve) => setImmediate(resolve));
      expect(upstreamSignal.aborted).toBe(false);
      expect(mockReader.cancel).not.toHaveBeenCalled();
    });

    // A POST's IncomingMessage has already completed by the time this route
    // awaits configuration. Use an actual loopback client so a later socket
    // hang-up proves response-close cancellation reaches both upstream pieces.
    it('aborts upstream and cancels its reader when a real SSE client disconnects', async () => {
      openclawApi.isConfigured.mockResolvedValue(CONFIGURED_STATUS);

      let markReaderStarted;
      const readerStarted = new Promise((resolve) => { markReaderStarted = resolve; });
      let finishRead;
      const pendingRead = new Promise((resolve) => { finishRead = resolve; });
      let markReaderCancelled;
      const readerCancelled = new Promise((resolve) => { markReaderCancelled = resolve; });
      const mockReader = {
        read: vi.fn(() => {
          markReaderStarted();
          return pendingRead;
        }),
        cancel: vi.fn(async () => {
          markReaderCancelled();
          finishRead({ done: true, value: undefined });
        }),
      };
      const mockResponse = { ok: true, body: { getReader: vi.fn(() => mockReader) } };
      let upstreamSignal;
      openclawApi.streamSessionMessage.mockImplementation((_sessionId, _payload, { signal }) => {
        upstreamSignal = signal;
        return Promise.resolve({ response: mockResponse });
      });

      const server = await startLoopbackServer(app);
      let client;
      try {
        const body = JSON.stringify({ message: 'Wait for disconnect' });
        client = httpRequest({
          hostname: '127.0.0.1',
          port: server.address().port,
          method: 'POST',
          path: '/api/openclaw/sessions/main/messages/stream',
          headers: {
            'content-type': 'application/json',
            'content-length': Buffer.byteLength(body),
          },
        });
        client.on('response', (response) => {
          response.on('error', () => {});
          response.resume();
        });
        client.on('error', () => {});
        client.end(body);

        await readerStarted;
        client.destroy();
        await waitForAbort(upstreamSignal);
        await readerCancelled;

        expect(upstreamSignal.aborted).toBe(true);
        expect(mockReader.cancel).toHaveBeenCalledTimes(1);
      } finally {
        client?.destroy();
        finishRead({ done: true, value: undefined });
        await closeLoopbackServer(server);
      }
    });

    it('leaves a backpressured SSE wait when its client disconnects', async () => {
      openclawApi.isConfigured.mockResolvedValue(CONFIGURED_STATUS);

      let finishRead;
      const pendingRead = new Promise((resolve) => { finishRead = resolve; });
      let markReaderCancelled;
      const readerCancelled = new Promise((resolve) => { markReaderCancelled = resolve; });
      let reads = 0;
      const mockReader = {
        read: vi.fn(() => {
          if (reads++ === 0) return Promise.resolve({ done: false, value: Buffer.from('data: first\\n\\n') });
          return pendingRead;
        }),
        cancel: vi.fn(async () => {
          markReaderCancelled();
          finishRead({ done: true, value: undefined });
        }),
      };
      openclawApi.streamSessionMessage.mockResolvedValue({
        response: { ok: true, body: { getReader: vi.fn(() => mockReader) } },
      });

      let markBackpressured;
      const backpressured = new Promise((resolve) => { markBackpressured = resolve; });
      let markRouteEnded;
      const routeEnded = new Promise((resolve) => { markRouteEnded = resolve; });
      const backpressureApp = express();
      backpressureApp.use(express.json({ limit: '55mb' }));
      backpressureApp.use((_req, res, next) => {
        const write = res.write.bind(res);
        const end = res.end.bind(res);
        let firstWrite = true;
        res.write = (...args) => {
          if (firstWrite) {
            firstWrite = false;
            markBackpressured();
            return false;
          }
          return write(...args);
        };
        res.end = (...args) => {
          markRouteEnded();
          return end(...args);
        };
        next();
      });
      backpressureApp.use('/api/openclaw', openclawRoutes);

      const server = await startLoopbackServer(backpressureApp);
      let client;
      try {
        const body = JSON.stringify({ message: 'Disconnect while backpressured' });
        client = httpRequest({
          hostname: '127.0.0.1',
          port: server.address().port,
          method: 'POST',
          path: '/api/openclaw/sessions/main/messages/stream',
          headers: {
            'content-type': 'application/json',
            'content-length': Buffer.byteLength(body),
          },
        });
        client.on('error', () => {});
        client.end(body);

        await backpressured;
        client.destroy();
        await readerCancelled;
        await Promise.race([
          routeEnded,
          new Promise((_, reject) => setTimeout(() => reject(new Error('route remained backpressured after close')), 1000)),
        ]);

        expect(mockReader.cancel).toHaveBeenCalledTimes(1);
      } finally {
        client?.destroy();
        finishRead({ done: true, value: undefined });
        await closeLoopbackServer(server);
      }
    });

    it('should write an error SSE event when upstream body is null', async () => {
      openclawApi.isConfigured.mockResolvedValue({ configured: true, enabled: true });
      openclawApi.streamSessionMessage.mockResolvedValue({ response: { ok: true, body: null } });

      const response = await request(app)
        .post('/api/openclaw/sessions/main/messages/stream')
        .send({ message: 'No body' });

      expect(response.status).toBe(200);
      expect(response.text).toContain('No upstream stream body');
    });
  });
});
