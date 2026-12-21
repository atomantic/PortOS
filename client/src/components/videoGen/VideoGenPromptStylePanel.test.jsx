import { useState } from 'react';
import { act, fireEvent, render, screen } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';
import VideoGenPromptStylePanel from './VideoGenPromptStylePanel.jsx';
import { NO_VIDEO_CUES } from '../../../../server/lib/video/videoPromptCues.js';

const CINEMATIC = { id: 'cinematic', label: 'Cinematic', category: 'Film', prompt: 'cinematic film still, anamorphic lens, teal and orange grade' };

vi.mock('../../services/apiImageVideo', () => ({ listImageStylePresets: vi.fn(async () => [CINEMATIC]) }));
vi.mock('../media/UniverseStylePicker', () => ({ default: () => null }));
vi.mock('../media/PromptEnhancer', () => ({ default: () => null }));

function Harness({ initialMode = 'text', initialPrompt = 'a fox at dusk', initialStyle = null }) {
  const [mode, setMode] = useState(initialMode);
  const [videoCues, setVideoCues] = useState(NO_VIDEO_CUES);
  const [stylePreset, setStylePreset] = useState(initialStyle);
  const promptFields = {
    prompt: initialPrompt, setPrompt: vi.fn(), negativePrompt: '', setNegativePrompt: vi.fn(),
    stylePreset, setStylePreset, selectedUniverse: null, setSelectedUniverse: vi.fn(), videoCues, setVideoCues,
  };
  return (
    <>
      <button type="button" onClick={() => setMode(mode === 'text' ? 'image' : 'text')}>toggle mode</button>
      <VideoGenPromptStylePanel promptFields={promptFields} negativePromptSupported={false} mode={mode} modelId="m" />
    </>
  );
}

const mount = async (ui) => { render(ui); await act(async () => {}); };
const choose = (name, value) => fireEvent.change(screen.getByLabelText(name), { target: { value } });
const sent = () => document.body.textContent;

describe('VideoGenPromptStylePanel cues (#25115)', () => {
  it('shows the wording, edits it, replaces on reselect and clears without duplicating', async () => {
    await mount(<Harness />);
    choose('Motion cue', 'handheld-settle');
    const wording = screen.getByLabelText('Motion cue wording');
    expect(wording.value).toMatch(/handheld corrections that settle/);
    fireEvent.change(wording, { target: { value: 'My own handheld wording' } });
    expect(screen.getAllByText(/My own handheld wording/).length).toBeGreaterThan(0);

    choose('Motion cue', 'planted-observer');
    expect(screen.getByLabelText('Motion cue wording').value).toMatch(/planted observer/);
    expect(sent()).not.toMatch(/My own handheld wording|handheld corrections/);
    choose('Motion cue', 'planted-observer');
    expect(screen.getAllByLabelText('Motion cue wording')).toHaveLength(1);

    fireEvent.click(screen.getByTitle('Clear motion cue'));
    expect(screen.queryByLabelText('Motion cue wording')).toBeNull();
  });

  it('withholds Look in a starting-image mode until opted in, keeps picks across mode switches', async () => {
    await mount(<Harness />);
    choose('Look cue', 'soft-daylight');
    choose('Motion cue', 'planted-observer');
    expect(screen.getByRole('button', { name: /Look: Restrained daylight/ })).toBeTruthy();
    fireEvent.click(screen.getByText('toggle mode'));
    expect(screen.queryByRole('button', { name: /Look: Restrained daylight/ })).toBeNull();
    expect(screen.getByRole('button', { name: /Motion: Planted observer/ })).toBeTruthy();
    expect(screen.getByLabelText('Look cue wording').value).toMatch(/daylight/);
    fireEvent.click(screen.getByRole('checkbox'));
    expect(screen.getByRole('button', { name: /Look: Restrained daylight/ })).toBeTruthy();
    fireEvent.click(screen.getByText('toggle mode'));
    expect(screen.getByRole('button', { name: /Look: Restrained daylight/ })).toBeTruthy();
  });

  it('lists a legacy preset beside the new cues, and the picker keeps its saved selection', async () => {
    await mount(<Harness initialPrompt="prefilled handoff prompt" initialStyle={CINEMATIC} />);
    choose('Look cue', 'soft-daylight');
    expect(screen.getByRole('button', { name: /Style preset: Cinematic/ })).toBeTruthy();
    expect(screen.getByRole('button', { name: /Look: Restrained daylight/ })).toBeTruthy();
    expect((await screen.findByLabelText(/Style preset/)).value).toBe('cinematic');
  });
});
