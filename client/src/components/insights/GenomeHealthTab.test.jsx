import { render, screen } from '@testing-library/react';
import { beforeEach, expect, it, vi } from 'vitest';
import { MemoryRouter } from '../../lib/router/index.js';
import { getGenomeHealthCorrelations } from '../../services/apiHealth.js';
import GenomeHealthTab from './GenomeHealthTab.jsx';

vi.mock('../../services/apiHealth.js', () => ({ getGenomeHealthCorrelations: vi.fn() }));

const marker = (rsid, bloodLinked, matchedBloodValues = []) => ({
  rsid, name: `Marker ${rsid}`, status: 'concern', polarity: 'risk', bloodLinked, matchedBloodValues,
});
const report = (bloodTestsStatus, markers) => ({
  available: true,
  totalMarkers: 5,
  foundMarkers: markers.length,
  bloodTestsStatus,
  sources: ['23andMe'],
  categories: [{ category: 'cardiovascular', label: 'Cardiovascular', icon: 'Heart', color: 'rose', markers, notFoundCount: 0 }],
});

beforeEach(() => vi.clearAllMocks());

const renderTab = async (data) => {
  getGenomeHealthCorrelations.mockResolvedValue(data);
  render(<MemoryRouter><GenomeHealthTab /></MemoryRouter>);
  await screen.findByText('Cardiovascular');
};

it('labels the count as markers found, not as blood matches', async () => {
  await renderTab(report('none', [marker('rs1', true), marker('rs2', true)]));
  expect(screen.getByText('2 markers found')).toBeTruthy();
  expect(screen.queryByText(/matched with blood data/)).toBeNull();
});

it.each([
  ['none', true, /No blood test on record/],
  ['failed', true, /Blood tests could not be read/],
  ['ok', true, /no values for this category/],
  ['ok', false, /No blood marker linked to this category/],
  ['failed', false, /No blood marker linked to this category/],
])('explains a card without blood values (status %s, linked %s)', async (status, linked, text) => {
  await renderTab(report(status, [marker('rs1', linked)]));
  expect(screen.getByText(text)).toBeTruthy();
  expect(screen.queryAllByText(/No blood test on record/).length).toBe(status === 'none' && linked ? 1 : 0);
});

it('offers the add-blood-test link only when there are genuinely no tests', async () => {
  await renderTab(report('failed', [marker('rs1', true)]));
  expect(screen.queryByRole('link', { name: 'Add blood test' })).toBeNull();
});
