/**
 * What a render was asked for beside what came back (#24585).
 *
 * A clip that returns shorter or softer than requested, or a still the aspect
 * conform cropped, otherwise looks like a clean delivery on the board. The
 * finalisers record `requested` and a `deliveryShortfall` record on the history
 * entry or sidecar; the Music Video take copies it and the take card renders
 * `deliveryShortfallChips`. Pure and shared with the client.
 *
 * Shape: `{ resolution?: { asked, width, height }, seconds?: { asked, delivered },
 * aspectCrop?: { from, to } }`. Absent means a clean delivery.
 */

import { isLowResVideo } from './videoResolution.js';

/** A clip this much shorter than asked (seconds) is flagged; grok's own rule. */
export const SHORT_CLIP_TOLERANCE_SEC = 1;

const STANDARD_HEIGHTS = [240, 360, 480, 576, 720, 1080, 1440, 2160];

const positive = (n) => Number.isFinite(Number(n)) && Number(n) > 0;
const round2 = (n) => Math.round(Number(n) * 100) / 100;
const text = (v, max) => (typeof v === 'string' && v.trim() ? v.trim().slice(0, max) : null);

// "720p" asks for a 720 short side; any other spelling ("4k", "auto") asks for nothing we can measure.
const askedShortSide = (resolution) => {
  const match = /^(\d{3,4})p$/i.exec(typeof resolution === 'string' ? resolution.trim() : '');
  return match ? Number(match[1]) : null;
};

/** The request a hosted clip was sent, read before the measured size overwrites it, or null when nothing was asked. */
export function requestedVideoSpec(meta) {
  const requested = {
    ...(positive(meta?.width) && positive(meta?.height) ? { width: Number(meta.width), height: Number(meta.height) } : {}),
    ...(positive(meta?.duration) ? { seconds: Number(meta.duration) } : {}),
    ...(typeof meta?.resolution === 'string' && meta.resolution ? { resolution: meta.resolution } : {}),
  };
  return Object.keys(requested).length ? requested : null;
}

/**
 * The shortfall of a measured clip against its `requested` spec, or null for a
 * clean delivery. An unmeasured axis is unknown, never a shortfall.
 * @param {{ requested?: object|null, width?: number, height?: number, durationSec?: number|null }} input
 */
export function videoDeliveryShortfall({ requested, width, height, durationSec } = {}) {
  if (!requested) return null;
  const asked = askedShortSide(requested.resolution)
    ?? (positive(requested.width) && positive(requested.height) ? Math.min(requested.width, requested.height) : null);
  const shortfall = {};
  if (asked >= 720 && isLowResVideo({ width, height })) {
    shortfall.resolution = { asked: `${asked}p`, width: Number(width), height: Number(height) };
  }
  if (positive(requested.seconds) && positive(durationSec) && Number(durationSec) < Number(requested.seconds) - SHORT_CLIP_TOLERANCE_SEC) {
    shortfall.seconds = { asked: Number(requested.seconds), delivered: round2(durationSec) };
  }
  return Object.keys(shortfall).length ? shortfall : null;
}

/** The record for a still `conformImageAspect` cropped (`{ from, to }`), or null when it was left alone. */
export function imageDeliveryShortfall(aspectConformed) {
  const from = text(aspectConformed?.from, 32);
  const to = text(aspectConformed?.to, 32);
  return from && to ? { aspectCrop: { from, to } } : null;
}

/** A stored shortfall reduced to its known fields; null when absent or malformed. */
export function normalizeDeliveryShortfall(raw) {
  if (!raw || typeof raw !== 'object') return null;
  const out = {};
  const { resolution, seconds, aspectCrop } = raw;
  const asked = text(resolution?.asked, 16);
  if (asked && positive(resolution.width) && positive(resolution.height)) {
    out.resolution = { asked, width: Number(resolution.width), height: Number(resolution.height) };
  }
  if (positive(seconds?.asked) && positive(seconds?.delivered)) {
    out.seconds = { asked: Number(seconds.asked), delivered: Number(seconds.delivered) };
  }
  const crop = imageDeliveryShortfall(aspectCrop)?.aspectCrop;
  if (crop) out.aspectCrop = crop;
  return Object.keys(out).length ? out : null;
}

// 720x416 is a 480p clip: name the smallest standard height that holds the short side.
const deliveredResolutionLabel = ({ width, height }) => {
  const short = Math.min(width, height);
  return `${STANDARD_HEIGHTS.find((h) => h >= short) ?? short}p`;
};

const secondsLabel = (n) => `${round2(n)} s`;

/** Visible chip text for each shortfall, in a stable order. Empty for a clean delivery. */
export function deliveryShortfallChips(shortfall) {
  const normalized = normalizeDeliveryShortfall(shortfall);
  if (!normalized) return [];
  const chips = [];
  if (normalized.resolution) chips.push(`${normalized.resolution.asked} asked · ${deliveredResolutionLabel(normalized.resolution)} delivered`);
  if (normalized.seconds) chips.push(`${secondsLabel(normalized.seconds.asked)} asked · ${secondsLabel(normalized.seconds.delivered)} delivered`);
  if (normalized.aspectCrop) chips.push(`Cropped from ${normalized.aspectCrop.from}`);
  return chips;
}
