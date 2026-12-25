import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';

const mocks = vi.hoisted(() => ({ heads: vi.fn(), train: vi.fn(), cancel: vi.fn(), adopt: vi.fn(), discard: vi.fn(), collect: vi.fn(), deleteExamples: vi.fn() }));
vi.mock('../../services/apiLocalLlm.js', () => ({
  getEmbeddingHeads: mocks.heads, trainEmbeddingHead: mocks.train, cancelEmbeddingHeadTraining: mocks.cancel,
  adoptEmbeddingHead: mocks.adopt, discardEmbeddingHead: mocks.discard,
  setDecisionExampleCollection: mocks.collect, deleteDecisionExamples: mocks.deleteExamples,
}));
vi.mock('../../services/socket', async () => {
  const { EventEmitter } = await import('node:events');
  return { default: new EventEmitter() };
});
import socket from '../../services/socket';
import EmbeddingHeadPanel from './EmbeddingHeadPanel';
import { MemoryRouter } from '../../lib/router/index.js';

const READY = { supported: true, ready: true, setupState: 'ready', issue: null };
const tally = (over = {}) => ({ cases: 30, winnerRight: 27, winnerOf: 30, decidedRight: 24, decidedWrong: 2, decidedWrongGuarded: 0, abstained: 4, notScored: 0, ...over });
const head = (over = {}) => ({
  decisionId: 'brain-destination', label: 'Brain destination', adopted: false, ok: true,
  metrics: { trained: 0.9, stockZeroShot: 0.6, majorityClass: 0.25, goldSize: 30, trainSize: 70 },
  zeroShotEngine: 'jev', heldOut: { ...tally(), options: {}, wrong: [] },
  corpus: { hash: 'abcdef0123', size: 100, trainSize: 70, goldSize: 30, calibrationSize: 18 },
  embedding: { provider: 'ollama', model: 'example-embed', dimensions: 768 }, trainedAt: '2026-01-01T00:00:00.000Z',
  stale: null, blocker: null, ...over,
});
const state = (over = {}) => ({
  heads: [], training: null, collectExamples: true,
  corpora: [{ decisionId: 'brain-destination', label: 'Brain destination', size: 100, builtAt: '2026-01-01T00:00:00.000Z', buildsFromForge: false, collected: 0 }],
  ...over,
});

afterEach(cleanup);
beforeEach(() => {
  vi.clearAllMocks();
  mocks.heads.mockResolvedValue(state());
});

it('trains only on the operator’s click, for the chosen decision, and follows progress from the heads event', async () => {
  render(<EmbeddingHeadPanel status={READY} />);
  const train = await screen.findByRole('button', { name: 'Train a head' });
  expect(mocks.train).not.toHaveBeenCalled();
  expect(screen.getByLabelText('Decision')).toHaveValue('brain-destination');

  let finish;
  mocks.train.mockReturnValue(new Promise((resolve) => { finish = resolve; }));
  mocks.heads.mockResolvedValue(state({ training: { decisionId: 'brain-destination', phase: 'embedding', done: 40, total: 100 } }));
  fireEvent.click(train);
  expect(mocks.train).toHaveBeenCalledWith('brain-destination', { silent: true });
  await act(async () => { socket.emit('jev:heads', {}); });
  expect(await screen.findByText('(40 of 100)')).toBeVisible();
  expect(screen.getByRole('status')).toHaveTextContent(/^Training brain-destination: embedding premises$/);
  expect(screen.getByRole('button', { name: 'Train a head' })).toBeDisabled();

  mocks.cancel.mockResolvedValue({ ok: true, cancelled: true });
  fireEvent.click(screen.getByRole('button', { name: 'Cancel' }));
  await waitFor(() => expect(mocks.cancel).toHaveBeenCalledWith({ silent: true }));

  mocks.heads.mockResolvedValue(state());
  await act(async () => { finish({ ok: false, code: 'embedding-head-training-cancelled', cancelled: true }); });
  await waitFor(() => expect(screen.queryByRole('status')).not.toBeInTheDocument());
  // A cancelled run is the operator's own choice, not an error.
  expect(screen.queryByRole('alert')).not.toBeInTheDocument();
});

it('says why a run was refused, and offers no training without a usable provider', async () => {
  mocks.train.mockRejectedValue(Object.assign(new Error('Training an embedding head failed.'), { code: 'embedding-head-corpus-too-small' }));
  const { rerender } = render(<MemoryRouter><EmbeddingHeadPanel status={READY} /></MemoryRouter>);
  fireEvent.click(await screen.findByRole('button', { name: 'Train a head' }));
  expect(await screen.findByRole('alert')).toHaveTextContent('The corpus is too small');

  rerender(<MemoryRouter><EmbeddingHeadPanel status={{ supported: false, ready: false, setupState: 'unsupported', issue: { code: 'embedding-head-provider-not-local', message: 'The embeddings provider is not on this machine.' } }} /></MemoryRouter>);
  expect(screen.getByRole('button', { name: 'Train a head' })).toBeDisabled();
  expect(screen.getByText(/not on this machine/)).toBeInTheDocument();
  expect(screen.getByRole('link', { name: 'Configure local embeddings' })).toHaveAttribute('href', '/models/embeddings');
});

it('shows each head’s held-out table beside its baselines, and offers adoption only to a head the gate would accept', async () => {
  mocks.heads.mockResolvedValue(state({
    heads: [
      head(),
      head({ decisionId: 'message-triage', label: 'Message triage action', blocker: 'embedding-head-guarded-wrong', heldOut: { ...tally({ decidedWrongGuarded: 1 }), options: {}, wrong: [] } }),
      head({ decisionId: 'post-item-validity', label: 'Post item validity', adopted: true, stale: 'embedding-head-model-changed' }),
    ],
  }));
  mocks.adopt.mockResolvedValue({ adopted: true, decisionId: 'brain-destination' });
  render(<EmbeddingHeadPanel status={READY} />);
  const table = await screen.findByTestId('embedding-head-table');
  const rows = within(table).getAllByRole('row').slice(1);
  expect(rows[0]).toHaveTextContent('Brain destinationCandidate90%60%Local Classifier25%');
  expect(rows[0]).toHaveTextContent('At the shipped floors: 24 right, 2 wrong (0 toward a guarded option), 4 abstained of 30 held out · trained on 70 with example-embed');
  expect(within(rows[1]).getByRole('button', { name: 'Adopt' })).toBeDisabled();
  expect(rows[1]).toHaveTextContent('decided a held-out item wrong toward a guarded option');
  // An adopted head is never re-offered for adoption; a stale one says it needs retraining.
  expect(within(rows[2]).queryByRole('button', { name: 'Adopt' })).not.toBeInTheDocument();
  expect(rows[2]).toHaveTextContent('Stale: trained on another embeddings model. Retrain it.');

  fireEvent.click(within(rows[0]).getByRole('button', { name: 'Adopt' }));
  await waitFor(() => expect(mocks.adopt).toHaveBeenCalledWith('brain-destination', { silent: true }));
  await waitFor(() => expect(mocks.heads).toHaveBeenCalledTimes(2));
});

it('discards an adopted head only after an inline confirmation, naming the adopted artifact', async () => {
  mocks.heads.mockResolvedValue(state({ heads: [head({ adopted: true })] }));
  mocks.discard.mockResolvedValue({ ok: true, removed: true });
  render(<EmbeddingHeadPanel status={READY} />);
  fireEvent.click(await screen.findByRole('button', { name: 'Discard' }));
  expect(mocks.discard).not.toHaveBeenCalled();
  fireEvent.click(screen.getByRole('button', { name: 'Discard' }));
  await waitFor(() => expect(mocks.discard).toHaveBeenCalledWith('brain-destination', { adopted: true }, { silent: true }));
});

it('shows the examples collected for the chosen decision and deletes them only after an inline confirmation', async () => {
  mocks.heads.mockResolvedValue(state({ corpora: [
    { decisionId: 'brain-destination', label: 'Brain destination', size: 120, builtAt: '2026-01-01T00:00:00.000Z', buildsFromForge: false, collected: 120 },
    { decisionId: 'scope-adherence', label: 'Product scope adherence', size: null, builtAt: null, buildsFromForge: true, collected: 0 },
  ] }));
  mocks.deleteExamples.mockResolvedValue({ decisionId: 'brain-destination', deleted: 120 });
  render(<EmbeddingHeadPanel status={READY} />);
  expect(await screen.findByText('120 collected examples')).toBeInTheDocument();

  fireEvent.click(screen.getByRole('button', { name: 'Delete examples' }));
  expect(mocks.deleteExamples).not.toHaveBeenCalled();
  mocks.heads.mockResolvedValue(state());
  fireEvent.click(screen.getByRole('button', { name: 'Delete' }));
  await waitFor(() => expect(mocks.deleteExamples).toHaveBeenCalledWith('brain-destination', { silent: true }));
  await act(async () => { socket.emit('jev:examples', {}); });
  await waitFor(() => expect(screen.queryByText(/collected examples/)).not.toBeInTheDocument());

  // A decision with nothing collected offers no delete.
  mocks.heads.mockResolvedValue(state({ corpora: [{ decisionId: 'scope-adherence', label: 'Product scope adherence', size: null, builtAt: null, buildsFromForge: true, collected: 0 }] }));
  await act(async () => { socket.emit('jev:examples', {}); });
  await waitFor(() => expect(screen.getByLabelText('Decision')).toHaveValue('scope-adherence'));
  expect(screen.queryByRole('button', { name: 'Delete examples' })).not.toBeInTheDocument();
});

it('turns collection off and on from its checkbox', async () => {
  mocks.collect.mockResolvedValue({ collectExamples: false });
  render(<EmbeddingHeadPanel status={READY} />);
  const box = await screen.findByRole('checkbox', { name: 'Keep labelled examples from comparisons' });
  expect(box).toBeChecked();
  mocks.heads.mockResolvedValue(state({ collectExamples: false }));
  fireEvent.click(box);
  await waitFor(() => expect(mocks.collect).toHaveBeenCalledWith(false, { silent: true }));
  await waitFor(() => expect(screen.getByRole('checkbox', { name: 'Keep labelled examples from comparisons' })).not.toBeChecked());
});
