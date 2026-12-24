import { describe, it, expect, vi } from 'vitest';
import { fireEvent, render, screen } from '@testing-library/react';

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
