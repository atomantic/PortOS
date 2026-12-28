import { beforeEach, describe, expect, it, vi } from 'vitest';
import { act, fireEvent, render, screen, within } from '@testing-library/react';
import { MemoryRouter } from '../../../lib/router/index.js';

const voice = vi.hoisted(() => ({ enabled: true, live: false, hostRef: vi.fn(), useVoiceConsole: vi.fn() }));
const library = vi.hoisted(() => ({ data: null, enabledArgs: [] }));

vi.mock('../../voice/VoiceWidgetGate', () => ({
  useVoiceEnabled: () => voice.enabled,
  useVoiceCallLive: () => voice.live,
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
import { END_CALL_EVENT } from '../../../services/voiceVisibility';

const renderRail = () => render(<MemoryRouter><CallRail /></MemoryRouter>);
const rail = () => within(screen.getByRole('complementary', { name: /^Call/ }));

describe('Chief of Staff call rail', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    voice.enabled = true;
    voice.live = false;
    voice.useVoiceConsole.mockReturnValue(voice.hostRef);
    library.data = { active: 1, channels: [{ label: 'Scout' }, { label: 'Alba', avatar: 'alba.webp' }] };
    library.enabledArgs = [];
  });

  it('starts collapsed on mobile and toggles the standby body while keeping Station in the header', () => {
    renderRail();
    const toggle = rail().getByRole('button', { name: 'Expand Call details' });
    const body = document.getElementById(toggle.getAttribute('aria-controls'));

    expect(toggle).toHaveAttribute('aria-expanded', 'false');
    expect(toggle).toHaveClass('min-h-11', 'min-w-11', 'cos-wide:hidden');
    expect(body).toHaveClass('hidden', 'cos-wide:flex');
    expect(body).toContainElement(rail().getByRole('button', { name: 'Start call' }));
    expect(body).not.toContainElement(rail().getByRole('link', { name: 'Station' }));

    fireEvent.click(toggle);
    expect(toggle).toHaveAccessibleName('Collapse Call details');
    expect(toggle).toHaveAttribute('aria-expanded', 'true');
    expect(body).toHaveClass('flex');
    expect(body).not.toHaveClass('hidden');

    fireEvent.click(toggle);
    expect(toggle).toHaveAttribute('aria-expanded', 'false');
    expect(body).toHaveClass('hidden');
  });

  it('shows the active channel portrait on standby without hosting the call console', () => {
    renderRail();
    const portrait = rail().getByRole('img', { name: 'Channel 2, Alba' });
    expect(portrait.getAttribute('src')).toBe('/data/image-covers/alba.webp');
    fireEvent.error(portrait);
    expect(portrait.getAttribute('src')).toBe('/data/images/alba.webp');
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

    const endCall = vi.fn();
    window.addEventListener(END_CALL_EVENT, endCall);
    try {
      fireEvent.click(rail().getByRole('button', { name: 'Hang up' }));
    } finally {
      window.removeEventListener(END_CALL_EVENT, endCall);
    }
    // Hang up ends the call itself; only then does the console host go away.
    expect(endCall).toHaveBeenCalledTimes(1);
    expect(voice.hostRef.mock.lastCall[0]).toBeNull();
    expect(rail().getByRole('button', { name: 'Start call' })).toBeInTheDocument();
  });

  it('docks a call that stayed live while the user was on another page', () => {
    voice.live = true;
    renderRail();
    expect(voice.useVoiceConsole).toHaveBeenCalledWith('dock');
    expect(voice.hostRef).toHaveBeenCalledWith(expect.any(HTMLElement));
    expect(rail().getByRole('button', { name: 'Hang up' })).toBeInTheDocument();
  });

  it('opens the collapsed mobile rail when a call goes live elsewhere', () => {
    const { rerender } = renderRail();
    expect(rail().getByRole('button', { name: 'Expand Call details' })).toHaveAttribute('aria-expanded', 'false');
    voice.live = true;
    rerender(<MemoryRouter><CallRail /></MemoryRouter>);
    expect(voice.useVoiceConsole).toHaveBeenCalledWith('dock');
    expect(rail().getByText('Live')).toBeInTheDocument();
    expect(rail().getByRole('button', { name: 'Hang up' })).toBeInTheDocument();
    expect(rail().queryByRole('button', { name: /Call details/ })).not.toBeInTheDocument();
    const host = voice.hostRef.mock.lastCall[0];
    expect(host).toBeInTheDocument();
    expect(host.closest('.hidden')).toBeNull();
  });

  it('keeps the console between turns and returns to standby when the handset ends the call', () => {
    voice.live = true;
    const { rerender } = renderRail();
    voice.live = false;
    rerender(<MemoryRouter><CallRail /></MemoryRouter>);
    expect(rail().getByText('Standby')).toBeInTheDocument();
    expect(rail().getByRole('button', { name: 'Hang up' })).toBeInTheDocument();

    act(() => { window.dispatchEvent(new Event(END_CALL_EVENT)); });
    expect(rail().getByRole('button', { name: 'Start call' })).toBeInTheDocument();
    expect(rail().queryByRole('button', { name: 'Hang up' })).not.toBeInTheDocument();
  });

  it('points to voice setup instead of a call when voice is off, without reading the channels', () => {
    voice.enabled = false;
    renderRail();
    expect(rail().queryByRole('button', { name: 'Start call' })).not.toBeInTheDocument();
    expect(rail().getByRole('link', { name: 'Set up voice' })).toHaveAttribute('href', '/voice/call');
    expect(library.enabledArgs.every(arg => arg === false)).toBe(true);
  });

  it('renders a desktop collapse button when onToggleDesktop is provided and hides on desktop when collapsed', () => {
    const onToggleDesktop = vi.fn();
    const { rerender } = render(
      <MemoryRouter>
        <CallRail desktopCollapsed={false} onToggleDesktop={onToggleDesktop} />
      </MemoryRouter>
    );
    const collapse = rail().getByRole('button', { name: 'Collapse Call rail' });
    expect(collapse).toHaveClass('hidden', 'cos-wide:inline-flex');
    expect(collapse.previousElementSibling).toBe(rail().getByRole('link', { name: 'Station' }));
    expect(collapse.parentElement).toHaveClass('ml-auto');
    fireEvent.click(collapse);
    expect(onToggleDesktop).toHaveBeenCalledTimes(1);

    rerender(
      <MemoryRouter>
        <CallRail desktopCollapsed onToggleDesktop={onToggleDesktop} />
      </MemoryRouter>
    );
    expect(screen.getByRole('complementary', { name: /^Call/ }).className).toContain('cos-wide:hidden');
  });

  it('detaches the dock host to float a live call when collapsed on desktop without ending the call, and re-docks on expand', () => {
    voice.live = true;
    const endCall = vi.fn();
    window.addEventListener(END_CALL_EVENT, endCall);
    try {
      const { rerender } = render(
        <MemoryRouter>
          <CallRail desktopCollapsed={false} onToggleDesktop={vi.fn()} />
        </MemoryRouter>
      );
      expect(voice.useVoiceConsole).toHaveBeenCalledWith('dock');
      expect(voice.hostRef.mock.lastCall[0]).toBeInstanceOf(HTMLElement);

      rerender(
        <MemoryRouter>
          <CallRail desktopCollapsed onToggleDesktop={vi.fn()} />
        </MemoryRouter>
      );
      expect(endCall).not.toHaveBeenCalled();
      expect(voice.hostRef.mock.lastCall[0]).toBeNull();

      rerender(
        <MemoryRouter>
          <CallRail desktopCollapsed={false} onToggleDesktop={vi.fn()} />
        </MemoryRouter>
      );
      expect(endCall).not.toHaveBeenCalled();
      expect(voice.hostRef.mock.lastCall[0]).toBeInstanceOf(HTMLElement);
    } finally {
      window.removeEventListener(END_CALL_EVENT, endCall);
    }
  });
});
