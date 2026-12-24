import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen } from '@testing-library/react';

vi.mock('../../voice/VoicePicker', () => ({ default: () => null }));
vi.mock('../../ui/Toast', () => ({ default: Object.assign(vi.fn(), { error: vi.fn(), success: vi.fn() }) }));
vi.mock('../../../services/apiPipeline.js', () => ({
  extractPipelineAudioLines: vi.fn(),
  renderPipelineAudioLine: vi.fn(),
  patchPipelineAudioLine: vi.fn(),
  PIPELINE_STAGE_LABELS: { audio: 'Audio' },
  PIPELINE_STAGE_STATUS_LABEL: { ready: 'Ready' },
  PIPELINE_STAGE_STATUS_COLOR: { ready: 'text-port-success' },
}));

import AudioDialogueLines from './AudioDialogueLines.jsx';

describe('AudioDialogueLines captions', () => {
  beforeEach(() => {
    vi.spyOn(URL, 'createObjectURL').mockReturnValue('blob:dialogue-vtt-1');
    vi.spyOn(URL, 'revokeObjectURL').mockImplementation(() => {});
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('wires a populated WebVTT caption track and transcript toggle from line.text', () => {
    const { container } = render(
      <AudioDialogueLines
        issue={{ id: 'issue-1', stages: { storyboards: { scenes: [] } } }}
        stage={{
          status: 'ready',
          lines: [
            {
              characterName: 'Captain',
              characterId: 'char-1',
              text: 'All hands to stations.',
              audioFilename: 'line-01.wav',
              verification: { status: 'matched', heard: 'All hands to stations.' },
            },
          ],
        }}
        onStageUpdate={vi.fn()}
      />,
    );

    const audio = container.querySelector('audio');
    expect(audio).not.toBeNull();
    const track = audio.querySelector('track');
    expect(track).not.toBeNull();
    expect(track).toHaveAttribute('kind', 'captions');
    expect(track).toHaveAttribute('src', 'blob:dialogue-vtt-1');
    expect(track).toHaveAttribute('srclang', 'en');

    const toggle = screen.getByRole('button', { name: 'Captions' });
    fireEvent.click(toggle);
    expect(screen.getByText('All hands to stations.', { selector: 'div' })).toBeInTheDocument();
  });
});
