import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { renderHook, act, cleanup } from '@testing-library/react';

const generateThreejsModel = vi.fn();
vi.mock('../../services/apiThreejsModels.js', () => ({
  deleteThreejsModel: vi.fn(),
  generateThreejsModel: (...args) => generateThreejsModel(...args),
  getThreejsModelSource: vi.fn(),
}));
vi.mock('../../hooks/useDefaultModel', () => ({
  default: () => ({}),
  defaultModelSelection: () => ({ providerId: 'p1', model: 'm1', effort: 'low' }),
}));
vi.mock('../../hooks/useThreejsModelFamilies', () => ({
  default: () => ({ families: [], status: 'ready', retry: () => {} }),
  GENERAL_FAMILY_ID: 'general',
  resolveFamilyId: (_families, value) => value,
}));
vi.mock('../../lib/router/index.js', () => ({
  useNavigate: () => () => {},
  useSearchParams: () => [new URLSearchParams(), () => {}],
}));
vi.mock('../ui/Toast', () => ({ default: { error: () => {}, success: () => {} } }));
vi.mock('../../lib/clipboard', () => ({ copyToClipboard: vi.fn() }));

const useThreejsModelActions = (await import('./useThreejsModelActions.js')).default;

const OP = 'op-1';
const runRecord = (status) => ({
  id: 'm1',
  prompt: 'a lamp',
  status: status === 'running' ? 'generating' : status === 'completed' ? 'ready' : 'failed',
  generationOperationId: status === 'running' ? OP : null,
  runs: [{ operationId: OP, status }],
});

describe('useThreejsModelActions refinement feedback', () => {
  let setRecord;
  let refetch;

  const renderActions = () => renderHook(
    ({ record }) => useThreejsModelActions({ id: 'm1', record, setRecord, refetch }),
    { initialProps: { record: { id: 'm1', prompt: 'a lamp', status: 'ready', spec: {}, runs: [] } } },
  );

  // Starts a refinement with `text` in the box, then returns the hook and the
  // rerender helper that delivers a later server record.
  const startWith = async (text) => {
    const view = renderActions();
    act(() => view.result.current.setFeedback(text));
    generateThreejsModel.mockResolvedValueOnce(runRecord('running'));
    await act(async () => { await view.result.current.handleGenerate(); });
    return view;
  };

  beforeEach(() => {
    generateThreejsModel.mockReset();
    setRecord = vi.fn();
    refetch = vi.fn();
  });
  afterEach(cleanup);

  it('keeps the feedback when the run fails and sends it again on retry', async () => {
    const view = await startWith('use a wider base');
    expect(view.result.current.feedback).toBe('use a wider base');

    view.rerender({ record: runRecord('failed') });
    expect(view.result.current.feedback).toBe('use a wider base');

    generateThreejsModel.mockResolvedValueOnce(runRecord('running'));
    await act(async () => { await view.result.current.handleGenerate(); });
    expect(generateThreejsModel.mock.calls.at(-1)[1]).toMatchObject({ feedback: 'use a wider base' });
  });

  it('clears the feedback when the run it was sent with completes', async () => {
    const view = await startWith('use a wider base');
    view.rerender({ record: runRecord('completed') });
    expect(view.result.current.feedback).toBe('');
  });

  it('keeps text typed during the run when the run completes', async () => {
    const view = await startWith('use a wider base');
    act(() => view.result.current.setFeedback('use a wider base and a handle'));
    view.rerender({ record: runRecord('completed') });
    expect(view.result.current.feedback).toBe('use a wider base and a handle');
  });

  it('ignores a completion for a different operation', async () => {
    const view = await startWith('use a wider base');
    view.rerender({ record: { ...runRecord('completed'), runs: [{ operationId: 'older', status: 'completed' }] } });
    expect(view.result.current.feedback).toBe('use a wider base');
  });
});
