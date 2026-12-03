import { describe, it, expect, vi } from 'vitest';
import { render, screen, fireEvent, act, within } from '@testing-library/react';
import BulkTargetPicker from './BulkTargetPicker.jsx';
import { listMediaCollections, listMediaCollectionSummaries } from '../../services/apiImageVideo.js';

vi.mock('../../services/apiImageVideo.js', () => ({
  listMediaCollectionSummaries: vi.fn(),
  listMediaCollections: vi.fn(),
  createMediaCollection: vi.fn(),
}));

describe('BulkTargetPicker', () => {
  it('self-loads summaries with item counts and never the full collection list', async () => {
    listMediaCollectionSummaries.mockResolvedValueOnce([{ id: 'col-9', name: 'Loaded', itemCount: 7 }]);
    render(<BulkTargetPicker anchorRef={{ current: document.createElement('button') }} onPick={vi.fn()} onClose={vi.fn()} />);

    expect(await screen.findByRole('button', { name: /Loaded/ })).toHaveTextContent('7');
    expect(listMediaCollectionSummaries).toHaveBeenCalledWith({}, { silent: true });
    expect(listMediaCollections).not.toHaveBeenCalled();
  });

  it('renders ListLoadError with retry on failed collections load', async () => {
    const onRetry = vi.fn();
    render(
      <BulkTargetPicker
        anchorRef={{ current: document.createElement('button') }}
        excludeId="col-1"
        collections={null}
        error={new Error('500 Server Error')}
        onRetry={onRetry}
        onPick={vi.fn()}
        onClose={vi.fn()}
      />
    );
    await act(async () => {});

    expect(screen.getByRole('alert')).toHaveTextContent('Could not load collections — 500 Server Error');
    expect(screen.getByRole('button', { name: 'Retry' })).toBeInTheDocument();
    expect(screen.queryByText('No collections yet — create one below.')).not.toBeInTheDocument();

    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: 'Retry' }));
    });
    expect(onRetry).toHaveBeenCalledTimes(1);
  });

  it('renders empty message on real empty collections', () => {
    render(
      <BulkTargetPicker
        anchorRef={{ current: document.createElement('button') }}
        excludeId="col-1"
        collections={[]}
        onPick={vi.fn()}
        onClose={vi.fn()}
      />
    );

    expect(screen.queryByRole('alert')).not.toBeInTheDocument();
    expect(screen.getByText('No collections yet — create one below.')).toBeInTheDocument();
  });

  it('alphabetizes move destinations and excludes the current collection', () => {
    const onPick = vi.fn();
    render(
      <BulkTargetPicker
        anchorRef={{ current: document.createElement('button') }}
        excludeId="col-1"
        title="Move to…"
        collections={[
          { id: 'col-1', name: 'Current', itemCount: 0 },
          { id: 'col-2', name: 'Landscapes', itemCount: 1 },
          { id: 'col-3', name: 'Universe: architecture', source: 'auto', itemCount: 0 },
          { id: 'col-4', name: 'Music video: City Lights', source: 'auto', itemCount: 0 },
        ]}
        onPick={onPick}
        onClose={vi.fn()}
      />
    );

    const rows = within(screen.getByRole('list')).getAllByRole('button');
    expect(rows.map((row) => row.textContent)).toEqual(['Universearchitecture0', 'Music VideoCity Lights0', 'Landscapes1']);
    expect(within(rows[1]).getByText('Music Video')).toBeInTheDocument();
    expect(within(rows[1]).getByText('City Lights')).toBeInTheDocument();
    expect(within(rows[1]).getByTitle('Music video: City Lights')).toBeInTheDocument();
    fireEvent.click(rows[1]);
    expect(onPick).toHaveBeenCalledWith('col-4', 'Music video: City Lights');
    expect(screen.queryByText('No collections yet — create one below.')).not.toBeInTheDocument();
  });
});
