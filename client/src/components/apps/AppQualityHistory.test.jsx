import { render, screen, fireEvent, waitFor, within } from '@testing-library/react';
import { MemoryRouter, useLocation } from '../../lib/router/index.js';
import { it, expect, vi } from 'vitest';
import AppQualityHistory from './AppQualityHistory';
import { getAppQualityHistory } from '../../services/apiApps';
vi.mock('../../services/apiApps', () => ({ getAppQualityHistory: vi.fn() }));
function Location() { return <output>{useLocation().search}</output>; }
it('loads shared filters, displays category evidence, and recovers after a failed range change', async () => {
  getAppQualityHistory.mockResolvedValueOnce({ totalCategories: 25, points: [{ date: '2026-09-10', score: 80, ratedCategories: 2, categories: { security: { score: 40, coverage: 'partial', confidence: 'medium' } } }] });
  render(<MemoryRouter initialEntries={['/?qualityDays=30&qualityCategory=security&tab=overview']}><AppQualityHistory appId="portos-default" categories={[{ id: 'security', label: 'Security' }]} /><Location /></MemoryRouter>);
  expect(await screen.findByText('40/100')).toBeInTheDocument();
  expect(screen.getByText('partial · medium confidence')).toBeInTheDocument();
  const chart = screen.getByRole('img', { name: 'Daily quality score' });
  const thresholdLines = chart.querySelectorAll('line[stroke="#22c55e"]');
  expect(thresholdLines).toHaveLength(1);
  const tick = within(chart).getByText('85');
  expect(Number(tick.getAttribute('y'))).toBeCloseTo(Number(thresholdLines[0].getAttribute('y1')) + 3);
  expect(within(chart).getByText('100')).toBeInTheDocument();
  expect(within(chart).queryByText('95')).not.toBeInTheDocument();
  expect(getAppQualityHistory).toHaveBeenCalledWith('portos-default', '30');
  getAppQualityHistory.mockRejectedValueOnce(new Error('offline'));
  fireEvent.change(screen.getByLabelText('Period'), { target: { value: '365' } });
  const alert = await screen.findByRole('alert');
  expect(alert).toHaveTextContent('Quality history could not be loaded.');
  expect(alert).not.toHaveTextContent('Use Refresh history');
  // Prior chart data stays visible across the failed period switch for the same app.
  expect(screen.getByText('40/100')).toBeInTheDocument();
  expect(screen.getByRole('status')).toHaveTextContent('qualityDays=365&qualityCategory=security&tab=overview');
  getAppQualityHistory.mockResolvedValueOnce({ points: [] });
  const retryButton = screen.getByRole('button', { name: 'Retry' });
  expect(retryButton).toHaveClass('border', 'pointer-coarse:min-h-11');
  fireEvent.click(retryButton);
  await waitFor(() => expect(screen.getByText(/No scored assessments/)).toBeInTheDocument());
});

it('resets prior chart data when appId changes', async () => {
  getAppQualityHistory.mockResolvedValueOnce({ totalCategories: 25, points: [{ date: '2026-09-10', score: 80, ratedCategories: 2, categories: {} }] });
  const { rerender } = render(<MemoryRouter><AppQualityHistory appId="app-1" /></MemoryRouter>);
  expect(await screen.findByText('80/100')).toBeInTheDocument();

  let resolveSecond;
  getAppQualityHistory.mockImplementationOnce(() => new Promise(resolve => { resolveSecond = resolve; }));
  rerender(<MemoryRouter><AppQualityHistory appId="app-2" /></MemoryRouter>);
  expect(screen.queryByText('80/100')).not.toBeInTheDocument();
  expect(screen.getByRole('status')).toHaveTextContent('Loading quality history');
  resolveSecond({ points: [] });
  await waitFor(() => expect(screen.getByText(/No scored assessments/)).toBeInTheDocument());
});

it('offers preserved historical categories without treating them as active checks', async () => {
  getAppQualityHistory.mockResolvedValueOnce({ totalCategories: 1,
    additionalCategories: [{ id: 'old-audit', label: 'Old audit' }],
    points: [{ date: '2026-09-10', score: 80, ratedCategories: 1,
      categories: { 'old-audit': { score: 42, coverage: 'broad', confidence: 'high' } } }] });
  render(<MemoryRouter initialEntries={['/?qualityCategory=old-audit']}><AppQualityHistory appId="example" categories={[{ id: 'security', label: 'Security' }]} /></MemoryRouter>);
  expect(await screen.findByText('42/100')).toBeInTheDocument();
  const select = screen.getByRole('combobox', { name: 'Category' });
  const retired = select.querySelector('optgroup[label="Retired categories"]');
  expect(retired).not.toBeNull();
  expect(within(retired).getByRole('option', { name: 'Old audit' })).toBeInTheDocument();
  expect(within(select).getByRole('option', { name: 'Security' }).closest('optgroup')).toBeNull();
});

it('renders no retired-categories group when every category is current', async () => {
  getAppQualityHistory.mockResolvedValueOnce({ totalCategories: 1, additionalCategories: [], points: [] });
  render(<MemoryRouter><AppQualityHistory appId="example" categories={[{ id: 'security', label: 'Security' }]} /></MemoryRouter>);
  const select = await screen.findByRole('combobox', { name: 'Category' });
  expect(select.querySelector('optgroup')).toBeNull();
});

it('describes history as newest-run values from available sync peers', async () => {
  getAppQualityHistory.mockResolvedValueOnce({ totalCategories: 1, points: [], federation: { available: 2 } });
  render(<MemoryRouter><AppQualityHistory appId="portos-default" /></MemoryRouter>);
  fireEvent.click(screen.getByRole('button', { name: 'About quality history' }));
  expect(await screen.findByText(/newest qualifying run as of that day/)).toHaveTextContent('Includes 2 available sync peers');
});
