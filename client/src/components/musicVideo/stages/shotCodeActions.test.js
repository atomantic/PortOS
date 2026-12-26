// @vitest-environment node
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { mockApi } from '../../../test/mockApi.js';

vi.mock('../../../services/apiMusicVideo.js', (importOriginal) => mockApi(importOriginal));

const { shotCodeActions } = await import('./shotCodeActions.js');
const calls = await import('../../../services/apiMusicVideo.js');

const options = { silent: true, headers: { 'X-PortOS-Origin': 'tab' } };
const boardEdit = vi.fn((send) => send('mv-example', options));
const actions = (saves) => shotCodeActions({ boardEdit, settled: () => saves });

beforeEach(() => vi.clearAllMocks());

describe('what a shot\'s Code section asks of the server', () => {
  it('changes versions as board edits of this tab', async () => {
    const { fork, switchTo, copy, remove } = actions();
    await fork('s1');
    expect(calls.forkMusicVideoShotCode).toHaveBeenCalledWith('mv-example', 's1', options);
    await switchTo('s1', 'a');
    expect(calls.switchMusicVideoShotCode).toHaveBeenCalledWith('mv-example', 's1', 'a', options);
    await copy('s1', 'a', 'engine/');
    expect(calls.copyIntoMusicVideoShotCode).toHaveBeenCalledWith('mv-example', 's1', 'a', 'engine/', options);
    await remove('s1', 'a');
    expect(calls.deleteMusicVideoShotCodeVersion).toHaveBeenCalledWith('mv-example', 's1', 'a', options);
    expect(boardEdit).toHaveBeenCalledTimes(4);
  });

  it('draws only after the command just typed is saved', async () => {
    let saved;
    const saves = Promise.allSettled([new Promise((resolve) => { saved = () => resolve(true); })]);
    const started = actions(saves).render('mv-example', 's1', 'draw {out}');
    await Promise.resolve();
    expect(calls.renderMusicVideoShotCode).not.toHaveBeenCalled();
    saved();
    await started;
    expect(calls.renderMusicVideoShotCode).toHaveBeenCalledWith('mv-example', 's1', 'draw {out}', { silent: true });
    expect(boardEdit).not.toHaveBeenCalled();
  });

  it('does nothing when that save failed, which told its reason itself', async () => {
    const { fork, render } = actions(Promise.allSettled([Promise.resolve(false)]));
    await expect(render('mv-example', 's1', 'draw {out}')).rejects.toMatchObject({ toasted: true });
    await expect(fork('s1')).rejects.toMatchObject({ toasted: true });
    expect(calls.renderMusicVideoShotCode).not.toHaveBeenCalled();
    expect(boardEdit).not.toHaveBeenCalled();
  });
});
