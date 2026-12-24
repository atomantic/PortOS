import { beforeEach, describe, it, expect, vi } from 'vitest';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { pressControl } from '../../test/pressControl.js';
import userEvent from '@testing-library/user-event';
import { calculateDigitalTwinConfidence } from '../../services/apiDigitalTwin.js';
import toast from '../ui/Toast';
import { MemoryRouter } from '../../lib/router/index.js';

import ConfidenceGauge from './ConfidenceGauge';

vi.mock('../../services/apiDigitalTwin.js', () => ({
  calculateDigitalTwinConfidence: vi.fn(),
}));
vi.mock('../ui/Toast');

const confidence = {
  overall: 0.72,
  dimensions: { openness: 0.9, boundaries: 0.4 }
};

describe('ConfidenceGauge accessibility', () => {
  it('exposes the overall gauge as a meter carrying the percentage', () => {
    render(<ConfidenceGauge confidence={confidence} />);

    const gauge = screen.getByRole('meter', { name: 'Digital Twin overall confidence' });
    expect(gauge).toHaveAttribute('aria-valuenow', '72');
    expect(gauge).toHaveAttribute('aria-valuemin', '0');
    expect(gauge).toHaveAttribute('aria-valuemax', '100');
    expect(gauge.getAttribute('aria-valuetext')).toContain('72%');
  });

  it('says whether all dimensions are shown', () => {
    render(<ConfidenceGauge confidence={confidence} />);
    fireEvent.click(screen.getByRole('button', { name: /Show All/, expanded: false }));
    expect(screen.getByRole('button', { name: 'Show Less', expanded: true })).toBeInTheDocument();
  });

  it('exposes each dimension bar as its own labelled meter', () => {
    render(<ConfidenceGauge confidence={confidence} />);

    expect(screen.getByRole('meter', { name: 'Openness confidence' })).toHaveAttribute('aria-valuenow', '90');
    expect(screen.getByRole('meter', { name: 'Boundaries confidence' })).toHaveAttribute('aria-valuenow', '40');
  });

  it.each([
    ['no record', null],
    ['a record without an overall score', { dimensions: {} }],
  ])('says not measured instead of 0%% for %s', (_, confidenceRecord) => {
    render(<ConfidenceGauge confidence={confidenceRecord} />);

    const gauge = screen.getByRole('meter', { name: 'Digital Twin overall confidence' });
    expect(gauge).not.toHaveAttribute('aria-valuenow');
    expect(gauge).toHaveAttribute('aria-valuetext', 'Not measured');
    expect(screen.getByText('Not measured yet')).toBeInTheDocument();
    expect(screen.getByText(/Use Recalculate/)).toBeInTheDocument();
    expect(screen.queryByText('Needs Work')).toBeNull();
    expect(screen.queryByText(/^\d+%$/)).toBeNull();
  });

  it('keeps a measured 0 as 0% with its label', () => {
    render(<ConfidenceGauge confidence={{ overall: 0, dimensions: { openness: 0 } }} />);

    const gauge = screen.getByRole('meter', { name: 'Digital Twin overall confidence' });
    expect(gauge).toHaveAttribute('aria-valuenow', '0');
    expect(gauge).toHaveAttribute('aria-valuetext', '0% — Needs Work');
    expect(screen.getByText('Needs Work')).toBeInTheDocument();
    expect(screen.getByRole('meter', { name: 'Openness confidence' })).toHaveAttribute('aria-valuenow', '0');
  });

  it('lists a dimension the record does not hold as not measured, after the measured ones', () => {
    render(<ConfidenceGauge confidence={confidence} />);
    fireEvent.click(screen.getByRole('button', { name: 'Show All (10)' }));

    const names = screen.getAllByRole('meter').map((meter) => meter.getAttribute('aria-label'));
    expect(names.slice(1, 3)).toEqual(['Boundaries confidence', 'Openness confidence']);
    const values = screen.getByRole('meter', { name: 'Values confidence' });
    expect(values).not.toHaveAttribute('aria-valuenow');
    expect(values).toHaveAttribute('aria-valuetext', 'Not measured');
  });
});

describe('ConfidenceGauge calculations (#26667)', () => {
  const providers = [
    { id: 'lmstudio', name: 'LM Studio', type: 'api', enabled: true, models: ['qwen', 'gemma'], defaultModel: 'qwen' },
  ];
  const renderGauge = (props) => {
    const onRecalculate = vi.fn();
    render(<MemoryRouter><ConfidenceGauge confidence={confidence} providers={providers} providerList={{ state: 'ready' }} onRecalculate={onRecalculate} {...props} /></MemoryRouter>);
    return onRecalculate;
  };
  beforeEach(() => vi.clearAllMocks());

  it('asks the model that is on screen, only after the click', async () => {
    const user = userEvent.setup();
    calculateDigitalTwinConfidence.mockResolvedValue({ confidence });
    const onRecalculate = renderGauge();
    const [, modelSelect] = screen.getAllByRole('combobox');
    expect(modelSelect).toHaveValue('qwen');
    await user.selectOptions(modelSelect, 'gemma');
    expect(calculateDigitalTwinConfidence).not.toHaveBeenCalled();
    await user.click(screen.getByRole('button', { name: 'Ask a model' }));
    expect(calculateDigitalTwinConfidence).toHaveBeenCalledExactlyOnceWith('lmstudio', 'gemma', { silent: true });
    await waitFor(() => expect(onRecalculate).toHaveBeenCalledOnce());
  });

  it('recalculates without a provider', async () => {
    calculateDigitalTwinConfidence.mockResolvedValue({ confidence });
    const onRecalculate = renderGauge();
    await userEvent.click(screen.getByRole('button', { name: 'Recalculate' }));
    expect(calculateDigitalTwinConfidence).toHaveBeenCalledExactlyOnceWith(undefined, undefined, { silent: true });
    await waitFor(() => expect(onRecalculate).toHaveBeenCalledOnce());
  });

  it('shows why the model gave no scores and keeps the old ones', async () => {
    calculateDigitalTwinConfidence.mockResolvedValue({ error: 'The model call failed: Provider timeout.' });
    const onRecalculate = renderGauge();
    await userEvent.click(screen.getByRole('button', { name: 'Ask a model' }));
    expect(await screen.findByRole('alert')).toHaveTextContent('The model call failed: Provider timeout.');
    expect(screen.getByRole('meter', { name: 'Digital Twin overall confidence' })).toHaveAttribute('aria-valuenow', '72');
    expect(onRecalculate).not.toHaveBeenCalled();
    expect(toast.success).not.toHaveBeenCalled();
  });

  it('gives the keyboard back to Ask a model after Run again, whether it works or fails', async () => {
    const user = userEvent.setup();
    calculateDigitalTwinConfidence.mockResolvedValue({ error: 'Provider timeout.' });
    renderGauge();
    await pressControl(user, screen.getByRole('button', { name: 'Ask a model' }));
    for (const reply of [{ error: 'Still down.' }, { confidence }]) {
      const again = await screen.findByRole('button', { name: 'Run again' });
      calculateDigitalTwinConfidence.mockResolvedValue(reply);
      await pressControl(user, again);
      await waitFor(() => expect(screen.getByRole('button', { name: 'Ask a model' })).toHaveFocus());
    }
  });

  it('says whether the scores are the local estimate or a model\'s', () => {
    renderGauge();
    expect(screen.getByText(/^Local estimate/)).toBeInTheDocument();
    renderGauge({ confidence: { ...confidence, source: 'model' } });
    expect(screen.getByText(/^Scored by a model/)).toBeInTheDocument();
  });

  it('links to AI Providers when none is enabled', () => {
    renderGauge({ providers: [] });
    expect(screen.queryByRole('button', { name: 'Ask a model' })).toBeNull();
    expect(screen.getByRole('link', { name: 'AI Providers' })).toHaveAttribute('href', '/ai');
  });
});
