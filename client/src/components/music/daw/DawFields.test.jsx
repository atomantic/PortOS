import { createRoot } from 'react-dom/client';
import { afterEach, describe, expect, it } from 'vitest';
import { CommitNumber, CommitText } from './DawFields';

/** Types into the field in the same turn it reaches the page, before React has run the mount's passive effects. */
const editOnInsert = (element, text) => new Promise((resolve) => {
  const host = document.body.appendChild(document.createElement('div'));
  const root = createRoot(host);
  const observer = new MutationObserver(() => {
    const input = host.querySelector('input');
    if (!input) return;
    observer.disconnect();
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set.call(input, text);
    input.dispatchEvent(new Event('input', { bubbles: true }));
    setTimeout(() => resolve({ input, root, host }), 20);
  });
  observer.observe(host, { childList: true, subtree: true });
  root.render(element);
});

describe('DAW commit fields', () => {
  const actEnvironment = globalThis.IS_REACT_ACT_ENVIRONMENT;
  afterEach(() => { globalThis.IS_REACT_ACT_ENVIRONMENT = actEnvironment; });

  // act() would flush the effects first and hide the ordering.
  it.each([
    ['number', <CommitNumber key="n" id="bpm" label="BPM" value={120} onCommit={() => {}} />, ''],
    ['text', <CommitText key="t" id="title" label="Project" value="Night drive" onCommit={() => {}} />, ''],
  ])('keeps a %s edit made as soon as the field appears', async (_kind, element, typed) => {
    globalThis.IS_REACT_ACT_ENVIRONMENT = false;
    const { input, root, host } = await editOnInsert(element, typed);
    expect(input.value).toBe(typed);
    root.unmount();
    host.remove();
  });
});
