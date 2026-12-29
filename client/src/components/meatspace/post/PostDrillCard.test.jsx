import { describe, it, expect } from 'vitest';
import { render, screen } from '@testing-library/react';
import { ProgressiveBadge } from './PostDrillCard';

const BASE_INFO = {
  type: 'powers',
  level: 1,
  floorLevel: 2,
  label: 'Small squares & cubes',
  atHardest: false,
  currentMastered: false,
  sampleUnit: 'questions',
  thresholds: { minSamples: 12, targetAccuracy: 0.9 },
  levels: [
    { level: 0, label: 'Powers of 2 — recall table', samples: 12, accuracy: 0.95, avgResponseMs: 3200, targetMs: 4000, mastered: true },
    { level: 1, label: 'Small squares & cubes', samples: 6, accuracy: 0.83, avgResponseMs: 4100, targetMs: 5000, mastered: false },
    { level: 2, label: 'Double up from 2^10', samples: 4, accuracy: 0.4, avgResponseMs: 7800, targetMs: 7000, mastered: false },
  ],
  recovery: { active: false, fromLevel: null, thresholdAccuracy: 0.55, reprobe: false },
};

describe('ProgressiveBadge', () => {
  it('renders standard progression without recovery note when recovery is inactive', () => {
    render(<ProgressiveBadge info={BASE_INFO} speedGated managedLabel="Max Exponent" />);
    expect(screen.getByText('Level 2 of 3 · Small squares & cubes')).toBeInTheDocument();
    expect(screen.getByText(/6\/12 answered questions/)).toBeInTheDocument();
    expect(screen.queryByText('Soft recovery')).not.toBeInTheDocument();
    expect(screen.queryByText('Re-probe ready')).not.toBeInTheDocument();
  });

  it('displays shared soft-recovery badge, fromLevel, and protected floorLevel when recovery.active is true', () => {
    render(
      <ProgressiveBadge
        info={{
          ...BASE_INFO,
          recovery: { active: true, fromLevel: 2, thresholdAccuracy: 0.55, reprobe: false },
        }}
        speedGated
        managedLabel="Max Exponent"
      />
    );
    expect(screen.getByText('Soft recovery')).toBeInTheDocument();
    expect(screen.getByText('Difficulty eased from L2 for a recovery rep; Earned floor: L2 stays protected.')).toBeInTheDocument();
  });

  it('displays shared re-probe badge and explanation when recovery.reprobe is true', () => {
    render(
      <ProgressiveBadge
        info={{
          ...BASE_INFO,
          level: 2,
          label: 'Double up from 2^10',
          sampleUnit: 'runs',
          recovery: { active: false, fromLevel: null, thresholdAccuracy: 0.55, reprobe: true },
        }}
        managedLabel="Complexity Level"
      />
    );
    expect(screen.getByText('Re-probe ready')).toBeInTheDocument();
    expect(screen.getByText('Recovery complete — next qualifying run re-probes L2. Earned floor: L2 stays protected.')).toBeInTheDocument();
    expect(screen.getByText(/4\/12 qualifying runs/)).toBeInTheDocument();
  });
});
