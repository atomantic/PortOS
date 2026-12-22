/** Map local coverage evidence to study candidates, capture individual frames and build a labeled sheet. */
export function studyTimes({ cuts, tiles, durationSec }) {
  if (!(durationSec > 0)) return [];
  const marks = [0, ...(cuts || []).filter(t => t > 0 && t < durationSec), durationSec];
  const midpoints = marks.slice(1).map((end, i) => (marks[i] + end) / 2);
  // Similar cuts are easy to miss. Sample inside long holds as well.
  const extras = tiles.map(t => t.sourceSec).filter(t => t >= 0 && t < durationSec &&
    marks.every(edge => Math.abs(edge - t) > 0.15) && midpoints.every(mid => Math.abs(mid - t) > 0.55));
  return [...new Set([...midpoints, ...extras].map(t => Number(t.toFixed(3))))].sort((a, b) => a - b);
}

function canvas(width, height) {
  const el = document.createElement('canvas');
  el.width = width;
  el.height = height;
  return el;
}

export function captureFrame(video, width = video.videoWidth) {
  if (!video.videoWidth || video.seeking || video.readyState < 2) throw new Error('Wait for the frame to load.');
  const el = canvas(width, Math.round(width * video.videoHeight / video.videoWidth));
  el.getContext('2d').drawImage(video, 0, 0, el.width, el.height);
  return { time: video.currentTime, url: el.toDataURL('image/jpeg', 0.94) };
}

function once(video, event, signal) {
  return new Promise((resolve, reject) => {
    const timeout = setTimeout(() => finish(new Error('Frame timed out. Retry the scan.')), 15000);
    const failed = () => finish(new Error('Could not read this clip. Check that it is available locally.'));
    const ready = () => finish();
    const abort = () => finish(signal.reason);
    function finish(error) {
      clearTimeout(timeout);
      video.removeEventListener(event, ready);
      video.removeEventListener('error', failed);
      signal.removeEventListener('abort', abort);
      if (error) reject(error); else resolve();
    }
    signal.addEventListener('abort', abort, { once: true });
    video.addEventListener(event, ready, { once: true });
    video.addEventListener('error', failed, { once: true });
  });
}

export async function scanFrames(src, times, signal, onFrame) {
  signal.throwIfAborted();
  const video = document.createElement('video');
  video.muted = true;
  video.preload = 'auto';
  try {
    video.src = src;
    await once(video, 'loadeddata', signal);
    for (const time of times) {
      signal.throwIfAborted();
      video.currentTime = Math.min(time, Math.max(0, video.duration - 0.04));
      await once(video, 'seeked', signal);
      onFrame(captureFrame(video, Math.min(360, video.videoWidth)));
    }
  } finally {
    video.removeAttribute('src');
    video.load();
  }
}

export async function referenceSheet(frames) {
  const columns = Math.min(frames.length, 3);
  const el = canvas(columns * 512, Math.ceil(frames.length / columns) * 336);
  const ctx = el.getContext('2d');
  ctx.fillStyle = '#191a19';
  ctx.fillRect(0, 0, el.width, el.height);
  ctx.font = '18px sans-serif';
  ctx.fillStyle = '#ffda99';
  for (const [i, frame] of frames.entries()) {
    const img = new Image();
    img.src = frame.url;
    await img.decode();
    const x = (i % columns) * 512;
    const y = Math.floor(i / columns) * 336;
    const scale = Math.min(496 / img.width, 279 / img.height);
    const w = img.width * scale;
    const h = img.height * scale;
    ctx.drawImage(img, x + (512 - w) / 2, y + (295 - h) / 2, w, h);
    ctx.fillText(frame.time.toFixed(2) + 's    ' + frame.role, x + 12, y + 319, 486);
  }
  return new Promise((resolve, reject) => el.toBlob(blob => blob
    ? resolve(new File([blob], 'study.jpg', { type: blob.type }))
    : reject(new Error('Could not encode the reference sheet.')), 'image/jpeg', 0.94));
}
