import { describe, expect, it, vi, beforeEach } from 'vitest';

const observation = vi.hoisted(() => ({ commands: [] }));
vi.mock('../lib/execGit.js', async importOriginal => {
  const actual = await importOriginal();
  return {
    ...actual,
    execGit: async (args, dir, opts) => {
      observation.commands.push(args);
      return actual.execGit(args, dir, opts);
    }
  };
});

import { createBranch } from './git.js';

describe('createBranch ref validation', () => {
  beforeEach(() => {
    observation.commands = [];
  });

  it.each(['--orphan', '-f', '-'])('rejects option-shaped branch name %s before invoking git checkout', async (name) => {
    await expect(createBranch('/nonexistent-path-for-test', name)).rejects.toMatchObject({
      code: 'VALIDATION_ERROR',
      status: 400
    });
    expect(observation.commands.filter(args => args[0] === 'checkout')).toEqual([]);
  });
});
