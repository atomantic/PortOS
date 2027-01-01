import { describe, expect, it } from 'vitest';
import { render, screen } from '@testing-library/react';
import { CostReportCard } from './CostReportSection';

describe('CostReportCard source label', () => {
  it('labels a paid provider with a mixed bucket as partly estimated', () => {
    const provider = { id: 'example-cli', name: 'Example CLI', free: false, source: 'mixed', estimatedCost: 1, models: [] };
    render(<CostReportCard report={{ providers: [provider], totals: { estimatedCost: 1 } }} />);
    // The table and the mobile card list both render it.
    expect(screen.getAllByText('Part est.')).toHaveLength(2);
  });
});
