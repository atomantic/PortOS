import { describe, expect, it } from 'vitest';
import { captureWarnings, importRunner, pyBin, runPython } from './generate_minimax_h3.test.fixture.js';

describe.skipIf(!pyBin)('generate_minimax_h3.py', () => {
  // The directory already exists and only the WRITE fails — a read-only mount,
  // a sandbox, a full disk. `os.access` reports the permission bits rather than
  // what the filesystem will do, so readiness is proven by an actual write.
  // POSIX-only: `os.chmod` on Windows toggles a file's read-only bit and cannot
  // make a directory unwritable.
  // Root ignores the 0o500 mode, so the write succeeds and nothing is refused.
  it.skipIf(process.platform === 'win32' || process.getuid?.() === 0)('disables the cache when its existing directory refuses a write', () => {
    const output = runPython(`${importRunner}\n${[
      'import os, sys, tempfile',
      captureWarnings,
      'with tempfile.TemporaryDirectory() as temp:',
      '    readonly = Path(temp) / "embeddings"',
      '    readonly.mkdir()',
      '    os.chmod(readonly, 0o500)',
      '    try:',
      '        print(repr(runner.prepare_prompt_embedding_cache(readonly)))',
      '    finally:',
      '        os.chmod(readonly, 0o700)',
    ].join('\n')}`);
    expect(output).toMatch(/prompt-embedding cache disabled, recomputing every embedding/);
    expect(output.trim().split(/\r?\n/).pop()).toBe('None');
  });
});
