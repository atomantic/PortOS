/** Read an audio URL's length in seconds from its metadata, or `null` when it cannot be read within 3 seconds. */

const READ_TIMEOUT_MS = 3000;

export default function readAudioDuration(url) {
  return new Promise((resolve) => {
    const audio = new Audio();
    let timer = null;
    const done = (value) => { clearTimeout(timer); resolve(value); };
    timer = setTimeout(done, READ_TIMEOUT_MS, null);
    audio.preload = 'metadata';
    audio.onloadedmetadata = () => done(Number.isFinite(audio.duration) && audio.duration > 0 ? audio.duration : null);
    audio.onerror = () => done(null);
    audio.src = url;
  });
}
