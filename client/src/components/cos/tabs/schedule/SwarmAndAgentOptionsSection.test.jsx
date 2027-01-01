import { fireEvent, render, screen } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';
import SwarmAndAgentOptionsSection from './SwarmAndAgentOptionsSection.jsx';

const config = { type: 'cron', perpetual: false, taskMetadata: { swarmCount: 6 } };
const toggleLabel = { name: 'Overlap scheduled claim batches' };
const showOptions = () => fireEvent.click(screen.getByRole('button', { name: /^Swarm, branches & agent options/ }));

describe('scheduled Claim Issue overlap', () => {
  it('is off until explicitly enabled on a non-perpetual cron swarm', () => {
    const onMetadataChange = vi.fn();
    const { rerender } = render(<SwarmAndAgentOptionsSection taskType="claim-issue"
      config={{ ...config, perpetual: true }} onMetadataChange={onMetadataChange} />);
    showOptions();
    expect(screen.getByRole('button', toggleLabel)).toBeDisabled();
    rerender(<SwarmAndAgentOptionsSection taskType="claim-issue" config={config} onMetadataChange={onMetadataChange} />);
    const toggle = screen.getByRole('button', toggleLabel);
    expect(toggle).toHaveAttribute('aria-pressed', 'false');
    expect(onMetadataChange).not.toHaveBeenCalled();
    fireEvent.click(toggle);
    expect(onMetadataChange).toHaveBeenCalledExactlyOnceWith('parallelClaimBatches', true);
  });

  it.each([{ promptCustomized: true }, { promptSource: 'user' }])('does not enable overlap with a custom prompt (%o)', prompt => {
    const onMetadataChange = vi.fn();
    const custom = { ...config, ...prompt };
    const { rerender } = render(<SwarmAndAgentOptionsSection taskType="claim-issue"
      config={custom} onMetadataChange={onMetadataChange} />);
    showOptions();
    expect(screen.getByRole('button', toggleLabel)).toBeDisabled();
    expect(screen.getByText(/Custom claim prompts use the ordinary schedule/)).toBeInTheDocument();

    rerender(<SwarmAndAgentOptionsSection taskType="claim-issue"
      config={{ ...custom, taskMetadata: { ...custom.taskMetadata, parallelClaimBatches: true } }}
      onMetadataChange={onMetadataChange} />);
    fireEvent.click(screen.getByRole('button', toggleLabel));
    expect(onMetadataChange).toHaveBeenCalledExactlyOnceWith('parallelClaimBatches', false);
  });
});

it('says that the app default decides worktree and PR when the schedule has no choice', () => {
  const saved = [];
  const taskMetadata = { useWorktree: null, openPR: false };
  render(<SwarmAndAgentOptionsSection taskType="security" editMetadata={(edit) => saved.push(edit(taskMetadata))}
    config={{ taskMetadata }} />);
  showOptions();
  expect(screen.getAllByText('app default decides')).toHaveLength(1);
  fireEvent.click(screen.getByRole('button', { name: 'Worktree' }));
  expect(saved).toEqual([{ useWorktree: true, openPR: false }]);
});

describe('one PR per swarm', () => {
  const singlePrToggle = { name: 'Ship each swarm as one PR' };

  it('needs a swarm size and saves the choice', () => {
    const onMetadataChange = vi.fn();
    const { rerender } = render(<SwarmAndAgentOptionsSection taskType="claim-issue"
      config={{ taskMetadata: { swarmCount: 0 } }} onMetadataChange={onMetadataChange} />);
    showOptions();
    expect(screen.getByRole('button', singlePrToggle)).toBeDisabled();
    rerender(<SwarmAndAgentOptionsSection taskType="claim-issue" config={config} onMetadataChange={onMetadataChange} />);
    fireEvent.click(screen.getByRole('button', singlePrToggle));
    expect(onMetadataChange).toHaveBeenCalledExactlyOnceWith('swarmSinglePr', true);
  });
});

describe('global toggles on a read-only task', () => {
  it('give the real reason for each switch the task fixes, not the prompt wording', () => {
    const readOnly = {
      type: 'on-demand',
      managedAgentOptions: ['useWorktree', 'openPR', 'simplify', 'readOnly'],
      taskMetadata: { useWorktree: false, openPR: false, simplify: false, readOnly: true },
    };
    render(<SwarmAndAgentOptionsSection taskType="private-security-assessment" config={readOnly} onMetadataChange={vi.fn()} />);
    showOptions();
    expect(screen.getByText('This task only reads the app, so Worktree is always off.')).toBeInTheDocument();
    expect(screen.queryByText(/prompt handles it/)).not.toBeInTheDocument();
  });
});

it.each([true, false])('keeps each option name the same and describes it (on: %s)', (on) => {
  render(<SwarmAndAgentOptionsSection taskType="security" editMetadata={() => {}}
    config={{ taskMetadata: { useWorktree: on, stallNudge: on } }} />);
  showOptions();
  for (const name of ['Worktree', 'Stall nudge']) {
    const toggle = screen.getByRole('button', { name });
    expect(toggle).toHaveAttribute('aria-pressed', String(on));
    expect(toggle).toHaveAccessibleDescription(/\S/);
  }
  expect(screen.getByRole('button', { name: 'Open PR' })).toHaveAccessibleDescription(/^app default decides/);
});

it.each([true, false])('keeps the File issues only name the same (on: %s)', (on) => {
  render(<SwarmAndAgentOptionsSection taskType="security" editMetadata={() => {}}
    config={{ fileIssuesCapable: true, taskMetadata: { fileIssues: on } }} />);
  showOptions();
  expect(screen.getByRole('button', { name: 'File issues only' })).toHaveAttribute('aria-pressed', String(on));
});
