// Checks whether a DOM element and its ancestors are visible and not occluded by hidden, inert, or aria-hidden isolation.

export const ANCESTOR_VISIBILITY_ATTRIBUTES = ['hidden', 'style', 'class', 'inert', 'aria-hidden'];

// Check DOM/CSS visibility and modal isolation of the host surface (not viewport
// intersection) so hidden preserved panels (e.g. inactive DockWorkspace tabs) and
// inert/aria-hidden background subtrees behind open Drawers or Modals are treated
// as occluded while active below-the-fold surfaces remain eligible.
export function isElementTreeVisible(element) {
  if (!element || !element.isConnected) return false;
  if (typeof element.closest === 'function' && element.closest('[hidden], [inert], [aria-hidden="true"]')) {
    return false;
  }
  const win = element.ownerDocument?.defaultView;
  for (let el = element; el && el.nodeType === 1; el = el.parentElement) {
    if (el.hidden || el.inert || el.hasAttribute?.('inert') || el.getAttribute?.('aria-hidden') === 'true') {
      return false;
    }
    if (typeof win?.getComputedStyle === 'function') {
      const style = win.getComputedStyle(el);
      if (
        style.display === 'none'
        || style.visibility === 'hidden'
        || style.visibility === 'collapse'
        || style.contentVisibility === 'hidden'
      ) {
        return false;
      }
    }
  }
  return true;
}

export function observeAncestorVisibility(element, onChange) {
  if (!element || typeof MutationObserver !== 'function') return null;
  const observer = new MutationObserver(onChange);
  for (let el = element; el && el.nodeType === 1; el = el.parentElement) {
    observer.observe(el, { attributes: true, attributeFilter: ANCESTOR_VISIBILITY_ATTRIBUTES });
  }
  return observer;
}
