import { onTestFinished } from 'vitest';

/** The words of a region, without the decorative parts a screen reader skips (a spinner frame changes every 80 ms). */
function spokenText(region) {
  const copy = region.cloneNode(true);
  for (const hidden of copy.querySelectorAll('[aria-hidden="true"]')) hidden.remove();
  return copy.textContent.trim();
}

/** Starts a live list of what every `role="status"` region says from now on, in order. A text that does not change is not said again. */
export function recordStatuses() {
  const said = [];
  const last = new WeakMap();
  const read = () => {
    for (const region of document.querySelectorAll('[role="status"]')) {
      if (region.closest('[aria-hidden="true"]')) continue;
      const text = spokenText(region);
      if (text === (last.get(region) ?? '')) continue;
      last.set(region, text);
      if (text) said.push(text);
    }
  };
  read();
  said.length = 0;
  const observer = new MutationObserver(read);
  observer.observe(document.body, { subtree: true, childList: true, characterData: true });
  onTestFinished(() => observer.disconnect());
  return said;
}
