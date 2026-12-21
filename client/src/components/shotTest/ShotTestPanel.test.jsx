import { describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import ShotTestPanel from './ShotTestPanel.jsx';

const PLAN = {
  route: 'clip', routeWhy: 'Motion needs a clip.', seconds: 4, estimateUsd: null, unpriced: 1, evidenceFor: 'production-model', blockers: [], dependents: ['S2'],
  fallback: 'If inconclusive, re-test.', reusable: null, spec: { requirements: [{ id: 'handoff', kind: 'motion', text: 'The handoff is visible.' }] },
};
const QUEUED = { id: 't1', shotId: 'S1', status: 'queued', route: 'clip', outcome: null, spec: { condition: 'The handoff.', requirements: PLAN.spec.requirements } };

function setup(overrides = {}) {
  const api = {
    list: vi.fn(async () => ({ tests: [] })), suggest: vi.fn(async () => ({ suggestion: { shotId: 'S1', condition: 'The handoff must be visible.', reasons: ['a prop changing hands'], alternatives: [] } })),
    preview: vi.fn(async () => PLAN), submit: vi.fn(async () => QUEUED),
    record: vi.fn(async (_id, body) => ({ ...QUEUED, status: 'recorded', outcome: body.coverage === 'clip' ? 'pass' : 'inconclusive', remedy: 'Done.' })),
    ...overrides,
  };
  render(<ShotTestPanel shots={[{ id: 'S1', label: 'S1', takes: [{ value: 'a.mp4', label: 'a.mp4' }] }]} api={api} shotField="shotId" base={{ lane: 'local' }} acceptUnpriced />);
  fireEvent.click(screen.getByRole('button', { name: 'Test this shot first' }));
  return api;
}

describe('ShotTestPanel', () => {
  it('previews without rendering, needs the price tick, then queues exactly one test', async () => {
    const api = setup();
    fireEvent.click(screen.getByRole('button', { name: 'Suggest a shot' }));
    await screen.findByText(/Suggested for: a prop changing hands/);
    fireEvent.click(screen.getByRole('button', { name: 'Preview plan' }));
    await screen.findByText('Motion needs a clip.');
    expect(api.submit).not.toHaveBeenCalled();
    const run = screen.getByRole('button', { name: 'Run test' });
    expect(run).toBeDisabled();
    fireEvent.click(screen.getByLabelText(/price is unknown/));
    fireEvent.click(run);
    await waitFor(() => expect(api.submit).toHaveBeenCalledTimes(1));
    expect(api.submit.mock.calls[0][0]).toMatchObject({ shotId: 'S1', acceptUnpriced: true });
  });

  it('files the outcome the server computes and requires the watched take', async () => {
    const api = setup({ list: vi.fn(async () => ({ tests: [QUEUED] })) });
    await screen.findByText('Record result');
    expect(screen.getByRole('button', { name: 'Record result' })).toBeDisabled();
    fireEvent.change(screen.getByLabelText(/Take watched/), { target: { value: 'a.mp4' } });
    fireEvent.change(screen.getByLabelText(/Result for/), { target: { value: 'met' } });
    fireEvent.click(screen.getByRole('button', { name: 'Record result' }));
    await screen.findByText('pass');
    expect(api.record).toHaveBeenCalledWith('t1', { coverage: 'clip', refused: false, media: 'a.mp4', observations: [{ requirementId: 'handoff', result: 'met' }] });
  });
});
