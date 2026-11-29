import { describe, it, expect, vi, beforeEach } from 'vitest';

const mocks = vi.hoisted(() => ({
  getSettings: vi.fn(),
  getAvatarLibrary: vi.fn(),
  updateAvatarChannels: vi.fn(),
}));

vi.mock('../../settings.js', async (importOriginal) => ({
  ...(await importOriginal()),
  getSettings: mocks.getSettings,
}));

vi.mock('../avatarLibrary.js', () => ({
  getAvatarLibrary: mocks.getAvatarLibrary,
  updateAvatarChannels: mocks.updateAvatarChannels,
}));

import { dispatchTool, getToolSpecsForIntent, UI_INTENT_RE } from '../tools.js';

describe('ui_set_theme voice tool', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.getSettings.mockResolvedValue({ theme: 'kestrel-neon-day' });
  });

  it('switches to the night variant of the current theme when asked for night', async () => {
    const ctx = { sideEffects: [] };
    const result = await dispatchTool('ui_set_theme', { theme: 'night' }, ctx);
    expect(result).toMatchObject({
      ok: true,
      themeId: 'kestrel-neon',
      label: 'Kestrel Neon',
      family: 'kestrel',
      mode: 'night',
    });
    expect(ctx.sideEffects).toEqual([{ type: 'theme', mode: 'night' }]);
  });

  it('selects Blueprint Day (Drafting Paper) when asked for "blueprint day"', async () => {
    mocks.getSettings.mockResolvedValue({ theme: 'kestrel-neon' });
    const ctx = { sideEffects: [] };
    const result = await dispatchTool('ui_set_theme', { theme: 'blueprint day' }, ctx);
    expect(result).toMatchObject({
      ok: true,
      themeId: 'blueprint-ops-day',
      label: 'Drafting Paper',
      family: 'blueprint',
      mode: 'day',
    });
    expect(ctx.sideEffects).toEqual([
      { type: 'theme', themeId: 'blueprint-ops-day', family: 'blueprint', mode: 'day' },
    ]);
  });

  it('supports structured family + mode and toggle arguments', async () => {
    const ctx = { sideEffects: [] };
    const toggled = await dispatchTool('ui_set_theme', { mode: 'toggle' }, ctx);
    expect(toggled).toMatchObject({ ok: true, themeId: 'kestrel-neon' });
    expect(ctx.sideEffects).toEqual([{ type: 'theme', toggle: true }]);
  });

  it('returns an informative error for unknown theme names', async () => {
    const ctx = { sideEffects: [] };
    const result = await dispatchTool('ui_set_theme', { theme: 'rainbow glitter' }, ctx);
    expect(result.ok).toBe(false);
    expect(ctx.sideEffects).toEqual([]);
  });
});

describe('ui_transceiver voice tool', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.getAvatarLibrary.mockResolvedValue({
      active: 0,
      channels: [
        { label: 'Main', avatar: null, agent: { name: 'Alba' } },
        { label: 'Ops', avatar: null, agent: { name: 'Cori' } },
        { label: '', avatar: null, agent: {} },
        { label: '', avatar: null, agent: {} },
        { label: '', avatar: null, agent: {} },
        { label: '', avatar: null, agent: {} },
      ],
    });
    mocks.updateAvatarChannels.mockResolvedValue({});
  });

  it('emits transceiver side effects for minimize, show, hide, mute, unmute, palette, and sidebar', async () => {
    for (const action of [
      'minimize', 'show', 'hide', 'mute', 'unmute',
      'command_palette', 'sidebar_collapse', 'sidebar_expand', 'sidebar_toggle',
    ]) {
      const ctx = { sideEffects: [] };
      const result = await dispatchTool('ui_transceiver', { action }, ctx);
      expect(result, action).toMatchObject({ ok: true, action });
      expect(ctx.sideEffects, action).toEqual([{ type: 'transceiver', action }]);
    }
  });

  it('switches transceiver channels by number or agent/channel name', async () => {
    const byNumber = await dispatchTool('ui_transceiver', { action: 'channel', channel: '2' }, { sideEffects: [] });
    expect(byNumber).toMatchObject({ ok: true, action: 'channel', channel: 2, label: 'Cori' });
    expect(mocks.updateAvatarChannels).toHaveBeenCalledWith({ active: 1 });

    mocks.updateAvatarChannels.mockClear();
    const byName = await dispatchTool('ui_transceiver', { action: 'channel', channel: 'Alba' }, { sideEffects: [] });
    expect(byName).toMatchObject({ ok: true, action: 'channel', channel: 1, label: 'Alba' });
    expect(mocks.updateAvatarChannels).toHaveBeenCalledWith({ active: 0 });
  });

  it.each(['minimize', 'hide'])('declines %s on the full-page voice call', async (action) => {
    const ctx = { state: { ui: { path: '/voice/call?key=example' } }, sideEffects: [] };
    const result = await dispatchTool('ui_transceiver', { action }, ctx);
    expect(result).toMatchObject({
      ok: false,
      summary: 'Minimize and hide only apply to the floating voice widget.',
    });
    expect(ctx.sideEffects).toEqual([]);
  });

  it('rejects unknown channel targets cleanly', async () => {
    const result = await dispatchTool('ui_transceiver', { action: 'channel', channel: 'Nonexistent' }, { sideEffects: [] });
    expect(result.ok).toBe(false);
    expect(mocks.updateAvatarChannels).not.toHaveBeenCalled();
  });

  it('exposes ui_set_theme and ui_transceiver in intent-trimmed tool specs', () => {
    for (const phrase of [
      'change the theme to night',
      'change theme to blueprint day',
      'minimize the transceiver',
      'show the transceiver overlay',
      'collapse the sidebar',
    ]) {
      expect(UI_INTENT_RE.test(phrase), phrase).toBe(true);
      const { specs } = getToolSpecsForIntent(phrase);
      const names = specs.map((s) => s.function.name);
      expect(names, phrase).toContain('ui_set_theme');
      expect(names, phrase).toContain('ui_transceiver');
    }
  });
});
