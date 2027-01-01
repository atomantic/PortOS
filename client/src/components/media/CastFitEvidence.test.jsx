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
    expect(screen.getByText('Landmark RMS distance: 6% → 2.5% of reference face width')).toBeInTheDocument();
    expect(screen.getByText('Source intrinsics are estimated.')).toBeInTheDocument();
  });

  it('labels a plateau and target even when numerical evidence is absent', () => {
    render(<CastFitEvidence likeness={{ target: { label: 'High precision', landmarkTolerance: 0.025, contourTolerance: 0.02, holdoutRegressionTolerance: 0.005 },
      status: 'plateau', reason: 'Uncertain profile depth.', iteration: { iterationCount: 7, reason: 'Uncertain profile depth.' } }} />);
    expect(screen.getByText('Likeness target · High precision')).toBeInTheDocument();
    expect(screen.getByText('Stopped at a fitting plateau · 7 iterations')).toBeInTheDocument();
    expect(screen.getByText('Uncertain profile depth.')).toBeInTheDocument();
  });

  it('allows an unavailable reason and no numerical evidence on older results', () => {
    const { rerender, container } = render(<CastFitEvidence evidence={{ status: 'unavailable', reason: 'No reliable landmarks.' }} />);
    expect(screen.getByText('No reliable landmarks.')).toBeInTheDocument();
    rerender(<CastFitEvidence />);
    expect(container.firstChild).toBeNull();
  });
});
