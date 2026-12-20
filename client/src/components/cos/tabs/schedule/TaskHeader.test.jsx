import { describe, it, expect } from 'vitest';
import { render, screen } from '@testing-library/react';
import TaskHeader from './TaskHeader';

const baseConfig = { enabled: true, type: 'on-demand' };

function renderHeader(overrides = {}, orderStep = undefined, taskType = 'better-complexity') {
  render(<TaskHeader taskType={taskType} config={{ ...baseConfig, ...overrides }} orderStep={orderStep} />);
}

describe('TaskHeader advisory run order', () => {
  it('names the tasks to run first instead of describing them in prose', () => {
    renderHeader({ suggestedAfter: ['module-hygiene'] }, 4);
    expect(screen.getByText('Run first:')).toBeInTheDocument();
    expect(screen.getByText('module-hygiene')).toBeInTheDocument();
  });

  it('shows the order step for a task inside the sequence', () => {
    renderHeader({ suggestedAfter: ['module-hygiene'] }, 4);
    expect(screen.getByTitle(/Suggested order step 4 — run module-hygiene first/)).toBeInTheDocument();
  });

  it('shows no step for a task outside the sequence — unordered is not "first"', () => {
    renderHeader({}, undefined, 'claim-issue');
    expect(screen.queryByTitle(/Suggested order step/)).not.toBeInTheDocument();
    expect(screen.queryByText('Run first:')).not.toBeInTheDocument();
  });

  it('keeps the rationale prose as a separate line from the named order', () => {
    renderHeader({ suggestedAfter: ['module-hygiene'], runGuidance: 'Remeasures the functions that survived the ladder.' }, 4);
    expect(screen.getByText('Remeasures the functions that survived the ladder.')).toBeInTheDocument();
    expect(screen.getByText('Run first:')).toBeInTheDocument();
  });

  it('renders display name with flex-wrap header container to prevent truncation on mobile', () => {
    renderHeader({ displayName: 'Branch Reconciler' }, undefined, 'branch-reconcile');
    const titleEl = screen.getByText('Branch Reconciler');
    expect(titleEl).toBeInTheDocument();
    expect(titleEl).toHaveAttribute('title', 'Branch Reconciler');
    // Check header container flex-wrap class
    const titleContainer = titleEl.closest('.flex-1');
    expect(titleContainer).toHaveClass('min-w-0', 'max-w-full', 'basis-52');
    expect(titleContainer).not.toHaveClass('min-w-fit');
    expect(titleContainer?.parentElement).toHaveClass('flex-wrap');
  });

  it('lets the badge row shrink inside the card so long titles cannot push it past the track', () => {
    renderHeader({ displayName: 'Branch Reconciler' }, undefined, 'branch-reconcile');
    const titleContainer = screen.getByText('Branch Reconciler').closest('.flex-1');
    const badgeRow = titleContainer?.nextElementSibling;
    expect(badgeRow).toHaveClass('min-w-0', 'max-w-full');
    expect(badgeRow).not.toHaveClass('shrink-0');
  });
});
