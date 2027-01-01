import { describe, it, expect } from 'vitest';
import { render, screen } from '@testing-library/react';
import { ProgressiveBadge } from './PostDrillCard';
import { resolveCognitiveProgression } from '../../../../../server/lib/post/postProgression.js';
import { resolveMultiplicationLevel } from '../../../../../server/lib/post/postMultiplicationLadder.js';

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

  it('shows 0/N timed Test status and untimed Train note instead of a bare dash when Train-only runs fill samples', () => {
    render(
      <ProgressiveBadge
        info={{
          ...BASE_INFO,
          level: 0,
          label: 'Powers of 2 — recall table',
          levels: [
            { level: 0, label: 'Powers of 2 — recall table', samples: 12, timedSamples: 0, accuracy: 1, avgResponseMs: 0, targetMs: 4000, mastered: false },
            { level: 1, label: 'Small squares & cubes', samples: 0, timedSamples: 0, accuracy: 0, avgResponseMs: 0, targetMs: 5000, mastered: false },
          ],
        }}
        speedGated
        managedLabel="Max Exponent"
      />
    );
    expect(screen.getByText(/0\/12 timed Test \(≤4\.0s target\)/)).toBeInTheDocument();
    expect(screen.getByText(/Untimed Train runs do not count toward the speed gate/)).toBeInTheDocument();
    expect(screen.queryByText(/—\/4\.0s speed/)).not.toBeInTheDocument();
  });

  it('shows both speed and timedSamples/minSamples during partial timed Test progress', () => {
    render(
      <ProgressiveBadge
        info={{
          ...BASE_INFO,
          level: 0,
          label: 'Powers of 2 — recall table',
          levels: [
            { level: 0, label: 'Powers of 2 — recall table', samples: 16, timedSamples: 4, accuracy: 0.95, avgResponseMs: 2800, targetMs: 4000, mastered: false },
            { level: 1, label: 'Small squares & cubes', samples: 0, timedSamples: 0, accuracy: 0, avgResponseMs: 0, targetMs: 5000, mastered: false },
          ],
        }}
        speedGated
        managedLabel="Max Exponent"
      />
    );
    expect(screen.getByText(/2\.8s\/4\.0s speed · 4\/12 timed Test/)).toBeInTheDocument();
    expect(screen.getByText(/Untimed Train runs do not count toward the speed gate/)).toBeInTheDocument();
  });

  it('keeps existing speed-target copy without timed-sample note when timedSamples >= minSamples', () => {
    render(
      <ProgressiveBadge
        info={{
          ...BASE_INFO,
          level: 0,
          label: 'Powers of 2 — recall table',
          levels: [
            { level: 0, label: 'Powers of 2 — recall table', samples: 12, timedSamples: 12, accuracy: 0.95, avgResponseMs: 5200, targetMs: 4000, mastered: false },
            { level: 1, label: 'Small squares & cubes', samples: 0, timedSamples: 0, accuracy: 0, avgResponseMs: 0, targetMs: 5000, mastered: false },
          ],
        }}
        speedGated
        managedLabel="Max Exponent"
      />
    );
    expect(screen.getByText(/5\.2s\/4\.0s speed/)).toBeInTheDocument();
    expect(screen.queryByText(/timed Test/)).not.toBeInTheDocument();
    expect(screen.queryByText(/Untimed Train runs do not count/)).not.toBeInTheDocument();
  });

  it('omits timed-sample copy on accuracy-only ladders without targetMs', () => {
    render(
      <ProgressiveBadge
        info={{
          type: 'n-back',
          level: 0,
          floorLevel: 0,
          label: '1-back @ 2500ms',
          atHardest: false,
          currentMastered: false,
          sampleUnit: 'runs',
          thresholds: { minSamples: 3, targetAccuracy: 0.85, minCompletion: 0.75 },
          levels: [
            { level: 0, label: '1-back @ 2500ms', samples: 3, timedSamples: 0, accuracy: 0.8, completion: 1, avgResponseMs: 0, targetMs: null, mastered: false },
          ],
        }}
        managedLabel="N-Back Settings"
      />
    );
    expect(screen.queryByText(/timed Test/)).not.toBeInTheDocument();
    expect(screen.queryByText(/Untimed Train runs/)).not.toBeInTheDocument();
  });

  it('suppresses timed-Test unlock instructions during active accuracy-only recovery (real resolver output)', () => {
    const recoveryInfo = resolveCognitiveProgression(
      'stroop',
      {
        0: { samples: 3, timedSamples: 0, accuracy: 1, avgResponseMs: 0 },
        1: { samples: 3, timedSamples: 3, accuracy: 0.2, avgResponseMs: 6000 },
      },
      1
    );
    render(<ProgressiveBadge info={recoveryInfo} speedGated managedLabel="Stroop Settings" />);
    expect(screen.getByText('Soft recovery')).toBeInTheDocument();
    expect(screen.queryByText(/timed Test/)).not.toBeInTheDocument();
    expect(screen.queryByText(/Untimed Train runs do not count/)).not.toBeInTheDocument();
  });

  it('explains missing valid response timing without a bare dash or fabricated count when timedSamples >= minSamples and avgResponseMs === 0', () => {
    const missingTimingInfo = resolveMultiplicationLevel({
      0: { samples: 12, timedSamples: 12, accuracy: 1, avgResponseMs: 0 },
    });
    render(<ProgressiveBadge info={missingTimingInfo} speedGated managedLabel="Max Digits" />);
    expect(screen.getByText(/No response timing recorded \(≤4\.4s target\)/)).toBeInTheDocument();
    expect(screen.getByText(/missing valid response timing — run timed Test mode/)).toBeInTheDocument();
    expect(screen.queryByText(/—\/4\.4s speed/)).not.toBeInTheDocument();
    expect(screen.queryByText(/0\/12 timed Test/)).not.toBeInTheDocument();
  });
});
