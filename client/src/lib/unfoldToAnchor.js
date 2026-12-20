/**
 * `unfoldToAnchor(el)` opens enclosing `<details>` and fold toggles so a deep-link target is visible
 * before the page scrolls to it.
 *
 * `unfoldToAnchor(el)` reveals a deep-link target inside folded sections before the page scrolls to
 * it: opens every `<details>` around it and presses each `[data-fold-toggle]` that reads
 * `aria-expanded="false"` in the `[data-fold]` elements around it (the element itself included),
 * returning true when a React-state fold was pressed so the caller waits a frame. Used by the Music
 * Video page's stage anchors (`#mv-post-<target>` into a folded Publish card or platform row).
 */

/**
 * Reveal an anchor that sits inside folded sections, so a deep link (a stage's
 * "Next: post to X", a checklist's "Post here") lands on it. Opens every
 * `<details>` around it, and presses the toggle of every `[data-fold]` element
 * around it (the element itself included) whose `[data-fold-toggle]` reads
 * aria-expanded="false". Returns true when a React-state fold was pressed, so
 * the caller can wait a frame for it to render before scrolling.
 */
export function unfoldToAnchor(el) {
  if (!el) return false;
  for (let fold = el.closest('details'); fold; fold = fold.parentElement?.closest('details')) fold.open = true;
  let pressed = false;
  for (let fold = el.closest('[data-fold]'); fold; fold = fold.parentElement?.closest('[data-fold]')) {
    // a fold's own header toggle comes before anything nested in its body
    const toggle = fold.querySelector('[data-fold-toggle]');
    if (toggle?.getAttribute('aria-expanded') === 'false') { toggle.click(); pressed = true; }
  }
  return pressed;
}

/**
 * The `<details>` or fold section (`[data-fold]`, a Publish card) that declares `anchor` in
 * `data-anchors` (a section whose body renders on first open, so the anchor's element is not in
 * the DOM yet), or null.
 */
export function findFoldedAnchorHost(anchor) {
  for (const host of document.querySelectorAll('details[data-anchors], [data-fold][data-anchors]')) {
    if (host.dataset.anchors.split(' ').includes(anchor)) return host;
  }
  return null;
}

/** Open a host `findFoldedAnchorHost` returned: a `<details>` opens directly, a fold section by its header toggle. */
export function openAnchorHost(host) {
  if (host.matches('details')) { host.open = true; return; }
  const toggle = host.querySelector('[data-fold-toggle]');
  if (toggle?.getAttribute('aria-expanded') === 'false') toggle.click();
}
