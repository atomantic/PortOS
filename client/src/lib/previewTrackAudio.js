// The Setup stage's "Preview track audio" element is the one player the lyric
// tools seek: lyric word rows and the sheet check's extra-phrase list share it.
const PREVIEW_SELECTOR = 'audio[aria-label="Preview track audio"]';
let stopWatch = null;

/**
 * Seek the page's preview audio to `startSec` and play, pausing at `endSec`
 * when given. Returns false when no preview player is on the page.
 */
export function playPreviewTrackAudio(startSec, endSec = null) {
  const audio = document.querySelector(PREVIEW_SELECTOR);
  if (!audio) return false;
  stopWatch?.();
  audio.currentTime = Math.max(0, startSec);
  if (Number.isFinite(endSec)) {
    const onTime = () => { if (audio.currentTime >= endSec) { audio.pause(); stopWatch?.(); } };
    stopWatch = () => { audio.removeEventListener('timeupdate', onTime); audio.removeEventListener('pause', onPause); stopWatch = null; };
    const onPause = () => stopWatch?.();
    audio.addEventListener('timeupdate', onTime);
    audio.addEventListener('pause', onPause);
  }
  void audio.play().catch(() => {});
  return true;
}
