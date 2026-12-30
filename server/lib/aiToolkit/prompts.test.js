import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setImmediate } from 'node:timers/promises';
import { atomicWrite } from '../fileCore.js';
import { createPromptsService } from './prompts.js';

vi.mock('node:fs/promises', async (importOriginal) => {
  const actual = await importOriginal();
  return { ...actual, readFile: vi.fn(actual.readFile) };
});

vi.mock('../fileCore.js', async (importOriginal) => {
  const actual = await importOriginal();
  return { ...actual, atomicWrite: vi.fn(actual.atomicWrite) };
});

const { atomicWrite: writeToDisk } = await vi.importActual('../fileCore.js');

describe('AI Toolkit prompt persistence', () => {
  let dataDir;
  let configPath;
  let variablesPath;
  let service;

  beforeEach(async () => {
    dataDir = await mkdtemp(join(tmpdir(), 'ai-toolkit-prompts-'));
    configPath = join(dataDir, 'prompts', 'stage-config.json');
    variablesPath = join(dataDir, 'prompts', 'variables.json');
    service = createPromptsService({ dataDir });
  });

  afterEach(async () => {
    vi.resetAllMocks();
    await rm(dataDir, { recursive: true, force: true });
  });

  it('does not recreate a variable when an existing-only update follows a queued deletion', async () => {
    await writeToDisk(variablesPath, { variables: { example: { content: 'old' } } });
    const deletion = service.deleteVariable('example');
    const update = service.updateVariable('example', {}, { existingOnly: true });

    await deletion;
    expect(await update).toBe(false);
    expect(JSON.parse(await readFile(variablesPath, 'utf8')).variables).toEqual({});
    expect(atomicWrite).toHaveBeenCalledTimes(1);
  });

  it('shares lazy initialization and preserves concurrent edits in both files', async () => {
    await writeToDisk(configPath, { stages: { example: { model: 'old' } } });
    await writeToDisk(variablesPath, { variables: { example: { content: 'old' } } });

    await Promise.all([
      service.updateStageConfig('example', { model: 'new' }),
      service.updateStageConfig('example', { provider: 'test' }),
      service.updateVariable('example', { content: 'new' }),
      service.updateVariable('example', { name: 'Test' }),
    ]);

    expect(readFile.mock.calls).toEqual([[configPath, 'utf-8'], [variablesPath, 'utf-8']]);
    const reloaded = createPromptsService({ dataDir });
    await reloaded.init();
    expect(reloaded.getStage('example')).toEqual({ model: 'new', provider: 'test' });
    expect(reloaded.getVariable('example')).toEqual({ content: 'new', name: 'Test' });
  });

  it('serializes stage writes while allowing variables to save independently', async () => {
    await writeToDisk(configPath, { stages: { example: {} } });
    await service.init();
    const started = Promise.withResolvers();
    const release = Promise.withResolvers();
    atomicWrite.mockImplementationOnce(async (path, data) => {
      started.resolve();
      await release.promise;
      await writeToDisk(path, data);
    });

    const first = service.updateStageConfig('example', { model: 'new' });
    await started.promise;
    const second = service.updateStageConfig('example', { provider: 'test' });
    const variable = service.updateVariable('example', { content: 'new' });
    try {
      await setImmediate();
      expect(atomicWrite.mock.calls.map(([path]) => path)).toEqual([configPath, variablesPath]);
    } finally {
      release.resolve();
      await Promise.all([first, second, variable]);
    }

    expect(JSON.parse(await readFile(configPath, 'utf-8'))).toEqual({
      stages: { example: { model: 'new', provider: 'test' } }
    });
  });

  it('waits for an active write before explicit reload and reads changed files on the next init', async () => {
    await writeToDisk(configPath, { stages: { example: { model: 'old' } } });
    await service.init();
    const started = Promise.withResolvers();
    const release = Promise.withResolvers();
    atomicWrite.mockImplementationOnce(async (path, data) => {
      started.resolve();
      await release.promise;
      await writeToDisk(path, data);
    });

    const writing = service.updateStageConfig('example', { model: 'new' });
    await started.promise;
    const duringWrite = service.getStage('example');
    const reloading = service.init();
    release.resolve();
    await Promise.all([writing, reloading]);
    expect(duringWrite).toEqual({ model: 'old' });
    expect(service.getStage('example')).toEqual({ model: 'new' });

    await writeFile(configPath, JSON.stringify({ stages: { example: { model: 'external' } } }));
    await service.init();
    expect(service.getStage('example')).toEqual({ model: 'external' });
  });

  it('keeps the previous coherent snapshot on a failed reload and can retry', async () => {
    await writeToDisk(configPath, { stages: { example: { model: 'old' } } });
    await writeToDisk(variablesPath, { variables: { example: { content: 'old' } } });
    await service.init();

    await writeToDisk(configPath, { stages: { example: { model: 'new' } } });
    await writeFile(variablesPath, '{');
    await expect(service.init()).rejects.toThrow(SyntaxError);
    expect(service.getStage('example')).toEqual({ model: 'old' });
    expect(service.getVariable('example')).toEqual({ content: 'old' });

    await writeToDisk(variablesPath, { variables: { example: { content: 'new' } } });
    await service.init();
    expect(service.getStage('example')).toEqual({ model: 'new' });
    expect(service.getVariable('example')).toEqual({ content: 'new' });
  });

  it('keeps failed variable edits out of memory and subsequent writes', async () => {
    await service.createVariable('example', { content: 'original' });
    atomicWrite.mockRejectedValueOnce(new Error('disk full'));

    const failed = service.updateVariable('example', { content: 'unsaved' });
    const succeeding = service.updateVariable('example', { name: 'Saved' });
    await expect(failed).rejects.toThrow('disk full');
    await succeeding;

    const expected = { content: 'original', name: 'Saved' };
    expect(service.getVariable('example')).toEqual(expected);
    expect(JSON.parse(await readFile(variablesPath, 'utf-8'))).toEqual({ variables: { example: expected } });
  });

  it('keeps stage configs and templates together when either write fails', async () => {
    const initial = { model: 'original' };
    await service.createStage('existing', initial, 'original prompt');
    atomicWrite.mockRejectedValueOnce(new Error('template write failed'));
    await expect(service.createStage('new', initial, 'new prompt')).rejects.toThrow('template write failed');
    expect(service.getStage('new')).toBeNull();

    atomicWrite.mockImplementationOnce(writeToDisk).mockRejectedValueOnce(new Error('config write failed'));
    await expect(service.createStage('new', initial, 'new prompt')).rejects.toThrow('config write failed');
    expect(service.getStage('new')).toBeNull();
    expect(await service.getStageTemplate('new')).toBeNull();

    atomicWrite.mockImplementationOnce(writeToDisk).mockRejectedValueOnce(new Error('config write failed'));
    await expect(service.updateStageConfig('existing', { model: 'new' }, 'new prompt')).rejects.toThrow('config write failed');
    expect(service.getStage('existing')).toEqual(initial);
    expect(await service.getStageTemplate('existing')).toBe('original prompt');

    atomicWrite.mockRejectedValueOnce(new Error('config write failed'));
    await expect(service.deleteStage('existing')).rejects.toThrow('config write failed');
    expect(service.getStage('existing')).toEqual(initial);
    expect(await service.getStageTemplate('existing')).toBe('original prompt');

    expect(JSON.parse(await readFile(configPath, 'utf-8'))).toEqual({ stages: { existing: initial } });
    await service.deleteStage('existing');
    expect(service.getStage('existing')).toBeNull();
    expect(await service.getStageTemplate('existing')).toBeNull();
  });

  it('renders a blank template and types stage conflicts and missing files', async () => {
    await service.init();
    await service.createStage('blank', { name: 'Blank' });
    expect(await service.previewPrompt('blank')).toBe('');
    await expect(service.createStage('blank', {})).rejects.toMatchObject({ code: 'PROMPT_STAGE_EXISTS' });

    await rm(join(dataDir, 'prompts', 'stages', 'blank.md'));
    await expect(service.previewPrompt('blank')).rejects.toMatchObject({ code: 'PROMPT_TEMPLATE_NOT_FOUND' });

    await service.deleteStage('blank');
    await expect(service.previewPrompt('blank')).rejects.toMatchObject({ code: 'PROMPT_STAGE_NOT_FOUND' });
    await expect(service.deleteStage('blank')).rejects.toMatchObject({ code: 'PROMPT_STAGE_NOT_FOUND' });
  });

  it('does not bring a stage back when an update loses to its delete', async () => {
    await service.init();
    await service.createStage('gone', { name: 'Gone' }, 'body');
    const deleting = service.deleteStage('gone');
    const updates = [
      service.updateStageConfig('gone', { model: 'new' }),
      service.updateStageConfig('gone', { model: 'new' }, 'late body'),
      service.updateStageTemplate('gone', 'late body'),
    ];
    const outcomes = await Promise.allSettled([deleting, ...updates]);
    expect(outcomes.map(({ status, reason }) => reason?.code ?? status))
      .toEqual(['fulfilled', ...Array(3).fill('PROMPT_STAGE_NOT_FOUND')]);
    expect(service.getStage('gone')).toBeNull();
    expect(await service.getStageTemplate('gone')).toBeNull();
  });
});
