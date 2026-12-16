// Typed-into-the-current-session shortcuts only. The AI CLIs that used to sit
// here as hardcoded buttons (claude / codex / agy / grok) now come from the
// enabled TUI providers via ShellProviderLauncher — a dynamic list that scales
// past a row of buttons and, unlike a typed command line, carries each
// provider's own backend env.
//
// A new AI CLI belongs in `providers.sample.json` as a TUI provider, where the
// launcher picks it up for free — do not grow this list back.
export const QUICK_COMMANDS = [
  // Claude Code slash-command shortcuts — typed + submitted into an interactive
  // `claude` session. The flags are double-dash (`--`); keep them verbatim.
  { label: '/do:next', command: '/do:next --issues --self --review-with=claude,codex --merge' },
  { label: '/remote-control', command: '/remote-control' },
];

