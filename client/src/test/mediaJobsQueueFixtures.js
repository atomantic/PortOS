import { screen } from '@testing-library/react';

// Shared fixtures for the MediaJobsQueue.*.test.jsx suites.

export const failedCodexJob = {
  id: 'codexfail0000dead',
  kind: 'image',
  status: 'failed',
  error: 'boom',
  queuedAt: '2026-06-19T10:00:00Z',
  params: { prompt: 'a fox', mode: 'codex', model: 'gpt-5.6-luna', effort: 'high' },
};

export const failedLocalJob = {
  id: 'localfail0000beef',
  kind: 'image',
  status: 'failed',
  error: 'boom',
  queuedAt: '2026-06-19T10:00:00Z',
  params: { prompt: 'a fox', mode: 'local', modelId: 'z-image-turbo' },
};

export const failedCodexDefaultEffortJob = {
  id: 'codexdef00000dead',
  kind: 'image',
  status: 'failed',
  error: 'boom',
  queuedAt: '2026-06-19T10:00:00Z',
  // No explicit effort → ran on the shipped default.
  params: { prompt: 'a fox', mode: 'codex', model: 'gpt-5.6-luna' },
};

// Failed/canceled jobs live in the collapsed "recent" reel — expand it so the
// JobRow (and its Edit-and-retry control) renders.
export async function expandReel(user) {
  const toggle = await screen.findByText(/Show (?:completed \/ )?failed \/ canceled/);
  await user.click(toggle);
}
