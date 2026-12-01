export function floatingMicAriaLabel({ handsFree, capturing, useWebSpeech }) {
  if (handsFree) return capturing ? 'Stop hands-free listening' : 'Start hands-free listening';
  if (!capturing) return 'Start listening';
  return useWebSpeech ? 'Stop listening' : 'Send voice message';
}

export function floatingMicTitle({ handsFree, capturing, hotkey, useWebSpeech }) {
  if (handsFree) {
    return `Click or press ${hotkey} to ${capturing ? 'stop' : 'start'} hands-free listening`;
  }
  if (!capturing) return `Click or press ${hotkey} to listen`;
  return `Click or press ${hotkey} to ${useWebSpeech ? 'stop listening' : 'send'}`;
}
