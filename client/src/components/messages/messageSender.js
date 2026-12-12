// Formats a message sender using the display fields supplied by its adapter.
export function messageSender(message) {
  const from = message.from;
  return from?.name || from?.email || from?.handle || (message.source === 'slack' ? 'Slack member' : 'Unknown');
}
