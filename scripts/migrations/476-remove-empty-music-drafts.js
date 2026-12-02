/** Tombstone untouched tracks created by Music Designer page loads. */
import { deleteTracksMatching } from './_lib.js';

function isEmptyDraft(track) {
  return track?.title === 'Untitled music draft'
    && track.createdAt === track.updatedAt && Number.isFinite(Date.parse(track.createdAt))
    && !track.concept && !track.prompt && !track.lyrics && !track.chiptunePrompt && !track.waveSketchPrompt
    && !track.audioFilename && !track.renders.length && !track.chiptuneScore && !track.waveSketch
    && !track.albumId && !track.artistId && !track.artist && !track.engine && !track.modelId
    && track.durationSec == null;
}

export default {
  async up() {
    const deleted = await deleteTracksMatching(isEmptyDraft);
    console.log(`🧹 Empty music drafts: deleted ${deleted}`);
    return { deleted };
  },
};
