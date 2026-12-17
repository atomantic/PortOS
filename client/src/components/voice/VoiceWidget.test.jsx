import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { act, fireEvent, render as renderWithTestingLibrary, screen, waitFor, within } from '@testing-library/react';
import { MemoryRouter, useLocation } from '../../lib/router/index.js';

// The gate, the sidebar toggle and the widget are rendered together here, the
// way Layout mounts them. Only the modules below the widget (the voice client,
// the fast path, the DOM index) and the chunk loader are replaced, so these
// tests see the real start/replay path end to end.

const ENABLED_CONFIG = {
  enabled: true,
  hotkey: 'Space',
  stt: { engine: 'whisper', language: 'en' },
  llm: { fastPath: null },
  tts: { engine: 'piper', voice: 'example-voice', rate: 1 },
};

const mocks = vi.hoisted(() => {
  const toast = vi.fn();
  toast.error = vi.fn();
  const socketHandlers = new Map();
  return {
    toast,
    events: new Map(),
    socketHandlers,
    socket: {
      on: vi.fn((event, handler) => {
        if (!socketHandlers.has(event)) socketHandlers.set(event, new Set());
        socketHandlers.get(event).add(handler);
      }),
      off: vi.fn((event, handler) => socketHandlers.get(event)?.delete(handler)),
      emit: vi.fn(),
    },
    // Stands in for the dynamic import of the widget chunk.
    loadWidget: vi.fn(),
    reloadOnceForStaleChunk: vi.fn(),
    startContinuous: vi.fn(),
    startWebSpeechCapture: vi.fn(),
    resolveTurn: vi.fn(),
    speakSynthesized: vi.fn(),
    disposeCaptureOwner: vi.fn(),
    stopContinuous: vi.fn(),
    stopCapture: vi.fn(),
    stopWebSpeechCapture: vi.fn(),
    isContinuous: vi.fn(() => false),
    interrupt: vi.fn(),
    getVoiceConfig: vi.fn(),
    setTheme: vi.fn(),
    themeId: 'kestrel-neon-day',
  };
});

vi.mock('../../services/socket', () => ({ default: mocks.socket }));
vi.mock('../../services/apiLocalLlm.js', () => ({
  getLocalLlmInstallStatus: vi.fn().mockResolvedValue({ installs: [] }),
  getConversationalGemmaSetupStatus: vi.fn().mockResolvedValue({ supported: true, llamaInstalled: false, ggufExists: false, running: false, phase: 'idle' }),
  startConversationalGemmaSetup: vi.fn(),
  cancelConversationalGemmaSetup: vi.fn(),
}));
vi.mock('../../lib/lazyWithReload', async (importOriginal) => ({
  ...(await importOriginal()),
  importWithRetry: (load) => mocks.loadWidget(load),
}));
vi.mock('../../lib/staleChunkReload', () => ({
  isStaleChunkError: (err) => err?.message === 'Failed to fetch dynamically imported module',
  reloadOnceForStaleChunk: mocks.reloadOnceForStaleChunk,
}));

vi.mock('../../services/voiceClient', () => ({
  startCapture: vi.fn(),
  stopCapture: mocks.stopCapture,
  interrupt: mocks.interrupt,
  resetConversation: vi.fn(),
  sendText: vi.fn(),
  onVoiceEvent: vi.fn((name, handler) => {
    mocks.events.set(name, handler);
    return () => mocks.events.delete(name);
  }),
  isCapturing: vi.fn(() => false),
  startContinuous: mocks.startContinuous,
  stopContinuous: mocks.stopContinuous,
  isContinuous: mocks.isContinuous,
  whenVoiceTurnAudioDrained: vi.fn(async () => true),
  whenPlaybackDrained: vi.fn(() => Promise.resolve(true)),
  getVadLevel: vi.fn(() => 0),
  prepareVoicePlayback: vi.fn(),
  webSpeechSupported: true,
  startWebSpeechCapture: mocks.startWebSpeechCapture,
  stopWebSpeechCapture: mocks.stopWebSpeechCapture,
  isWebSpeechCapturing: vi.fn(() => false),
  disposeCaptureOwner: mocks.disposeCaptureOwner,
  onProactiveSpeech: vi.fn(() => vi.fn()),
  captureVisionFrame: vi.fn(),
  imageFileToDataUrl: vi.fn(),
  attachVoiceImage: vi.fn(),
  removeVoiceImage: vi.fn(),
  sendScreenshotResult: vi.fn(),
  enableVisionCapture: vi.fn(),
  disableVisionCapture: vi.fn(),
  isVisionCaptureEnabled: vi.fn(() => false),
  getVisionStream: vi.fn(() => null),
  onVisionFrameCaptured: vi.fn(() => vi.fn()),
  onVisionCaptureEnded: vi.fn(() => vi.fn()),
  speakSynthesized: mocks.speakSynthesized,
  onVoiceOutputPrimary: vi.fn((handler) => { handler(true); return vi.fn(); }),
  claimVoiceOutput: vi.fn(),
  getVoiceVolume: vi.fn(() => 0.85),
  setVoiceVolume: vi.fn(),
  isVoiceMuted: vi.fn(() => false),
  setVoiceMuted: vi.fn(),
  onVoiceAudioPrefs: vi.fn((handler) => { handler({ volume: 0.85, muted: false }); return vi.fn(); }),
  getVoiceOutputLevel: vi.fn(() => 0),
  getVoiceOutputSpectrum: vi.fn(() => null),
  bindVoiceOutputVisualizer: vi.fn(() => vi.fn()),
}));

vi.mock('../../services/voiceFastPath', () => ({
  resolveTurn: mocks.resolveTurn,
  buildRouterSystemPrompt: vi.fn(),
  TIER: { SERVER: 'server', TRIGGER: 'trigger', NANO: 'nano' },
}));

vi.mock('../../services/browserLlm', () => ({ warmNano: vi.fn() }));
vi.mock('../../services/apiAppShell', () => ({ getPaletteManifest: vi.fn(async () => ({ nav: [] })) }));
vi.mock('../../services/apiPipeline', () => ({ listPipelineTtsVoices: vi.fn(async () => ({ voices: [] })) }));
vi.mock('../../services/apiVoice', () => ({
  getVoiceConfig: mocks.getVoiceConfig,
  listVoiceEngines: vi.fn(async () => ({ engines: [] })),
  updateVoiceConfig: vi.fn(async (patch) => ({ config: patch })),
  getVoiceLlmResidency: vi.fn(async () => ({ state: 'unloaded', runtime: 'lmstudio', model: 'qwen3:14b' })),
  preloadVoiceLlm: vi.fn(async () => ({ preloading: true })),
}));
vi.mock('../../services/apiProviders', () => ({
  getProviders: vi.fn(async () => ({
    providers: [{ id: 'lmstudio', type: 'api', name: 'LM Studio', models: ['gemma4:31b', 'qwen3:14b'] }],
  })),
  refreshProviderModels: vi.fn(async () => ({ name: 'LM Studio', models: ['gemma4:31b', 'qwen3:14b'] })),
}));
vi.mock('../../services/apiVoiceAvatar', () => ({
  fetchVoiceAvatar: vi.fn(async () => ({ supported: false })),
  changeVoiceAvatar: vi.fn(async () => ({ supported: true, installed: true, phase: 'running' })),
  streamVoiceAvatarIdle: vi.fn(async () => {}),
  fetchAvatarLibrary: vi.fn(async () => ({
    collectionId: 'avatars', collectionName: 'Avatars', avatars: [], active: 0,
    channels: Array.from({ length: 6 }, () => ({ label: '', avatar: null })),
  })),
  saveAvatarChannels: vi.fn(async ({ active }) => ({
    collectionId: 'avatars', collectionName: 'Avatars', avatars: [], active,
    channels: Array.from({ length: 6 }, (_, i) => ({ label: i === 1 ? 'Scout' : '', avatar: null })),
  })),
}));
vi.mock('../ui/Toast', () => ({ default: mocks.toast }));
vi.mock('./useVoiceUiSync', () => ({
  useVoiceUiSync: vi.fn(),
  pushUiIndexAfterAction: vi.fn(),
}));
vi.mock('../../services/uiInteract', () => ({
  doClick: vi.fn(() => ({ ok: true })),
  doFill: vi.fn(() => ({ ok: true })),
  doSelect: vi.fn(() => ({ ok: true })),
  doSetCheckbox: vi.fn(() => ({ ok: true })),
}));
vi.mock('../ThemeContext', () => ({
  useThemeContext: () => ({
    themeId: mocks.themeId,
    theme: { id: mocks.themeId, label: 'Test Theme' },
    themeList: [],
    setTheme: mocks.setTheme,
    toggleMode: vi.fn(),
  }),
}));
vi.mock('../micrographics', () => ({ MicroGlyph: () => null }));

import * as voiceWidgetModule from './VoiceWidget';
import VoiceWidgetGate, { useVoiceCallLive, useVoiceConsole } from './VoiceWidgetGate';
import VoiceToggleButton from './VoiceToggleButton';
import SidebarContext from '../SidebarContext';
import * as voiceClientMock from '../../services/voiceClient';
import { changeVoiceAvatar, fetchVoiceAvatar, saveAvatarChannels } from '../../services/apiVoiceAvatar';
import { updateVoiceConfig, preloadVoiceLlm, listVoiceEngines } from '../../services/apiVoice';
import { ENGAGE_EVENT, DISENGAGE_EVENT, END_CALL_EVENT } from '../../services/voiceVisibility';
import { REALTIME_ACTIVE_EVENT } from '../../services/voiceRealtime';
import { submitClientVoiceTurn } from '../../services/voiceTurn';

const HIDDEN_KEY = 'portos.voice.hidden';
const VISUAL_MODE_KEY = 'portos.voice.visualMode';
const settle = () => act(async () => {});
const render = (ui) => renderWithTestingLibrary(ui, { wrapper: MemoryRouter });

const expandWidget = (widget) => fireEvent.click(within(widget).getByRole('button', { name: 'Open voice controls' }));

const renderWidget = async ({ expand = true } = {}) => {
  localStorage.setItem(HIDDEN_KEY, '0');
  render(<VoiceWidgetGate><VoiceToggleButton /></VoiceWidgetGate>);
  await settle();
  const widget = await screen.findByRole('complementary', { name: 'Voice assistant' });
  if (expand) {
    expandWidget(widget);
    await settle();
  }
  return widget;
};

beforeEach(() => {
  vi.clearAllMocks();
  vi.spyOn(window, 'matchMedia').mockReturnValue(Object.assign(new EventTarget(), { matches: false }));
  localStorage.clear();
  mocks.events.clear();
  mocks.socketHandlers.clear();
  // Exercise the real widget without charging Vite's first transform to the UI wait.
  mocks.loadWidget.mockResolvedValue(voiceWidgetModule);
  mocks.reloadOnceForStaleChunk.mockResolvedValue(false);
  mocks.startContinuous.mockResolvedValue(undefined);
  mocks.stopContinuous.mockResolvedValue(undefined);
  mocks.stopCapture.mockResolvedValue(null);
  mocks.speakSynthesized.mockResolvedValue(undefined);
  mocks.isContinuous.mockReturnValue(false);
  mocks.getVoiceConfig.mockResolvedValue(ENABLED_CONFIG);
});

afterEach(() => {
  vi.mocked(window.matchMedia).mockRestore();
});

describe('VoiceWidget screen vision', () => {
  it('clears the vision toggle and preview when a realtime call takes over', async () => {
    const ui = within(await renderWidget());
    voiceClientMock.enableVisionCapture.mockResolvedValueOnce(true);
    const visionButton = ui.getByRole('button', { name: 'Screen vision for voice' });
    await act(async () => {
      fireEvent.click(visionButton);
    });
    expect(visionButton).toHaveAttribute('aria-pressed', 'true');
    expect(ui.getByRole('button', { name: /Screen vision active/ })).toBeInTheDocument();

    act(() => {
      window.dispatchEvent(new CustomEvent(REALTIME_ACTIVE_EVENT, { detail: { active: true, connecting: false } }));
    });

    expect(voiceClientMock.disableVisionCapture).toHaveBeenCalledOnce();
    expect(ui.getByRole('button', { name: 'Screen vision for voice' })).toHaveAttribute('aria-pressed', 'false');
    expect(ui.queryByRole('button', { name: /Screen vision active/ })).not.toBeInTheDocument();
  });
});

describe('VoiceWidget accessibility', () => {
  it('is a labelled landmark with status regions and typed buttons', async () => {
    const widget = await renderWidget();
    expect(widget.tagName).toBe('ASIDE');
    expect(within(widget).getAllByRole('status').length).toBeGreaterThan(0);
    for (const b of widget.querySelectorAll('button')) {
      expect(b.getAttribute('type'), b.getAttribute('aria-label') || b.textContent).toBeTruthy();
    }
  });

  it('exposes toggle states and omits the speaker button while this tab already owns output', async () => {
    const widget = await renderWidget();
    expect(within(widget).queryByRole('button', { name: /speaker/i })).not.toBeInTheDocument();
    expect(within(widget).getByRole('button', { name: /^(hands-free|push-to-talk)$/ })).toHaveAttribute('aria-pressed');
    const talk = within(widget).getByRole('button', { name: 'Start hands-free listening' });
    expect(talk).toHaveAttribute('aria-pressed', 'false');
    expect(talk.innerHTML).not.toContain('writing-mode:vertical-rl');
  });

  it('shows the agent name above the avatar, keeps transcript only in the transmission log, and omits redundant LCD header badges', async () => {
    mocks.getVoiceConfig.mockResolvedValue({
      ...ENABLED_CONFIG,
      stt: { engine: 'web-speech', language: 'en' },
      llm: { provider: 'lmstudio', model: 'gemma4:31b', personality: { name: 'Alba' }, fastPath: null },
    });
    const widget = await renderWidget();
    const ui = within(widget);
    expect(ui.getByText('CH1 · Alba')).toBeInTheDocument();
    expect(ui.queryByText(/AVATAR LIVE|PORTRAIT/i)).not.toBeInTheDocument();
    expect(ui.queryByText('WEB')).not.toBeInTheDocument();
    expect(ui.queryByText('PT-01')).not.toBeInTheDocument();
    expect(ui.getByText('example-voice')).toBeInTheDocument();

    act(() => mocks.events.get('voice:llm:delta')?.({ turnId: 'agent-name-turn', delta: 'Unique reply line' }));
    // Transcript appears once, inside the transmission log — not duplicated on top of the avatar.
    expect(ui.getAllByText('Unique reply line')).toHaveLength(1);
    expect(ui.getByRole('log')).toHaveTextContent('Unique reply line');
  });

  it.each(['full', 'compact'])('attaches source cards to the matching assistant turn and navigates in %s mode', async (mode) => {
    localStorage.setItem(VISUAL_MODE_KEY, mode);
    const Location = () => {
      const { pathname, search } = useLocation();
      return <output aria-label="Current location">{pathname}{search}</output>;
    };
    localStorage.setItem(HIDDEN_KEY, '0');
    render(<><VoiceWidgetGate><VoiceToggleButton /></VoiceWidgetGate><Location /></>);
    const widget = await screen.findByRole('complementary', { name: 'Voice assistant' });
    expandWidget(widget);
    await settle();
    const receive = (event, data) => mocks.events.get(event)?.(data);
    const goal = { id: 'goal-1', kind: 'goal', title: 'Example goal', href: '/goals/list/goal-1' };
    const capture = { id: 'inbox-1', kind: 'brain_inbox', title: 'Example capture', href: '/brain/inbox?item=inbox-1' };
    const project = { id: 'project-1', kind: 'brain_record', title: 'Example project', href: '/brain/memory/projects/project-1' };

    // Turn ids are unique per server turn, so each mode names its own.
    const previous = `${mode}-previous`;
    const current = `${mode}-current`;
    act(() => {
      receive('voice:transcript', { turnId: previous, text: 'Hello' });
      receive('voice:llm:delta', { turnId: previous, delta: 'Hello back.' });
      receive('voice:transcript', { turnId: current, text: 'Look up my notes' });
      receive('voice:tool', { turnId: previous, sourceCards: [{ ...goal, title: 'Stale goal' }] });
      receive('voice:tool', { turnId: current, sourceCards: [goal, { ...goal, href: '//example.com' }] });
    });
    const log = within(widget).getByRole('log');
    expect(within(log).queryByRole('link')).not.toBeInTheDocument();
    act(() => {
      receive('voice:idle', { turnId: previous, reason: 'turn-complete' });
      receive('voice:llm:delta', { turnId: previous, delta: 'Late text' });
      receive('voice:llm:delta', { turnId: current, delta: 'I found some sources.' });
      receive('voice:tool', { turnId: current, sourceCards: [goal, capture, project] });
      receive('voice:tool', { turnId: current, sourceCards: [{ ...goal, id: 'goal-2', href: '/goals/list/goal-2' }] });
    });

    const links = within(log).getAllByRole('link');
    expect(links.map(link => link.textContent)).toEqual(['Example goal', 'Example capture', 'Example project']);
    expect(links[0].closest('ul').parentElement).toHaveTextContent('I found some sources.');
    expect(log).not.toHaveTextContent('Late text');
    fireEvent.click(links[1]);
    expect(screen.getByLabelText('Current location')).toHaveTextContent('/brain/inbox?item=inbox-1');
  });

  it.each(['full', 'compact'])('uses listening labels for Web Speech in %s mode', async (mode) => {
    localStorage.setItem(VISUAL_MODE_KEY, mode);
    mocks.getVoiceConfig.mockResolvedValue({
      ...ENABLED_CONFIG,
      stt: { engine: 'web-speech', language: 'en' },
    });
    const ui = within(await renderWidget());
    const mic = ui.getByRole('button', { name: 'Start listening' });
    expect(mic).toHaveAttribute('title', 'Click or press Space to listen');

    fireEvent.click(mic);

    expect(mocks.startWebSpeechCapture).toHaveBeenCalledTimes(1);
    const stop = ui.getByRole('button', { name: 'Stop listening' });
    expect(stop).toHaveAttribute('title', 'Click or press Space to stop listening');

    voiceClientMock.isWebSpeechCapturing.mockReturnValueOnce(true);
    fireEvent.click(stop);
    expect(mocks.stopWebSpeechCapture).toHaveBeenCalledTimes(1);
    expect(ui.getByRole('button', { name: 'Start listening' })).toBeInTheDocument();
  });

  it.each(['full', 'compact'])('prepares playback before sending text or opening the mic in %s mode', async (mode) => {
    localStorage.setItem(VISUAL_MODE_KEY, mode);
    const ui = within(await renderWidget());
    const { prepareVoicePlayback, sendText, startContinuous } = voiceClientMock;
    expect(prepareVoicePlayback).not.toHaveBeenCalled();

    fireEvent.change(ui.getByRole('textbox', { name: 'Message to the voice assistant' }), { target: { value: 'Hello' } });
    fireEvent.click(ui.getByRole('button', { name: 'Send text' }));
    expect(sendText).toHaveBeenCalledWith('Hello');
    expect(prepareVoicePlayback).toHaveBeenCalledTimes(1);
    expect(prepareVoicePlayback.mock.invocationCallOrder[0]).toBeLessThan(sendText.mock.invocationCallOrder[0]);

    fireEvent.click(ui.getByRole('button', { name: 'Start hands-free listening' }));
    expect(startContinuous).toHaveBeenCalledTimes(1);
    expect(prepareVoicePlayback).toHaveBeenCalledTimes(2);
    expect(prepareVoicePlayback.mock.invocationCallOrder[1]).toBeLessThan(startContinuous.mock.invocationCallOrder[0]);
    await settle();
  });

  it('prepares playback before opening push-to-talk from the global hotkey', async () => {
    localStorage.setItem('portos.voice.handsFree', '0');
    const { prepareVoicePlayback, startCapture } = voiceClientMock;
    startCapture.mockResolvedValueOnce(undefined);
    const widget = await renderWidget({ expand: false });
    expect(prepareVoicePlayback).not.toHaveBeenCalled();

    fireEvent.keyDown(document.body, { code: 'Space', key: ' ' });

    expect(startCapture).toHaveBeenCalledTimes(1);
    expect(prepareVoicePlayback).toHaveBeenCalledTimes(1);
    expect(prepareVoicePlayback.mock.invocationCallOrder[0]).toBeLessThan(startCapture.mock.invocationCallOrder[0]);
    expandWidget(widget);
    await settle();
    expect(within(widget).getByRole('button', { name: 'Send voice message' }))
      .toHaveAttribute('title', 'Click or press Space to send');
  });

  it('prepares playback synchronously on post-mount engage event before starting capture', async () => {
    const { prepareVoicePlayback, startContinuous } = voiceClientMock;
    await renderWidget({ expand: false });
    expect(prepareVoicePlayback).not.toHaveBeenCalled();

    act(() => { window.dispatchEvent(new Event(ENGAGE_EVENT)); });

    expect(prepareVoicePlayback).toHaveBeenCalledTimes(1);
    expect(startContinuous).toHaveBeenCalledTimes(1);
    expect(prepareVoicePlayback.mock.invocationCallOrder[0]).toBeLessThan(startContinuous.mock.invocationCallOrder[0]);
    await settle();
  });

  it('lets the floating handset claim voice output from another tab', async () => {
    voiceClientMock.onVoiceOutputPrimary.mockImplementationOnce((handler) => {
      handler(false);
      return vi.fn();
    });
    const widget = await renderWidget();
    const speaker = within(widget).getByRole('button', { name: 'claim speaker' });
    expect(speaker).toHaveAttribute('aria-pressed', 'false');

    fireEvent.click(speaker);
    expect(voiceClientMock.claimVoiceOutput).toHaveBeenCalledTimes(1);
  });

  it('announces finalized turns in a log and wires the collapse disclosure', async () => {
    const widget = await renderWidget();
    fireEvent.change(within(widget).getByLabelText('Message to the voice assistant'), { target: { value: 'hello there' } });
    fireEvent.click(within(widget).getByRole('button', { name: 'Send text' }));
    const log = await within(widget).findByRole('log');
    expect(log).toHaveAttribute('aria-live', 'polite');
    const collapse = within(widget).getByRole('button', { name: 'Hide conversation' });
    expect(collapse).toHaveAttribute('aria-expanded', 'true');
    const panelId = collapse.getAttribute('aria-controls');
    expect(widget.querySelector('[id="' + panelId + '"]')).not.toBeNull();
    fireEvent.click(collapse);
    const expand = within(widget).getByRole('button', { name: 'Show conversation' });
    expect(expand).toHaveAttribute('aria-expanded', 'false');
    expect(expand).not.toHaveAttribute('aria-controls');
  });

  it('keeps the mic state when the controls are minimized and restored', async () => {
    const widget = await renderWidget({ expand: false });
    const restore = () => fireEvent.click(within(widget).getByRole('button', { name: 'Open voice controls' }));
    const minimize = () => fireEvent.click(within(widget).getByRole('button', { name: 'Minimize voice controls' }));

    restore();
    await settle();
    minimize();
    await settle();
    restore();
    await settle();
    expect(mocks.startContinuous).not.toHaveBeenCalled();

    mocks.isContinuous.mockReturnValue(true);
    minimize();
    await settle();
    restore();
    await settle();
    expect(mocks.stopContinuous).not.toHaveBeenCalled();
  });

  it('moves focus on expand, minimize and hide instead of dropping to body', async () => {
    const widget = await renderWidget({ expand: false });
    expandWidget(widget);
    await settle();
    expect(document.activeElement).toBe(within(widget).getByLabelText('Message to the voice assistant'));

    fireEvent.click(within(widget).getByRole('button', { name: 'Minimize voice controls' }));
    await settle();
    expect(document.activeElement).toBe(within(widget).getByRole('button', { name: 'Open voice controls' }));

    fireEvent.click(within(widget).getAllByRole('button', { name: 'Hide voice widget' })[0]);
    await waitFor(() => expect(screen.queryByRole('complementary')).toBeNull());
    expect(document.activeElement).toBe(screen.getByRole('button', { name: 'Engage voice agent controls' }));
  });
});

describe('VoiceWidget async lifecycle', () => {
  it('does not send typed text when it unmounts during the fast path', async () => {
    mocks.getVoiceConfig.mockResolvedValue({ ...ENABLED_CONFIG, llm: { fastPath: { enabled: true } } });
    let finish;
    mocks.resolveTurn.mockReturnValue(new Promise((r) => { finish = r; }));
    localStorage.setItem(HIDDEN_KEY, '0');
    const { unmount } = render(<VoiceWidgetGate><VoiceToggleButton /></VoiceWidgetGate>);
    await settle();
    const widget = await screen.findByRole('complementary', { name: 'Voice assistant' });
    expandWidget(widget);
    fireEvent.change(within(widget).getByLabelText('Message to the voice assistant'), { target: { value: 'hello' } });
    fireEvent.click(within(widget).getByRole('button', { name: 'Send text' }));
    await settle();
    expect(mocks.resolveTurn).toHaveBeenCalled();
    unmount();
    await act(async () => { finish(null); });
    expect(voiceClientMock.sendText).not.toHaveBeenCalled();
  });

  it('does not reopen the mic when disengage lands while engage awaits the in-flight cancel', async () => {
    await renderWidget();
    let releaseStop;
    mocks.isContinuous.mockReturnValue(true);
    mocks.stopContinuous.mockReturnValue(new Promise((r) => { releaseStop = r; }));
    mocks.startContinuous.mockClear();
    voiceClientMock.startCapture.mockClear();
    mocks.startWebSpeechCapture.mockClear();
    act(() => { window.dispatchEvent(new Event(DISENGAGE_EVENT)); });
    act(() => { window.dispatchEvent(new Event(ENGAGE_EVENT)); });
    act(() => { window.dispatchEvent(new Event(DISENGAGE_EVENT)); });
    mocks.isContinuous.mockReturnValue(false);
    await act(async () => { releaseStop(); });
    await settle();
    expect(mocks.startContinuous).not.toHaveBeenCalled();
    expect(voiceClientMock.startCapture).not.toHaveBeenCalled();
    expect(mocks.startWebSpeechCapture).not.toHaveBeenCalled();
  });

  it('serializes a rapid re-engage behind hideWidget mic teardown', async () => {
    const widget = await renderWidget();
    let releaseStop;
    mocks.isContinuous.mockReturnValue(true);
    mocks.stopContinuous.mockReturnValue(new Promise((r) => { releaseStop = r; }));
    mocks.startContinuous.mockClear();

    fireEvent.click(within(widget).getAllByRole('button', { name: 'Hide voice widget' })[0]);
    act(() => { window.dispatchEvent(new Event(ENGAGE_EVENT)); });
    await settle();
    expect(mocks.startContinuous).not.toHaveBeenCalled();

    mocks.isContinuous.mockReturnValue(false);
    await act(async () => { releaseStop(); });
    await settle();
    expect(mocks.startContinuous).toHaveBeenCalledTimes(1);
    expect(screen.getByRole('complementary', { name: 'Voice assistant' })).toBeInTheDocument();
    expect(localStorage.getItem(HIDDEN_KEY)).toBe('0');
  });

  it('stops an active continuous capture on disengage even after sttEngine switches to web-speech', async () => {
    await renderWidget();
    mocks.isContinuous.mockReturnValue(true);
    act(() => {
      for (const handler of [...(mocks.socketHandlers.get('voice:config:changed') || [])]) {
        handler({ sttEngine: 'web-speech' });
      }
    });
    await settle();

    act(() => { window.dispatchEvent(new Event(DISENGAGE_EVENT)); });
    await settle();
    expect(mocks.stopContinuous).toHaveBeenCalledTimes(1);
    expect(mocks.interrupt).toHaveBeenCalled();
  });

  it('keeps engage waiting until all overlapping cancellations settle', async () => {
    await renderWidget();
    let releaseFirstStop;
    mocks.isContinuous.mockReturnValue(true);
    mocks.stopContinuous.mockReturnValueOnce(new Promise((r) => { releaseFirstStop = r; }));
    mocks.startContinuous.mockClear();

    // First disengage starts an async continuous-capture teardown.
    act(() => { window.dispatchEvent(new Event(DISENGAGE_EVENT)); });
    // Second disengage lands after isContinuous flipped false, so its teardown settles immediately.
    mocks.isContinuous.mockReturnValue(false);
    act(() => { window.dispatchEvent(new Event(DISENGAGE_EVENT)); });
    await settle();

    // Re-engage must still wait for the first teardown rather than starting early.
    act(() => { window.dispatchEvent(new Event(ENGAGE_EVENT)); });
    await settle();
    expect(mocks.startContinuous).not.toHaveBeenCalled();

    await act(async () => { releaseFirstStop(); });
    await settle();
    expect(mocks.startContinuous).toHaveBeenCalledTimes(1);
  });

  it('drops a superseded fast-path turn when a newer typed message is sent', async () => {
    mocks.getVoiceConfig.mockResolvedValue({ ...ENABLED_CONFIG, llm: { fastPath: { enabled: true } } });
    let resolveFirst;
    let resolveSecond;
    mocks.resolveTurn
      .mockReturnValueOnce(new Promise((r) => { resolveFirst = r; }))
      .mockReturnValueOnce(new Promise((r) => { resolveSecond = r; }));
    const widget = await renderWidget();
    const input = within(widget).getByLabelText('Message to the voice assistant');
    const sendBtn = within(widget).getByRole('button', { name: 'Send text' });

    fireEvent.change(input, { target: { value: 'first question' } });
    fireEvent.click(sendBtn);
    await settle();

    fireEvent.change(input, { target: { value: 'second question' } });
    fireEvent.click(sendBtn);
    await settle();

    await act(async () => { resolveSecond({ tier: 'server' }); });
    await act(async () => { resolveFirst({ tier: 'server' }); });
    expect(voiceClientMock.sendText).toHaveBeenCalledTimes(1);
    expect(voiceClientMock.sendText).toHaveBeenCalledWith('second question');
  });

  it('cancels an in-flight fast-path turn on disengage so it neither speaks nor sends to server', async () => {
    mocks.getVoiceConfig.mockResolvedValue({ ...ENABLED_CONFIG, llm: { fastPath: { enabled: true } } });
    let resolveFastPath;
    mocks.resolveTurn.mockReturnValueOnce(new Promise((r) => { resolveFastPath = r; }));
    const widget = await renderWidget();
    fireEvent.change(within(widget).getByLabelText('Message to the voice assistant'), { target: { value: 'cancel me' } });
    fireEvent.click(within(widget).getByRole('button', { name: 'Send text' }));
    await settle();

    act(() => { window.dispatchEvent(new Event(DISENGAGE_EVENT)); });
    await settle();

    await act(async () => { resolveFastPath({ tier: 'nano', reply: 'stale reply' }); });
    expect(mocks.speakSynthesized).not.toHaveBeenCalled();
    expect(voiceClientMock.sendText).not.toHaveBeenCalled();
  });

  it('does not let a stale voice:idle audio drain clobber a newer turn thinking stage', async () => {
    let resolveDrain;
    voiceClientMock.whenVoiceTurnAudioDrained.mockReturnValueOnce(new Promise((r) => { resolveDrain = r; }));
    const widget = await renderWidget();
    const ui = within(widget);

    // Prior turn finishes sending audio and awaits local playback drain.
    act(() => mocks.events.get('voice:transcript')?.({ turnId: 'drain-old-turn', text: 'old question', source: 'voice' }));
    act(() => mocks.events.get('voice:tts:audio')?.({ turnId: 'drain-old-turn', sentence: 'old reply' }));
    act(() => mocks.events.get('voice:idle')?.({ turnId: 'drain-old-turn', reason: 'turn-complete' }));
    await settle();

    // User starts a new turn before the prior turn's drain promise settles.
    fireEvent.change(ui.getByLabelText('Message to the voice assistant'), { target: { value: 'new question' } });
    fireEvent.click(ui.getByRole('button', { name: 'Send text' }));
    await settle();
    expect(ui.getByText('Thinking', { selector: '[role="status"]' })).toBeInTheDocument();

    // Prior turn's drain resolves (e.g. because cancelVoicePlayback drained the queue);
    // it must NOT reset the new turn's Thinking stage back to Standby.
    await act(async () => { resolveDrain(true); });
    await settle();
    expect(ui.getByText('Thinking', { selector: '[role="status"]' })).toBeInTheDocument();
  });

  it('does not let a delayed voice:transcript echo invalidate a newer turn fast-path lookup', async () => {
    mocks.getVoiceConfig.mockResolvedValue({ ...ENABLED_CONFIG, llm: { fastPath: { enabled: true } } });
    let resolveSecond;
    mocks.resolveTurn.mockReturnValueOnce(new Promise((r) => { resolveSecond = r; }));
    const widget = await renderWidget();
    const ui = within(widget);

    fireEvent.change(ui.getByLabelText('Message to the voice assistant'), { target: { value: 'newer question' } });
    fireEvent.click(ui.getByRole('button', { name: 'Send text' }));
    await settle();

    // Delayed text echo from an earlier server-routed turn arrives while the newer fast path is in flight.
    act(() => mocks.events.get('voice:transcript')?.({ turnId: 'echo-earlier-turn', text: 'earlier question', source: 'text' }));
    await settle();

    await act(async () => { resolveSecond({ tier: 'server' }); });
    expect(voiceClientMock.sendText).toHaveBeenCalledTimes(1);
    expect(voiceClientMock.sendText).toHaveBeenCalledWith('newer question');
  });

  it('discards an earlier pending typed fast-path lookup when a new server-transcribed voice turn starts', async () => {
    mocks.getVoiceConfig.mockResolvedValue({ ...ENABLED_CONFIG, llm: { fastPath: { enabled: true } } });
    let resolveTyped;
    mocks.resolveTurn.mockReturnValueOnce(new Promise((r) => { resolveTyped = r; }));
    const widget = await renderWidget();
    const ui = within(widget);

    fireEvent.change(ui.getByLabelText('Message to the voice assistant'), { target: { value: 'older typed question' } });
    fireEvent.click(ui.getByRole('button', { name: 'Send text' }));
    await settle();

    // A genuinely new server-transcribed voice turn starts while the typed fast path is still pending.
    act(() => mocks.events.get('voice:transcript')?.({ turnId: 'spoken-new-turn', text: 'spoken question', source: 'voice' }));
    await settle();

    await act(async () => { resolveTyped({ tier: 'nano', reply: 'stale fast reply' }); });
    expect(mocks.speakSynthesized).not.toHaveBeenCalled();
    expect(voiceClientMock.sendText).not.toHaveBeenCalled();
  });

  it.each([
    ['with its turn id', { turnId: 'idle-old-turn' }],
    ['from an older server without a turn id', {}],
  ])('ignores an older turn voice:idle %s delivered after a newer typed turn has already started', async (_case, idleTurn) => {
    const widget = await renderWidget();
    const ui = within(widget);

    // Prior server turn is active.
    act(() => mocks.events.get('voice:transcript')?.({ turnId: 'idle-old-turn', text: 'old turn', source: 'voice' }));
    await settle();

    // User starts a new typed turn before the prior turn's voice:idle arrives.
    fireEvent.change(ui.getByLabelText('Message to the voice assistant'), { target: { value: 'new typed turn' } });
    fireEvent.click(ui.getByRole('button', { name: 'Send text' }));
    await settle();
    expect(ui.getByText('Thinking', { selector: '[role="status"]' })).toBeInTheDocument();

    // Delayed voice:idle from the older turn arrives after the newer turn started.
    act(() => mocks.events.get('voice:idle')?.({ ...idleTurn, reason: 'turn-complete' }));
    await settle();
    expect(ui.getByText('Thinking', { selector: '[role="status"]' })).toBeInTheDocument();
  });

  it('ignores an older turn\'s reply, audio and idle that arrive after the newer turn\'s transcript', async () => {
    const widget = await renderWidget();
    const ui = within(widget);
    const receive = (event, data) => act(() => mocks.events.get(event)?.(data));

    receive('voice:transcript', { turnId: 'order-turn-a', text: 'first question', source: 'voice' });
    receive('voice:transcript', { turnId: 'order-turn-b', text: 'second question', source: 'voice' });
    receive('voice:llm:delta', { turnId: 'order-turn-a', delta: 'Stale answer' });
    receive('voice:tts:audio', { turnId: 'order-turn-a', sentence: 'Stale answer' });
    receive('voice:idle', { turnId: 'order-turn-a', reason: 'turn-complete' });
    receive('voice:error', { turnId: 'order-turn-a', stage: 'llm', message: 'Stale failure' });
    await settle();

    expect(ui.getByRole('log')).not.toHaveTextContent('Stale answer');
    expect(ui.getByText('Thinking', { selector: '[role="status"]' })).toBeInTheDocument();
    expect(mocks.toast.error).not.toHaveBeenCalled();

    receive('voice:llm:delta', { turnId: 'order-turn-b', delta: 'Fresh answer' });
    receive('voice:tts:audio', { turnId: 'order-turn-b', sentence: 'Fresh answer' });
    receive('voice:idle', { turnId: 'order-turn-b', reason: 'turn-complete' });
    await settle();
    expect(ui.getByRole('log')).toHaveTextContent('Fresh answer');
    expect(ui.getByText('Standby', { selector: '[role="status"]' })).toBeInTheDocument();
  });

  it('ignores a replaced request\'s first events and UI actions while the newer typed turn resolves locally', async () => {
    mocks.getVoiceConfig.mockResolvedValue({ ...ENABLED_CONFIG, llm: { fastPath: { enabled: true } } });
    let resolveFastPath;
    mocks.resolveTurn.mockReturnValueOnce(new Promise((r) => { resolveFastPath = r; }));
    const Location = () => <output aria-label="Current location">{useLocation().pathname}</output>;
    localStorage.setItem(HIDDEN_KEY, '0');
    render(<><VoiceWidgetGate><VoiceToggleButton /></VoiceWidgetGate><Location /></>);
    const widget = await screen.findByRole('complementary', { name: 'Voice assistant' });
    expandWidget(widget);
    await settle();
    const ui = within(widget);
    const receive = (event, data) => act(() => mocks.events.get(event)?.(data));

    // An earlier request was submitted; none of its events has arrived yet.
    const earlier = submitClientVoiceTurn();
    fireEvent.change(ui.getByLabelText('Message to the voice assistant'), { target: { value: 'newer question' } });
    fireEvent.click(ui.getByRole('button', { name: 'Send text' }));
    await settle();

    receive('voice:transcript', { turnId: earlier, text: 'earlier question', source: 'voice' });
    receive('voice:navigate', { turnId: earlier, path: '/replaced-turn-page' });
    receive('voice:llm:delta', { turnId: earlier, delta: 'Stale reply' });
    receive('voice:idle', { turnId: earlier, reason: 'turn-complete' });
    await settle();
    expect(screen.getByLabelText('Current location')).not.toHaveTextContent('/replaced-turn-page');
    expect(ui.getByRole('log')).not.toHaveTextContent('Stale reply');
    expect(ui.getByRole('log')).not.toHaveTextContent('earlier question');
    expect(ui.getByText('Thinking', { selector: '[role="status"]' })).toBeInTheDocument();

    // A navigation that is not part of any turn still applies.
    receive('voice:navigate', { path: '/untied-page' });
    await settle();
    expect(screen.getByLabelText('Current location')).toHaveTextContent('/untied-page');
    await act(async () => { resolveFastPath({ tier: 'server' }); });
    expect(voiceClientMock.sendText).toHaveBeenCalledWith('newer question');
  });

  it('drops a pending typed fast-path lookup once a hands-free utterance is submitted', async () => {
    mocks.getVoiceConfig.mockResolvedValue({ ...ENABLED_CONFIG, llm: { fastPath: { enabled: true } } });
    let resolveTyped;
    mocks.resolveTurn.mockReturnValueOnce(new Promise((r) => { resolveTyped = r; }));
    const ui = within(await renderWidget());
    fireEvent.click(ui.getByRole('button', { name: 'Start hands-free listening' }));
    await settle();
    const [{ onSubmit }] = mocks.startContinuous.mock.calls.at(-1);

    fireEvent.change(ui.getByLabelText('Message to the voice assistant'), { target: { value: 'typed question' } });
    fireEvent.click(ui.getByRole('button', { name: 'Send text' }));
    await settle();
    act(() => onSubmit({ submitted: true, peak: 0.5 }));

    await act(async () => { resolveTyped({ tier: 'nano', reply: 'stale fast reply' }); });
    expect(mocks.speakSynthesized).not.toHaveBeenCalled();
    expect(mocks.interrupt).not.toHaveBeenCalled();
    expect(voiceClientMock.sendText).not.toHaveBeenCalled();
  });

  it('shows a failed turn\'s error when the server names a turn the widget has not seen yet', async () => {
    const widget = await renderWidget();
    const ui = within(widget);
    fireEvent.change(ui.getByLabelText('Message to the voice assistant'), { target: { value: 'unheard question' } });
    fireEvent.click(ui.getByRole('button', { name: 'Send text' }));
    await settle();

    act(() => mocks.events.get('voice:error')?.({ turnId: 'failed-new-turn', stage: 'text', message: 'Transcription failed' }));
    act(() => mocks.events.get('voice:idle')?.({ turnId: 'failed-new-turn', reason: 'error' }));
    await settle();
    expect(mocks.toast.error).toHaveBeenCalledWith('Voice: Transcription failed');
    expect(ui.getByText('Standby', { selector: '[role="status"]' })).toBeInTheDocument();
  });

  it('rests in hands-free after a fast-path turn while the hands-free mic is live', async () => {
    mocks.getVoiceConfig.mockResolvedValue({ ...ENABLED_CONFIG, llm: { fastPath: { enabled: true } } });
    mocks.resolveTurn.mockResolvedValueOnce({ tier: 'nano', reply: 'Local reply.' });
    mocks.isContinuous.mockReturnValue(true);
    const widget = await renderWidget();
    const ui = within(widget);

    fireEvent.change(ui.getByLabelText('Message to the voice assistant'), { target: { value: 'quick question' } });
    fireEvent.click(ui.getByRole('button', { name: 'Send text' }));
    await settle();

    expect(mocks.speakSynthesized).toHaveBeenCalledWith('Local reply.', expect.anything());
    expect(voiceClientMock.sendText).not.toHaveBeenCalled();
    await waitFor(() => expect(ui.getByText('Mic open', { selector: '[role="status"]' })).toBeInTheDocument());
  });
});

describe('Voice Call console', () => {
  function ConsoleHost() {
    const ref = useVoiceConsole();
    return <main ref={ref} />;
  }

  it.each(['minimize', 'hide'])('keeps the microphone open when asked to %s on the call console', async (action) => {
    localStorage.setItem(HIDDEN_KEY, '0');
    localStorage.setItem(VISUAL_MODE_KEY, 'full');
    mocks.getVoiceConfig.mockResolvedValue({
      ...ENABLED_CONFIG,
      stt: { engine: 'web-speech', language: 'en' },
      llm: { fastPath: { enabled: true, triggers: true } },
    });
    mocks.resolveTurn.mockResolvedValueOnce({ tier: 'trigger', kind: 'transceiver', action });
    render(<VoiceWidgetGate><ConsoleHost /></VoiceWidgetGate>);
    const ui = within(await screen.findByRole('region', { name: 'PortOS call console' }));
    fireEvent.click(ui.getByRole('button', { name: 'Open mic' }));
    const { onFinal, routeFinal } = mocks.startWebSpeechCapture.mock.lastCall[0];
    voiceClientMock.isWebSpeechCapturing.mockReturnValue(true);
    try {
      const text = `${action} the transceiver`;
      await act(async () => {
        onFinal(text);
        await routeFinal(text);
        mocks.events.get('voice:transceiver')?.({ action });
      });
      expect(ui.getByRole('log')).toHaveTextContent('Minimize and hide only apply to the floating voice widget.');
      expect(mocks.speakSynthesized).not.toHaveBeenCalled();
      expect(voiceClientMock.sendText).not.toHaveBeenCalled();
      expect(mocks.stopWebSpeechCapture).not.toHaveBeenCalled();
      expect(mocks.interrupt).not.toHaveBeenCalled();
      expect(mocks.toast).not.toHaveBeenCalled();
      expect(localStorage.getItem(HIDDEN_KEY)).toBe('0');
      expect(localStorage.getItem(VISUAL_MODE_KEY)).toBe('full');
    } finally {
      voiceClientMock.isWebSpeechCapturing.mockReturnValue(false);
    }
  });

  it('opens microphone only on request, uses the existing turn and transcript, and ends cleanly', async () => {
    localStorage.setItem(HIDDEN_KEY, '1');
    localStorage.setItem('portos.voice.handsFree', '1');
    const { rerender } = render(<VoiceWidgetGate><ConsoleHost /></VoiceWidgetGate>);
    const consoleView = await screen.findByRole('region', { name: 'PortOS call console' });
    await settle();
    const ui = within(consoleView);
    const videoTab = ui.getByRole('button', { name: /Video feed/ });
    const brainTab = ui.getByRole('button', { name: /Voice brain/ });
    const channelsTab = ui.getByRole('button', { name: /Channels/ });
    expect(videoTab).toHaveAttribute('aria-expanded', 'true');
    expect(videoTab).toHaveAttribute('aria-controls', 'station-panel-video');
    expect(consoleView.querySelector('#station-panel-video')).not.toBeNull();
    expect(brainTab).toHaveAttribute('aria-expanded', 'false');
    expect(brainTab).not.toHaveAttribute('aria-controls');
    expect(channelsTab).toHaveAttribute('aria-expanded', 'false');
    expect(channelsTab).not.toHaveAttribute('aria-controls');
    expect(ui.getByRole('heading', { level: 2, name: /Avatar setup|AvatarForcing live/ })).toBeInTheDocument();

    expect(voiceClientMock.startContinuous).not.toHaveBeenCalled();
    expect(voiceClientMock.prepareVoicePlayback).not.toHaveBeenCalled();
    fireEvent.click(ui.getByRole('button', { name: 'Open mic' }));
    expect(voiceClientMock.prepareVoicePlayback).toHaveBeenCalledTimes(1);
    expect(voiceClientMock.startContinuous).toHaveBeenCalledTimes(1);
    expect(ui.getByText('Mic open', { selector: '[role="status"]' })).toBeInTheDocument();

    fireEvent.change(ui.getByRole('textbox', { name: 'Message to the voice assistant' }), { target: { value: 'Hello' } });
    fireEvent.click(ui.getByRole('button', { name: 'Send text' }));
    expect(voiceClientMock.sendText).toHaveBeenCalledWith('Hello');
    expect(voiceClientMock.prepareVoicePlayback).toHaveBeenCalledTimes(2);
    expect(await ui.findByRole('button', { name: /Voice brain.*not loaded/ })).toBeInTheDocument();
    // A cold model reads as a load, not as thinking, until its first token.
    act(() => mocks.events.get('voice:llm:loading')?.({ turnId: 'console-turn', model: 'qwen3:14b' }));
    expect(ui.getByText('Loading model', { selector: '[role="status"]' })).toBeInTheDocument();
    expect(ui.getByRole('button', { name: /Voice brain.*loading/ })).toBeInTheDocument();
    act(() => mocks.events.get('voice:llm:delta')?.({ turnId: 'console-turn', delta: 'Hi back' }));
    expect(ui.getByText('Thinking', { selector: '[role="status"]' })).toBeInTheDocument();
    expect(ui.getByRole('log')).toHaveTextContent('Hi back');

    // The transceiver has no audio-only toggle or radio-check sample; its 6-channel
    // avatar strip lets the user switch directly to any channel.
    expect(ui.queryByRole('button', { name: /avatar portrait|audio-only/i })).not.toBeInTheDocument();
    expect(ui.queryByRole('button', { name: /play sample|radio check/i })).not.toBeInTheDocument();
    const channelStrip = ui.getByRole('group', { name: 'Channel selector' });
    expect(within(channelStrip).getAllByRole('button')).toHaveLength(6);
    expect(within(channelStrip).getByRole('button', { name: 'Channel 1' })).toHaveAttribute('aria-pressed', 'true');
    fireEvent.click(within(channelStrip).getByRole('button', { name: 'Channel 2' }));
    expect(saveAvatarChannels).toHaveBeenCalledWith({ active: 1 });
    expect(await within(channelStrip).findByRole('button', { name: 'Channel 2, Scout' })).toHaveAttribute('aria-pressed', 'true');

    // Double-clicking a channel tile on /voice/call jumps to the Channels tab with that channel's editor open.
    fireEvent.doubleClick(within(channelStrip).getByRole('button', { name: 'Channel 2, Scout' }));
    expect(await ui.findByRole('group', { name: 'Agent for channel 2' })).toBeInTheDocument();

    // End button only appears during an active realtime call, not in regular voice mode.
    expect(ui.queryByRole('button', { name: 'End' })).not.toBeInTheDocument();
    act(() => {
      window.dispatchEvent(new CustomEvent(REALTIME_ACTIVE_EVENT, { detail: { active: true, connecting: false } }));
    });
    expect(ui.getByRole('button', { name: 'End' })).toBeInTheDocument();
    fireEvent.click(ui.getByRole('button', { name: 'End' }));
    expect(voiceClientMock.disposeCaptureOwner).toHaveBeenCalledTimes(2);
    expect(voiceClientMock.interrupt).toHaveBeenCalled();
    expect(ui.getByText('Standby', { selector: '[role="status"]' })).toBeInTheDocument();
    act(() => {
      window.dispatchEvent(new CustomEvent(REALTIME_ACTIVE_EVENT, { detail: { active: false, connecting: false } }));
    });
    expect(ui.queryByRole('button', { name: 'End' })).not.toBeInTheDocument();

    // Leaving the console page (a link, or the assistant navigating) keeps
    // the call: the same capture carries on in the floating controls, which
    // show even though the widget was hidden, so the live mic stays in sight.
    fireEvent.click(ui.getByRole('button', { name: 'Open mic' }));
    const startsBeforeLeaving = voiceClientMock.startContinuous.mock.calls.length;
    function CallLiveProbe() {
      return <output aria-label="Call live">{useVoiceCallLive() ? 'live' : 'idle'}</output>;
    }
    rerender(<VoiceWidgetGate><main><CallLiveProbe /></main></VoiceWidgetGate>);
    await settle();
    expect(screen.queryByRole('region', { name: 'PortOS call console' })).not.toBeInTheDocument();
    // A console surface opened again reads this to dock the live call.
    expect(screen.getByRole('status', { name: 'Call live' })).toHaveTextContent('live');
    expect(voiceClientMock.disposeCaptureOwner).toHaveBeenCalledTimes(2);
    expect(voiceClientMock.startContinuous).toHaveBeenCalledTimes(startsBeforeLeaving);
    expect(localStorage.getItem(HIDDEN_KEY)).toBe('0');
    expect(screen.getByRole('complementary', { name: 'Voice assistant' })).toBeInTheDocument();

    // Hang up is what ends it.
    act(() => { window.dispatchEvent(new Event(END_CALL_EVENT)); });
    expect(voiceClientMock.disposeCaptureOwner).toHaveBeenCalledTimes(3);
    expect(screen.getByRole('status', { name: 'Call live' })).toHaveTextContent('idle');
  });

  it('docks the console for a dock host and moves it to the station layout when that host takes over', async () => {
    localStorage.setItem(HIDDEN_KEY, '1');
    function DockHost() {
      const ref = useVoiceConsole('dock');
      return <section aria-label="Dashboard call" ref={ref} />;
    }
    const { rerender } = render(<VoiceWidgetGate><DockHost /></VoiceWidgetGate>);
    const docked = await screen.findByRole('region', { name: 'PortOS call console' });
    await settle();
    expect(screen.getByRole('region', { name: 'Dashboard call' })).toContainElement(docked);
    expect(within(docked).queryByRole('group', { name: 'Station settings' })).not.toBeInTheDocument();
    expect(within(docked).getByRole('log', { name: 'Transmission log' })).toBeInTheDocument();

    rerender(<VoiceWidgetGate><ConsoleHost /></VoiceWidgetGate>);
    await settle();
    const station = screen.getByRole('region', { name: 'PortOS call console' });
    expect(within(station).getByRole('group', { name: 'Station settings' })).toBeInTheDocument();
    expect(screen.queryByRole('region', { name: 'Dashboard call' })).not.toBeInTheDocument();
  });
});

describe('Voice Call images', () => {
  function ConsoleHost() {
    const ref = useVoiceConsole();
    return <main ref={ref} />;
  }

  it('uploads an image, shows its description chip, and moves it onto the turn it was sent with', async () => {
    localStorage.setItem(HIDDEN_KEY, '1');
    voiceClientMock.imageFileToDataUrl.mockResolvedValue('data:image/jpeg;base64,AAAA');
    voiceClientMock.attachVoiceImage.mockReturnValue('img_1');
    render(<VoiceWidgetGate><ConsoleHost /></VoiceWidgetGate>);
    const ui = within(await screen.findByRole('region', { name: 'PortOS call console' }));
    await settle();

    const file = new File(['x'], 'chart.png', { type: 'image/png' });
    await act(async () => {
      fireEvent.change(ui.getByLabelText('Attach an image for the voice assistant'), { target: { files: [file] } });
    });
    expect(voiceClientMock.attachVoiceImage).toHaveBeenCalledWith({ dataUrl: 'data:image/jpeg;base64,AAAA', source: 'upload', name: 'chart.png' });
    expect(ui.getByRole('button', { name: /chart\.png.*Reading/ })).toBeDisabled();

    const added = '[Attached image: an image the user attached ("chart.png")]\nA bar chart of weekly sales.';
    act(() => mocks.events.get('voice:image')?.({ id: 'img_1', source: 'upload', name: 'chart.png', status: 'ready', model: 'vision-model', text: added }));
    fireEvent.click(ui.getByRole('button', { name: /chart\.png.*Ready/ }));
    expect(ui.getByText(/A bar chart of weekly sales/)).toBeInTheDocument();
    expect(ui.getByText(/Added to your message · vision-model/)).toBeInTheDocument();

    fireEvent.change(ui.getByRole('textbox', { name: 'Message to the voice assistant' }), { target: { value: 'What does it show?' } });
    fireEvent.click(ui.getByRole('button', { name: 'Send text' }));
    act(() => mocks.events.get('voice:image')?.({ id: 'img_1', source: 'upload', name: 'chart.png', status: 'sent', model: 'vision-model', text: added }));
    expect(ui.queryByRole('button', { name: 'Remove chart.png' })).not.toBeInTheDocument();
    const log = ui.getByRole('log', { name: 'Transmission log' });
    expect(within(log).getByRole('button', { name: /chart\.png/ })).toBeInTheDocument();
  });
});

describe('VoiceWidget sat-phone visual mode & bottom-left placement', () => {
  it('starts the avatar and LLM preload only after the mobile handset opens', async () => {
    fetchVoiceAvatar.mockResolvedValueOnce({ supported: true, installed: true, phase: 'stopped' });
    const widget = await renderWidget({ expand: false });
    const ui = within(widget);
    expect(ui.queryByRole('img', { name: 'Radio operator portrait' })).not.toBeInTheDocument();
    expect(changeVoiceAvatar).not.toHaveBeenCalled();
    expect(preloadVoiceLlm).not.toHaveBeenCalled();

    expandWidget(widget);
    await settle();
    expect(ui.getByRole('img', { name: 'Radio operator portrait' })).toBeInTheDocument();
    expect(changeVoiceAvatar).toHaveBeenCalledWith('autostart');
    expect(preloadVoiceLlm).toHaveBeenCalledWith({ silent: true });

    fireEvent.click(ui.getByRole('button', { name: 'Minimize voice controls' }));
    expect(ui.queryByRole('img', { name: 'Radio operator portrait' })).not.toBeInTheDocument();
  });

  it('starts automatically in full transceiver mode in the bottom-left and persists compact preference', async () => {
    vi.mocked(window.matchMedia).mockReturnValue(Object.assign(new EventTarget(), { matches: true }));
    localStorage.setItem(HIDDEN_KEY, '0');
    const { unmount } = render(
      <SidebarContext.Provider value={{ collapsed: false, desktop: true }}>
        <VoiceWidgetGate><VoiceToggleButton /></VoiceWidgetGate>
      </SidebarContext.Provider>,
    );
    await settle();
    const widget = await screen.findByRole('complementary', { name: 'Voice assistant' });
    const ui = within(widget);

    // Bottom-left offset clears expanded desktop sidebar
    expect(widget.className).toContain('left-[17rem]');
    expect(widget.className).not.toContain('right-4');

    // Full visual handset is active by default with portrait, volume dial, and link to /voice/call
    expect(ui.getByRole('img', { name: 'Radio operator portrait' })).toBeInTheDocument();
    expect(ui.getByRole('slider', { name: 'Output volume' })).toBeInTheDocument();
    expect(ui.getByRole('link', { name: 'Open full-page Voice Call' })).toHaveAttribute('href', '/voice/call');

    // Opening the full transceiver handset preloads an unloaded local voice LLM immediately.
    expect(preloadVoiceLlm).toHaveBeenCalledWith({ silent: true });

    // Real controls wire through to voiceClient; SFX lives in Settings → Voice, and End is hidden outside realtime calls.
    fireEvent.keyDown(ui.getByRole('slider', { name: 'Output volume' }), { key: 'ArrowUp' });
    expect(voiceClientMock.setVoiceVolume).toHaveBeenCalledWith(0.9);
    fireEvent.click(ui.getByRole('button', { name: 'Mute' }));
    expect(voiceClientMock.setVoiceMuted).toHaveBeenCalledWith(true);
    expect(ui.queryByRole('button', { name: 'SFX' })).not.toBeInTheDocument();
    expect(ui.queryByRole('button', { name: 'End' })).not.toBeInTheDocument();

    // Interactive LCD opens the Voice setup tray directly and exposes disclosure state, and speech speed steps persist tts.rate.
    const lcdBtn = ui.getByRole('button', { name: /Open voice brain settings/ });
    expect(lcdBtn).toHaveAttribute('aria-expanded', 'false');
    fireEvent.click(lcdBtn);
    const setupBtn = ui.getByRole('button', { name: 'Voice setup' });
    expect(setupBtn).toHaveAttribute('aria-expanded', 'true');
    expect(lcdBtn).toHaveAttribute('aria-expanded', 'true');
    const setupPanelId = setupBtn.getAttribute('aria-controls');
    expect(setupPanelId).toBeTruthy();
    expect(widget.querySelector(`[id="${setupPanelId}"]`)).not.toBeNull();
    const speedBtn = ui.getByRole('button', { name: /Speech speed 1\.0×/ });
    fireEvent.click(speedBtn);
    expect(updateVoiceConfig).toHaveBeenCalledWith({ tts: { rate: 1.25 } }, { silent: true });
    expect(ui.getByRole('button', { name: /Speech speed 1\.25×/ })).toBeInTheDocument();

    // Enabling screen vision reveals the live PiP preview over the viewfinder without flipping the toggle label.
    voiceClientMock.enableVisionCapture.mockResolvedValueOnce(true);
    const visionBtn = ui.getByRole('button', { name: 'Screen vision for voice' });
    expect(visionBtn).toHaveAttribute('aria-pressed', 'false');
    await act(async () => {
      fireEvent.click(visionBtn);
    });
    expect(visionBtn).toHaveAttribute('aria-pressed', 'true');
    expect(ui.getByRole('button', { name: /Screen vision active/ })).toBeInTheDocument();

    // Switching to compact bar hides the handset and saves the preference in localStorage
    fireEvent.click(ui.getByRole('button', { name: 'Switch to compact voice bar' }));
    expect(localStorage.getItem(VISUAL_MODE_KEY)).toBe('compact');
    expect(ui.queryByRole('img', { name: 'Radio operator portrait' })).not.toBeInTheDocument();
    expect(ui.getByRole('button', { name: 'Show transceiver handset' })).toBeInTheDocument();
    expect(ui.getByRole('link', { name: 'Open full-page Voice Call' })).toHaveAttribute('href', '/voice/call');
    unmount();

    // Next launch remembers compact mode from localStorage and lets user restore the handset
    render(
      <SidebarContext.Provider value={{ collapsed: true, desktop: true }}>
        <VoiceWidgetGate><VoiceToggleButton /></VoiceWidgetGate>
      </SidebarContext.Provider>,
    );
    await settle();
    const reopened = await screen.findByRole('complementary', { name: 'Voice assistant' });
    expect(reopened.className).toContain('left-20');
    expect(within(reopened).queryByRole('img', { name: 'Radio operator portrait' })).not.toBeInTheDocument();

    fireEvent.click(within(reopened).getByRole('button', { name: 'Show transceiver handset' }));
    await settle();
    expect(localStorage.getItem(VISUAL_MODE_KEY)).toBe('full');
    expect(within(reopened).getByRole('img', { name: 'Radio operator portrait' })).toBeInTheDocument();
  });

  it('applies voice:theme and voice:transceiver socket events from server tools', async () => {
    vi.mocked(window.matchMedia).mockReturnValue(Object.assign(new EventTarget(), { matches: true }));
    localStorage.setItem(HIDDEN_KEY, '0');
    mocks.themeId = 'blueprint-ops-day';
    const setSidebarCollapsed = vi.fn();

    render(
      <SidebarContext.Provider value={{ collapsed: false, desktop: true, setCollapsed: setSidebarCollapsed }}>
        <VoiceWidgetGate><VoiceToggleButton /></VoiceWidgetGate>
      </SidebarContext.Provider>,
    );
    await settle();

    const aside = await screen.findByRole('complementary', { name: 'Voice assistant' });
    expect(within(aside).getByRole('img', { name: 'Radio operator portrait' })).toBeInTheDocument();

    // "change the theme to night" picks the night variant of the current theme (Blueprint Ops)
    act(() => { mocks.events.get('voice:theme')?.({ mode: 'night' }); });
    expect(mocks.setTheme).toHaveBeenCalledWith('blueprint-ops');

    // "change theme to blueprint day" chooses Drafting Paper (blueprint-ops-day)
    act(() => { mocks.events.get('voice:theme')?.({ themeId: 'blueprint-ops-day', family: 'blueprint', mode: 'day' }); });
    expect(mocks.setTheme).toHaveBeenCalledWith('blueprint-ops-day');

    // Minimize transceiver collapses the full handset to compact bar
    act(() => { mocks.events.get('voice:transceiver')?.({ action: 'minimize' }); });
    await settle();
    expect(localStorage.getItem(VISUAL_MODE_KEY)).toBe('compact');
    expect(within(aside).queryByRole('img', { name: 'Radio operator portrait' })).not.toBeInTheDocument();

    // Show transceiver overlay restores the full handset
    act(() => { mocks.events.get('voice:transceiver')?.({ action: 'show' }); });
    await settle();
    expect(localStorage.getItem(VISUAL_MODE_KEY)).toBe('full');
    expect(within(aside).getByRole('img', { name: 'Radio operator portrait' })).toBeInTheDocument();

    // Sidebar collapse via voice
    act(() => { mocks.events.get('voice:transceiver')?.({ action: 'sidebar_collapse' }); });
    expect(setSidebarCollapsed).toHaveBeenCalledWith(true);
  });

  it('executes Tier-1 fast-path theme and transceiver trigger commands locally', async () => {
    localStorage.setItem(HIDDEN_KEY, '0');
    mocks.themeId = 'kestrel-neon-day';
    mocks.getVoiceConfig.mockResolvedValue({
      ...ENABLED_CONFIG,
      llm: { fastPath: { enabled: true, triggers: true, browserLlm: false } },
    });
    mocks.resolveTurn
      .mockResolvedValueOnce({ tier: 'trigger', kind: 'theme', spec: { mode: 'night' } })
      .mockResolvedValueOnce({ tier: 'trigger', kind: 'transceiver', action: 'minimize' });

    const aside = await renderWidget();
    const input = within(aside).getByLabelText('Message to the voice assistant');
    fireEvent.change(input, { target: { value: 'change the theme to night' } });
    fireEvent.click(within(aside).getByRole('button', { name: 'Send text' }));
    await waitFor(() => expect(mocks.setTheme).toHaveBeenCalledWith('kestrel-neon'));
    expect(mocks.speakSynthesized).toHaveBeenCalledWith('Switched to Kestrel Neon.', expect.any(Object));

    fireEvent.change(input, { target: { value: 'minimize the transceiver' } });
    fireEvent.click(within(aside).getByRole('button', { name: 'Send text' }));
    await waitFor(() => expect(localStorage.getItem(VISUAL_MODE_KEY)).toBe('compact'));
    expect(mocks.speakSynthesized).toHaveBeenCalledWith('Minimized the transceiver.', expect.any(Object));
  });

  it.each([
    ['succeeds', 'Switched to channel 2.'],
    ['fails', 'Could not switch to channel 2.'],
  ])('speaks the channel switch outcome only after the save %s', async (outcome, reply) => {
    mocks.getVoiceConfig.mockResolvedValue({
      ...ENABLED_CONFIG,
      llm: { fastPath: { enabled: true, triggers: true } },
    });
    mocks.resolveTurn.mockResolvedValueOnce({ tier: 'trigger', kind: 'transceiver', action: 'channel', channel: 2 });
    let completeSave;
    saveAvatarChannels.mockReturnValueOnce(new Promise((resolve, reject) => {
      completeSave = outcome === 'succeeds' ? resolve : () => reject(new Error('Save failed'));
    }));
    const ui = within(await renderWidget());
    fireEvent.change(ui.getByLabelText('Message to the voice assistant'), { target: { value: 'switch to channel 2' } });
    fireEvent.click(ui.getByRole('button', { name: 'Send text' }));
    await settle();
    expect(saveAvatarChannels).toHaveBeenCalledWith({ active: 1 }, { silent: true });
    expect(mocks.speakSynthesized).not.toHaveBeenCalled();

    await act(async () => { completeSave(); });
    expect(mocks.speakSynthesized).toHaveBeenCalledExactlyOnceWith(reply, expect.any(Object));
    expect(voiceClientMock.sendText).not.toHaveBeenCalled();
  });

  it('disables the speech speed control with a reason when the engine cannot change rate', async () => {
    mocks.getVoiceConfig.mockResolvedValue({ ...ENABLED_CONFIG, tts: { ...ENABLED_CONFIG.tts, engine: 'qwen3-tts' } });
    listVoiceEngines.mockResolvedValue({ engines: [{ id: 'qwen3-tts', aliases: ['qwen3'], capabilities: { rate: false } }] });
    const ui = within(await renderWidget());
    fireEvent.click(ui.getByRole('button', { name: /Open voice brain settings/ }));
    const speedBtn = await ui.findByRole('button', { name: /Speech speed unavailable/ });
    expect(speedBtn).toBeDisabled();
    expect(speedBtn).toHaveAttribute('title', 'This voice engine cannot change speech speed.');
    fireEvent.click(speedBtn);
    expect(updateVoiceConfig).not.toHaveBeenCalled();
  });

  it('shows a toast and restores the saved speech speed after a failed update', async () => {
    let failSave;
    updateVoiceConfig.mockReturnValueOnce(new Promise((_, reject) => { failSave = reject; }));
    const ui = within(await renderWidget());
    fireEvent.click(ui.getByRole('button', { name: /Open voice brain settings/ }));
    fireEvent.click(ui.getByRole('button', { name: /Speech speed 1\.0×/ }));
    expect(ui.getByRole('button', { name: /Speech speed 1\.25×/ })).toBeInTheDocument();
    expect(mocks.toast.error).not.toHaveBeenCalled();
    await act(async () => { failSave(new Error('Save failed')); });
    expect(mocks.toast.error).toHaveBeenCalledExactlyOnceWith('Could not save the speech speed.');
    expect(ui.getByRole('button', { name: /Speech speed 1\.0×/ })).toBeInTheDocument();
  });
});
