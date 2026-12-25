import { describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen } from '@testing-library/react';
import { MemoryRouter } from '../../../lib/router/index.js';
import PostStartCard from './PostStartCard.jsx';

const BASE_PROPS = {
  primaryAction: {
    label: 'Recommended: Dual N-Back + Mental Math Warmup',
    detail: '2 drills · due today for streak continuity',
    onClick: vi.fn(),
  },
  compositionExcludesAll: false,
  domainCount: 3,
  quickPlan: {
    selected: [{ type: 'n-back', reviewLabel: '2-back' }],
    estimatedDurationSec: 300,
    omittedDomains: [],
    omittedReviews: [],
  },
  quickDurationMin: 5,
  quickDurationSaveState: 'idle',
  handleQuickDurationChange: vi.fn(),
  handleQuickSession: vi.fn(),
  hasSessionDrills: true,
  handleStart: vi.fn(),
  mode: 'test',
  setMode: vi.fn(),
  benchmarkState: 'idle',
  benchmarkError: null,
  handleBenchmarkSession: vi.fn(),
  conditions: { sleepQuality: '', caffeine: '', stress: '', note: '' },
  setConditions: vi.fn(),
  showConditions: false,
  setShowConditions: vi.fn(),
};

const renderCard = (overrides = {}) => render(
  <MemoryRouter>
    <PostStartCard {...BASE_PROPS} {...overrides} />
  </MemoryRouter>,
);

describe('PostStartCard CTA hierarchy', () => {
  it('keeps a single solid accent fill on the primary CTA without truncating its label', () => {
    renderCard();

    const primaryBtn = screen.getByRole('button', { name: /Recommended: Dual N-Back/ });
    expect(primaryBtn.className).toContain('bg-port-accent');
    const titleSpan = screen.getByText('Recommended: Dual N-Back + Mental Math Warmup');
    expect(titleSpan.className).not.toContain('truncate');
    expect(titleSpan.className).toContain('break-words');

    const quickBtn = screen.getByRole('button', { name: /Quick 5 Min/ });
    expect(quickBtn.className).toContain('port-btn-tint');
    expect(quickBtn.className).not.toContain('bg-port-success');

    const fullBtn = screen.getByRole('button', { name: 'Full Test' });
    expect(fullBtn.className).toContain('port-btn-secondary');
    expect(fullBtn.className).not.toContain('bg-port-accent');

    const benchmarkBtn = screen.getByRole('button', { name: 'Fixed Benchmark' });
    expect(benchmarkBtn.className).toContain('port-btn-secondary');
    expect(benchmarkBtn.className).not.toContain('border-port-accent');
  });

  it('distinguishes train mode from test and benchmark assessments', () => {
    renderCard({ mode: 'train' });

    expect(screen.getByRole('button', { name: 'Full Training' })).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Full Test' })).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Fixed Benchmark' })).not.toBeInTheDocument();
  });

  it('renders Test and Train as a quiet segmented control without solid accent fills', () => {
    const setMode = vi.fn();
    renderCard({ mode: 'test', setMode });

    const group = screen.getByRole('group', { name: 'Session mode' });
    expect(group).toBeInTheDocument();

    const testBtn = screen.getByRole('button', { name: 'Test' });
    const trainBtn = screen.getByRole('button', { name: 'Train' });
    expect(testBtn).toHaveAttribute('aria-pressed', 'true');
    expect(trainBtn).toHaveAttribute('aria-pressed', 'false');
    expect(testBtn.className).not.toContain('bg-port-accent');
    expect(trainBtn.className).not.toContain('bg-port-accent');

    fireEvent.click(trainBtn);
    expect(setMode).toHaveBeenCalledWith('train');
  });
});
