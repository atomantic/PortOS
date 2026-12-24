/**
 * The query string of a memory entry's reader: the list's own, plus where a search match opens. That is
 * the message the server found, else the words the reader finds it by.
 */
export function readerSearch(search, textMatch) {
  const params = new URLSearchParams(search);
  params.delete('message');
  params.delete('find');
  if (textMatch?.messageId) params.set('message', textMatch.messageId);
  else if (textMatch?.find) params.set('find', textMatch.find);
  const next = params.toString();
  return next ? `?${next}` : '';
}
