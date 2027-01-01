import { describe, it, expect, vi, beforeEach } from 'vitest';
import { useState } from 'react';
import { act, fireEvent, render, screen } from '@testing-library/react';
import { MemoryRouter } from '../../../lib/router/index.js';

const updatePipelineSeries = vi.fn();
vi.mock('../../../services/apiPipeline.js', () => ({
  updatePipelineSeries: (...args) => updatePipelineSeries(...args),
  generateSeriesTitleLogo: vi.fn(),
  SERIES_TITLE_LOGO_MAX: 1_000,
}));
vi.mock('../../CatalogCastPanel', () => ({ default: () => null }));
vi.mock('../AuthorPicker', () => ({ default: () => null }));
vi.mock('./StyleGuideSection', () => ({ default: () => null }));
vi.mock('./FactReferenceSection', () => ({ default: () => null }));
vi.mock('./CharacterArcsSection', () => ({ default: () => null }));
vi.mock('../../ui/Toast');

import toast from '../../ui/Toast';
import BibleSidebar from './BibleSidebar';

function Owner() {
  const [series, setSeries] = useState({ id: 'series-a', name: 'Series A', imageMode: 'codex', imageModelId: null });
  const patchSeries = (patch) => setSeries((current) => ({ ...current, ...patch }));
  return <MemoryRouter><BibleSidebar series={series} universes={[]} patchSeries={patchSeries}
    rollbackSeries={(_id, _sent, prior) => patchSeries(prior)} onSeriesUpdate={setSeries} /></MemoryRouter>;
}

describe('BibleSidebar render backend', () => {
  beforeEach(() => { vi.clearAllMocks(); });

  it('keeps a typed model that could not be saved, and sends it again on the next blur', async () => {
    updatePipelineSeries.mockRejectedValueOnce(new Error('offline'))
      .mockImplementationOnce(async (id, patch) => ({ id, name: 'Series A', ...patch }));
    render(<Owner />);
    const model = screen.getByRole('textbox', { name: 'Backend model' });
    fireEvent.change(model, { target: { value: 'example-model' } });
    await act(async () => fireEvent.blur(model));
    expect(toast.error).toHaveBeenCalledWith('offline');
    expect(model).toHaveValue('example-model');
    await act(async () => fireEvent.blur(model));
    expect(updatePipelineSeries).toHaveBeenCalledTimes(2);
    expect(model).toHaveValue('example-model');
  });
});
