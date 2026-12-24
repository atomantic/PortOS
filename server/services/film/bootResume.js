/**
 * Boot recovery for the film render engine: the preview and final batches a
 * restart interrupted start again (`renders/pending.json`), whichever domain owns
 * the film. A batch is given up after two restarts that rendered nothing
 * (`queue.js`), which also clears the record that refuses a bundle export.
 */
const MAX_BATCH_RESUMES = 2;
const RESUME_DELAY_MS = 15_000;

// The domains that own films. Loaded on demand: the engine imports no domain statically.
const DOMAINS = [
  {
    label: 'Music Video',
    filmIds: async () => (await (await import('../musicVideo/projects/projects.js')).listProjectFields('compositionMode'))
      .filter(({ mode }) => mode === 'blender').map(({ id }) => id),
    filmOwner: async (id) => (await import('../musicVideo/blender/owner.js')).musicVideoFilmOwner(id),
  },
  {
    // World Builder scenes are Code Animation films.
    label: 'Code Animation',
    filmIds: async () => (await import('../codeAnimation/projectStore.js')).listFilmProjectIds(),
    filmOwner: async (id) => (await import('../codeAnimation/films.js')).codeAnimationFilmOwner(id),
  },
];

export async function resumeInterruptedFilmBatches() {
  for (const { label, filmIds, filmOwner } of DOMAINS) {
    const ids = await filmIds().catch((error) => {
      console.error(`❌ Blender boot recovery: the ${label} films could not be listed: ${error.message}`);
      return [];
    });
    for (const id of ids) {
      try {
        const owner = await filmOwner(id);
        await (await import('./queue.js')).resumePendingBlenderRenders([owner], MAX_BATCH_RESUMES);
      } catch (error) {
        console.error(`❌ Blender boot recovery: ${id} was skipped: ${error.message}`);
      }
    }
  }
}

/** Runs once the boot has settled (maintenance admission, the Blender check). */
export function scheduleFilmBatchResume() {
  setTimeout(resumeInterruptedFilmBatches, RESUME_DELAY_MS).unref?.();
}
