// Stage Film-only credits, date-stamped stills and sound files privately, then publish them by content after the source revision is locked.

import { randomUUID } from 'node:crypto';
import { lstat } from 'node:fs/promises';
import { extname, join } from 'node:path';
import { ServerError } from '../../lib/errorHandler.js';
import { PATHS, sha256File } from '../../lib/fileUtils.js';
import { frameSize } from '../../lib/film/filmFrame.js';
import { writeFilmCreditsShot } from '../../lib/film/filmScript.js';
import { preMusicEffect } from '../../lib/musicVideo/musicVideoColdOpen.js';
import { readHistorySnapshot } from '../videoGen/history.js';
import { filmBundleAssetLocalName, publishFilmBundleAssets } from '../writersRoom/filmBundleAssets.js';
import { publishFilmBundleVideoHistory } from '../writersRoom/filmBundleVideoHistory.js';

const failed = message => new ServerError(message, { status: 422, code: 'MUSIC_VIDEO_FILM_MEDIA' });

async function stageSound(layer, folder, signal) {
  const { render, sourceInSec, durationSec, volume, effect } = layer;
  const source = effect ? { source: preMusicEffect(effect).source } : { path: join(PATHS.music, layer.filename) };
  if (!render) return source.path;
  const [{ buildColdOpenAudioArgs }, { runFfmpegProcess, findFfmpeg }, { requireFfmpeg }] = await Promise.all([
    import('./coldOpen.js'), import('../../lib/ffmpeg.js'), import('../../lib/ffmpeg/missing.js'),
  ]);
  const output = join(folder, layer.id + '.wav');
  const shot = { durationSec, layers: [{ ...source, sourceInSec, durationSec, volume, atSec: 0 }] };
  const bin = requireFfmpeg(await findFfmpeg());
  const result = await runFfmpegProcess({ bin, signal, args: buildColdOpenAudioArgs([shot], output) });
  signal?.throwIfAborted();
  if (!result.ok) throw failed('A sound layer could not be prepared for Film.');
  return output;
}

export async function stageFilmCopyMedia(plan, folder, signal) {
  const assets = [], files = new Map(), sounds = new Map();
  const stage = async (area, name, path) => {
    const { size } = await lstat(path);
    if (!size) throw failed('A media file is empty. Review the Film copy again.');
    const sha256 = await sha256File(path, { signal });
    const asset = { area, filename: name + extname(path).toLowerCase(), sha256, size };
    assets.push(asset);
    files.set(sha256, path);
    return filmBundleAssetLocalName(asset);
  };
  let { body, finishing, ratings } = plan;
  for (const [index, still] of plan.stills.entries()) {
    signal?.throwIfAborted();
    const { resolveTreatedShotImage } = await import('./imageTreatments.js');
    const path = await resolveTreatedShotImage({ imageTreatments: [still.treatment] }, still.imageId,
      join(PATHS.images, still.imageId), still.aspect);
    const filename = await stage('images', `stamp-${index}`, path);
    body = body.replaceAll(`[[TAKE ${still.id} |`, `[[TAKE ${filename} |`);
    const shots = Object.entries(finishing.shots).map(([id, shot]) => [id, shot.endFrame === still.id ? { ...shot, endFrame: filename } : shot]);
    finishing = { ...finishing, shots: Object.fromEntries(shots) };
    ratings = Object.fromEntries(Object.entries(ratings).map(([name, rating]) => [name === still.id ? filename : name, rating]));
  }
  if (plan.credits) {
    const { renderStatsOutroClip } = await import('./statsOutro.js');
    const outputPath = join(folder, 'credits.mp4');
    const durationSec = await renderStatsOutroClip({ project: { creditsOutro: plan.credits }, outputPath,
      ...frameSize(plan.finishing.frame), fps: 30, jobId: randomUUID(), signal });
    if (durationSec !== plan.report.creditsSec) throw failed('The credits render did not match the edit.');
    const filename = await stage('videos', 'credits', outputPath);
    const linked = writeFilmCreditsShot(body + '\n[[CHAPTER end-credits | Credits]]\n', null, { credits: plan.credits, filename });
    if (!linked) throw failed('Film could not place the credits.');
    body = linked.body;
  }
  for (const layer of plan.effects) {
    signal?.throwIfAborted();
    sounds.set(layer.id, await stage('music', layer.id, await stageSound(layer, folder, signal)));
  }
  return { assets, files, body, finishing, ratings, cues: plan.cues.map(cue => sounds.has(cue.id) ? { ...cue, filename: sounds.get(cue.id) } : cue) };
}

export async function publishFilmCopyMedia({ assets, files }, creditsSec) {
  const media = await publishFilmBundleAssets(assets, files);
  const credits = assets.find(asset => asset.area === 'videos');
  if (!credits) return;
  const filename = filmBundleAssetLocalName(credits);
  if ((await readHistorySnapshot()).some(entry => entry?.filename === filename)) return;
  await publishFilmBundleVideoHistory([{ filename: credits.filename, durationSec: creditsSec, prompt: 'Credits card' }],
    media, () => 'credits-' + credits.sha256, new Date().toISOString());
}
