import { beforeEach, describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen, within } from '@testing-library/react';
import { MemoryRouter } from '../../../lib/router/index.js';

const voice = vi.hoisted(() => ({ enabled: true, hostRef: vi.fn(), useVoiceConsole: vi.fn() }));
const library = vi.hoisted(() => ({ data: null, enabledArgs: [] }));

vi.mock('../../voice/VoiceWidgetGate', () => ({
  useVoiceEnabled: () => voice.enabled,
  useVoiceConsole: voice.useVoiceConsole,
}));
vi.mock('../../voice/useAvatarLibrary', async (original) => ({
  ...(await original()),
  useAvatarLibrary: (enabled) => {
    library.enabledArgs.push(enabled);
    return { data: enabled ? library.data : null };
  },
}));

import CallRail from './CallRail';

const renderRail = () => render(<MemoryRouter><CallRail /></MemoryRouter>);
const rail = () => within(screen.getByRole('complementary', { name: /^Call/ }));

describe('Chief of Staff call rail', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    voice.enabled = true;
    voice.useVoiceConsole.mockReturnValue(voice.hostRef);
    library.data = { active: 1, channels: [{ label: 'Scout' }, { label: 'Alba', avatar: 'alba.webp' }] };
    library.enabledArgs = [];
  });

  it('shows the active channel portrait on standby without hosting the call console', () => {
    renderRail();
    const portrait = rail().getByRole('img', { name: 'Channel 2, Alba' });
    expect(portrait.getAttribute('src')).toContain('alba.webp');
    expect(rail().getByText('CH2 · Alba')).toBeInTheDocument();
    expect(voice.useVoiceConsole).not.toHaveBeenCalled();
  });

  it('hosts the docked console only after Start call and releases it on Hang up', () => {
    renderRail();
    fireEvent.click(rail().getByRole('button', { name: 'Start call' }));
    expect(voice.useVoiceConsole).toHaveBeenCalledWith('dock');
    expect(voice.hostRef).toHaveBeenCalledWith(expect.any(HTMLElement));
    // The live handset reads the library itself; the rail stops its own read.
    expect(library.enabledArgs.at(-1)).toBe(false);

    fireEvent.click(rail().getByRole('button', { name: 'Hang up' }));
    expect(voice.hostRef.mock.lastCall[0]).toBeNull();
    expect(rail().getByRole('button', { name: 'Start call' })).toBeInTheDocument();
  });

  it('points to voice setup instead of a call when voice is off, without reading the channels', () => {
    voice.enabled = false;
    renderRail();
    expect(rail().queryByRole('button', { name: 'Start call' })).not.toBeInTheDocument();
    expect(rail().getByRole('link', { name: 'Set up voice' })).toHaveAttribute('href', '/voice/call');
    expect(library.enabledArgs.every(arg => arg === false)).toBe(true);
  });
});
