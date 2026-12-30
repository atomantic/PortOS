import { STATE_MESSAGES } from './constants';

const GENERIC_MESSAGES = new Set(Object.values(STATE_MESSAGES));

// Generic per-state text ("Working on task...", "Idle - waiting...") duplicates
// the state label, so it shows as a compact pill overlaying the avatar instead
// of a bubble. Specific messages (task descriptions, health issues) keep the bubble.
export const isGenericStatusMessage = (message) => GENERIC_MESSAGES.has(message);

// On cos-wide the 320px rail has a 44px collapse button at right-2 (x 268-312).
// The pill sits at left-2 and is capped at calc(100%-4rem) = 256px, so it ends at
// x 264 and never reaches that button. Vertically it spans y 8-30 (top-2 + 22px), so
// the content container's cos-wide:pt-10 (40px) keeps the "Digital Assistant" eyebrow
// clear of it. Keep these values in sync if either changes.
export function StatusPill({ state, message }) {
  const label = state === 'sleeping' ? 'Sleeping' : message.replace(/\.+$/, '');
  return (
    <div
      className="absolute top-1 right-1 cos-wide:right-auto cos-wide:left-2 cos-wide:top-2 cos-wide:max-w-[calc(100%-4rem)] cos-wide:truncate z-20 px-2.5 py-0.5 rounded-full text-xs font-mono bg-port-card/90 border border-port-border text-port-text-muted shadow-sm pointer-events-none"
      title={message}
    >
      {label}
    </div>
  );
}

export default function StatusBubble({ message }) {
  return (
    <div className="mt-4 px-4 py-3 rounded-2xl max-w-[280px] text-center text-sm leading-relaxed bg-port-accent-2/10 border border-port-accent-2/30">
      {message}
    </div>
  );
}
