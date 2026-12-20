import { expect } from 'vitest';
/**
 * Test helper: SceneCard loads its settings groups as a lazy chunk, which suspends the first time any card
 * renders in a test file. Awaiting this once in `beforeAll` resolves it so the synchronous
 * assertions in the file see the settings controls from the first render.
 *
 * The shot drawer (`EditorStage`) also lazy-loads `ShotCardHost` behind a `fallback={null}` Suspense, so
 * the first test to open a shot drawer waits on a cold module graph transform. Under CI contention that
 * exceeded the 5s async-util budget and left an empty drawer, so the host chunk is imported here too.
 */
import { render, screen, waitFor, cleanup } from '@testing-library/react';
import SceneCard from '../components/musicVideo/scene/SceneCard.jsx';

export async function warmSceneCard() {
  await import('../components/musicVideo/shot/ShotCardHost.jsx');
  render(<SceneCard scene={{ sceneId: 'warm', startSec: 0, endSec: 4, takes: [], videoHistoryId: 'warm-clip' }} position={{ index: 0 }} actions={{ onEditLocal: () => {}, onSave: () => {} }}/>);
  await waitFor(() => expect(screen.queryByText('Loading shot settings…')).toBeNull(), { timeout: 20000 });
  cleanup();
}
