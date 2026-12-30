import { afterEach, describe, expect, it, vi } from 'vitest';
import { act, render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter } from '../../lib/router/index.js';
import CosAgentPanel from './CosAgentPanel';
import { STATE_MESSAGES } from './constants';

vi.mock('./EventLog', () => ({
  default: () => <div data-testid="event-log" />,
}));

vi.mock('./MiniCharacterCoSAvatar', () => ({
  default: ({ variant }) => <div data-testid="rigged-avatar" data-variant={variant} />,
}));

describe('CosAgentPanel mobile disclosure', () => {
  it.each([false, true])('references mounted content with desktopCollapsed=%s', async (desktopCollapsed) => {
    const user = userEvent.setup();
    render(
      <MemoryRouter>
        <CosAgentPanel
          cos={{ status: { running: false }, agentState: 'idle', avatarStyle: 'svg' }}
          activeTab="tasks"
          riggedAvatars={[]}
          desktopCollapsed={desktopCollapsed}
          onToggleDesktop={vi.fn()}
        />
      </MemoryRouter>,
    );

    const toggle = screen.getByRole('button', { name: /^Chief of Staff\b/i });
    expect(toggle).toHaveClass('min-h-[44px]');
    expect(toggle.querySelector('h1, h2, h3, h4, h5, h6')).toBeNull();
    const expectCollapsed = () => {
      expect(toggle).toHaveAttribute('aria-expanded', 'false');
      if (desktopCollapsed) {
        expect(toggle).not.toHaveAttribute('aria-controls');
        expect(document.getElementById('cos-agent-panel')).toBeNull();
      } else {
        expect(toggle).toHaveAttribute('aria-controls', 'cos-agent-panel');
        expect(document.getElementById('cos-agent-panel')).toBeInTheDocument();
      }
    };

    expectCollapsed();
    await user.click(toggle);
    expect(toggle).toHaveAttribute('aria-expanded', 'true');
    expect(toggle).toHaveAttribute('aria-controls', 'cos-agent-panel');
    expect(document.getElementById('cos-agent-panel')).toBeInTheDocument();

    await user.click(toggle);
    expectCollapsed();
  });
});

describe('CosAgentPanel StatusPill placement', () => {
  it('moves the generic status pill off the desktop collapse button corner', () => {
    render(
      <MemoryRouter>
        <CosAgentPanel
          cos={{ status: { running: false }, agentState: 'coding', statusMessage: STATE_MESSAGES.coding, avatarStyle: 'svg' }}
          activeTab="tasks"
          riggedAvatars={[]}
          desktopCollapsed={false}
          onToggleDesktop={vi.fn()}
        />
      </MemoryRouter>,
    );

    const pill = screen.getByTitle(STATE_MESSAGES.coding);
    const collapse = screen.getByRole('button', { name: /Collapse Chief of Staff panel/ });
    // 320px rail: collapse button occupies x 268-312 (right-2 + 44px). Pill on cos-wide
    // is left-2 (8px) capped at 256px wide, so it ends at x 264. Classes encode that math.
    expect(pill).toHaveClass('cos-wide:left-2', 'cos-wide:right-auto', 'cos-wide:max-w-[calc(100%-4rem)]', 'cos-wide:truncate');
    expect(collapse).toHaveClass('absolute', 'top-2', 'right-2', 'min-w-[44px]');
  });
});

describe('CosAgentPanel desktop collapse scoping', () => {
  afterEach(() => vi.unstubAllGlobals());

  it('keeps mobile stats and daemon controls while omitting desktop-only EventLog when desktopCollapsed is true', () => {
    const { container } = render(
      <MemoryRouter>
        <CosAgentPanel
          cos={{
            status: { running: true, paused: false, stats: { tasksCompleted: 4 } },
            agentState: 'working',
            avatarStyle: 'svg',
            activeAgentCount: 1,
            pendingTaskCount: 2,
          }}
          activeTab="agents"
          riggedAvatars={[]}
          desktopCollapsed
          onToggleDesktop={vi.fn()}
        />
      </MemoryRouter>,
    );

    // Keeps the 0px wide-viewport rail placeholder alongside the cos-wide:hidden mobile panel.
    expect(container.firstElementChild).toHaveClass('hidden', 'cos-wide:block');
    const mobileWrapper = container.children[1];
    expect(mobileWrapper).toHaveClass('cos-wide:hidden');

    // Desktop-only collapse button and EventLog are not mounted when desktop rail is collapsed.
    expect(screen.queryByRole('button', { name: /Collapse Chief of Staff panel/ })).toBeNull();
    expect(screen.queryByTestId('event-log')).toBeNull();

    // Mobile panel body preserves stats and daemon controls.
    const panel = within(document.getElementById('cos-agent-panel'));
    expect(panel.getByRole('group', { name: 'Chief of Staff controls' })).toBeInTheDocument();
    expect(panel.getByRole('button', { name: 'Pause Chief of Staff scheduling' })).toBeInTheDocument();
    expect(panel.getByRole('button', { name: 'Stop Chief of Staff agent' })).toBeInTheDocument();
    expect(panel.getByRole('group', { name: 'Active: 1' })).toBeInTheDocument();
    expect(panel.getByRole('group', { name: 'Pending: 2' })).toBeInTheDocument();
    expect(panel.getByRole('group', { name: 'Done: 4' })).toBeInTheDocument();
  });

  it('avoids mounting 3D canvas avatars while hidden at cos-wide and mounts them once visible below cos-wide', async () => {
    let observedEl = null;
    let resizeCallback = null;
    vi.stubGlobal('ResizeObserver', class {
      constructor(cb) { resizeCallback = cb; }
      observe(el) { observedEl = el; }
      disconnect() {}
    });

    render(
      <MemoryRouter>
        <CosAgentPanel
          cos={{
            status: { running: true, paused: false, stats: {} },
            agentState: 'idle',
            avatarStyle: 'rigged-image3d-1',
            activeAgentCount: 0,
            pendingTaskCount: 0,
          }}
          activeTab="agents"
          riggedAvatars={[]}
          desktopCollapsed
          onToggleDesktop={vi.fn()}
        />
      </MemoryRouter>,
    );

    expect(observedEl).not.toBeNull();
    // Wide viewport: cos-wide:hidden gives offsetWidth === 0, so 3D canvas does not mount.
    expect(screen.queryByTestId('rigged-avatar')).toBeNull();
    expect(screen.getByRole('group', { name: 'Chief of Staff controls' })).toBeInTheDocument();

    // Narrow viewport (< cos-wide): offsetWidth > 0 mounts the 3D canvas avatar.
    Object.defineProperty(observedEl, 'offsetWidth', { configurable: true, value: 390 });
    await act(async () => { resizeCallback(); });
    expect(await screen.findByTestId('rigged-avatar')).toHaveAttribute('data-variant', 'rigged-image3d-1');

    // Widening back above cos-wide unmounts the 3D canvas avatar.
    Object.defineProperty(observedEl, 'offsetWidth', { configurable: true, value: 0 });
    await act(async () => { resizeCallback(); });
    expect(screen.queryByTestId('rigged-avatar')).toBeNull();
  });
});
