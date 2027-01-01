import { render, screen } from '@testing-library/react';
import { describe, expect, it } from 'vitest';
import CastFitEvidence from './CastFitEvidence';

describe('Cast fitting evidence', () => {
  it('labels reported held-out measurements and normalized units without claiming verification', () => {
    render(<CastFitEvidence evidence={{ status: 'measured', method: 'Local robust least squares',
      metrics: [{ region: 'Jaw', sourceMediaKey: 'front.png', metric: 'landmark-rmse', normalizer: 'face-width',
        split: 'holdout', sampleCount: 4, before: 0.06, after: 0.025 }],
      limitations: 'Source intrinsics are estimated.',
    }} />);
    expect(screen.getByText(/not independently verified by the importer/)).toBeInTheDocument();
    expect(screen.getByText('Jaw · Holdout · 4 samples')).toBeInTheDocument();
    expect(screen.getByText('Landmark RMS distance: 6.00% → 2.50% of reference face width')).toBeInTheDocument();
    expect(screen.getByText('Source intrinsics are estimated.')).toBeInTheDocument();
  });

  it('allows an unavailable reason and no numerical evidence on older results', () => {
    const { rerender, container } = render(<CastFitEvidence evidence={{ status: 'unavailable', reason: 'No reliable landmarks.' }} />);
    expect(screen.getByText('No reliable landmarks.')).toBeInTheDocument();
    rerender(<CastFitEvidence />);
    expect(container.firstChild).toBeNull();
  });
});
