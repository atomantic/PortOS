// Shared by the storage summary and palette projection without loading either cache.
export function searchText(record, type) {
  if (type === 'inbox') return typeof record.capturedText === 'string' ? record.capturedText.toLowerCase() : '';

  return [
    record.name,
    record.title,
    record.context,
    record.content,
    record.notes,
    record.oneLiner,
    record.nextAction,
    record.mood,
    ...(Array.isArray(record.tags) ? record.tags : []),
    ...(Array.isArray(record.followUps) ? record.followUps : []),
    // Preserve palette search for fields specific to links and threads.
    ...(type === 'links' ? [record.url, record.description] : []),
    ...(type === 'threads' ? [record.waitingOn] : []),
    // A song is found by who performs it and its one-line blurb as well as its title and tags.
    ...(type === 'songs' ? [record.artist, record.description] : []),
  ].filter(value => typeof value === 'string' && value).join(' ').toLowerCase();
}
