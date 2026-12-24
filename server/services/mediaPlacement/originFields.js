/** The media-record fields an upload's stated `origin` sets, in the names generated media already uses. */

/** A field the caller left out is absent, so values read from the file fill the gap. */
export function originFields(origin) {
  if (!origin) return {};
  const { prompt, model, provider, sourceIds, note } = origin;
  return {
    source: 'upload',
    ...(prompt ? { prompt, sentPrompt: prompt } : {}),
    ...(model ? { model, modelId: model } : {}),
    ...(provider ? { provider } : {}),
    ...(sourceIds?.length ? { sourceIds } : {}),
    ...(note ? { note } : {}),
  };
}
