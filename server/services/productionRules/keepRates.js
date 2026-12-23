/** How many of each model's stills and clips the owner kept in a shot. Counting only. */
import { readTakeOutcomes } from './takeOutcomes.js';

const DAYS = 90;
/** Below this many takes a rate says too little to show. */
const MINIMUM = 20;

/**
 * `{ days, minimum, stills, clips, noModel }`, with `[{ model, takes, kept }]` for each kind, most takes first.
 * A picture or clip in several projects counts once, and is kept when any shot uses it.
 */
export async function readKeepRates() {
  const media = new Map();
  for (const { mediaKey, kind, kept } of (await readTakeOutcomes()).flat()) {
    media.set(mediaKey, { kind, kept: kept || media.get(mediaKey)?.kept === true });
  }
  const { listAssetModels } = await import('../mediaAssetIndex/db.js');
  const models = await listAssetModels([...media.keys()], new Date(Date.now() - DAYS * 86_400_000).toISOString());
  const rates = { still: new Map(), clip: new Map() };
  const noModel = { stills: 0, clips: 0 };
  for (const [mediaKey, model] of models) {
    const { kind, kept } = media.get(mediaKey);
    if (!model) { noModel[`${kind}s`] += 1; continue; }
    const row = rates[kind].get(model) ?? { model, takes: 0, kept: 0 };
    rates[kind].set(model, { model, takes: row.takes + 1, kept: row.kept + (kept ? 1 : 0) });
  }
  const sorted = (rows) => [...rows.values()].sort((a, b) => b.takes - a.takes || a.model.localeCompare(b.model));
  return { days: DAYS, minimum: MINIMUM, stills: sorted(rates.still), clips: sorted(rates.clip), noModel };
}
