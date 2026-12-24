/** The query string of a memory entry's reader: the list's own, plus the message a search match opens at. */
export function readerSearch(search, messageId) {
  const params = new URLSearchParams(search);
  if (messageId) params.set('message', messageId);
  else params.delete('message');
  const next = params.toString();
  return next ? `?${next}` : '';
}
