import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, screen, fireEvent, act } from '@testing-library/react';
import DrillTransition from './DrillTransition';
import { DRILL_TO_DOMAIN } from './constants';

const baseProps = {
  nextDrillType: 'multiplication',
  drillIndex: 1,
  drillCount: 3,
  completedResults: [{ type: 'doubling-chain', score: 90 }],
};

// The countdown reschedules a new 1000ms setTimeout from each re-render, so a
// single bulk `advanceTimersByTime(3000)` races the timer queue against
// React's flush. Ticking one second at a time (each wrapped in its own act())
// lets each render settle before the component's effect arms the next timer.
async function tickSeconds(n) {
  for (let i = 0; i < n; i++) {
    await act(async () => {
      vi.advanceTimersByTime(1000);
    });
  }
}

describe('DrillTransition', () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it('auto-advances after the 3s countdown by default', async () => {
    const onContinue = vi.fn();
    render(<DrillTransition {...baseProps} onContinue={onContinue} />);
    expect(onContinue).not.toHaveBeenCalled();
    await tickSeconds(3);
    expect(onContinue).toHaveBeenCalledTimes(1);
  });

  it('does not auto-retry after a failed generation, and shows the error', async () => {
    const onContinue = vi.fn();
    render(<DrillTransition {...baseProps} onContinue={onContinue} error="provider down" />);
    await tickSeconds(5);
    expect(onContinue).not.toHaveBeenCalled();
    expect(screen.getByRole('alert').textContent).toMatch(/provider down/);
    fireEvent.click(screen.getByRole('button', { name: /Retry drill/ }));
    expect(onContinue).toHaveBeenCalledTimes(1);
  });

  it('"Continue now" advances immediately without waiting for the countdown', () => {
    const onContinue = vi.fn();
    render(<DrillTransition {...baseProps} onContinue={onContinue} />);
    fireEvent.click(screen.getByRole('button', { name: /Continue now/ }));
    expect(onContinue).toHaveBeenCalledTimes(1);
  });

  it('clicking Pause stops the auto-advance countdown', async () => {
    const onContinue = vi.fn();
    render(<DrillTransition {...baseProps} onContinue={onContinue} />);
    fireEvent.click(screen.getByRole('button', { name: 'Pause' }));
    await tickSeconds(5);
    expect(onContinue).not.toHaveBeenCalled();
    expect(screen.getByText(/auto-advance stopped/)).toBeTruthy();
  });

  it('clicking Resume after Pause lets the countdown continue', async () => {
    const onContinue = vi.fn();
    render(<DrillTransition {...baseProps} onContinue={onContinue} />);
    fireEvent.click(screen.getByRole('button', { name: 'Pause' }));
    await tickSeconds(5);
    expect(onContinue).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole('button', { name: 'Resume' }));
    await tickSeconds(3);
    expect(onContinue).toHaveBeenCalledTimes(1);
  });

  it('Resume still resumes the countdown when the browser leaves focus on the button after a click, without stealing keyboard focus', async () => {
    // Regression: Chrome/Edge/Windows Firefox keep focus on a <button> after
    // a real click (jsdom's fireEvent.click does not model this, which is
    // why an earlier version of this test didn't catch it). Without
    // resetting hoveringFocus on toggle, it would stay true forever once
    // the Pause/Resume button is focused, permanently pausing the
    // countdown — clicking "Resume" would never actually resume it. The fix
    // must NOT blur the button to work around this — that would strand a
    // keyboard user's focus — so also assert focus stays on the button.
    const onContinue = vi.fn();
    render(<DrillTransition {...baseProps} onContinue={onContinue} />);
    const pauseButton = screen.getByRole('button', { name: 'Pause' });
    act(() => { pauseButton.focus(); });
    fireEvent.click(pauseButton);
    expect(document.activeElement).toBe(pauseButton);
    await tickSeconds(5);
    expect(onContinue).not.toHaveBeenCalled();

    const resumeButton = screen.getByRole('button', { name: 'Resume' });
    expect(document.activeElement).toBe(resumeButton); // same element, re-labeled
    fireEvent.click(resumeButton);
    expect(document.activeElement).toBe(resumeButton);
    await tickSeconds(3);
    expect(onContinue).toHaveBeenCalledTimes(1);
  });

  it('hovering the card pauses the countdown, and un-hovering resumes it', async () => {
    const onContinue = vi.fn();
    const { container } = render(<DrillTransition {...baseProps} onContinue={onContinue} />);
    const card = container.firstChild;
    fireEvent.mouseEnter(card);
    await tickSeconds(5);
    expect(onContinue).not.toHaveBeenCalled();
    fireEvent.mouseLeave(card);
    await tickSeconds(3);
    expect(onContinue).toHaveBeenCalledTimes(1);
  });

  it('focusing an element inside the card pauses the countdown', async () => {
    const onContinue = vi.fn();
    render(<DrillTransition {...baseProps} onContinue={onContinue} />);
    fireEvent.focus(screen.getByRole('button', { name: 'Pause' }));
    await tickSeconds(5);
    expect(onContinue).not.toHaveBeenCalled();
  });

  it('a manual Pause survives hover ending — countdown stays stopped', async () => {
    const onContinue = vi.fn();
    const { container } = render(<DrillTransition {...baseProps} onContinue={onContinue} />);
    const card = container.firstChild;
    fireEvent.mouseEnter(card);
    fireEvent.click(screen.getByRole('button', { name: 'Pause' }));
    fireEvent.mouseLeave(card);
    await tickSeconds(5);
    expect(onContinue).not.toHaveBeenCalled();
  });

  it('a focus-driven pause survives the mouse leaving the card (hover and focus are independent)', async () => {
    // Regression: hover and focus used to collapse into one boolean, so a
    // mouseleave while a control still held keyboard focus silently resumed
    // the countdown even though the user never blurred the focused control.
    const onContinue = vi.fn();
    const { container } = render(<DrillTransition {...baseProps} onContinue={onContinue} />);
    const card = container.firstChild;
    fireEvent.mouseEnter(card);
    fireEvent.focus(screen.getByRole('button', { name: 'Pause' }));
    fireEvent.mouseLeave(card);
    await tickSeconds(5);
    expect(onContinue).not.toHaveBeenCalled();
  });

  it('a hover-driven pause survives a blur inside the card (focus and hover are independent)', async () => {
    // Mirror of the above: leaving keyboard focus (blur) while the mouse is
    // still hovering the card must not resume the countdown either.
    const onContinue = vi.fn();
    const { container } = render(<DrillTransition {...baseProps} onContinue={onContinue} />);
    const card = container.firstChild;
    const pauseButton = screen.getByRole('button', { name: 'Pause' });
    fireEvent.focus(pauseButton);
    fireEvent.mouseEnter(card);
    fireEvent.blur(pauseButton, { relatedTarget: null });
    await tickSeconds(5);
    expect(onContinue).not.toHaveBeenCalled();
  });

  // Regression: DOMAIN_ICONS was missing a `cognitive` entry, so transitioning
  // into a cognitive drill (e.g. after a math drill) resolved `Icon` to
  // undefined and crashed the run page with React error #130. Every DOMAINS
  // key must have a renderable icon in the transition card.
  it('renders without crashing for every drill type in every domain', () => {
    for (const type of Object.keys(DRILL_TO_DOMAIN)) {
      const { unmount } = render(
        <DrillTransition {...baseProps} nextDrillType={type} onContinue={vi.fn()} />,
      );
      unmount();
    }
  });

  it('renders "Finish & save completed drills" for non-benchmark runs with completed drills and calls onFinishEarly', () => {
    const onContinue = vi.fn();
    const onFinishEarly = vi.fn();
    render(
      <DrillTransition
        {...baseProps}
        onContinue={onContinue}
        onFinishEarly={onFinishEarly}
        isBenchmark={false}
      />,
    );
    const finishButton = screen.getByRole('button', { name: 'Finish & save completed drills' });
    fireEvent.click(finishButton);
    expect(onFinishEarly).toHaveBeenCalledTimes(1);
    expect(onContinue).not.toHaveBeenCalled();
  });

  it('hides the early-save button for fixed benchmark runs', () => {
    render(
      <DrillTransition
        {...baseProps}
        onContinue={vi.fn()}
        onFinishEarly={vi.fn()}
        isBenchmark={true}
      />,
    );
    expect(screen.queryByRole('button', { name: 'Finish & save completed drills' })).toBeNull();
  });

  it('hides the early-save button when no drills have been completed yet', () => {
    render(
      <DrillTransition
        {...baseProps}
        completedResults={[]}
        onContinue={vi.fn()}
        onFinishEarly={vi.fn()}
        isBenchmark={false}
      />,
    );
    expect(screen.queryByRole('button', { name: 'Finish & save completed drills' })).toBeNull();
  });

  it('pauses the auto-advance countdown while interacting with the early-save button', async () => {
    const onContinue = vi.fn();
    render(
      <DrillTransition
        {...baseProps}
        onContinue={onContinue}
        onFinishEarly={vi.fn()}
        isBenchmark={false}
      />,
    );
    const finishButton = screen.getByRole('button', { name: 'Finish & save completed drills' });
    fireEvent.pointerDown(finishButton);
    await tickSeconds(5);
    expect(onContinue).not.toHaveBeenCalled();
  });
});
