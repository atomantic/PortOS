import { beforeEach, describe, expect, it, vi } from 'vitest';
import { render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { buildLookPlan } from '../../../../server/lib/film/look/lookDevelopment.js';
import { filmLookPreset } from '../../lib/filmLook.js';
import {
  COOL_EXTERIOR_PALETTE, COOL_EXTERIOR_VISION, WARM_INTERIOR_PALETTE,
} from '../../../../server/lib/film/look/fixtures/lookDevelopmentFixture.js';

vi.mock('../../services/apiFilmStyles.js', () => ({ previewLookDevelopment: vi.fn() }));
vi.mock('../universe/VisionProviderPicker.jsx', () => ({
  default: ({ onChange }) => <button type="button" onClick={() => onChange({ providerId: 'vision-api', model: 'vlm' })}>Pick vision model</button>,
}));

const { previewLookDevelopment } = await import('../../services/apiFilmStyles.js');
const { default: DevelopLook, sampleFrameRef } = await import('./DevelopLook.jsx');

const SAMPLES = [
  { id: 'shot-3', label: 'Shot 3', src: '/data/images/take-interior.png' },
  { id: 'shot-4', label: 'Shot 4', src: 'data:image/png;base64,AAAA' },
];
const base = filmLookPreset('natural-35mm');
const fixturePlan = (body) => buildLookPlan({
  mode: body.mode,
  reference: { kind: 'image', label: 'reference-exterior.png', palette: COOL_EXTERIOR_PALETTE },
  source: body.source ? { kind: 'image', label: 'take-interior.png', palette: WARM_INTERIOR_PALETTE } : null,
  vision: body.mode === 'vision' ? COOL_EXTERIOR_VISION : null,
  manual: body.manual,
  current: body.current,
  scope: body.scope,
});

beforeEach(() => {
  vi.clearAllMocks();
  previewLookDevelopment.mockImplementation(async (body) => fixturePlan(body));
});

const setup = (props = {}) => {
  const onApply = vi.fn();
  const user = userEvent.setup();
  const view = render(<DevelopLook samples={SAMPLES} shot={{ sceneId: 'shot-3', label: '3' }} filmLook={base} revision="r1" onApply={onApply} {...props} />);
  return { user, onApply, ...view };
};

async function previewWithTake(user) {
  await user.type(screen.getByLabelText('Reference file name'), 'reference-exterior.png');
  await user.selectOptions(screen.getByLabelText('Take'), 'shot-3');
  await user.type(screen.getByLabelText('Visible in the take'), 'table lamp, window');
  await user.click(screen.getByRole('button', { name: 'Preview plan' }));
  return screen.findByRole('region', { name: 'Look plan' });
}

describe('DevelopLook', () => {
  it('offers only served gallery and video files as takes', () => {
    expect(sampleFrameRef(SAMPLES[0])).toEqual({ kind: 'image', filename: 'take-interior.png', label: 'Shot 3' });
    expect(sampleFrameRef({ src: '/data/videos/clip.mp4?v=2', label: 'c' })).toEqual({ kind: 'video', filename: 'clip.mp4', atSec: 0, label: 'c' });
    expect(sampleFrameRef(SAMPLES[1])).toBeNull();
    setup();
    expect(within(screen.getByLabelText('Take')).queryByText('Shot 4')).toBeNull();
  });

  it('previews locally, applies only the checked fields to the chosen shot, and resets', async () => {
    const { user, onApply } = setup();
    const plan = await previewWithTake(user);
    expect(previewLookDevelopment).toHaveBeenCalledWith(expect.objectContaining({
      mode: 'manual',
      reference: { kind: 'image', filename: 'reference-exterior.png' },
      source: { kind: 'image', filename: 'take-interior.png', label: 'Shot 3' },
      manual: { reference: {}, sourceElements: ['table lamp', 'window'] },
      scope: { kind: 'shot', sceneId: 'shot-3', label: '3' },
    }), { silent: true });
    expect(within(plan).getByText(/Measured on this machine/)).toBeInTheDocument();

    const warmth = within(plan).getByRole('checkbox', { name: 'Warmth' });
    const others = within(plan).getAllByRole('checkbox').filter((box) => box !== warmth);
    for (const box of others) await user.click(box);
    await user.click(within(plan).getByRole('button', { name: 'Reset' }));
    expect(others.every((box) => box.checked)).toBe(true);
    for (const box of others) await user.click(box);
    await user.click(within(plan).getByRole('button', { name: 'Apply 1 checked' }));

    const [[{ scope, sceneId, look }]] = onApply.mock.calls;
    expect({ scope, sceneId }).toEqual({ scope: 'shot', sceneId: 'shot-3' });
    expect(look.warmth).toBeLessThan(0);
    expect({ ...look, warmth: base.warmth, preset: base.preset }).toEqual(base);
  });

  it('keeps a typed minus sign on a Film Look value one key at a time and applies it', async () => {
    const { user, onApply } = setup();
    const plan = await previewWithTake(user);
    const warmth = within(plan).getByRole('spinbutton', { name: 'Warmth value' });
    await user.clear(warmth);
    await user.type(warmth, '-0.3');
    expect(warmth).toHaveValue(-0.3);
    await user.click(within(plan).getByRole('button', { name: /^Apply/ }));
    const [[{ look }]] = onApply.mock.calls;
    expect(look.warmth).toBe(-0.3);
  });

  it('refuses a stale plan and cancel applies nothing', async () => {
    const { user, onApply, rerender } = setup();
    await previewWithTake(user);
    rerender(<DevelopLook samples={SAMPLES} shot={{ sceneId: 'shot-3', label: '3' }} filmLook={base} revision="r2" onApply={onApply} />);
    await user.click(screen.getByRole('button', { name: /^Apply/ }));
    expect(onApply).not.toHaveBeenCalled();
    expect(screen.getByRole('alert')).toHaveTextContent(/changed since this preview/);
    await user.click(screen.getByRole('button', { name: 'Cancel' }));
    expect(screen.queryByRole('region', { name: 'Look plan' })).toBeNull();
    expect(onApply).not.toHaveBeenCalled();
  });

  it('names the images a vision run sends, shows the sent prompt and plans a capture without footage', async () => {
    previewLookDevelopment.mockImplementation(async (body) => ({
      ...fixturePlan(body),
      inputs: { local: [], external: [{ provider: 'vision-api', model: 'vlm', images: 1 }], cost: 'provider', prompt: 'Analyze lighting…', promptAdditions: [{ id: 'creative-latitude', label: 'Creative latitude (operator policy)' }] },
    }));
    const { user } = setup();
    await user.click(screen.getByRole('radio', { name: 'Vision model' }));
    expect(screen.getByRole('button', { name: 'Preview plan' })).toBeDisabled();
    await user.type(screen.getByLabelText('Reference file name'), 'reference-exterior.png');
    await user.click(screen.getByRole('button', { name: 'Pick vision model' }));
    expect(screen.getByText(/Sends 1 image to the chosen provider/)).toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: 'Preview plan' }));
    const plan = await screen.findByRole('region', { name: 'Look plan' });
    expect(previewLookDevelopment.mock.calls[0][0]).toMatchObject({ mode: 'vision', source: null, providerId: 'vision-api', model: 'vlm' });
    expect(within(plan).getByText(/Read by vision-api · vlm \(1 image\)/)).toBeInTheDocument();
    expect(within(plan).getByText('Analyze lighting…')).toBeInTheDocument();
    expect(within(plan).getByText('Capture brief')).toBeInTheDocument();
    expect(within(plan).queryByText('Take')).toBeNull();
    // The vision answers seed the editable notes for a manual re-preview.
    expect(screen.getByLabelText('Light direction')).toHaveValue('high camera-left overcast sky');
  });
});
