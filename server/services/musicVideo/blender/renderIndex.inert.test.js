import { expect, it, vi } from 'vitest';
const mocked = vi.hoisted(() => ({ read: vi.fn(async () => ({})) }));
vi.mock('../../film/renderIndex.js', () => ({ blenderFinalsSignature: vi.fn(), blenderFramesDir: vi.fn(), readBlenderRenders: mocked.read }));
vi.mock('./manifest.js', () => ({ readBlenderManifest: vi.fn(async () => ({ shots: [{ id: 's1', start: 0, end: 1 }] })) }));
import { blenderFilmReadState } from './renderIndex.js';

it('does not scan imported code when a Music Video project is read', async () => {
  await blenderFilmReadState({ id: 'mv-fictional', blender: { importedCodeInert: true } });
  expect(mocked.read).toHaveBeenCalledWith(expect.anything(), expect.anything(), expect.objectContaining({ skipCodeClosures: true }));
});
