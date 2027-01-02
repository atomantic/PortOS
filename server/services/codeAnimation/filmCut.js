/** Final assembly publishes an accepted film to Media History, without Music Video finishing. */
import { createHash } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { planBlenderFinal, readBlenderFilm } from '../film/film.js';
import { startBlenderCut } from '../film/cuts.js';
import { blenderRefusal } from '../film/workspace.js';
import { blenderLeadSec } from '../film/manifest.js';
import { requireFilmProject, filmSnapshotOwner } from './films.js';
import { getBlenderSong } from '../film/song.js';
import { mutateFilmProject } from './projectStore.js';
import { publishRenderVideo } from './publishVideo.js';
import { emitCodeAnimationChanged } from './events.js';

const digestFile = async (path) => {
  const digest = createHash('sha256');
  for await (const chunk of createReadStream(path)) digest.update(chunk);
  return digest.digest('hex');
};

// Everything of the song the picture and sound depend on: renaming the film is not a change of them.
const songInputs = ({ title: _title, ...inputs }) => JSON.stringify(inputs);

async function publishFilm(owner, output, plan, song, signal) {
  const project = await requireFilmProject(owner.id);
  const format = { width: plan.width, height: plan.height, fps: plan.fps, durationSeconds: plan.durationSec };
  const renderHash = await digestFile(output);
  await publishRenderVideo(output, { signal, commit: (addRow, video) => mutateFilmProject(owner.id, async current => {
    const snapshot = filmSnapshotOwner(owner, current);
    const currentPlan = planBlenderFinal(await readBlenderFilm(snapshot));
    const currentSong = await getBlenderSong(snapshot, current.film.settings);
    if (JSON.stringify(currentPlan) !== JSON.stringify(plan) || songInputs(currentSong) !== songInputs(song)) {
      throw blenderRefusal('Film inputs changed during assembly; assemble the final again', 'FILM_INPUTS_CHANGED', 409);
    }
    const acceptedAt = new Date().toISOString();
    await addRow({ prompt: project.title, ...format, durationSec: plan.durationSec, createdAt: acceptedAt, codeAnimation: { projectId: owner.id, kind: 'film' } });
    return { acceptedOutput: { kind: 'film', ...video, path: `/data/videos/${video.filename}`, format, signature: plan.signature, renderHash, acceptedAt } };
  }) });
  emitCodeAnimationChanged(owner.id);
}

export async function startFilmCut(owner, input) {
  if (input.animatic || input.filmLook) throw blenderRefusal('Review drafts and film look finishing belong to Music Video', 'VALIDATION_ERROR');
  let finalPlan;
  let finalSong;
  let finalSignal;
  if (input.quality === 'final') planBlenderFinal(await readBlenderFilm(owner));
  return startBlenderCut(owner, { quality: input.quality,
    finish: async ({ film, assemble, signal }) => {
      const project = await requireFilmProject(owner.id);
      const snapshot = filmSnapshotOwner(owner, project);
      const song = await getBlenderSong(snapshot, project.film.settings);
      let { shots } = film;
      if (input.quality === 'final') {
        finalSignal = signal;
        const finalFilm = await readBlenderFilm(snapshot);
        finalPlan = planBlenderFinal(finalFilm);
        finalSong = song;
        shots = finalFilm.shots;
      }
      return assemble({ ...(finalPlan ? { segments: finalPlan.segments, width: finalPlan.width, height: finalPlan.height, fps: finalPlan.fps } : {}),
        audio: song.audio.master ? { path: song.audio.master, startSec: 0, leadSec: blenderLeadSec(shots) } : null });
    },
    afterCut: input.quality === 'final' ? output => publishFilm(owner, output, finalPlan, finalSong, finalSignal) : null,
  });
}
