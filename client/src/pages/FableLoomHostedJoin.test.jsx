import { describe, it, expect, beforeEach, vi } from 'vitest';
import { render, screen, fireEvent, waitFor, act } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import FableLoomHostedJoin from './FableLoomHostedJoin';

// Mock socket.io-client
const mockSocket = {
  on: vi.fn(),
  emit: vi.fn(),
  disconnect: vi.fn(),
};

vi.mock('../../../server/lib/realtime/client.js', () => ({
  io: vi.fn(() => mockSocket),
}));

describe('FableLoomHostedJoin', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    window.location.hash = '';
  });

  it('renders error when hash credentials are missing', () => {
    window.location.hash = '';
    render(<FableLoomHostedJoin />);
    expect(screen.getByText('Hosted Play Error')).toBeInTheDocument();
    expect(screen.getByText(/Invalid or missing join credentials/i)).toBeInTheDocument();

    const shell = screen.getByRole('main');
    expect(shell).toContainElement(screen.getByRole('heading', { name: 'Hosted Play Error' }));
    expect(shell).toHaveClass('h-dvh-screen');
    expect(shell).not.toHaveClass('min-h-screen');
  });

  it('connects to /fableloom-hosted when hash credentials are provided', async () => {
    window.location.hash = '#session=sess-123&token=tok-abc';
    const { io } = await import('../../../server/lib/realtime/client.js');

    render(<FableLoomHostedJoin />);

    expect(io).toHaveBeenCalledWith('/fableloom-hosted', expect.objectContaining({
      auth: { sessionId: 'sess-123', token: 'tok-abc', role: 'audience' },
    }));

    expect(screen.getByText('FableLoom Play')).toBeInTheDocument();
    expect(screen.getByText('Audience Microphone UI')).toBeInTheDocument();
  });

  it('opens its own connection while the app socket on this page stays closed', async () => {
    const { io: realIo } = await vi.importActual('../../../server/lib/realtime/client.js');
    const { io } = await import('../../../server/lib/realtime/client.js');
    const opened = [];
    vi.stubGlobal('WebSocket', class {
      constructor(url) { opened.push(url); }
      close() {}
    });
    // services/socket.js runs before this page and does not connect on a guest route.
    realIo({ path: '/socket.io', autoConnect: false });
    io.mockImplementationOnce(realIo);
    window.location.hash = '#session=sess-123&token=tok-abc';

    const { unmount } = render(<FableLoomHostedJoin />);
    expect(opened).toEqual([expect.stringContaining('/socket.io/')]);
    unmount();
    vi.unstubAllGlobals();
  });

  const socketHandler = (event) => mockSocket.on.mock.calls.find(([name]) => name === event)?.[1];

  const renderConnectedJoin = () => {
    window.location.hash = '#session=sess-123&token=tok-abc';
    const view = render(<FableLoomHostedJoin />);
    act(() => socketHandler('connect')());
    return view;
  };

  it.each(['disconnect', 'ended'])('disables guest input on %s', (event) => {
    renderConnectedJoin();
    const input = screen.getByRole('textbox', { name: 'Message protagonist' });
    const talk = screen.getByRole('button', { name: 'Hold Talk' });
    const send = screen.getByRole('button', { name: 'Send message' });
    fireEvent.change(input, { target: { value: 'Look around' } });
    expect(send).toBeEnabled();

    act(() => {
      if (event === 'disconnect') socketHandler('disconnect')();
      else socketHandler('hosted:turn:phase')({ phase: 'ended' });
    });

    expect(talk).toBeDisabled();
    expect(input).toBeDisabled();
    expect(send).toBeDisabled();
    fireEvent.submit(input.closest('form'));
    expect(mockSocket.emit).not.toHaveBeenCalled();
    expect(input).toHaveValue('Look around');
  });

  it('shows a mic refusal and lets the next press start recording without a pointer release', async () => {
    const track = { stop: vi.fn() };
    const getUserMedia = vi.fn()
      .mockRejectedValueOnce(new DOMException('Permission denied', 'NotAllowedError'))
      .mockResolvedValueOnce({ getTracks: () => [track] })
      .mockImplementationOnce(() => new Promise(() => {}));
    Object.defineProperty(navigator, 'mediaDevices', { configurable: true, value: { getUserMedia } });
    const recorder = { state: 'recording', start: vi.fn(), stop: vi.fn() };
    vi.stubGlobal('MediaRecorder', class { constructor() { return recorder; } });
    try {
      renderConnectedJoin();
      const button = screen.getByRole('button', { name: 'Hold Talk' });
      fireEvent.pointerDown(button);
      expect(await screen.findByRole('alert')).toHaveTextContent(/allow microphone permission or type a message/i);

      fireEvent.pointerDown(button);
      await waitFor(() => expect(recorder.start).toHaveBeenCalledOnce());
      expect(screen.queryByRole('alert')).not.toBeInTheDocument();
      expect(mockSocket.emit).toHaveBeenCalledWith('hosted:mic:start');

      fireEvent.pointerCancel(button);
      expect(recorder.stop).toHaveBeenCalledOnce();
      expect(track.stop).toHaveBeenCalledOnce();
      expect(button).toHaveAccessibleName('Hold Talk');

      fireEvent.pointerDown(button);
      expect(getUserMedia).toHaveBeenCalledTimes(3);
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it('keeps the transcript as the only inner scroll region of the dynamic shell', () => {
    renderConnectedJoin();

    const main = screen.getByRole('main');
    const shell = main.parentElement;
    expect(shell).toHaveClass('h-dvh-screen', 'overflow-y-auto');
    expect(shell).not.toHaveClass('overflow-hidden');
    expect(shell).not.toHaveClass('min-h-screen');

    const scrollRegions = shell.querySelectorAll('.overflow-y-auto');
    expect(scrollRegions).toHaveLength(1);
    expect(scrollRegions[0]).toHaveClass('flex-1', 'min-h-[8rem]');
    const header = screen.getByRole('banner');
    expect(header.parentElement).toBe(shell);
    expect(main).not.toContainElement(header);
    expect(header).toHaveClass('shrink-0');
    expect(header.nextElementSibling).toBe(main);
    expect(screen.getByText('Story is playing on computer screen').closest('[role="status"]')).toHaveClass('shrink-0');
    expect(screen.getByPlaceholderText('Or type a message…').closest('form').parentElement).toHaveClass('shrink-0');
  });

  it('leaves a guest who scrolled back in the transcript where they are, until they send a message (#26052)', () => {
    renderConnectedJoin();
    const log = screen.getByRole('log', { name: 'Conversation transcript' });
    // The test DOM has no layout: every turn is 100px high in a 200px pane.
    Object.defineProperty(log, 'clientHeight', { value: 200 });
    Object.defineProperty(log, 'scrollHeight', { get: () => log.childElementCount * 100 });
    let turns = 0;
    const say = (role) => act(() => socketHandler('hosted:turn:transcript')({ id: `t${turns += 1}`, role, text: `turn ${turns}` }));
    for (let i = 0; i < 5; i += 1) say('protagonist');
    expect(log.scrollTop).toBe(500);
    log.scrollTop = 50;
    fireEvent.scroll(log);
    say('protagonist');
    expect(log.scrollTop).toBe(50);

    fireEvent.change(screen.getByRole('textbox', { name: 'Message protagonist' }), { target: { value: 'Look around' } });
    fireEvent.click(screen.getByRole('button', { name: 'Send message' }));
    say('audience');
    expect(log.scrollTop).toBe(700);
  });

  it('exposes live regions for connection, turn phase and transcript', () => {
    renderConnectedJoin();
    const connection = screen.getByText('Connected').closest('[role="status"]');
    expect(connection).toHaveAttribute('aria-live', 'polite');
    const phase = screen.getByText('Story is playing on computer screen').closest('[role="status"]');
    expect(phase).toHaveAttribute('aria-live', 'polite');
    const log = screen.getByRole('log', { name: 'Conversation transcript' });
    expect(log).toHaveAttribute('aria-live', 'polite');
  });

  it('announces a terminal session error as an alert', () => {
    renderConnectedJoin();
    act(() => socketHandler('hosted:session:replaced')({ reason: 'Replaced elsewhere.' }));
    expect(screen.getByRole('alert')).toHaveTextContent('Replaced elsewhere.');
  });

  it.each([' ', 'Enter'])('records via keyboard hold of %j, ignores repeat, and stops on release and blur', async (key) => {
    const track = { stop: vi.fn() };
    const getUserMedia = vi.fn().mockResolvedValue({ getTracks: () => [track] });
    Object.defineProperty(navigator, 'mediaDevices', { configurable: true, value: { getUserMedia } });
    const recorder = { state: 'recording', start: vi.fn(), stop: vi.fn() };
    vi.stubGlobal('MediaRecorder', class { constructor() { return recorder; } });
    try {
      renderConnectedJoin();
      const button = screen.getByRole('button', { name: 'Hold Talk' });
      expect(button).toHaveAttribute('aria-pressed', 'false');
      expect(button).toHaveAccessibleDescription(/Space\/Enter/);

      fireEvent.keyDown(button, { key });
      await waitFor(() => expect(recorder.start).toHaveBeenCalledOnce());
      expect(button).toHaveAttribute('aria-pressed', 'true');
      fireEvent.keyDown(button, { key, repeat: true });
      fireEvent.keyDown(button, { key, repeat: true });
      expect(getUserMedia).toHaveBeenCalledOnce();
      expect(mockSocket.emit).toHaveBeenCalledWith('hosted:mic:start');

      fireEvent.keyUp(button, { key });
      expect(recorder.stop).toHaveBeenCalledOnce();
      expect(button).toHaveAttribute('aria-pressed', 'false');

      recorder.state = 'recording';
      fireEvent.keyDown(button, { key });
      await waitFor(() => expect(recorder.start).toHaveBeenCalledTimes(2));
      fireEvent.blur(button);
      expect(recorder.stop).toHaveBeenCalledTimes(2);
      expect(button).toHaveAttribute('aria-pressed', 'false');
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it('sends text input fallback when submitted', async () => {
    renderConnectedJoin();

    const input = screen.getByPlaceholderText('Or type a message…');
    fireEvent.change(input, { target: { value: '  Look around the room  ' } });

    const sendButton = screen.getByRole('button', { name: 'Send message' });
    expect(sendButton).toBeInTheDocument();
    expect(sendButton).toHaveClass(
      'min-w-[44px]',
      'min-h-[44px]',
      'flex',
      'items-center',
      'justify-center',
    );
    fireEvent.submit(input.closest('form'));

    expect(mockSocket.emit).toHaveBeenCalledWith('hosted:turn:text', { text: '  Look around the room  ' });
  });

  it('preserves an over-limit paste, refuses to send, and lets the guest shorten the message', async () => {
    const user = userEvent.setup();
    renderConnectedJoin();
    const input = screen.getByRole('textbox', { name: 'Message protagonist' });
    expect(input).not.toHaveAttribute('maxlength');
    expect(input).toHaveAccessibleDescription('0 / 1,000 characters');
    await user.click(input);
    await user.paste('x'.repeat(1001));
    expect(input).toHaveValue('x'.repeat(1001));
    expect(input).toHaveAccessibleDescription('1,001 / 1,000 characters Message exceeds 1,000 characters. Shorten it before sending.');
    expect(screen.getByRole('alert')).toHaveTextContent('Shorten it before sending.');
    expect(screen.getByRole('button', { name: 'Send message' })).toBeDisabled();
    fireEvent.submit(input.closest('form'));
    expect(mockSocket.emit).not.toHaveBeenCalled();

    input.setSelectionRange(1000, 1001);
    await user.keyboard('{Backspace}');
    expect(input).toHaveValue('x'.repeat(1000));
    expect(screen.queryByRole('alert')).not.toBeInTheDocument();
    expect(input).toHaveAccessibleDescription('1,000 / 1,000 characters');
    await user.click(screen.getByRole('button', { name: 'Send message' }));
    expect(mockSocket.emit).toHaveBeenCalledWith('hosted:turn:text', { text: 'x'.repeat(1000) });
    expect(input).toHaveAccessibleDescription('0 / 1,000 characters');
  });

  it('refuses over-limit typed input without cutting or clearing it', () => {
    renderConnectedJoin();
    const input = screen.getByRole('textbox', { name: 'Message protagonist' });
    const text = 'x'.repeat(1001);
    fireEvent.change(input, { target: { value: text } });
    fireEvent.submit(input.closest('form'));
    expect(mockSocket.emit).not.toHaveBeenCalled();
    expect(input).toHaveValue(text);
    expect(input).toHaveAccessibleDescription('1,001 / 1,000 characters Message exceeds 1,000 characters. Shorten it before sending.');
  });

  it('releases a mic opened after push-to-talk was released', async () => {
    let resolveMic;
    const track = { stop: vi.fn() };
    const getUserMedia = vi.fn(() => new Promise((resolve) => { resolveMic = resolve; }));
    Object.defineProperty(navigator, 'mediaDevices', { configurable: true, value: { getUserMedia } });
    const recorder = vi.fn();
    vi.stubGlobal('MediaRecorder', recorder);

    renderConnectedJoin();
    const button = screen.getByRole('button', { name: /hold talk/i });
    fireEvent.pointerDown(button);
    fireEvent.pointerUp(button);
    await act(async () => { resolveMic({ getTracks: () => [track] }); });

    expect(track.stop).toHaveBeenCalledOnce();
    expect(recorder).not.toHaveBeenCalled();
    expect(mockSocket.emit).not.toHaveBeenCalledWith('hosted:mic:start');
    vi.unstubAllGlobals();
  });

  it('stops the recorder and tracks on unmount', async () => {
    const track = { stop: vi.fn() };
    Object.defineProperty(navigator, 'mediaDevices', {
      configurable: true, value: { getUserMedia: vi.fn().mockResolvedValue({ getTracks: () => [track] }) },
    });
    const recorder = { state: 'recording', start: vi.fn(), stop: vi.fn(), mimeType: 'audio/webm' };
    vi.stubGlobal('MediaRecorder', class { constructor() { return recorder; } });

    const { unmount } = renderConnectedJoin();
    fireEvent.pointerDown(screen.getByRole('button', { name: /hold talk/i }));
    await waitFor(() => expect(recorder.start).toHaveBeenCalledOnce());
    unmount();

    expect(recorder.stop).toHaveBeenCalledOnce();
    expect(track.stop).toHaveBeenCalledOnce();
    vi.unstubAllGlobals();
  });

  it('closes the mic on release while preserving the recorder final chunk', async () => {
    const track = { stop: vi.fn() };
    Object.defineProperty(navigator, 'mediaDevices', {
      configurable: true,
      value: { getUserMedia: vi.fn().mockResolvedValue({ getTracks: () => [track] }) },
    });
    let recorder;
    vi.stubGlobal('MediaRecorder', class {
      constructor() { this.state = 'inactive'; this.mimeType = 'audio/webm'; recorder = this; }
      start() { this.state = 'recording'; }
      stop() {
        this.state = 'inactive';
        queueMicrotask(() => {
          this.ondataavailable?.({ data: new Blob(['last']) });
          this.onstop?.();
        });
      }
    });

    renderConnectedJoin();
    const button = screen.getByRole('button', { name: /hold talk/i });
    fireEvent.pointerDown(button);
    await waitFor(() => expect(recorder?.state).toBe('recording'));
    fireEvent.pointerUp(button);

    expect(track.stop).toHaveBeenCalledOnce();
    await waitFor(() => expect(mockSocket.emit).toHaveBeenCalledWith('hosted:mic:stop', expect.any(Uint8Array)));
    const bytes = mockSocket.emit.mock.calls.find(([event]) => event === 'hosted:mic:stop')[1];
    expect(new TextDecoder().decode(bytes)).toBe('last');
    expect(track.stop).toHaveBeenCalledOnce();
    vi.unstubAllGlobals();
  });

  it('shows an over-cap recording refusal, aborts the turn, and keeps the guest connected', async () => {
    const { MAX_VOICE_AUDIO_BYTES, RECORDING_TOO_LONG_MESSAGE } = await import('../lib/audioRecorder.js');
    const track = { stop: vi.fn() };
    Object.defineProperty(navigator, 'mediaDevices', {
      configurable: true,
      value: { getUserMedia: vi.fn().mockResolvedValue({ getTracks: () => [track] }) },
    });
    let recorder;
    vi.stubGlobal('MediaRecorder', class {
      constructor() { this.state = 'inactive'; this.mimeType = 'audio/webm'; recorder = this; }
      start() { this.state = 'recording'; }
      stop() { this.state = 'inactive'; this.onstop?.(); }
    });
    try {
      renderConnectedJoin();
      const button = screen.getByRole('button', { name: /hold talk/i });
      fireEvent.pointerDown(button);
      await waitFor(() => expect(recorder?.state).toBe('recording'));
      recorder.ondataavailable({ data: new Blob([new Uint8Array(MAX_VOICE_AUDIO_BYTES + 1)]) });
      fireEvent.pointerUp(button);
      expect(screen.getByRole('alert')).toHaveTextContent(RECORDING_TOO_LONG_MESSAGE);
      expect(mockSocket.emit).not.toHaveBeenCalledWith('hosted:mic:stop', expect.anything());
      expect(mockSocket.emit).toHaveBeenCalledWith('hosted:turn:abort');
      expect(mockSocket.disconnect).not.toHaveBeenCalled();
      expect(track.stop).toHaveBeenCalledOnce();
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it('ignores an old oversized stop callback after a newer recording starts', async () => {
    const { MAX_VOICE_AUDIO_BYTES } = await import('../lib/audioRecorder.js');
    Object.defineProperty(navigator, 'mediaDevices', {
      configurable: true,
      value: { getUserMedia: vi.fn(async () => ({ getTracks: () => [{ stop: vi.fn() }] })) },
    });
    const recorders = [];
    vi.stubGlobal('MediaRecorder', class {
      constructor() { this.state = 'inactive'; this.mimeType = 'audio/webm'; recorders.push(this); }
      start() { this.state = 'recording'; }
      stop() { this.state = 'inactive'; }
    });
    try {
      renderConnectedJoin();
      const button = screen.getByRole('button', { name: /hold talk/i });
      fireEvent.pointerDown(button);
      await waitFor(() => expect(recorders).toHaveLength(1));
      recorders[0].ondataavailable({ data: new Blob([new Uint8Array(MAX_VOICE_AUDIO_BYTES + 1)]) });
      fireEvent.pointerUp(button);
      fireEvent.pointerDown(button);
      await waitFor(() => expect(recorders).toHaveLength(2));
      act(() => recorders[0].onstop());
      expect(mockSocket.emit).not.toHaveBeenCalledWith('hosted:turn:abort');
      expect(screen.queryByRole('alert')).not.toBeInTheDocument();
      recorders[1].ondataavailable({ data: new Blob(['new recording']) });
      fireEvent.pointerUp(button);
      act(() => recorders[1].onstop());
      await waitFor(() => expect(mockSocket.emit).toHaveBeenCalledWith('hosted:mic:stop', expect.any(Uint8Array)));
      const bytes = mockSocket.emit.mock.calls.find(([event]) => event === 'hosted:mic:stop')[1];
      expect(new TextDecoder().decode(bytes)).toBe('new recording');
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it('keeps audio chunks separate across two press and release cycles', async () => {
    const tracks = [{ stop: vi.fn() }, { stop: vi.fn() }];
    let streamIndex = 0;
    Object.defineProperty(navigator, 'mediaDevices', {
      configurable: true,
      value: { getUserMedia: vi.fn(() => {
        const track = tracks[streamIndex++];
        return Promise.resolve({ getTracks: () => [track] });
      }) },
    });
    const recorders = [];
    vi.stubGlobal('MediaRecorder', class {
      constructor() {
        this.state = 'inactive';
        this.mimeType = 'audio/webm';
        recorders.push(this);
      }
      start() { this.state = 'recording'; }
      stop() { this.state = 'inactive'; this.onstop?.(); }
    });

    renderConnectedJoin();
    const button = screen.getByRole('button', { name: /hold talk/i });
    fireEvent.pointerDown(button);
    await waitFor(() => expect(recorders).toHaveLength(1));
    recorders[0].ondataavailable({ data: new Blob(['first']) });
    fireEvent.pointerUp(button);
    await waitFor(() => expect(mockSocket.emit).toHaveBeenCalledWith('hosted:mic:stop', expect.any(Uint8Array)));

    fireEvent.pointerDown(button);
    await waitFor(() => expect(recorders).toHaveLength(2));
    recorders[1].ondataavailable({ data: new Blob(['second']) });
    fireEvent.pointerUp(button);
    await waitFor(() => expect(mockSocket.emit.mock.calls.filter(([event]) => event === 'hosted:mic:stop')).toHaveLength(2));

    const payloads = mockSocket.emit.mock.calls.filter(([event]) => event === 'hosted:mic:stop').map(([, bytes]) => new TextDecoder().decode(bytes));
    expect(payloads).toEqual(['first', 'second']);
    expect(tracks.every((track) => track.stop.mock.calls.length === 1)).toBe(true);
    vi.unstubAllGlobals();
  });

  it('discards an in-progress recording and shows the mapped message when the mic is refused', async () => {
    const track = { stop: vi.fn() };
    Object.defineProperty(navigator, 'mediaDevices', {
      configurable: true,
      value: { getUserMedia: vi.fn().mockResolvedValue({ getTracks: () => [track] }) },
    });
    let recorder;
    vi.stubGlobal('MediaRecorder', class {
      constructor() { this.state = 'inactive'; this.mimeType = 'audio/webm'; recorder = this; }
      start() { this.state = 'recording'; }
      stop() { this.state = 'inactive'; queueMicrotask(() => this.onstop?.()); }
    });

    renderConnectedJoin();
    fireEvent.pointerDown(screen.getByRole('button', { name: /hold talk/i }));
    await waitFor(() => expect(recorder?.state).toBe('recording'));
    expect(screen.getByText(/release when done/i)).toBeInTheDocument();

    act(() => { socketHandler('hosted:error')({ code: 'PROTAGONIST_ONSCREEN', message: 'raw server text' }); });

    expect(recorder.state).toBe('inactive');
    expect(track.stop).toHaveBeenCalled();
    expect(screen.queryByText(/release when done/i)).not.toBeInTheDocument();
    expect(screen.getByRole('alert')).toHaveTextContent(/protagonist is on screen/i);
    await act(async () => { await Promise.resolve(); });
    expect(mockSocket.emit).not.toHaveBeenCalledWith('hosted:mic:stop', expect.anything());
    vi.unstubAllGlobals();
  });

  it.each(['AUDIENCE_DISCONNECTED', 'PLAYBACK_NOT_DECISION', 'STORY_ENDED'])('tells the guest in words why the scene takes no answer (%s)', (code) => {
    renderConnectedJoin();
    act(() => {
      socketHandler('hosted:error')({ code, message: `Live voice conversation is not permitted: ${code}` });
    });
    expect(screen.getByRole('alert')).not.toHaveTextContent(/not permitted|_/);
  });

  it('shows the replacement reason instead of staying on Connecting when another device joins', () => {
    renderConnectedJoin();
    act(() => { socketHandler('hosted:session:replaced')({ reason: 'Another audience device joined this session.' }); });
    act(() => socketHandler('disconnect')());

    expect(screen.getByText(/Another audience device joined this session/i)).toBeInTheDocument();
    expect(screen.queryByText(/Connecting/i)).not.toBeInTheDocument();
  });

  it('falls back to the server message and re-enables input after a failed turn returns to idle', () => {
    renderConnectedJoin();

    act(() => { socketHandler('hosted:turn:phase')({ phase: 'thinking' }); });
    expect(screen.getByRole('button', { name: /hold talk/i })).toBeDisabled();
    expect(screen.getByPlaceholderText('Or type a message…')).toBeDisabled();

    act(() => {
      socketHandler('hosted:error')({ code: 'TURN_FAILED', message: 'loom read failed' });
      socketHandler('hosted:turn:phase')({ phase: 'idle' });
    });

    expect(screen.getByRole('alert')).toHaveTextContent('loom read failed');
    expect(screen.getByRole('button', { name: /hold talk/i })).not.toBeDisabled();
    expect(screen.getByPlaceholderText('Or type a message…')).not.toBeDisabled();
  });

  it('reports audience playback completion, failure, and cancellation', async () => {
    const play = vi.spyOn(HTMLMediaElement.prototype, 'play').mockResolvedValue(undefined);
    renderConnectedJoin();
    const handler = (event) => mockSocket.on.mock.calls.filter(([name]) => name === event).at(-1)?.[1];
    const audio = document.querySelector('audio');
    const audienceTurn = '22222222-2222-4222-8222-222222222222';

    await act(async () => {
      handler('hosted:turn:tts')({
        target: 'host', audio: 'QQ==', mimeType: 'audio/wav', turnId: '11111111-1111-4111-8111-111111111111',
      });
    });
    expect(mockSocket.emit).not.toHaveBeenCalledWith('hosted:speech:done', expect.anything());

    await act(async () => {
      handler('hosted:turn:tts')({ target: 'audience', audio: 'QQ==', mimeType: 'audio/wav', turnId: audienceTurn });
      await Promise.resolve();
    });
    expect(play).toHaveBeenCalled();
    await act(async () => { audio.onended(); });
    expect(mockSocket.emit).toHaveBeenCalledWith('hosted:speech:done', { turnId: audienceTurn, status: 'ended' });

    play.mockRejectedValueOnce(new Error('blocked'));
    const failedTurn = '33333333-3333-4333-8333-333333333333';
    await act(async () => {
      handler('hosted:turn:tts')({ target: 'audience', audio: 'QQ==', mimeType: 'audio/wav', turnId: failedTurn });
      await Promise.resolve();
    });
    expect(mockSocket.emit).toHaveBeenCalledWith('hosted:speech:done', { turnId: failedTurn, status: 'failed' });

    const droppedTurn = '55555555-5555-4555-8555-555555555555';
    play.mockResolvedValue(undefined);
    const pause = vi.spyOn(HTMLMediaElement.prototype, 'pause').mockImplementation(() => {});
    await act(async () => {
      handler('hosted:turn:tts')({ target: 'audience', audio: 'QQ==', mimeType: 'audio/wav', turnId: droppedTurn });
    });
    await act(async () => {
      handler('hosted:turn:phase')({ phase: 'idle', turnId: audienceTurn, reason: 'speech_timeout' });
    });
    expect(mockSocket.emit).not.toHaveBeenCalledWith('hosted:speech:done', { turnId: droppedTurn, status: 'aborted' });
    await act(async () => {
      handler('hosted:turn:phase')({ phase: 'listening', turnId: droppedTurn });
    });
    expect(mockSocket.emit).not.toHaveBeenCalledWith('hosted:speech:done', { turnId: droppedTurn, status: 'aborted' });
    await act(async () => {
      handler('hosted:turn:phase')({ phase: 'idle', turnId: droppedTurn, reason: 'speech_timeout' });
    });
    expect(pause).toHaveBeenCalled();
    expect(mockSocket.emit).toHaveBeenCalledWith('hosted:speech:done', { turnId: droppedTurn, status: 'aborted' });
    pause.mockRestore();

    const cancelledTurn = '44444444-4444-4444-8444-444444444444';
    await act(async () => {
      handler('hosted:turn:tts')({ target: 'audience', audio: 'QQ==', mimeType: 'audio/wav', turnId: cancelledTurn });
    });
    await act(async () => { handler('hosted:session:ended')({ reason: 'host_ended' }); });
    expect(mockSocket.emit).toHaveBeenCalledWith('hosted:speech:done', { turnId: cancelledTurn, status: 'aborted' });
    play.mockRestore();
  });
});
