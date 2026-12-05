/**
 * API client for the Dev Tools yt-dlp video downloader: start and cancel downloads with SSE progress,
 * list and delete clips, `getYtDlpStatus` and `updateYtDlp`.
 *
 * Dev Tools video downloader (#1946): start/cancel a YouTube/x.com full-video download via yt-dlp (SSE
 * progress), list + delete downloaded clips, plus `getYtDlpStatus`/`updateYtDlp` for the in-place
 * yt-dlp update the page offers when a download fails on a stale binary.
 */

import { request } from './apiCore.js';
import toast from '../components/ui/Toast';

// Video downloader (#1946) — Dev Tools utility that downloads a full video from
// a YouTube or x.com/Twitter URL via yt-dlp. Kickoff returns `{ jobId }`;
// progress streams over SSE (subscribe with useSseProgress). `options` lets a
// caller suppress request()'s auto-toast with `{ silent: true }`.
export const startVideoDownload = (url, options = {}) => request('/devtools/video-download', {
  method: 'POST',
  body: JSON.stringify({ url }),
  ...options,
});

// `{ jobs: [{ jobId, url }] }` — downloads still running, newest first.
export const listActiveVideoDownloads = (options = {}) => request('/devtools/video-download/active', options);

export const videoDownloadEventsUrl = (jobId) =>
  `/api/devtools/video-download/${encodeURIComponent(jobId)}/events`;

export const cancelVideoDownload = (jobId, options = {}) =>
  request(`/devtools/video-download/${encodeURIComponent(jobId)}/cancel`, {
    method: 'POST',
    ...options,
  });

// The `source: 'download'` slice of video-history, newest first.
export const listVideoDownloads = (options = {}) => request('/devtools/video-download/downloads', options);

export const deleteVideoDownload = (id, options = {}) =>
  request(`/devtools/video-download/downloads/${encodeURIComponent(id)}`, {
    method: 'DELETE',
    ...options,
  });

// yt-dlp's own version and whether PortOS can update it in place. A stale
// yt-dlp is the usual cause of a failed YouTube download, so the page surfaces
// the state and the one-click remedy next to the URL field.
export const getYtDlpStatus = (options = {}) => request('/devtools/video-download/yt-dlp', options);

const YTDLP_WAIT_MS = 11 * 60 * 1000;

function failYtDlp(message, silent) {
  const error = new Error(message);
  // A silent caller (Settings › Software) toasts from its own job listener.
  if (!silent) {
    error.toasted = true;
    toast.error(message);
  }
  return error;
}

async function followYtDlp({ silent = false } = {}) {
  const { subscribeSocketEvent } = await import('../hooks/useSocketEvent.js');
  let stop = () => {};
  let timer;
  const promise = new Promise((resolve, reject) => {
    const finish = (settle) => {
      clearTimeout(timer);
      stop();
      settle();
    };
    timer = setTimeout(() => finish(() => reject(failYtDlp('The yt-dlp change did not finish', silent))), YTDLP_WAIT_MS);
    stop = subscribeSocketEvent('ytdlp:update', (frame) => {
      if (frame?.event === 'error') finish(() => reject(failYtDlp(frame.message || 'yt-dlp update failed', silent)));
      else if (frame?.event === 'complete') {
        finish(() => resolve({ started: true, success: true, version: frame.version || null, note: frame.note || null }));
      }
    });
  });
  return { promise, cancel() { clearTimeout(timer); stop(); } };
}

async function runYtDlp(path, options) {
  const follow = await followYtDlp({ silent: options.silent });
  try {
    const accepted = await request(path, { method: 'POST', ...options });
    if (!accepted?.started) {
      follow.cancel();
      return accepted;
    }
    return await follow.promise;
  } catch (error) {
    follow.cancel();
    throw error;
  }
}

export const updateYtDlp = (options = {}) => runYtDlp('/devtools/video-download/yt-dlp/update', options);

export const installYtDlp = (options = {}) => runYtDlp('/devtools/video-download/yt-dlp/install', options);
