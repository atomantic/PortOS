/**
 * Replace the "Quiet-wake local image" switch of the Persistent Mind in `data/cos/config.json` with the
 * `creative-play` wake signal (#25741). An install that had it on gets creative play once a day.
 *
 * The media policy schema is strict, so the old key must go also when it is off: with it left in place
 * the whole policy reads as invalid and every Mind draft stops.
 *
 * Idempotent: a second run finds no old key and writes nothing.
 */

import { join } from 'node:path';
import { readJsonOrNull, writeJsonAtomic } from './_lib.js';

const CONFIG_PATH = 'cos/config.json';
export const OWNED_OUTPUT_PATHS = [CONFIG_PATH];

export default {
  async up({ rootDir }) {
    const configPath = join(rootDir, 'data', CONFIG_PATH);
    const config = await readJsonOrNull(configPath);
    const settings = config?.persistentMindWakeSignals;
    if (!settings?.mediaPolicy || !Object.hasOwn(settings.mediaPolicy, 'quietWakeImage')) return { updated: false };

    const { quietWakeImage, ...mediaPolicy } = settings.mediaPolicy;
    const wasOn = quietWakeImage === true;
    await writeJsonAtomic(configPath, {
      ...config,
      persistentMindWakeSignals: {
        ...settings, mediaPolicy,
        ...(wasOn && { signals: { ...settings.signals, 'creative-play': { enabled: true, timesPerDay: 1 } } }),
      },
    });
    console.log(wasOn
      ? '🎨 migration 521: the quiet-wake image is now creative play, once a day'
      : '🧹 migration 521: removed the unused quiet-wake image setting');
    return { updated: true };
  },
};
