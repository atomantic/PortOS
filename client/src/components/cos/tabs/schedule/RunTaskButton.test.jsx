import { describe, it, expect, vi, afterEach } from 'vitest';
import { act, render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';

import RunTaskButton from './RunTaskButton';

const APPS = [
  { id: 'app-1', name: 'Example App', repoPath: '~/code/example-app' },
  { id: 'app-2', name: 'Second App', archived: true },
];

// Place the trigger near the right edge of a phone-width viewport — the case
// that used to push the left-anchored panel off-screen.
function stubViewport({ width = 390, height = 780, rect } = {}) {
  Object.defineProperty(window, 'innerWidth', { writable: true, configurable: true, value: width });
  Object.defineProperty(window, 'innerHeight', { writable: true, configurable: true, value: height });
  vi.spyOn(Element.prototype, 'getBoundingClientRect').mockReturnValue({
    top: 600, bottom: 640, left: 300, right: 360, width: 60, height: 200, x: 300, y: 600,
    ...rect,
  });
}

afterEach(() => {
  vi.restoreAllMocks();
});

describe('RunTaskButton', () => {
  it.each([[[]], [[{ id: 'archived', archived: true }]]])('does not run an app task without an active target (%j)', async (apps) => {
    const user = userEvent.setup();
    const onTrigger = vi.fn();
    render(<RunTaskButton taskType="review" apps={apps} onTrigger={onTrigger} />);
    const run = screen.getByRole('button', { name: 'No active apps' });
    expect(run).toBeDisabled();
    await user.click(run);
    expect(onTrigger).not.toHaveBeenCalled();
  });

  it('keeps the app-bound Automation button actionable without an app list', async () => {
    const user = userEvent.setup();
    const onTrigger = vi.fn();
    render(<RunTaskButton taskType="review" appsStatus="loading" onTrigger={onTrigger} appBound />);
    await user.click(screen.getByRole('button', { name: 'Run Now' }));
    expect(onTrigger).toHaveBeenCalledWith('review');
  });

  it('runs an install-wide task with NO app even when apps exist', async () => {
    // The regression this guards: an install-wide sweep dispatches once for the
    // WHOLE install, but the picker only ever calls onTrigger WITH an appId. Left
    // to the default branch, every click on a machine that has apps would quietly
    // reduce the sweep to a single repo, and the install-wide lane would be
    // unreachable from the UI entirely.
    const user = userEvent.setup();
    const onTrigger = vi.fn();
    render(<RunTaskButton taskType="repo-sync" apps={APPS} appsStatus="loading" onTrigger={onTrigger} installWide />);
    await user.click(screen.getByRole('button', { name: /Run on All Apps/i }));
    expect(onTrigger).toHaveBeenCalledWith('repo-sync');
    expect(onTrigger.mock.calls[0]).toHaveLength(1);
    expect(screen.queryByText('Example App')).toBeNull();
  });

  it('runs a programmatic task with NO app, and without the all-apps label', async () => {
    // A programmatic handler acts on PortOS's own records; the server rejects
    // a request that names a managed app, so the picker would produce a dead
    // button on any install that has apps. It is not an install-wide SWEEP
    // either, so it must not claim to run on all of them.
    const user = userEvent.setup();
    const onTrigger = vi.fn();
    render(<RunTaskButton taskType="universe-bible-images" apps={APPS} appsStatus="error" onTrigger={onTrigger} programmatic />);
    expect(screen.queryByRole('button', { name: /Run on All Apps/i })).toBeNull();
    await user.click(screen.getByRole('button', { name: /Run Now/i }));
    expect(onTrigger).toHaveBeenCalledWith('universe-bible-images');
    expect(onTrigger.mock.calls[0]).toHaveLength(1);
  });

  it('lists only active apps alphabetized by name and runs the task on the picked one', async () => {
    const user = userEvent.setup();
    const onTrigger = vi.fn();
    const unsortedApps = [
      { id: 'app-z', name: 'Zebra App' },
      { id: 'app-a', name: 'Alpha App' },
      { id: 'app-m', name: 'Mango App' },
      { id: 'app-archived', name: 'Beta App', archived: true },
    ];
    render(<RunTaskButton taskType="review" apps={unsortedApps} onTrigger={onTrigger} />);
    await user.click(screen.getByRole('button', { name: /Run on App/i }));
    expect(screen.queryByText('Beta App')).toBeNull();

    // Verify alphabetical ordering of rendered app names
    const renderedAppNames = screen
      .getAllByRole('button')
      .map(btn => btn.textContent)
      .filter(text => ['Alpha App', 'Mango App', 'Zebra App'].some(name => text.includes(name)));
    expect(renderedAppNames[0]).toContain('Alpha App');
    expect(renderedAppNames[1]).toContain('Mango App');
    expect(renderedAppNames[2]).toContain('Zebra App');

    await user.click(screen.getByText('Alpha App'));
    expect(onTrigger).toHaveBeenCalledWith('review', 'app-a');
    // Picking an app dismisses the panel.
    expect(screen.queryByText('Alpha App')).toBeNull();
  });

  it('shows sending progress and keeps a receipt at the app-card action', async () => {
    const user = userEvent.setup();
    let resolveTrigger;
    const onTrigger = vi.fn(() => new Promise(resolve => { resolveTrigger = resolve; }));
    render(<RunTaskButton taskType="review" apps={APPS} onTrigger={onTrigger} />);

    await user.click(screen.getByRole('button', { name: /Run on App/i }));
    await user.click(screen.getByText('Example App'));

    expect(screen.getByRole('button', { name: 'Sending…' })).toBeDisabled();
    expect(screen.getByRole('status')).toHaveTextContent('Sending request');

    await act(async () => { resolveTrigger({ id: 'request-1' }); });

    expect(screen.getByRole('status')).toHaveTextContent('Request queued for Example App');
    expect(screen.getByText('Request queued for Example App')).toBeVisible();
    expect(screen.getByRole('status')).toHaveTextContent('Checks and available capacity determine when an agent appears');
    expect(screen.getByRole('button', { name: /Run on App/i })).toBeEnabled();
  });

  it('keeps the app panel inside the viewport on a phone-width screen', async () => {
    stubViewport();
    const user = userEvent.setup();
    render(<RunTaskButton taskType="review" apps={APPS} onTrigger={vi.fn()} />);
    await user.click(screen.getByRole('button', { name: /Run on App/i }));

    const panel = screen.getByText('Example App').closest('div.fixed');
    expect(panel).toBeTruthy();
    const left = Number.parseFloat(panel.style.left);
    const width = Number.parseFloat(panel.style.width);
    expect(left).toBeGreaterThanOrEqual(8);
    // The pre-migration panel was pinned to the trigger's left edge and only
    // narrowed by max-w, so it ran past the right edge instead of moving.
    expect(left + width).toBeLessThanOrEqual(window.innerWidth - 8);
  });

  it("moves focus into the app panel and Escape closes it, returning focus to the trigger", async () => {
    const user = userEvent.setup();
    render(<RunTaskButton taskType="review" apps={APPS} onTrigger={vi.fn()} />);
    const trigger = screen.getByRole('button', { name: /Run on App/i });
    expect(trigger).toHaveAttribute('aria-haspopup', 'dialog');
    expect(trigger).toHaveAttribute('aria-expanded', 'false');
    trigger.focus();
    await user.keyboard('{Enter}');

    const dialog = screen.getByRole('dialog', { name: /Select an app to run review on/ });
    expect(dialog).toHaveAttribute('aria-modal', 'true');
    expect(trigger).toHaveAttribute('aria-controls', dialog.id);
    expect(trigger).toHaveAttribute('aria-expanded', 'true');
    const option = within(dialog).getByRole('button', { name: /Example App/ });
    expect(option).toHaveFocus();
    await user.tab({ shift: true });
    expect(within(dialog).getByRole('button', { name: 'Cancel' })).toHaveFocus();
    await user.tab();
    expect(option).toHaveFocus();

    await user.keyboard('{Escape}');
    expect(dialog).not.toBeInTheDocument();
    expect(trigger).toHaveAttribute('aria-expanded', 'false');
    expect(trigger).not.toHaveAttribute('aria-controls');
    expect(trigger).toHaveFocus();
  });

  it('isolates background content and keeps app options at least 44px tall', async () => {
    const user = userEvent.setup();
    const { container } = render(<RunTaskButton taskType="review" apps={APPS} onTrigger={vi.fn()} />);
    const trigger = screen.getByRole('button', { name: /Run on App/i });

    await user.click(trigger);

    const dialog = screen.getByRole('dialog');
    const option = within(dialog).getByRole('button', { name: /Example App/ });
    expect(container).toHaveAttribute('inert');
    expect(container).toHaveAttribute('aria-hidden', 'true');
    expect(option.className).toContain('min-h-[44px]');

    await user.keyboard('{Escape}');
    expect(container).not.toHaveAttribute('inert');
    expect(container).not.toHaveAttribute('aria-hidden');
  });
});
