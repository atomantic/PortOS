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
});
