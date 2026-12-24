/** `unusedMediaPath(source, id)` is Media History's Unused filter for one project, such as `('music-video', id)` or `('film', id)`. */
export const unusedMediaPath = (source, id) => `/media/history?use=unused&project=${encodeURIComponent(`${source}:${id}`)}`;
