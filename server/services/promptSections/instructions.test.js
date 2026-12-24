import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { homedir, tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { getAgentInstructionsContext } from './instructions.js';

vi.mock('node:os', async (importOriginal) => ({
  ...(await importOriginal()),
  homedir: vi.fn(() => '/nonexistent-home-for-instruction-tests'),
}));

const ROOT_MAX_BYTES = 16 * 1024;
const NESTED_MAX_BYTES = 6 * 1024;
const TRUNCATION_MARKER = '\n… [truncated]';

function instructionBody(section) {
  return section.split('\n\n').find((paragraph, index, paragraphs) => paragraphs[index - 1]?.includes('\nSource: '));
}

describe('getAgentInstructionsContext byte budgets and provider scope', () => {
  let fixtureDir;
  let workspace;

  async function writeFixture(path, content) {
    await mkdir(dirname(path), { recursive: true });
    await writeFile(path, content);
  }

  beforeEach(async () => {
    fixtureDir = await mkdtemp(join(tmpdir(), 'portos-api-agent-instructions-'));
    workspace = join(fixtureDir, 'workspace');
    await mkdir(workspace);
  });

  afterEach(async () => {
    vi.mocked(homedir).mockReset();
    await rm(fixtureDir, { recursive: true, force: true });
  });

  it.each([
    ['AGENTS.md', ROOT_MAX_BYTES],
    ['sub/AGENTS.md', NESTED_MAX_BYTES],
    ['legacy/CLAUDE.md', NESTED_MAX_BYTES],
  ])('caps %s in UTF-8 bytes, including the truncation marker', async (relativePath, maxBytes) => {
    const retained = 'a'.repeat(maxBytes - Buffer.byteLength(TRUNCATION_MARKER) - 1);
    await writeFixture(join(workspace, relativePath), retained + '🚀'.repeat(20) + 'END_SENTINEL');

    const body = instructionBody(await getAgentInstructionsContext(workspace));
    expect(body).toBe(retained + TRUNCATION_MARKER);
    expect(Buffer.byteLength(body)).toBe(maxBytes - 1);
  });

  it('includes a file exactly at its limit without appending a marker', async () => {
    const content = '🚀'.repeat(ROOT_MAX_BYTES / 4);
    await writeFixture(join(workspace, 'AGENTS.md'), content);
    expect(instructionBody(await getAgentInstructionsContext(workspace))).toBe(content);
  });

  it('reserves space for headings and a notice when the combined section exceeds 64 KiB', async () => {
    await writeFixture(join(workspace, 'AGENTS.md'), 'r'.repeat(ROOT_MAX_BYTES));
    for (let i = 0; i < 10; i++) {
      await writeFixture(join(workspace, `pkg-${i}`, 'AGENTS.md'), String(i).repeat(NESTED_MAX_BYTES));
    }

    const section = await getAgentInstructionsContext(workspace);
    expect(Buffer.byteLength(section)).toBeLessThanOrEqual(64 * 1024);
    expect(section).toContain('r'.repeat(ROOT_MAX_BYTES));
    expect(section).toContain('### Project Instructions (pkg-6/AGENTS.md)');
    expect(section).not.toContain('### Project Instructions (pkg-7/AGENTS.md)');
    expect(section).toContain('… [truncated] remaining instruction files omitted');
  });

  it('reads only the workspace for HTTP API prompts even when Claude Code global settings exist', async () => {
    const home = join(fixtureDir, 'home');
    vi.mocked(homedir).mockReturnValue(home).mockClear();
    await writeFixture(join(home, '.claude', 'CLAUDE.md'), 'SYNTHETIC_CLAUDE_CODE_GLOBAL_RULE');
    await writeFixture(join(workspace, 'AGENTS.md'), 'SYNTHETIC_WORKSPACE_RULE');

    const section = await getAgentInstructionsContext(workspace);
    expect(section).toContain('SYNTHETIC_WORKSPACE_RULE');
    expect(section).not.toContain('SYNTHETIC_CLAUDE_CODE_GLOBAL_RULE');
    expect(homedir).not.toHaveBeenCalled();
  });
});
