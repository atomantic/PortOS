import { makeIo, makeSocket, queueListeners } from './socket.test.fixture.js';
import { spriteEvents } from './sprites/events.js';
import { writeOriginScope } from '../lib/writeOrigin.js';
import { authEvents } from './auth.js';
import { codeAnimationEvents, emitCodeAnimationFilm } from './codeAnimation/events.js';
import { describe, it, expect, vi, beforeEach, afterEach, beforeAll } from 'vitest';
import { initSocket } from './socket.js';
import { lazySocketRegistrars } from './socket/lazySocketRegistrars.js';
import { mediaJobEvents } from './mediaJobQueue/index.js';
import { audioGenEvents } from './audioGen/events.js';
import { imageGenEvents } from './imageGenEvents.js';
import { videoGenEvents } from './videoGen/events.js';
import { detachSocketSessions } from './shell.js';
import * as shellService from './shell.js';
import { registerVoiceHandlers } from '../sockets/voice.js';
vi.mock('./instanceEvents.js', async () => ({ instanceEvents: new (await import('node:events')).EventEmitter() }));

describe('socket.js — initSocket', () => {

  let io;

  // These suites drive the per-feature handlers directly on a fake socket, so load the lazy registrars once;
  // lazySocketRegistrars.test.js covers the first-event path.
  beforeAll(() => Promise.all(lazySocketRegistrars.map((registrar) => registrar.preload())));
  const createdSockets = [];

  afterEach(() => {
    for (const s of createdSockets) {
      if (s.handlers['disconnect']) s.handlers['disconnect']();
    }
    createdSockets.length = 0;
    authEvents.removeAllListeners('sessions:revoked-all');
    authEvents.removeAllListeners('sessions:revoked');
  });




  beforeEach(() => {
    vi.mocked(detachSocketSessions).mockClear();
    vi.mocked(registerVoiceHandlers).mockClear();
    io = makeIo();
    initSocket(io);
  });




  // ===========================================================================
  // cos:subscribe — socket joins cosSubscribers, receives cos:subscribed ack
  // ===========================================================================
  it('pushes only the bundle id at connection time, never the git identity (#4694)', async () => {
    // THE federation boundary for the socket half. `connection` fires for every
    // socket, and peerSocketRelay.js opens a Socket.IO CLIENT to every online
    // peer — so this handler runs for other installs' relays too, and anything
    // pushed here leaves the machine. The commit is served over the API instead
    // (GET /api/system/build), which peers do not call.
    const socket = makeSocket('build-push');
    createdSockets.push(socket);
    io.connect(socket);
    await Promise.resolve();

    const pushed = socket.emitted.filter(([ev]) => ev === 'build:id');
    expect(pushed).toHaveLength(1);
    expect(pushed[0][1]).toEqual({ buildId: 'test-build-id' });

    // No commit, branch, or dirty flag anywhere in what this socket received,
    // and no handler a peer could call to ask for one.
    expect(JSON.stringify(socket.emitted)).not.toContain('main');
    expect(JSON.stringify(socket.emitted)).not.toContain('abc1234');
    expect(Object.keys(socket.handlers)).not.toContain('build:identity');
  });

  it('forwards codeAnimationEvents changed to code-animation subscribers (#16905)', () => {
    const subscriber = makeSocket('code-anim-sub');
    const bystander = makeSocket('code-anim-bystander');
    createdSockets.push(subscriber, bystander);
    io.connect(subscriber);
    io.connect(bystander);
    subscriber.handlers['code-animation:subscribe']();

    codeAnimationEvents.emit('changed', { id: 'anim-1', kind: 'poster' });

    expect(subscriber.emitted).toContainEqual(['code-animation:changed', { id: 'anim-1', kind: 'poster' }]);
    expect(bystander.emitted.some(([ev]) => String(ev).startsWith('code-animation:'))).toBe(false);
  });

  it('forwards emitCodeAnimationFilm to code-animation subscribers only (#17619)', () => {
    const subscriber = makeSocket('code-anim-film-sub');
    const bystander = makeSocket('code-anim-film-bystander');
    createdSockets.push(subscriber, bystander);
    io.connect(subscriber);
    io.connect(bystander);
    subscriber.handlers['code-animation:subscribe']();

    emitCodeAnimationFilm('film-1', { kind: 'state', phase: 'sync' });

    expect(subscriber.emitted).toContainEqual(['code-animation:film', { projectId: 'film-1', kind: 'state', phase: 'sync' }]);
    expect(bystander.emitted.some(([ev]) => String(ev).startsWith('code-animation:'))).toBe(false);
    expect(io.emitted.some(([ev]) => String(ev).startsWith('code-animation:'))).toBe(false);
  });

  it('socket receives cos:subscribed ack after emitting cos:subscribe', () => {
    const socket = makeSocket('sub-1');
    io.connect(socket);

    // Trigger the cos:subscribe handler registered by registerSubscriber
    socket.handlers['cos:subscribe']();

    expect(socket.emitted.some(([ev]) => ev === 'cos:subscribed')).toBe(true);
  });

  it('socket receives cos:unsubscribed ack after emitting cos:unsubscribe', () => {
    const socket = makeSocket('sub-2');
    io.connect(socket);

    socket.handlers['cos:subscribe']();
    socket.handlers['cos:unsubscribe']();

    expect(socket.emitted.some(([ev]) => ev === 'cos:unsubscribed')).toBe(true);
  });

  it('forwards submitted feedback only to CoS subscribers', () => {
    const subscriber = makeSocket('feedback-subscriber');
    const other = makeSocket('feedback-other');
    createdSockets.push(subscriber, other);
    io.connect(subscriber);
    io.connect(other);
    subscriber.handlers['cos:subscribe']();
    const payload = { agentId: 'example-agent', feedback: { rating: 'positive', comment: null, submittedAt: '2026-07-13T12:00:00.000Z' } };
    const listener = queueListeners.cos.find(([event]) => event === 'agent:feedback')?.[1];
    listener(payload);
    expect(subscriber.emitted).toContainEqual(['cos:agent:feedback', payload]);
    expect(other.emitted.some(([event]) => event === 'cos:agent:feedback')).toBe(false);
    expect(io.emitted.some(([event]) => event === 'cos:agent:feedback')).toBe(false);
  });

  it('forwards task lifecycle changes with the task payload to CoS subscribers', () => {
    const socket = makeSocket('task-events');
    createdSockets.push(socket);
    io.connect(socket);
    socket.handlers['cos:subscribe']();

    const listener = queueListeners.cos.find(([event]) => event === 'tasks:changed')?.[1];
    const payload = {
      type: 'user',
      action: 'updated',
      previousStatus: 'pending',
      task: { id: 'task-1', status: 'in_progress' }
    };
    listener(payload);

    expect(socket.emitted).toContainEqual(['cos:tasks:changed', payload]);
  });

  it('forwards only job invalidation metadata to CoS subscribers', () => {
    const socket = makeSocket('job-events');
    const other = makeSocket('no-job-events');
    createdSockets.push(socket, other);
    io.connect(socket);
    io.connect(other);
    socket.handlers['cos:subscribe']();

    const [created, updated, deleted, toggled, ran] = ['created', 'updated', 'deleted', 'toggled', 'ran']
      .map(reason => queueListeners.cos.find(([event]) => event === `jobs:${reason}`)[1]);
    created({ id: 'job-1', name: 'Private job name' });
    updated({ id: 'job-1', updates: { promptTemplate: 'Private prompt' } });
    deleted({ id: 'job-2' });
    writeOriginScope({ get: () => 'source-tab' }, null, () => {
      toggled({ id: 'job-1', enabled: true });
      ran({ id: 'job-1' }); // Later agent dispatch is independent of the trigger request.
    });
    expect(socket.emitted.filter(([event]) => event === 'cos:jobs:changed')).toEqual([
      ['cos:jobs:changed', { jobId: 'job-1', reason: 'created' }],
      ['cos:jobs:changed', { jobId: 'job-1', reason: 'updated' }],
      ['cos:jobs:changed', { jobId: 'job-2', reason: 'deleted' }],
      ['cos:jobs:changed', { jobId: 'job-1', reason: 'toggled', origin: 'source-tab' }],
      ['cos:jobs:changed', { jobId: 'job-1', reason: 'ran' }],
    ]);
    expect(other.emitted.some(([event]) => event === 'cos:jobs:changed')).toBe(false);
  });

  it('forwards job incident changes to CoS subscribers with only the jobId', () => {
    const socket = makeSocket('incident-events');
    createdSockets.push(socket);
    io.connect(socket);
    socket.handlers['cos:subscribe']();
    const listener = queueListeners.cos.find(([event]) => event === 'jobs:incidents-changed')?.[1];
    listener({ jobId: 'job-1', extra: 'dropped' });
    expect(socket.emitted).toContainEqual(['cos:jobs:incidents-changed', { jobId: 'job-1' }]);
  });

  it('invalidates Actions globally without exposing domain payloads or requiring a CoS subscription', () => {
    for (const [event, listener] of queueListeners.cos) {
      if (event === 'tasks:changed') listener({ type: 'user', task: { id: 'example', description: 'Private source text' } });
    }
    expect(io.emitted).toContainEqual(['review:queue:changed']);
    io.emitted.length = 0;
    queueListeners.review.find(([event]) => event === 'queue:changed')[1]({ private: 'not forwarded' });
    expect(io.emitted).toEqual([['review:queue:changed']]);
  });

  it.each(['memory:deleted', 'memory:approved'])(
    'invalidates Actions globally when %s changes',
    (event) => {
      io.emitted.length = 0;
      queueListeners.cos.filter(([name]) => name === event).forEach(([, listener]) => listener({ id: 'example', privateContent: 'not forwarded' }));
      expect(io.emitted).toEqual([['review:queue:changed']]);
    }
  );

  // The three agent-record events leave through the same listing projection as
  // `GET /api/cos/agents`. Without it the socket refills the CoS agents list with
  // unprojected rows — transcript and whole pasted prompt — moments after the
  // HTTP listing shrank it, and relays that payload on to every peer.
  it.each(['agent:spawned', 'agent:updated', 'agent:completed'])(
    'projects the agent record before broadcasting %s',
    (event) => {
      const socket = makeSocket(`agent-projection-${event}`);
      createdSockets.push(socket);
      io.connect(socket);
      socket.handlers['cos:subscribe']();

      const long = 'Refactor the queue. '.repeat(5000);
      const listener = queueListeners.cos.find(([name]) => name === event)?.[1];
      listener({
        id: 'agent-001',
        taskId: 'task-1',
        status: 'running',
        output: [{ line: 'a transcript line' }],
        metadata: { taskDescription: long, model: 'opus' }
      });

      const [, broadcast] = socket.emitted.find(([name]) => name === `cos:${event}`);
      expect(broadcast).not.toHaveProperty('output');
      expect(broadcast.metadata.taskDescription.length).toBeLessThan(long.length);
      expect(broadcast.metadata.taskDescriptionTruncated).toBe(true);
      // The fields every consumer routes on survive the projection.
      expect(broadcast).toMatchObject({ id: 'agent-001', taskId: 'task-1', status: 'running' });
      expect(broadcast.metadata.model).toBe('opus');
    }
  );

  // ===========================================================================
  // broadcast: two subscribed sockets both receive the event
  // Tested via the subscription ack — the internal Set membership is observable
  // through the ack emission which only happens when registerSubscriber runs.
  // ===========================================================================
  // ===========================================================================
  // media-job cancellation bridge (#1791): mediaJobEvents 'canceled' → a
  // generationId-keyed *-gen:canceled broadcast so stuck render spinners clear.
  // ===========================================================================
  it('broadcasts record-scoped sprite persistence and queue invalidations without record content', () => {
    spriteEvents.emit('changed', { recordId: 'example-sprite', privateRecord: 'excluded' });
    expect(io.emitted).toContainEqual(['sprites:changed', { recordId: 'example-sprite' }]);
    for (const event of ['enqueued', 'started', 'completed', 'failed', 'canceled']) {
      mediaJobEvents.emit(event, {
        id: 'example-job', kind: 'image',
        params: { spriteRef: { recordId: 'example-sprite', target: 'main', prompt: 'excluded' } },
      });
    }
    expect(io.emitted.filter(([event]) => event === 'sprites:jobs-changed')).toEqual(
      Array.from({ length: 5 }, () => ['sprites:jobs-changed', {
        recordId: 'example-sprite', kind: 'image', tagKey: 'spriteRef',
      }]),
    );
  });

  it('broadcasts bounded queue invalidations', () => {
    mediaJobEvents.emit('changed', { privateRecord: 'must not be forwarded' });
    expect(io.emitted).toContainEqual(['media-jobs:changed', {}]);
  });

  it('relays render progress only to active queue subscribers', () => {
    const subscriber = makeSocket('media-queue-sub');
    const bystander = makeSocket('media-queue-bystander');
    createdSockets.push(subscriber, bystander);
    io.connect(subscriber);
    io.connect(bystander);
    subscriber.handlers['media-jobs:subscribe']();

    const frame = { id: 'example-job', startedAt: '2026-01-01T00:00:00Z', progress: 0.4, statusMsg: 'Rendering', etaMs: 80_000 };
    mediaJobEvents.emit('progress', { ...frame, privateRecord: 'excluded' });
    expect(subscriber.emitted).toContainEqual(['media-jobs:progress', frame]);
    expect(bystander.emitted).not.toContainEqual(['media-jobs:progress', expect.anything()]);
    expect(io.emitted.filter(([event]) => event.startsWith('media-jobs:'))).toEqual([]);

    subscriber.handlers['media-jobs:unsubscribe']();
    mediaJobEvents.emit('progress', { ...frame, progress: 0.8 });
    expect(subscriber.emitted.filter(([event]) => event === 'media-jobs:progress')).toHaveLength(1);
  });

  it.each([
    ['image-gen', imageGenEvents],
    ['video-gen', videoGenEvents],
    ['audio-gen', audioGenEvents],
  ])('keeps %s progress available to existing clients', (channel, events) => {
    const frame = { generationId: 'example-job', progress: 0.4, message: 'Rendering', etaMs: 80_000 };
    events.emit('progress', frame);
    expect(io.emitted).toContainEqual([`${channel}:progress`, frame]);
  });

  it.each([
    ['collage', imageGenEvents, 'image-gen', { filename: 'collage.png' }],
    ['download', videoGenEvents, 'video-gen', { generationId: 'download-example', filename: 'download.mp4' }],
    ['upload', videoGenEvents, 'video-gen', { generationId: 'upload-example', filename: 'upload.mp4' }],
  ])('preserves non-queue %s completion', (_source, bus, prefix, data) => {
    bus.emit('completed', data);
    expect(io.emitted.filter(([event]) => event === `${prefix}:completed`)).toEqual([[`${prefix}:completed`, data]]);
  });

  it('announces a single start when a busy accelerator promotes the same job again', () => {
    const job = { id: 'example-requeued', kind: 'image' };
    mediaJobEvents.emit('started', job);
    mediaJobEvents.emit('started', job);
    expect(io.emitted.filter(([event]) => event === 'image-gen:started')).toEqual([
      ['image-gen:started', { generationId: job.id }],
    ]);
  });

  it('bridges a canceled image job to image-gen:canceled keyed by generationId', () => {
    mediaJobEvents.emit('canceled', { id: 'job-xyz', kind: 'image' });
    expect(io.emitted).toContainEqual(['image-gen:canceled', { generationId: 'job-xyz' }]);
  });

  it('bridges a canceled video job to video-gen:canceled', () => {
    mediaJobEvents.emit('canceled', { id: 'vid-1', kind: 'video' });
    expect(io.emitted).toContainEqual(['video-gen:canceled', { generationId: 'vid-1' }]);
  });

  // ===========================================================================
  // media-job failure bridge (#1799): mediaJobEvents 'failed' → a
  // generationId-keyed *-gen:failed broadcast so spinners clear on a queue-level
  // (pre-gen) failure that never reached the gen module's own failed event.
  // ===========================================================================
  it('bridges a failed image job to image-gen:failed keyed by generationId with the error', () => {
    mediaJobEvents.emit('failed', { id: 'job-fail', kind: 'image', error: 'runtime not ready' });
    expect(io.emitted).toContainEqual(['image-gen:failed', { generationId: 'job-fail', error: 'runtime not ready' }]);
  });

  it('bridges cancellation for a shot upscale queued alongside clip renders', () => {
    mediaJobEvents.emit('canceled', { kind: 'video-upscale', id: 'shot-upscale', params: { musicVideo: { projectId: 'mv-example', sceneId: 's1' } } });
    expect(io.emitted).toContainEqual(['video-gen:canceled', { generationId: 'shot-upscale' }]);
  });

  it('bridges a failed video job to video-gen:failed', () => {
    mediaJobEvents.emit('failed', { id: 'vid-fail', kind: 'video', error: 'BYOV runtime threw' });
    expect(io.emitted).toContainEqual(['video-gen:failed', { generationId: 'vid-fail', error: 'BYOV runtime threw' }]);
  });

  // A non-image/video kind (e.g. LoRA 'training') has no `*-gen:*` consumer, so
  // neither bridge may forward it onto the image channel (#1799 review).
  it('does NOT bridge a failed training job onto image-gen:failed', () => {
    mediaJobEvents.emit('failed', { id: 'train-1', kind: 'training', error: 'OOM' });
    expect(io.emitted.some(([ev]) => ev === 'image-gen:failed' || ev === 'video-gen:failed')).toBe(false);
  });

  it('does NOT bridge a canceled training job onto image-gen:canceled', () => {
    mediaJobEvents.emit('canceled', { id: 'train-2', kind: 'training' });
    expect(io.emitted.some(([ev]) => ev === 'image-gen:canceled' || ev === 'video-gen:canceled')).toBe(false);
  });

  // ===========================================================================
  // Audio (first-pass music-bed) gen bridge (#1933): audio jobs ride the same
  // gen-event contract as image/video, so both the mediaJobEvents queue-level
  // bridge AND the direct audioGenEvents forwarding must reach `audio-gen:*`.
  // ===========================================================================
  it('bridges a failed audio job to audio-gen:failed keyed by generationId with the error', () => {
    mediaJobEvents.emit('failed', { id: 'aud-fail', kind: 'audio', error: 'audio-gen sidecar crashed' });
    expect(io.emitted).toContainEqual(['audio-gen:failed', { generationId: 'aud-fail', error: 'audio-gen sidecar crashed' }]);
  });

  it('bridges a canceled audio job to audio-gen:canceled', () => {
    mediaJobEvents.emit('canceled', { id: 'aud-1', kind: 'audio' });
    expect(io.emitted).toContainEqual(['audio-gen:canceled', { generationId: 'aud-1' }]);
  });

  it('forwards audioGenEvents failed straight onto audio-gen:failed', () => {
    audioGenEvents.emit('failed', { generationId: 'aud-run-fail', error: 'OOM during render' });
    expect(io.emitted).toContainEqual(['audio-gen:failed', { generationId: 'aud-run-fail', error: 'OOM during render' }]);
  });

  it('forwards audioGenEvents completed onto audio-gen:completed', () => {
    audioGenEvents.emit('completed', { generationId: 'aud-ok', filename: 'bed.wav', durationSec: 12 });
    expect(io.emitted).toContainEqual(['audio-gen:completed', { generationId: 'aud-ok', filename: 'bed.wav', durationSec: 12 }]);
  });

  it('two independent sockets can both subscribe to cos independently', () => {
    const s1 = makeSocket('s1');
    const s2 = makeSocket('s2');
    io.connect(s1);
    io.connect(s2);

    s1.handlers['cos:subscribe']();
    s2.handlers['cos:subscribe']();

    // Both must have received the ack confirming they are in the Set
    expect(s1.emitted.some(([ev]) => ev === 'cos:subscribed')).toBe(true);
    expect(s2.emitted.some(([ev]) => ev === 'cos:subscribed')).toBe(true);
  });

  // ===========================================================================
  // disconnect: socket removed from ALL subscriber Sets
  // ===========================================================================
  it('disconnected socket no longer receives events (removed from all sets)', () => {
    const s1 = makeSocket('disc-1');
    const s2 = makeSocket('disc-2');
    createdSockets.push(s2); // s1 is disconnected in the test; only s2 needs afterEach cleanup
    io.connect(s1);
    io.connect(s2);

    // Both subscribe to cos and loops
    s1.handlers['cos:subscribe']();
    s1.handlers['loops:subscribe']();
    s2.handlers['cos:subscribe']();
    s2.handlers['loops:subscribe']();

    // Disconnect s1
    s1.handlers['disconnect']();

    // Shell cleanup was called for s1 (prevents sessionListSubscribers Set leak)
    expect(shellService.detachSocketSessions).toHaveBeenCalledWith(s1);

    // Verify broadcast no longer reaches s1 — emit a cos:status event via the captured listener
    const statusListener = queueListeners.cos.find(([ev]) => ev === 'status')?.[1];
    const s1EmitsBefore = s1.emitted.length;
    if (statusListener) statusListener({ running: true });

    // s1 must not receive any new event
    expect(s1.emitted.length).toBe(s1EmitsBefore);
    // s2 still subscribed — must receive the broadcast
    expect(s2.emitted.some(([ev]) => ev === 'cos:status')).toBe(true);
  });

  // ===========================================================================
  // Multiple namespaces: loops:subscribe / errors:subscribe
  // ===========================================================================
  it('socket receives loops:subscribed ack after loops:subscribe', () => {
    const socket = makeSocket('loop-sub');
    io.connect(socket);

    socket.handlers['loops:subscribe']();

    expect(socket.emitted.some(([ev]) => ev === 'loops:subscribed')).toBe(true);
  });

  it('socket receives errors:subscribed ack after errors:subscribe', () => {
    const socket = makeSocket('err-sub');
    io.connect(socket);

    socket.handlers['errors:subscribe']();

    expect(socket.emitted.some(([ev]) => ev === 'errors:subscribed')).toBe(true);
  });

  it('notifies error subscribers of server faults but not of 4xx refusals answered to their caller', () => {
    const socket = makeSocket('err-notify');
    createdSockets.push(socket);
    io.connect(socket);
    socket.handlers['errors:subscribe']();
    const [, onError] = queueListeners.errors.find(([event]) => event === 'error');
    const notified = () => socket.emitted.filter(([ev]) => ev === 'error:notified').map(([, payload]) => payload.code);

    onError({ status: 409, code: 'CHECKOUT_REVIEW_REFUSED', message: 'Checkout review refused' }, {});
    onError({ status: 400, code: 'VALIDATION_ERROR', message: 'Validation failed' }, {});
    onError({ status: 404, code: 'NOT_FOUND', message: 'App not found', severity: 'critical' }, {});
    onError({ status: 500, code: 'INTERNAL_ERROR', message: 'timeout exceeded when trying to connect' }, {});
    onError({ code: 'AI_PROVIDER_EXECUTION_FAILED', message: 'Provider failed' }, {});
    onError({ status: 500, code: 'AI_PROVIDER_EXECUTION_FAILED', message: 'Silent provider failure' }, {}, { silent: true });
    onError({ status: 500, code: 'CRITICAL_SILENT_ERROR', message: 'Critical failure', severity: 'critical' }, {}, { silent: true });

    expect(notified()).toEqual(['NOT_FOUND', 'INTERNAL_ERROR', 'AI_PROVIDER_EXECUTION_FAILED', 'CRITICAL_SILENT_ERROR']);
  });

  // ===========================================================================
  // instances namespace
  // ===========================================================================
  it('socket receives instances:subscribed ack', () => {
    const socket = makeSocket('multi-sub');
    io.connect(socket);

    socket.handlers['instances:subscribe']();

    expect(socket.emitted.some(([ev]) => ev === 'instances:subscribed')).toBe(true);
  });

  // ===========================================================================
  // notifications namespace
  // ===========================================================================
  it('socket receives notifications:subscribed ack after notifications:subscribe', () => {
    const socket = makeSocket('notif-sub');
    io.connect(socket);

    socket.handlers['notifications:subscribe']();

    expect(socket.emitted.some(([ev]) => ev === 'notifications:subscribed')).toBe(true);
  });

  // ===========================================================================
  // unsubscribe removes from set — second socket keeps receiving
  // ===========================================================================
  it('after cos:unsubscribe, socket is removed but other subscribers remain intact', () => {
    const s1 = makeSocket('unsub-1');
    const s2 = makeSocket('unsub-2');
    io.connect(s1);
    io.connect(s2);

    s1.handlers['cos:subscribe']();
    s2.handlers['cos:subscribe']();

    // s1 unsubscribes
    s1.handlers['cos:unsubscribe']();

    // s2's subscription state is unaffected — it received cos:subscribed
    expect(s2.emitted.some(([ev]) => ev === 'cos:subscribed')).toBe(true);
    expect(s1.emitted.some(([ev]) => ev === 'cos:unsubscribed')).toBe(true);
  });

  // ===========================================================================
  // shell:list event sends back session list
  // ===========================================================================
  it('shell:list emits shell:sessions with the session list', () => {
    const socket = makeSocket('shell-list');
    io.connect(socket);

    socket.handlers['shell:list']();

    expect(socket.emitted.some(([ev]) => ev === 'shell:sessions')).toBe(true);
  });

  // listAllSessions must receive the requesting socket so the recipient-relative
  // `attached` flag works (sessions bound to this socket should report attached:false).
  it('shell:list forwards the requesting socket to listAllSessions', () => {
    const socket = makeSocket('shell-list-socket');
    io.connect(socket);
    shellService.listAllSessions.mockClear();

    socket.handlers['shell:list']();

    expect(shellService.listAllSessions).toHaveBeenCalledWith(socket);
  });

  // ===========================================================================
  // shell:cd — the client sends a folder, the SERVER renders the cd command, so
  // the quoting matches the shell that session actually runs (Windows cmd.exe
  // rejects the POSIX form the client used to send).
  // ===========================================================================
  it('shell:cd hands the path to changeSessionDirectory', () => {
    const socket = makeSocket('shell-cd');
    io.connect(socket);
    shellService.changeSessionDirectory.mockClear();

    socket.handlers['shell:cd']({ sessionId: 'abc', path: 'I:\\code\\example-app' });

    expect(shellService.changeSessionDirectory).toHaveBeenCalledWith('abc', 'I:\\code\\example-app');
  });

  it('shell:cd emits shell:error when the session is gone', () => {
    const socket = makeSocket('shell-cd-missing');
    io.connect(socket);
    shellService.changeSessionDirectory.mockReturnValueOnce(false);

    socket.handlers['shell:cd']({ sessionId: 'gone', path: '/tmp/app' });

    const err = socket.emitted.find(([ev]) => ev === 'shell:error');
    expect(err[1].sessionId).toBe('gone');
  });

  it('shell:cd says WHY when the target is a live agent run, not a dead session', () => {
    const socket = makeSocket('shell-cd-run');
    io.connect(socket);
    shellService.changeSessionDirectory.mockReturnValueOnce(false);
    shellService.getSession.mockReturnValueOnce({ external: true });

    socket.handlers['shell:cd']({ sessionId: 'run-1', path: '/home/user/example-app' });

    const err = socket.emitted.find(([ev]) => ev === 'shell:error');
    expect(err[1].sessionId).toBe('run-1');
    expect(err[1].error).toMatch(/live agent run/i);
  });

  // ===========================================================================
  // shell:attach claim semantics — auto-pick paths must not displace another tab
  // ===========================================================================
  it('shell:attach forwards claim flag to attachSession', () => {
    const socket = makeSocket('shell-attach-claim');
    io.connect(socket);
    shellService.attachSession.mockClear();
    shellService.attachSession.mockReturnValueOnce({ sessionId: 'abc', bufferedOutput: '' });

    socket.handlers['shell:attach']({ sessionId: 'abc', claim: true });

    expect(shellService.attachSession).toHaveBeenCalledWith('abc', socket, { claim: true });
  });

  it('shell:attach claim rejection emits shell:error with sessionId', () => {
    const socket = makeSocket('shell-attach-rejected');
    io.connect(socket);
    shellService.attachSession.mockClear();
    shellService.attachSession.mockReturnValueOnce({ claimRejected: true });

    socket.handlers['shell:attach']({ sessionId: 'taken', claim: true });

    const err = socket.emitted.find(([ev]) => ev === 'shell:error');
    expect(err).toBeTruthy();
    expect(err[1].sessionId).toBe('taken');
    expect(socket.emitted.some(([ev]) => ev === 'shell:attached')).toBe(false);
  });

  it('shell:attach session-not-found error includes sessionId for client correlation', () => {
    const socket = makeSocket('shell-attach-notfound');
    io.connect(socket);
    shellService.attachSession.mockClear();
    shellService.attachSession.mockReturnValueOnce(null);

    socket.handlers['shell:attach']({ sessionId: 'gone' });

    const err = socket.emitted.find(([ev]) => ev === 'shell:error');
    expect(err).toBeTruthy();
    expect(err[1].sessionId).toBe('gone');
  });


});
