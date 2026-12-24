import { vi } from 'vitest';

/**
 * The body of a `vi.mock` factory for an API module, built from the real one: every exported
 * function becomes `vi.fn(async () => undefined)`, constants are kept and `overrides` go last,
 * so a new export needs no mock edit. An override the module does not export is a dead stub,
 * which the mock contract guard cannot see through a call like this, so it throws here.
 */
export async function mockApi(importOriginal, overrides = {}) {
  const actual = await importOriginal();
  const unknown = Object.keys(overrides).filter((key) => !(key in actual));
  if (unknown.length) throw new Error(`mockApi: the module does not export ${unknown.join(', ')}`);
  const stubs = Object.entries(actual).map(([key, value]) => [key, typeof value === 'function' ? vi.fn(async () => undefined) : value]);
  return { ...Object.fromEntries(stubs), ...overrides };
}
