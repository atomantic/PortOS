import { describe, expect, it, vi } from 'vitest';
import { render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter } from '../../lib/router/index.js';
import CosAgentPanel from './CosAgentPanel';
import { STATE_MESSAGES } from './constants';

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
