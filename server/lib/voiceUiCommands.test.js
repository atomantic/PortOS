import { describe, it, expect } from 'vitest';
import {
  VOICE_THEME_CATALOG,
  resolveThemeSelection,
  resolveThemeUtterance,
  resolveTransceiverUtterance,
  parseChannelNumber,
} from './voiceUiCommands.js';

describe('resolveThemeSelection', () => {
  it('switches to night/day variant of the current theme family when only mode is given', () => {
    expect(resolveThemeSelection({ theme: 'night', currentThemeId: 'blueprint-ops-day' })).toEqual({
      id: 'blueprint-ops',
      label: 'Blueprint Ops',
      family: 'blueprint',
      mode: 'night',
      changed: true,
      spec: { mode: 'night' },
    });

    expect(resolveThemeSelection({ theme: 'day', currentThemeId: 'kestrel-neon' })).toEqual({
      id: 'kestrel-neon-day',
      label: 'Kestrel Dawn',
      family: 'kestrel',
      mode: 'day',
      changed: true,
      spec: { mode: 'day' },
    });

    expect(resolveThemeSelection({ mode: 'night', currentThemeId: 'classic-midnight' })).toMatchObject({
      id: 'classic-midnight',
      changed: false,
      spec: { mode: 'night' },
    });
  });

  it('toggles between day and night within the current theme family', () => {
    expect(resolveThemeSelection({ mode: 'toggle', currentThemeId: 'lumen-glass' })).toMatchObject({
      id: 'lumen-glass-day',
      label: 'Lumen Glass Day',
      changed: true,
      spec: { toggle: true },
    });
    expect(resolveThemeSelection({ toggle: true, currentThemeId: 'black-ice-terminal-day' })).toMatchObject({
      id: 'black-ice-terminal',
      label: 'Black ICE Terminal',
      changed: true,
      spec: { toggle: true },
    });
  });

  it('resolves family + explicit mode in either word order ("blueprint day", "daytime blueprint")', () => {
    expect(resolveThemeSelection({ theme: 'blueprint day', currentThemeId: 'kestrel-neon' })).toEqual({
      id: 'blueprint-ops-day',
      label: 'Drafting Paper',
      family: 'blueprint',
      mode: 'day',
      changed: true,
      spec: { themeId: 'blueprint-ops-day', family: 'blueprint', mode: 'day' },
    });

    expect(resolveThemeSelection({ theme: 'daytime blueprint', currentThemeId: 'kestrel-neon' })).toMatchObject({
      id: 'blueprint-ops-day',
      label: 'Drafting Paper',
    });

    expect(resolveThemeSelection({ theme: 'blueprint night', currentThemeId: 'kestrel-neon-day' })).toMatchObject({
      id: 'blueprint-ops',
      label: 'Blueprint Ops',
    });

    expect(resolveThemeSelection({ family: 'terminal', mode: 'day', currentThemeId: 'kestrel-neon' })).toMatchObject({
      id: 'black-ice-terminal-day',
      label: 'Phosphor Paper',
    });
  });

  it('preserves the current mode when only a family name is given', () => {
    expect(resolveThemeSelection({ theme: 'blueprint', currentThemeId: 'kestrel-neon-day' })).toMatchObject({
      id: 'blueprint-ops-day',
      mode: 'day',
      spec: { family: 'blueprint' },
    });
    expect(resolveThemeSelection({ theme: 'blueprint', currentThemeId: 'kestrel-neon' })).toMatchObject({
      id: 'blueprint-ops',
      mode: 'night',
      spec: { family: 'blueprint' },
    });
  });

  it('resolves every canonical theme by ID and display label', () => {
    for (const entry of VOICE_THEME_CATALOG) {
      expect(resolveThemeSelection({ theme: entry.id })).toMatchObject({ id: entry.id });
      expect(resolveThemeSelection({ theme: entry.label })).toMatchObject({ id: entry.id });
    }
  });

  it('returns null for unrecognized or contradictory themes', () => {
    expect(resolveThemeSelection({ theme: 'unicorn rainbow' })).toBeNull();
    expect(resolveThemeSelection({ theme: 'day night' })).toBeNull();
    expect(resolveThemeSelection({ family: 'unknown' })).toBeNull();
    expect(resolveThemeSelection({})).toBeNull();
  });
});

describe('resolveThemeUtterance', () => {
  it('matches natural theme and day/night voice commands', () => {
    expect(resolveThemeUtterance('change the theme to night')).toEqual({ spec: { mode: 'night' } });
    expect(resolveThemeUtterance('change theme to blueprint day')).toEqual({
      spec: { themeId: 'blueprint-ops-day', family: 'blueprint', mode: 'day' },
    });
    expect(resolveThemeUtterance('Can you switch to dark mode please?')).toEqual({ spec: { mode: 'night' } });
    expect(resolveThemeUtterance('light mode')).toEqual({ spec: { mode: 'day' } });
    expect(resolveThemeUtterance('go dark')).toEqual({ spec: { mode: 'night' } });
    expect(resolveThemeUtterance('toggle dark mode')).toEqual({ spec: { toggle: true } });
    expect(resolveThemeUtterance('switch to drafting paper')).toEqual({
      spec: { themeId: 'blueprint-ops-day', family: 'blueprint', mode: 'day' },
    });
    expect(resolveThemeUtterance('use blueprint theme')).toEqual({ spec: { family: 'blueprint' } });
    expect(resolveThemeUtterance('switch to kestrel dawn')).toEqual({
      spec: { themeId: 'kestrel-neon-day', family: 'kestrel', mode: 'day' },
    });
    expect(resolveThemeUtterance('set theme to lumen glass day')).toEqual({
      spec: { themeId: 'lumen-glass-day', family: 'glass', mode: 'day' },
    });
    expect(resolveThemeUtterance('switch to wizardry')).toEqual({
      spec: { themeId: 'wizardry', family: 'wizardry', mode: 'night' },
    });
    expect(resolveThemeUtterance('use fantasy theme')).toEqual({ spec: { family: 'wizardry' } });
    expect(resolveThemeUtterance('switch to wizardry parchment')).toEqual({
      spec: { themeId: 'wizardry-day', family: 'wizardry', mode: 'day' },
    });
  });

  it('does not false-positive on normal conversation', () => {
    for (const phrase of [
      "it's dark outside",
      'good night',
      'have a great day',
      'what is the theme of this story',
      'change the theme to unicorn sparkles',
      'go to tasks',
    ]) {
      expect(resolveThemeUtterance(phrase), phrase).toBeNull();
    }
  });
});

describe('resolveTransceiverUtterance', () => {
  it('matches minimize / compact transceiver phrasings', () => {
    for (const phrase of [
      'minimize the transceiver',
      'minimize transceiver',
      'collapse the transceiver overlay',
      'switch transceiver to compact mode',
      'compact mode',
      'Can you minimize the voice widget please?',
    ]) {
      expect(resolveTransceiverUtterance(phrase), phrase).toEqual({ action: 'minimize' });
    }
  });

  it('matches show / expand transceiver overlay phrasings', () => {
    for (const phrase of [
      'show the transceiver',
      'show the transceiver overlay',
      'expand the transceiver',
      'open the transceiver',
      'show the handset',
      'restore the voice widget',
      'switch to full transceiver mode',
    ]) {
      expect(resolveTransceiverUtterance(phrase), phrase).toEqual({ action: 'show' });
    }
  });

  it('matches hide, mute, unmute, channel switch, command palette, and sidebar controls', () => {
    expect(resolveTransceiverUtterance('hide the transceiver')).toEqual({ action: 'hide' });
    expect(resolveTransceiverUtterance('mute the transceiver')).toEqual({ action: 'mute' });
    expect(resolveTransceiverUtterance('unmute voice')).toEqual({ action: 'unmute' });
    expect(resolveTransceiverUtterance('switch to channel 2')).toEqual({ action: 'channel', channel: 2 });
    expect(resolveTransceiverUtterance('channel four')).toEqual({ action: 'channel', channel: 4 });
    expect(resolveTransceiverUtterance('open command palette')).toEqual({ action: 'command_palette' });
    expect(resolveTransceiverUtterance('collapse the sidebar')).toEqual({ action: 'sidebar_collapse' });
    expect(resolveTransceiverUtterance('expand sidebar')).toEqual({ action: 'sidebar_expand' });
    expect(resolveTransceiverUtterance('toggle the sidebar')).toEqual({ action: 'sidebar_toggle' });
  });

  it('does not steal voice page navigation or ordinary sentences', () => {
    for (const phrase of [
      'open voice settings',
      'go to voice call',
      'open settings',
      'switch to channel 9',
      'tell me about the sidebar',
    ]) {
      expect(resolveTransceiverUtterance(phrase), phrase).toBeNull();
    }
  });

  it('parses channel numbers 1–6 and rejects out-of-range values', () => {
    expect(parseChannelNumber(1)).toBe(1);
    expect(parseChannelNumber('ch6')).toBe(6);
    expect(parseChannelNumber('channel three')).toBe(3);
    expect(parseChannelNumber(0)).toBeNull();
    expect(parseChannelNumber(7)).toBeNull();
    expect(parseChannelNumber('Alba')).toBeNull();
  });
});
