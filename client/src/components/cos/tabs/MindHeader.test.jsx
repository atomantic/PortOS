import { expect, it, vi } from 'vitest';
import { render, screen } from '@testing-library/react';
import MindHeader from './MindHeader';

const baseProps = {
  isPaused: false,
  mind: { identity: { name: 'Example Mind' }, profile: { effectiveModel: 'example-model', providerId: 'example-provider' } },
  profileReady: true,
  lifecyclePending: null,
  loading: false,
  setupSaving: false,
  runLifecycle: vi.fn(),
  openPanel: vi.fn(),
  runtimeLoading: false,
  visibilityLoading: false,
  loadHistory: vi.fn(),
  loadRuntime: vi.fn(),
  loadVisibility: vi.fn(),
};

it('disables Wake now only while the server-reported activeTurnId is set', () => {
  const { rerender } = render(<MindHeader {...baseProps} state={{ started: true, activeTurnId: 'mind-turn-1' }} />);
  expect(screen.getByRole('button', { name: 'Wake now' }).disabled).toBe(true);

  rerender(<MindHeader {...baseProps} state={{ started: true, activeTurnId: null }} />);
  expect(screen.getByRole('button', { name: 'Wake now' }).disabled).toBe(false);
});
