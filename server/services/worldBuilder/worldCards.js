/** Gather the covers and counts for the world list without reading full projects, build histories or prompts. */
import { getIngredientCards } from '../catalogDB/ingredients.js';

export async function worldCards(rows) {
  const refs = rows.flatMap((row) => row.concepts);
  const cards = refs.length ? await getIngredientCards([...new Set(refs.map((ref) => ref.catalogId))]) : [];
  const items = new Map(cards.map((card) => [card.id, card]));
  const models = refs.some((ref) => ref.blenderModelId)
    ? await (await import('../blenderModels/store.js')).listModels({ summary: true }) : [];
  const ready = new Set(models.filter((model) => model.publishedBuildId).map((model) => model.id));
  return rows.map(({ concepts, ...row }) => {
    const counts = { character: 0, object: 0, place: 0, models: 0 };
    const pictures = [];
    for (const ref of concepts) {
      const item = items.get(ref.catalogId);
      if (!item) continue;
      counts[ref.type] += 1;
      if (ready.has(ref.blenderModelId)) counts.models += 1;
      if (item.thumbnailKey && pictures.length < 4 && !pictures.includes(item.thumbnailKey)) pictures.push(item.thumbnailKey);
    }
    return { ...row, counts, pictures };
  });
}
