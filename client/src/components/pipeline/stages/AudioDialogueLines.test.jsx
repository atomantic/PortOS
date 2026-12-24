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

describe('AudioDialogueLines captions and transcripts', () => {
  beforeEach(() => {
    vi.spyOn(URL, 'createObjectURL').mockReturnValue('blob:dialogue-vtt-1');
    vi.spyOn(URL, 'revokeObjectURL').mockImplementation(() => {});
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('exposes verified heard transcript separately without turning editable script text into a <track>', () => {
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

    const textarea = screen.getByLabelText('Dialogue line 1 text');
    fireEvent.change(textarea, { target: { value: 'Unsaved edited draft text' } });

    const audio = container.querySelector('audio');
    expect(audio).not.toBeNull();
    expect(audio.querySelector('track')).toBeNull();

    const toggle = screen.getByRole('button', { name: 'Heard transcript' });
    fireEvent.click(toggle);
    const region = screen.getByRole('region', { name: 'Heard transcript' });
    expect(region).toHaveTextContent('All hands to stations.');
    expect(region).not.toHaveTextContent('Unsaved edited draft text');
  });

  it('binds a WebVTT caption track only when validated timed caption cues exist', () => {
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
              captionCues: [{ start: 0, end: 2.2, text: 'All hands to stations.' }],
            },
          ],
        }}
        onStageUpdate={vi.fn()}
      />,
    );

    const track = container.querySelector('audio track');
    expect(track).not.toBeNull();
    expect(track).toHaveAttribute('kind', 'captions');
    expect(track).toHaveAttribute('src', 'blob:dialogue-vtt-1');
    expect(track).toHaveAttribute('srclang', 'en');
  });
});
