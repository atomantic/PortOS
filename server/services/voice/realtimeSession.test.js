import { EventEmitter } from 'node:events';
import { afterEach, describe, expect, it, vi } from 'vitest';

vi.mock('./realtimeRuntime.js', () => ({ ensureRealtimeSidecar: vi.fn(), scheduleRealtimeIdleStop: vi.fn() }));

import { scheduleRealtimeIdleStop } from './realtimeRuntime.js';
import { openRealtimeCall, realtimePersona } from './realtimeSession.js';

vi.mock('../userTimezone.js', () => ({ getUserTimezone: vi.fn(async () => 'America/Los_Angeles') }));

const sockets = [];
// A call left open by one test would still hold the shared sidecar in the next.
afterEach(() => { for (const socket of sockets.splice(0)) socket.close(); });

class FakeSocket extends EventEmitter {
  constructor() { super(); this.readyState = 1; this.sent = []; sockets.push(this); }
  send(data) { this.sent.push(data); }
  close() { this.readyState = 3; this.emit('close'); }
  text(obj) { this.emit('message', Buffer.from(JSON.stringify(obj)), false); }
}

const open = async ({ runDelegate = vi.fn().mockResolvedValue({ text: 'It is 9 PM.' }) } = {}) => {
  const ws = new FakeSocket();
  const emit = vi.fn();
  const connect = vi.fn(() => ws);
  const ensureSidecar = vi.fn().mockResolvedValue({ url: 'ws://127.0.0.1:5569/', token: 'example-bearer-token' });
  const pending = openRealtimeCall({ cfg: { realtime: { size: '4B' }, llm: { personality: { name: 'Ada' } } }, emit, runDelegate, connect, ensureSidecar });
  await vi.waitFor(() => expect(ws.listenerCount('message')).toBeGreaterThan(0));
  ws.text({ type: 'ready' });
  const call = await pending;
  return { ws, emit, call, runDelegate, ensureSidecar, connect };
};

describe('openRealtimeCall', () => {
  it('starts the sidecar with the persona, authenticates via Bearer header, and reports the call live once ready', async () => {
    const { emit, ensureSidecar, connect } = await open();
    expect(ensureSidecar).toHaveBeenCalledWith({ size: '4B' }, { persona: expect.stringContaining('You are Ada'), timezone: 'America/Los_Angeles' });
    expect(connect).toHaveBeenCalledWith('ws://127.0.0.1:5569/', { headers: { Authorization: 'Bearer example-bearer-token' } });
    expect(emit).toHaveBeenCalledWith('voice:realtime:state', { active: true });
  });

  it('relays microphone audio in and reply audio out', async () => {
    const { ws, emit, call } = await open();
    const mic = Buffer.alloc(640);
    call.pushAudio(mic);
    expect(ws.sent.at(-1)).toBe(mic);
    const reply = Buffer.alloc(960);
    ws.emit('message', reply, true);
    expect(emit).toHaveBeenCalledWith('voice:realtime:audio', { pcm: reply, sampleRate: 24000, replyId: null });
  });

  it('tags reply audio, interrupts, onsets and replies with the sidecar reply id', async () => {
    const { ws, emit } = await open();
    ws.text({ type: 'reply_audio', reply_id: 'a1b2' });
    const first = Buffer.alloc(960);
    ws.emit('message', first, true);
    ws.text({ type: 'reply', text: 'Hi', cancelled: false, reply_id: 'a1b2' });
    ws.text({ type: 'reply_audio', reply_id: 'c3d4' });
    const second = Buffer.alloc(960);
    ws.emit('message', second, true);
    ws.text({ type: 'onset', reply_id: 'a1b2' });
    ws.text({ type: 'interrupt', reply_id: 'c3d4' });
    // Ids that are not the sidecar's short hex are dropped rather than relayed.
    ws.text({ type: 'onset', reply_id: '<script>' });
    ws.text({ type: 'interrupt', reply_id: 42 });
    expect(emit.mock.calls.filter(([event]) => event !== 'voice:realtime:state')).toEqual([
      ['voice:realtime:audio', { pcm: first, sampleRate: 24000, replyId: 'a1b2' }],
      ['voice:realtime:reply', { text: 'Hi', cancelled: false, replyId: 'a1b2' }],
      ['voice:realtime:audio', { pcm: second, sampleRate: 24000, replyId: 'c3d4' }],
      ['voice:realtime:onset', { replyId: 'a1b2' }],
      ['voice:realtime:interrupt', { replyId: 'c3d4' }],
      ['voice:realtime:interrupt', { replyId: null }],
    ]);
  });

  it('tells the sidecar which reply the browser stopped and how much of it played', async () => {
    const { ws, call } = await open();
    call.interrupt();
    call.interrupt({ replyId: 'a1b2', playedS: 0.42 });
    call.cut({ replyId: 'c3d4', playedS: 1.5 });
    expect(ws.sent.map((m) => JSON.parse(m))).toEqual([
      { type: 'interrupt' },
      { type: 'interrupt', reply_id: 'a1b2', played_s: 0.42 },
      { type: 'cut', reply_id: 'c3d4', played_s: 1.5 },
    ]);
  });

  it('sends the playback reference after the mic bytes, announcing each framing change first', async () => {
    const { ws, call } = await open();
    const mic = Buffer.alloc(640, 1);
    const far = Buffer.alloc(640, 2);
    call.pushAudio(mic, far);
    call.pushAudio(mic, far);
    call.pushAudio(mic, Buffer.alloc(320));                     // mismatched reference: mic only
    call.pushAudio(mic);
    call.pushAudio(mic, far);
    const sent = ws.sent.map((m) => (typeof m === 'string' ? JSON.parse(m) : m));
    expect(sent).toEqual([
      { type: 'reference', on: true }, Buffer.concat([mic, far]), Buffer.concat([mic, far]),
      { type: 'reference', on: false }, mic, mic,
      { type: 'reference', on: true }, Buffer.concat([mic, far]),
    ]);
  });

  it('runs a delegated task through the tool pipeline and hands the result back to the voice', async () => {
    const { ws, emit, runDelegate } = await open();
    ws.text({ type: 'delegate', call_id: 'c1', task: 'What time is it?' });
    await vi.waitFor(() => expect(ws.sent.some((m) => typeof m === 'string' && m.includes('tool_result'))).toBe(true));
    expect(runDelegate).toHaveBeenCalledWith('What time is it?');
    expect(JSON.parse(ws.sent.find((m) => typeof m === 'string'))).toEqual({ type: 'tool_result', call_id: 'c1', output: 'It is 9 PM.' });
    expect(emit).toHaveBeenCalledWith('voice:realtime:delegate', { callId: 'c1', task: 'What time is it?' });
    expect(emit).toHaveBeenCalledWith('voice:realtime:result', { callId: 'c1', task: 'What time is it?', text: 'It is 9 PM.' });
  });

  it('sends source cards to the browser while relaying only the result text to the sidecar', async () => {
    const sourceCards = [{ id: 'goal-1', kind: 'goal', title: 'Example goal', href: '/goals/list/goal-1' }];
    const { ws, emit } = await open({
      runDelegate: vi.fn().mockResolvedValue({ text: 'Found one goal.', sourceCards }),
    });
    ws.text({ type: 'delegate', call_id: 'lookup', task: 'Find a goal' });
    await vi.waitFor(() => expect(emit).toHaveBeenCalledWith('voice:realtime:result', {
      callId: 'lookup', task: 'Find a goal', text: 'Found one goal.', sourceCards,
    }));
    expect(JSON.parse(ws.sent[0])).toEqual({ type: 'tool_result', call_id: 'lookup', output: 'Found one goal.' });
  });

  it('tells the voice when a delegated task fails instead of leaving it waiting', async () => {
    const { ws } = await open({ runDelegate: vi.fn().mockRejectedValue(new Error('no tool')) });
    ws.text({ type: 'delegate', call_id: 'c2', task: 'log it' });
    await vi.waitFor(() => expect(ws.sent.length).toBeGreaterThan(0));
    expect(JSON.parse(ws.sent[0]).output).toBe('That failed: no tool');
  });

  it('forwards barge-in and replies, and frees the model after hang-up', async () => {
    const { ws, emit, call } = await open();
    ws.text({ type: 'interrupt' });
    ws.text({ type: 'reply', text: 'Hi there', cancelled: false });
    ws.text({ type: 'event', ev: 'turn_check' });
    expect(emit).toHaveBeenCalledWith('voice:realtime:interrupt', { replyId: null });
    expect(emit).toHaveBeenCalledWith('voice:realtime:reply', { text: 'Hi there', cancelled: false, replyId: null });
    expect(emit).not.toHaveBeenCalledWith('voice:realtime:event', expect.objectContaining({ ev: 'turn_check' }));
    call.close();
    expect(scheduleRealtimeIdleStop).toHaveBeenCalled();
    expect(emit).toHaveBeenCalledWith('voice:realtime:state', { active: false, reason: 'hangup' });
  });

  it('rejects when the sidecar closes before it is ready and preserves close reason without emitting sidecar-closed', async () => {
    const ws = new FakeSocket();
    const emit = vi.fn();
    const pending = openRealtimeCall({ cfg: {}, emit, runDelegate: vi.fn(), connect: () => ws,
      ensureSidecar: vi.fn().mockResolvedValue({ url: 'ws://x' }) });
    await vi.waitFor(() => expect(ws.listenerCount('message')).toBeGreaterThan(0));
    ws.readyState = 3;
    ws.emit('close', 1013, Buffer.from('one conversation at a time'));
    await expect(pending).rejects.toThrow('closed before it was ready (one conversation at a time)');
    expect(emit).not.toHaveBeenCalledWith('voice:realtime:state', expect.objectContaining({ reason: 'sidecar-closed' }));
  });

  it('re-arms the idle stop after a failed handshake, but not while another call holds the sidecar', async () => {
    const attempt = () => openRealtimeCall({
      cfg: {}, emit: vi.fn(), runDelegate: vi.fn(), connect: () => new FakeSocket(),
      ensureSidecar: vi.fn().mockResolvedValue({ url: 'ws://x' }), readyTimeoutMs: 15,
    });
    vi.mocked(scheduleRealtimeIdleStop).mockClear();
    await expect(attempt()).rejects.toThrow('timed out');
    expect(scheduleRealtimeIdleStop).toHaveBeenCalledTimes(1);

    const { call } = await open();
    vi.mocked(scheduleRealtimeIdleStop).mockClear();
    await expect(attempt()).rejects.toThrow('timed out');
    expect(scheduleRealtimeIdleStop).not.toHaveBeenCalled();
    call.close();
    expect(scheduleRealtimeIdleStop).toHaveBeenCalledTimes(1);
  });

  it('does not arm the idle stop when one of two overlapping handshakes fails', async () => {
    const second = new FakeSocket();
    const attempt = (ws, readyTimeoutMs) => openRealtimeCall({
      cfg: {}, emit: vi.fn(), runDelegate: vi.fn(), connect: () => ws,
      ensureSidecar: vi.fn().mockResolvedValue({ url: 'ws://x' }), readyTimeoutMs,
    });
    vi.mocked(scheduleRealtimeIdleStop).mockClear();
    const slow = attempt(second, 5_000);
    await vi.waitFor(() => expect(second.listenerCount('message')).toBeGreaterThan(0));
    await expect(attempt(new FakeSocket(), 15)).rejects.toThrow('timed out');
    second.text({ type: 'ready' });
    await slow;
    expect(scheduleRealtimeIdleStop).not.toHaveBeenCalled();
  });

  it('logs a delegate whose emit or send throws instead of rejecting unhandled', async () => {
    const log = vi.spyOn(console, 'error').mockImplementation(() => {});
    const { ws, emit } = await open();
    emit.mockImplementation((event) => { if (event === 'voice:realtime:delegate') throw new Error('emit failed'); });
    ws.text({ type: 'delegate', call_id: 'c1', task: 'x' });
    await vi.waitFor(() => expect(log).toHaveBeenCalledWith(expect.stringContaining('emit failed')));
    emit.mockReset();
    ws.send = () => { throw new Error('send failed'); };
    ws.text({ type: 'delegate', call_id: 'c2', task: 'x' });
    await vi.waitFor(() => expect(log).toHaveBeenCalledWith(expect.stringContaining('send failed')));
    log.mockRestore();
  });

  it('times out and closes the socket if the sidecar never sends ready', async () => {
    const ws = new FakeSocket();
    const closeSpy = vi.spyOn(ws, 'close');
    const pending = openRealtimeCall({
      cfg: {},
      emit: vi.fn(),
      runDelegate: vi.fn(),
      connect: () => ws,
      ensureSidecar: vi.fn().mockResolvedValue({ url: 'ws://x' }),
      readyTimeoutMs: 15,
    });
    await expect(pending).rejects.toThrow('timed out before it was ready');
    expect(closeSpy).toHaveBeenCalled();
  });

  it('schedules idle stop and invokes onClose when the sidecar closes after going live', async () => {
    const ws = new FakeSocket();
    const emit = vi.fn();
    const onClose = vi.fn();
    vi.mocked(scheduleRealtimeIdleStop).mockClear();
    const pending = openRealtimeCall({
      cfg: {},
      emit,
      runDelegate: vi.fn(),
      onClose,
      connect: () => ws,
      ensureSidecar: vi.fn().mockResolvedValue({ url: 'ws://x' }),
    });
    await vi.waitFor(() => expect(ws.listenerCount('message')).toBeGreaterThan(0));
    ws.text({ type: 'ready' });
    await pending;
    ws.close();
    expect(scheduleRealtimeIdleStop).toHaveBeenCalledTimes(1);
    expect(onClose).toHaveBeenCalledWith('sidecar-closed');
    expect(emit).toHaveBeenCalledWith('voice:realtime:state', { active: false, reason: 'sidecar-closed' });
  });

  it('aborts cleanly during ready without emitting active state', async () => {
    const ws = new FakeSocket();
    const emit = vi.fn();
    const ctrl = new AbortController();
    const pending = openRealtimeCall({
      cfg: {},
      emit,
      runDelegate: vi.fn(),
      signal: ctrl.signal,
      connect: () => ws,
      ensureSidecar: vi.fn().mockResolvedValue({ url: 'ws://x' }),
    });
    await vi.waitFor(() => expect(ws.listenerCount('message')).toBeGreaterThan(0));
    ctrl.abort();
    expect(await pending).toBeNull();
    expect(emit).not.toHaveBeenCalledWith('voice:realtime:state', expect.anything());
  });

  it('notifies onClose when the sidecar closes unexpectedly', async () => {
    const ws = new FakeSocket();
    const emit = vi.fn();
    const onClose = vi.fn();
    const pending = openRealtimeCall({
      cfg: {},
      emit,
      runDelegate: vi.fn(),
      onClose,
      connect: () => ws,
      ensureSidecar: vi.fn().mockResolvedValue({ url: 'ws://x' }),
    });
    await vi.waitFor(() => expect(ws.listenerCount('message')).toBeGreaterThan(0));
    ws.text({ type: 'ready' });
    await pending;
    ws.close();
    expect(onClose).toHaveBeenCalledWith('sidecar-closed');
    expect(emit).toHaveBeenCalledWith('voice:realtime:state', { active: false, reason: 'sidecar-closed' });
  });

  it('does not emit a synthetic delegate result after the call has closed', async () => {
    let finishDelegate;
    const runDelegate = vi.fn(() => new Promise((resolve) => { finishDelegate = resolve; }));
    const { ws, emit, call } = await open({ runDelegate });
    ws.text({ type: 'delegate', call_id: 'c3', task: 'Check status' });
    await vi.waitFor(() => expect(runDelegate).toHaveBeenCalledWith('Check status'));
    call.close();
    finishDelegate({ text: '' });
    await Promise.resolve();
    await Promise.resolve();
    expect(emit).not.toHaveBeenCalledWith('voice:realtime:result', expect.anything());
    expect(ws.sent).toEqual([]);
  });
});

describe('realtimePersona', () => {
  it('builds the persona from the Voice personality and honors the personality switch', () => {
    expect(realtimePersona({ llm: { personality: { name: 'Ada', role: 'Chief of Staff', speechStyle: 'brief', traits: ['warm'] } } }))
      .toBe('You are Ada, Chief of Staff for the user. Speech style: brief. Personality: warm.');
    expect(realtimePersona({ llm: { usePersonality: false } })).toBe('');
  });
});
