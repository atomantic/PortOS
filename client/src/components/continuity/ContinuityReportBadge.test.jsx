import { fireEvent, render, screen } from '@testing-library/react';
import { expect, it, vi } from 'vitest';
import { MemoryRouter, useLocation } from '../../lib/router/index.js';
import { annotateContinuityFrame, getContinuityReport } from '../../services/apiContinuity.js';
import ContinuityReportBadge from './ContinuityReportBadge.jsx';

vi.mock('../../services/apiContinuity.js', () => ({ getContinuityReport: vi.fn(), annotateContinuityFrame: vi.fn() }));

function LocationView() {
  const { pathname, search, state } = useLocation();
  return <output>{pathname}{search} {state?.continuityNote}</output>;
}

it('opens the matching clip report and moves the flagged frame with its invariant note into Annotate', async () => {
  getContinuityReport.mockResolvedValue({
    report: { status: 'fail', assetId: 'clip-id', jobId: 'audit-id', frames: [
      { filename: 'frame.jpg', atSeconds: 1.25, findings: [{ invariantId: 'no-sparks', note: 'Sparks are visible' }] },
    ] },
  });
  annotateContinuityFrame.mockResolvedValue({ filename: 'annotate.png', note: 'No sparks — Sparks are visible' });
  render(<MemoryRouter initialEntries={['/media/timeline/p1']}><ContinuityReportBadge assetId="clip-id" /><LocationView /></MemoryRouter>);
  fireEvent.click(screen.getByRole('button', { name: 'Continuity report' }));
  fireEvent.click(await screen.findByText('Continuity fail'));
  expect(screen.getByAltText('Flagged at 1.25 seconds')).toHaveAttribute('src', '/api/continuity/reports/audit-id/frames/frame.jpg');
  fireEvent.click(screen.getByRole('button', { name: 'Send failure frame to Annotate' }));
  expect(await screen.findByText('/media/annotate/image%3Aannotate.png?returnTo=%2Fmedia%2Ftimeline%2Fp1 No sparks — Sparks are visible')).toBeInTheDocument();
  expect(annotateContinuityFrame).toHaveBeenCalledWith('audit-id', 'frame.jpg', { silent: true });
});

it('says when the shot facts changed after the audit', async () => {
  getContinuityReport.mockResolvedValue({ report: { status: 'pass', assetId: 'clip-2', jobId: 'audit-2', frames: [] }, factsChanged: true });
  render(<MemoryRouter><ContinuityReportBadge assetId="clip-2" /></MemoryRouter>);
  fireEvent.click(screen.getByRole('button', { name: 'Continuity report' }));
  fireEvent.click(await screen.findByText('Continuity pass'));
  expect(screen.getByText(/continuity facts changed after this audit/)).toBeInTheDocument();
});
