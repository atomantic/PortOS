import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, screen, cleanup } from '@testing-library/react';
import userEvent from '@testing-library/user-event';

const { themeMode } = vi.hoisted(() => ({ themeMode: { current: 'night' } }));
vi.mock('../ThemeContext', () => ({
  useThemeContext: () => ({ theme: { mode: themeMode.current } }),
}));

import { AGENT_STATES } from './constants';
import { chipColors, parseColor, contrastRatio, chipBackdrop } from '../../lib/chipContrast';
import TerminalCoSPanel from './TerminalCoSPanel';

const renderPanel = (state) => render(
  <TerminalCoSPanel
    state={state}
    speaking={false}
    statusMessage="Processing..."
    eventLogs={[]}
    running={false}
    onStart={() => {}}
    onStop={() => {}}
    stats={{}}
  />
);

// The ASCII art rows are the only elements painted with the state color.
const asciiRows = (container) => [...container.querySelectorAll('div[style*="color"]')];

beforeEach(() => { themeMode.current = 'night'; });
afterEach(cleanup);

describe('TerminalCoSPanel state color', () => {
  // `AGENT_STATES` is an intentional 7-way category palette tuned for near-black
  // surfaces, but this panel's surface follows the theme — `thinking`'s amber
  // (#f59e0b) renders at ~2.1:1 on a day theme. This is the #1909 follow-up.
  it.each(['day', 'night'])('grades the state color for the %s theme mode', (mode) => {
    themeMode.current = mode;
    const { container } = renderPanel('thinking');

    const rows = asciiRows(container);
    expect(rows.length).toBeGreaterThan(0);
    const other = mode === 'day' ? 'night' : 'day';
    for (const row of rows) {
      // parseColor on both sides: jsdom normalizes an inline `#rrggbb` to `rgb(…)`,
      // so raw string comparison would pass no matter which mode was used.
      expect(parseColor(row.style.color))
        .toEqual(parseColor(chipColors(AGENT_STATES.thinking.color, mode).color));
      expect(parseColor(row.style.color))
        .not.toEqual(parseColor(chipColors(AGENT_STATES.thinking.color, other).color));
    }
  });

  it('clears WCAG AA in both modes for every agent state', () => {
    for (const mode of ['day', 'night']) {
      themeMode.current = mode;
      for (const [state, config] of Object.entries(AGENT_STATES)) {
        cleanup();
        const { container } = renderPanel(state);
        const ink = parseColor(asciiRows(container)[0].style.color);
        expect(contrastRatio(ink, chipBackdrop(parseColor(config.color), mode)), `${state} on ${mode}`)
          .toBeGreaterThanOrEqual(4.5);
      }
    }
  });

  it('still labels the state from the same config entry', () => {
    renderPanel('thinking');
    expect(screen.getByText(/Thinking/)).toBeInTheDocument();
  });
});

describe('TerminalCoSPanel daemon status', () => {
  const renderStatus = (running, paused) => render(
    <TerminalCoSPanel state="sleeping" speaking={false} statusMessage="" eventLogs={[]}
      running={running} paused={paused} onStart={() => {}} onStop={() => {}} stats={{}} />
  );

  it.each([
    [true, true, ['PAUSED', 'paused']],
    [true, false, ['ACTIVE', 'running']],
    [false, true, ['IDLE', 'stopped']],
  ])('running=%s paused=%s shows %j', (running, paused, [upper, lower]) => {
    renderStatus(running, paused);
    expect(screen.getAllByText(upper).length).toBeGreaterThan(0);
    expect(screen.getByText(lower)).toBeInTheDocument();
    if (!(running && paused)) expect(screen.queryByText(/paused/i)).toBeNull();
  });
});

// jsdom has no layout, so both the mobile and desktop control rows are mounted
// at once; queries are scoped by visible text (`pause` vs `./pause`) to pick
// the variant under test.
describe('TerminalCoSPanel pause/resume controls', () => {
  const renderControls = ({ running, paused, pendingAction, onPause = vi.fn(), onResume = vi.fn(), onStop = vi.fn() }) => ({
    onPause,
    onResume,
    onStop,
    ...render(
      <TerminalCoSPanel state="sleeping" speaking={false} statusMessage="" eventLogs={[]}
        running={running} paused={paused} onStart={() => {}} onStop={onStop}
        onPause={onPause} onResume={onResume} pendingAction={pendingAction} stats={{}} />
    ),
  });
  const variant = (name, text) => screen.getAllByRole('button', { name })
    .find((b) => b.textContent.trim() === text);

  it('disables daemon controls in both layouts while an action is pending', () => {
    renderControls({ running: true, paused: false, pendingAction: 'stop' });
    const buttons = screen.getAllByRole('button', { name: /^(Pause|Stop) Chief of Staff$/ });
    expect(buttons).toHaveLength(4);
    for (const button of buttons) expect(button).toBeDisabled();
  });

  it('renders a pause control beside stop in both mobile and desktop views while running', async () => {
    const user = userEvent.setup();
    const { onPause, onResume, onStop } = renderControls({ running: true, paused: false });

    const mobile = variant('Pause Chief of Staff', 'pause');
    const desktop = variant('Pause Chief of Staff', './pause');
    expect(mobile).toBeDefined();
    expect(desktop).toBeDefined();
    expect(variant('Stop Chief of Staff', 'stop')).toBeDefined();
    expect(variant('Stop Chief of Staff', './stop')).toBeDefined();
    expect(screen.queryByRole('button', { name: /resume/i })).toBeNull();
    expect(screen.queryByRole('button', { name: /start/i })).toBeNull();

    await user.click(mobile);
    await user.click(desktop);
    expect(onPause).toHaveBeenCalledTimes(2);
    expect(onResume).not.toHaveBeenCalled();
    expect(onStop).not.toHaveBeenCalled();
  });

  it('renders a resume control in both views while paused and calls onResume', async () => {
    const user = userEvent.setup();
    const { onPause, onResume } = renderControls({ running: true, paused: true });

    const mobile = variant('Resume Chief of Staff', 'resume');
    const desktop = variant('Resume Chief of Staff', './resume');
    expect(mobile).toBeDefined();
    expect(desktop).toBeDefined();
    expect(screen.queryByRole('button', { name: /^Pause Chief/ })).toBeNull();

    await user.click(mobile);
    await user.click(desktop);
    expect(onResume).toHaveBeenCalledTimes(2);
    expect(onPause).not.toHaveBeenCalled();
  });

  it('shows neither pause nor resume when the daemon is stopped', () => {
    renderControls({ running: false, paused: false });
    expect(screen.queryByRole('button', { name: /pause|resume/i })).toBeNull();
    expect(variant('Start Chief of Staff', 'start')).toBeDefined();
    expect(variant('Start Chief of Staff', './start')).toBeDefined();
  });

  it('uses container-query breakpoints and coarse-pointer hit areas, not viewport lg:', () => {
    const { container } = renderControls({ running: true, paused: false });
    expect(container.innerHTML).not.toMatch(/(^|[\s"'])lg:/);
    expect(container.innerHTML).toMatch(/cos-wide:/);
    const mobile = variant('Pause Chief of Staff', 'pause');
    expect(mobile).toHaveClass('pointer-coarse:min-h-11');
    expect(variant('Stop Chief of Staff', 'stop')).toHaveClass('pointer-coarse:min-h-11');
  });
});
