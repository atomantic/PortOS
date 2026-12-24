import { act, fireEvent, render, screen, within } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import ReviewerGroupsEditor from './ReviewerGroupsEditor';

afterEach(() => vi.useRealTimers());

it('shows partial pauses, healthy later tiers, all-paused fallback and expiry without emitting configuration', () => {
  vi.useFakeTimers();
  vi.setSystemTime(1000);
  const onChange = vi.fn();
  const onGroupsChange = vi.fn();
  const props = {
    groups: [
      { id: 'primary', reviewers: ['codex', 'ollama'] },
      { id: 'second', reviewers: ['lmstudio'] },
      { id: 'third', reviewers: ['claude'] },
    ],
    onChange, onGroupsChange,
    reviewerHealth: { codex: { pausedUntil: 2000 }, lmstudio: { pausedUntil: 1500 } },
  };
  const view = render(<ReviewerGroupsEditor {...props} />);
  const primary = screen.getByRole('region', { name: 'Primary' });
  expect(primary).toHaveTextContent('Paused members');
  expect(screen.getByRole('region', { name: 'Fallback 2' })).toHaveTextContent('Active tier');
  // Display is the runtime's stable partition, without changing saved order.
  const rowHandles = within(primary).getAllByRole('button', { name: /^Drag .* in Primary$/ });
  expect(rowHandles.map(node => node.getAttribute('aria-label'))).toEqual(['Drag ollama in Primary', 'Drag codex in Primary']);
  expect(within(primary).getByLabelText('Move Codex earlier')).toBeDisabled();
  expect(within(primary).getByLabelText('Move Ollama later')).toBeDisabled();
  act(() => vi.advanceTimersByTime(499));
  expect(screen.getByRole('region', { name: 'Fallback 2' })).toHaveTextContent('Active tier');
  act(() => vi.advanceTimersByTime(1));
  expect(screen.getByRole('region', { name: 'Fallback 1' })).toHaveTextContent('Active tier');
  act(() => vi.advanceTimersByTime(500));
  expect(primary).toHaveTextContent('Active tier');
  view.rerender(<ReviewerGroupsEditor {...props} reviewerHealth={{ codex: { pausedUntil: 3000 }, lmstudio: { pausedUntil: 3000 }, claude: { pausedUntil: 3000 } }} />);
  expect(primary).toHaveTextContent('Selected · paused members');
  expect(onChange).not.toHaveBeenCalled();
  expect(onGroupsChange).not.toHaveBeenCalled();
});

it('renders failure counts on members and tier summaries', () => {
  vi.useFakeTimers();
  vi.setSystemTime(1000);
  const props = {
    groups: [
      { id: 'primary', reviewers: ['provider:opencode-orcarouter'] },
      { id: 'second', reviewers: ['provider:nvidia-nim'] },
    ],
    onChange: vi.fn(),
    onGroupsChange: vi.fn(),
    reviewerHealth: {
      'provider:opencode-orcarouter': { pausedUntil: 2000, failureCount: 3 },
      'provider:nvidia-nim': { failureCount: 1 },
    },
  };
  render(<ReviewerGroupsEditor {...props} />);
  const primary = screen.getByRole('region', { name: 'Primary' });
  expect(primary).toHaveTextContent('Paused members (3 failures)');
  expect(primary).toHaveTextContent('3 failures');

  const fallback = screen.getByRole('region', { name: 'Fallback 1' });
  expect(fallback).toHaveTextContent('Active tier');
  // Fallbacks are summarized until opened; the summary still names member failures.
  expect(fallback).toHaveTextContent('nvidia-nim · 1 failure');
  expect(within(fallback).queryByLabelText(/^Tier for /)).not.toBeInTheDocument();
  fireEvent.click(within(fallback).getByRole('button', { name: 'Edit Fallback 1' }));
  expect(within(fallback).getByLabelText('Tier for provider:nvidia-nim in Fallback 1')).toBeInTheDocument();
  expect(fallback).toHaveTextContent('1 failure');
  expect(fallback).not.toHaveTextContent('Unpaused');
});

it('promotes any tier to Primary in one click and keeps the rest in order', () => {
  const onGroupsChange = vi.fn();
  const groups = [
    { id: 'a', reviewers: ['codex'] },
    { id: 'b', reviewers: ['ollama'] },
    { id: 'c', reviewers: ['claude'] },
  ];
  render(<ReviewerGroupsEditor groups={groups} onGroupsChange={onGroupsChange} onChange={vi.fn()}
    reviewerModels={{ claude: 'example-model' }} reviewerEfforts={{ claude: 'high' }} />);
  expect(screen.queryByRole('button', { name: 'Make Primary primary' })).not.toBeInTheDocument();
  const third = screen.getByRole('region', { name: 'Fallback 2' });
  expect(third).toHaveTextContent('example-model · high');
  fireEvent.click(within(third).getByRole('button', { name: 'Make Fallback 2 primary' }));
  expect(onGroupsChange).toHaveBeenCalledWith([groups[2], groups[0], groups[1]]);
  expect(screen.getByText('Fallback 2 is now Primary.')).toBeInTheDocument();
});

it('keeps one-step tier reorder buttons visible at all viewport widths and swaps fallback tiers without promoting to Primary', () => {
  const onGroupsChange = vi.fn();
  const groups = [
    { id: 'a', reviewers: ['codex'] },
    { id: 'b', reviewers: ['ollama'] },
    { id: 'c', reviewers: ['claude'] },
  ];
  render(<ReviewerGroupsEditor groups={groups} onGroupsChange={onGroupsChange} onChange={vi.fn()} />);

  const fallback1 = screen.getByRole('region', { name: 'Fallback 1' });
  const fallback2 = screen.getByRole('region', { name: 'Fallback 2' });
  const moveLaterBtn = within(fallback1).getByRole('button', { name: 'Move Fallback 1 later' });
  const moveEarlierBtn = within(fallback2).getByRole('button', { name: 'Move Fallback 2 earlier' });

  // Always flex (never hidden below sm) with 44px touch targets for narrow/coarse viewports.
  expect(moveLaterBtn).toHaveClass('flex', 'min-h-11', 'min-w-11');
  expect(moveLaterBtn).not.toHaveClass('hidden');
  expect(moveEarlierBtn).toHaveClass('flex', 'min-h-11', 'min-w-11');
  expect(moveEarlierBtn).not.toHaveClass('hidden');

  fireEvent.click(moveEarlierBtn);
  expect(onGroupsChange).toHaveBeenCalledWith([groups[0], groups[2], groups[1]]);
  expect(screen.getByText('Fallback 2 moved to Fallback 1.')).toHaveAttribute('role', 'status');
});
