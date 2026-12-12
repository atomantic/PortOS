import { afterEach, expect, it } from 'vitest';
import { cleanup, render, screen } from '@testing-library/react';
import BloodTestCard from './BloodTestCard';

afterEach(cleanup);

it('shows out-of-range badges and exposes each known status once to assistive technology', () => {
  render(<BloodTestCard test={{ date: '2026-01-01', glucose: 105, hemoglobin: 12, na: 140 }} />);

  for (const status of ['High', 'Low']) {
    const badge = screen.getByText(status, { exact: true });
    expect(badge).toBeVisible();
    expect(badge).toHaveAttribute('aria-hidden', 'true');
    expect(screen.getByText(`(${status})`)).toHaveClass('sr-only');
  }
  expect(screen.getByText('(Normal)')).toHaveClass('sr-only');
});

it('uses imported ranges for unknown analytes while built-in ranges keep precedence', () => {
  render(
    <BloodTestCard
      test={{ date: '2026-01-01', zinc: 80, glucose: 105 }}
      referenceRanges={{
        zinc: { min: 60, max: 90, unit: 'mcg/dL', label: 'Lab Zinc' },
        glucose: { min: 0, max: 1000, unit: 'lab unit', label: 'Lab Glucose' },
      }}
    />
  );

  expect(screen.getByText('Lab Zinc')).toBeInTheDocument();
  expect(screen.getByText('80')).toHaveTextContent('mcg/dL');
  expect(screen.getByText('(Normal)')).toBeInTheDocument();
  expect(screen.getByText('Glucose')).toBeInTheDocument();
  expect(screen.queryByText('Lab Glucose')).not.toBeInTheDocument();
  expect(screen.getByText('105')).toHaveTextContent('mg/dL');
  expect(screen.getByText('(High)')).toBeInTheDocument();
});
