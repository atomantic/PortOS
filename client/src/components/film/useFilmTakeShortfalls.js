// What each saved Film take's file was delivered short of (#24585, #24706): the finishers record
// `deliveryShortfall` on the image sidecar or the video history entry, and this reads it back by file name.
// A take file never changes after delivery, so each is looked up once; a lookup that fails leaves the take
// without a chip rather than blocking the board.

import { useEffect, useMemo, useRef, useState } from 'react';
import { getGalleryImages, getVideoHistoryByIds } from '../../services/apiImageVideo.js';
import { historySourceDuration } from '../../../../server/lib/video/videoTimelineSourceSpans.js';

const NONE = Object.freeze(new Map());
const stemOf = (filename) => filename.replace(/\.[^.]+$/, '');

/** `{ shortfalls, models, durations, sources }`, each a Map by file name, for the saved takes among `choices`. `sources` has the 3D shot a clip was saved from. */
export function useFilmTakeFacts(choices) {
  const files = useMemo(() => {
    const saved = (choices || []).filter((item) => item?.filename && !item.file);
    return {
      images: [...new Set(saved.filter((item) => !item.video).map((item) => item.filename))].sort(),
      videos: [...new Set(saved.filter((item) => item.video).map((item) => item.filename))].sort(),
    };
  }, [choices]);
  const key = `${files.images.join('\n')}\n--\n${files.videos.join('\n')}`;
  const [found, setFound] = useState(NONE);
  const [models, setModels] = useState(NONE);
  const [durations, setDurations] = useState(NONE);
  const [sources, setSources] = useState(NONE);
  const looked = useRef(new Set());
  useEffect(() => {
    const images = files.images.filter((name) => !looked.current.has(name));
    const videos = files.videos.filter((name) => !looked.current.has(name));
    if (!images.length && !videos.length) return undefined;
    let cancelled = false;
    const options = { silent: true };
    Promise.all([
      images.length ? getGalleryImages(images, options).catch(() => null) : [],
      videos.length ? getVideoHistoryByIds(videos.map(stemOf), options).catch(() => null) : [],
    ]).then(([imageItems, videoItems]) => {
      if (cancelled) return;
      const entries = [];
      const rendererEntries = [];
      const durationEntries = [];
      const sourceEntries = [];
      if (imageItems) {
        images.forEach((name) => looked.current.add(name));
        for (const item of imageItems) if (item?.filename && item.deliveryShortfall) entries.push([item.filename, item.deliveryShortfall]);
      }
      if (videoItems) {
        videos.forEach((name) => looked.current.add(name));
        const byStem = new Map(videos.map((name) => [stemOf(name), name]));
        for (const item of videoItems) {
          const name = videos.includes(item?.filename) ? item.filename : byStem.get(item?.id);
          if (name && item.deliveryShortfall) entries.push([name, item.deliveryShortfall]);
          const seconds = name ? historySourceDuration(item) : null;
          if (seconds) durationEntries.push([name, seconds]);
          if (name && item.codeAnimation?.kind === 'shot') sourceEntries.push([name, item.codeAnimation]);
          if (videos.includes(item?.filename) && item.modelId && item.source !== 'upload') rendererEntries.push([item.filename, item.modelId]);
        }
      }
      if (durationEntries.length) setDurations((previous) => new Map([...previous, ...durationEntries]));
      if (sourceEntries.length) setSources((previous) => new Map([...previous, ...sourceEntries]));
      if (rendererEntries.length) setModels(previous => new Map([...previous, ...rendererEntries]));
      if (entries.length) setFound((previous) => new Map([...previous, ...entries]));
    });
    return () => { cancelled = true; };
    // `key` stands in for `files`, which is rebuilt whenever the board rebuilds its choices.
  }, [key]);
  return { shortfalls: found, models, durations, sources };
}
