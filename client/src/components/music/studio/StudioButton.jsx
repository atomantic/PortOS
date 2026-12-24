/** A Synth studio button. With `off` it is dimmed but keeps the keyboard: one that disables itself when pressed drops it to the top of the page. */

import { GHOST_BTN, PRIMARY_BTN } from '../designerStyles';

export default function StudioButton({ ref, off = false, primary = false, onClick, children }) {
  return (
    <button ref={ref} type="button" aria-disabled={off || undefined} className={primary ? PRIMARY_BTN : GHOST_BTN} onClick={off ? undefined : onClick}>
      {children}
    </button>
  );
}
