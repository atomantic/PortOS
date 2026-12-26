import { describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen, within } from '@testing-library/react';
import { shotCodeVersions } from '../../../../../server/lib/musicVideo/musicVideoShotCode.js';
import ShotCodeVersions from './ShotCodeVersions.jsx';

const first = { files: ['scenes/s1/'], run: 'draw {out}', note: 'Calm water' };
const second = { files: ['shot-versions/a/'], run: 'draw {out}', note: 'Bigger waves\nand slower', version: { id: 'a', number: 2, from: 'v1' } };
const third = { files: ['shot-versions/b/'], run: 'draw {out}', note: 'Bigger waves\nand slower', version: { id: 'b', number: 3, from: 'a' } };
const clip = (assetId, version) => ({ takeId: `take-${assetId}`, kind: 'video', assetId, status: 'candidate', code: { version } });
const scene = {
  sceneId: 's1', videoHistoryId: 'waves', codeClip: true, code: { ...second, versions: [third, first] }, takes: [clip('calm', 'v1'), clip('waves', 'a')],
};

function show(props = {}) {
  const calls = { onFork: vi.fn(), onUse: vi.fn(), onDelete: vi.fn(), onOpenPreview: vi.fn() };
  const { scene: shown = scene, ...more } = props;
  render(<ShotCodeVersions scene={shown} versions={shotCodeVersions(shown.code)} jobs={[]} pending={null} {...calls} {...more} />);
  return { ...calls, row: (number) => within(screen.getByRole('listitem', { name: `Version ${number}` })) };
}

describe('the versions of a shot\'s code', () => {
  it('lists them by number, with where each came from, the note of those not in use, and the clip each drew', () => {
    const { row, onOpenPreview } = show({ changed: { v1: 'shared' } });
    expect(screen.getAllByRole('listitem').map((entry) => entry.getAttribute('aria-label'))).toEqual(['Version 1', 'Version 2', 'Version 3']);
    expect(row(1).getByText('the project\'s own files · changed since it was drawn · Calm water')).toBeInTheDocument();
    expect(row(2).getByText('from Version 1')).toBeInTheDocument();
    // The note it was forked with says nothing about it.
    expect(row(3).getByText('from Version 2')).toBeInTheDocument();
    expect(row(3).getByText('Not drawn yet')).toBeInTheDocument();
    fireEvent.click(row(1).getByRole('button', { name: 'View the clip of Version 1 full size' }));
    expect(onOpenPreview).toHaveBeenCalledWith('video:calm');
  });

  it('puts another version in use, and brings back the clip of the one in use when the shot plays another', () => {
    const { row, onUse, onFork } = show();
    expect(row(2).getByRole('button', { name: 'Version 2 is in use' })).toBeDisabled();
    fireEvent.click(row(1).getByRole('button', { name: 'Use Version 1' }));
    expect(onUse).toHaveBeenLastCalledWith('v1');
    fireEvent.click(screen.getByRole('button', { name: 'Fork Version 2' }));
    expect(onFork).toHaveBeenCalledTimes(1);
  });

  it('says when the shot plays a clip that the version in use did not draw', () => {
    const { row, onUse } = show({ scene: { ...scene, videoHistoryId: 'filmed', takes: [...scene.takes, { takeId: 'take-filmed', kind: 'video', assetId: 'filmed', status: 'candidate' }] } });
    expect(row(2).getByText(/the shot plays another clip/)).toBeInTheDocument();
    fireEvent.click(row(2).getByRole('button', { name: 'Use the clip of Version 2' }));
    expect(onUse).toHaveBeenLastCalledWith('a');
  });

  it('deletes a version only after a question that says what is gone, and never the first or the one in use', () => {
    const { row, onDelete } = show();
    expect(row(1).queryByRole('button', { name: /^Delete/ })).toBeNull();
    expect(row(2).queryByRole('button', { name: /^Delete/ })).toBeNull();
    fireEvent.click(row(3).getByRole('button', { name: 'Delete Version 3' }));
    const question = within(row(3).getByRole('group', { name: 'Delete Version 3?' }));
    expect(question.getByText('Its files are gone for good.')).toBeInTheDocument();
    expect(onDelete).not.toHaveBeenCalled();
    fireEvent.click(question.getByRole('button', { name: 'Delete' }));
    expect(onDelete).toHaveBeenCalledWith('b');
  });

  it('offers nothing else while one action is on its way, and names what is being drawn', () => {
    const { row } = show({ pending: 'use:v1', jobs: [{ sceneId: 's1', version: 'b', status: 'running' }, { sceneId: 's2', version: 'a', status: 'running' }] });
    expect(row(1).getByRole('button', { name: 'Use Version 1' })).toHaveTextContent('Switching…');
    for (const button of screen.getAllByRole('button', { name: /^(Use|Delete|Fork)/ })) expect(button).toBeDisabled();
    expect(row(3).getByText('from Version 2 · being drawn')).toBeInTheDocument();
    expect(row(2).queryByText(/being drawn/)).toBeNull();
  });
});
