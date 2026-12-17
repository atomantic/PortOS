import { useState } from 'react';
import { fireEvent, render, screen, cleanup, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { act } from '@testing-library/react';
import { createMemoryRouter, RouterProvider } from '../lib/router/index.js';
import { analyzeImport, commitImport } from '../services/apiImporter';

vi.mock('../hooks/useDefaultModel', () => ({
  default: () => ({ mode: 'auto', providerId: '', model: '', effort: '', activeProvider: null, loading: false }),
  defaultModelSelection: () => ({ providerId: '', model: '', effort: '' }),
}));

vi.mock('../services/apiImporter', async (importOriginal) => ({
  ...(await importOriginal()),
  getImporterConfig: vi.fn(async () => null),
  analyzeImport: vi.fn(),
  commitImport: vi.fn(),
  classifyImport: vi.fn(),
  retryImporterIssues: vi.fn(),
}));

vi.mock('../hooks/useImporterProgress', () => ({
  useImporterProgress: () => ({ stages: null, reset: () => {} }),
}));

vi.mock('../components/importer/useImporterAutocomplete', () => ({
  useImporterAutocomplete: () => {
    const resource = { state: 'ready', error: null, retry: () => {} };
    return {
      universesResource: resource,
      seriesResource: resource,
      universeMatch: null,
      seriesMatch: null,
      universeItems: [],
      seriesItems: [],
    };
  },
}));

import Importer, { IntakeForm } from './Importer';

afterEach(cleanup);

function Intake({ onAnalyze, analyzing = false }) {
  const [intake, setIntake] = useState({
    universeName: '', seriesName: '', source: '', contentType: 'novel', targetIssueCount: '',
  });
  return <IntakeForm
    intake={intake} setIntake={setIntake}
    universeItems={[]} seriesItems={[]}
    sourceCharLimit={20} analyzing={analyzing}
    onAnalyze={onAnalyze} onClassify={vi.fn()}
  />;
}

// Catches accidental paid calls from Enter and lost validity/busy gates when
// Analyze moves outside the scrolling intake fields.
it('requires valid intake and explicit Analyze activation, and gates busy analysis', async () => {
  const user = userEvent.setup();
  const onAnalyze = vi.fn();
  const { rerender } = render(<Intake onAnalyze={onAnalyze} />);
  const analyze = screen.getByRole('button', { name: 'Analyze', exact: true });
  expect(analyze.disabled).toBe(true);
  await user.type(screen.getByLabelText('Universe Name'), 'Test universe');
  await user.type(screen.getByLabelText('Series Name'), 'Test series');
  expect(analyze.disabled).toBe(true);
  await user.type(screen.getByLabelText('Source Text'), 'Test source');
  expect(analyze.disabled).toBe(false);
  await user.click(screen.getByLabelText('Series Name'));
  await user.keyboard('{Enter}');
  fireEvent.submit(analyze.closest('form'));
  expect(onAnalyze).not.toHaveBeenCalled();
  fireEvent.change(screen.getByLabelText('Source Text'), { target: { value: 'x'.repeat(21) } });
  expect(analyze.disabled).toBe(true);
  expect(screen.getByText(/Source exceeds/)).toBeTruthy();
  fireEvent.change(screen.getByLabelText('Source Text'), { target: { value: 'Valid source' } });
  await user.click(analyze);
  expect(onAnalyze).toHaveBeenCalledTimes(1);
  rerender(<Intake onAnalyze={onAnalyze} analyzing />);
  const busy = screen.getByRole('button', { name: 'Analyzing…' });
  expect(busy.disabled).toBe(true);
  await user.click(busy);
  expect(onAnalyze).toHaveBeenCalledTimes(1);
});

const renderImporter = () => {
  const router = createMemoryRouter([
    { path: '/importer', element: <Importer /> },
    { path: '/away', element: <div>away</div> },
    { path: '/pipeline/series/:id', element: <div>series page</div> },
  ], { initialEntries: ['/importer'] });
  render(<RouterProvider router={router} />);
  return router;
};

const leaveTo = (router, to) => act(async () => { await router.navigate(to); });

const ANALYSIS = {
  universe: { id: 'u1', name: 'U' },
  series: { id: 's1', name: 'S' },
  isExistingSeries: false,
  canonPreview: { characters: [], places: [], objects: [] },
  arcPreview: { logline: 'LG', summary: 'SM' },
  seasonsPreview: [],
  issueProposals: [{ title: 'Issue 1', arcPosition: 1, proseExcerpt: 'PAGE 1' }],
  issueSplitFailed: false,
  issueSplitError: null,
};

describe('Importer unsaved-changes guard', () => {
  afterEach(() => { vi.clearAllMocks(); });

  it('leaves silently when the intake is empty', async () => {
    const router = renderImporter();
    await leaveTo(router, '/away');
    expect(router.state.location.pathname).toBe('/away');
    expect(screen.queryByLabelText('Discard unsaved import')).toBeNull();
  });

  it('asks before leaving a pasted source, keeps it on Keep editing, and leaves on Discard', async () => {
    const user = userEvent.setup();
    const router = renderImporter();
    await user.type(await screen.findByLabelText('Source Text'), 'Chapter one');
    await leaveTo(router, '/away');
    expect(router.state.location.pathname).toBe('/importer');
    expect(screen.getByLabelText('Discard unsaved import')).toBeTruthy();
    await user.click(screen.getByRole('button', { name: 'Keep editing' }));
    expect(screen.getByLabelText('Source Text').value).toBe('Chapter one');
    await leaveTo(router, '/away');
    await user.click(screen.getByRole('button', { name: 'Discard' }));
    expect(router.state.location.pathname).toBe('/away');
  });

  it('navigates without asking after a successful commit', async () => {
    const user = userEvent.setup();
    analyzeImport.mockResolvedValueOnce(ANALYSIS);
    commitImport.mockResolvedValueOnce({
      series: { id: 's1', name: 'S' },
      createdIssueIds: ['i1'],
      replayed: false,
      remappedIssues: [],
    });
    const router = renderImporter();
    await user.type(await screen.findByLabelText('Universe Name'), 'U');
    await user.type(screen.getByLabelText('Series Name'), 'S');
    await user.type(screen.getByLabelText('Source Text'), 'Chapter one');
    await user.click(screen.getByRole('button', { name: 'Analyze', exact: true }));
    const commit = await screen.findByRole('button', { name: /commit|import/i });
    await user.click(commit);
    await waitFor(() => expect(router.state.location.pathname).toBe('/pipeline/series/s1'));
    expect(screen.queryByLabelText('Discard unsaved import')).toBeNull();
  });
});
