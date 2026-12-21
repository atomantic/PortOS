/** Serialize a frame-aligned cut (Music Video rough cut or Film) as portable OpenTimelineIO JSON. */

const rational = (value, rate) => ({ OTIO_SCHEMA: 'RationalTime.1', value, rate });
const range = (start, frames, fps) => ({
  OTIO_SCHEMA: 'TimeRange.1',
  start_time: rational(start, fps),
  duration: rational(frames, fps),
});
const named = (schema, name) => ({ OTIO_SCHEMA: schema, name, metadata: {} });
const item = (schema, name, sourceRange, markers = []) => ({
  ...named(schema, name),
  source_range: sourceRange,
  effects: [],
  markers,
});
const marker = ({ label, frame }, fps) => ({
  ...named('Marker.2', label),
  color: 'YELLOW',
  marked_range: range(frame, 0, fps),
});
const track = (name, kind, children, markers = []) => ({
  ...item('Track.1', name, null, markers),
  kind,
  children,
});
const gap = (name, frames, fps) => item('Gap.1', name, range(0, frames, fps));

function clip({ label, target, sourceStart = 0, frames, availableFrames, mediaFps = null, metadata }, fps) {
  if (!/^media\/[\w-]+\.[a-z0-9]+$/.test(target)) throw new Error('Invalid OTIO media reference');
  // Clip.1 opens in both newer OTIO releases and NLEs with older adapters.
  return {
    ...item('Clip.1', label, range(sourceStart, frames, fps)),
    ...(metadata ? { metadata } : {}),
    media_reference: {
      ...named('ExternalReference.1', target.slice('media/'.length)),
      target_url: target,
      available_range: range(0, availableFrames, mediaFps ?? fps),
    },
  };
}

/** One audio track: its clips in order, each placed `startFrame` into the timeline and read from `sourceStart` frames into its file. */
function audioTrack({ name, clips }, fps) {
  let cursor = 0;
  const children = clips.flatMap(({ startFrame = 0, gapLabel = 'Gap', ...entry }) => {
    const lead = startFrame > cursor ? [gap(gapLabel, startFrame - cursor, fps)] : [];
    cursor = Math.max(cursor, startFrame) + entry.frames;
    return [...lead, clip(entry, fps)];
  });
  return track(name, 'Audio', children);
}

export function buildOtioTimeline({ name, fps, segments, markers, audioTracks }) {
  const video = segments.map(segment => segment.target
    ? clip(segment, fps)
    : gap(segment.label, segment.frames, fps));
  return {
    ...named('Timeline.1', name),
    global_start_time: rational(0, fps),
    tracks: {
      ...item('Stack.1', 'Tracks', null),
      children: [
        track('V1', 'Video', video, markers.map(entry => marker(entry, fps))),
        ...audioTracks.map(entry => audioTrack(entry, fps)),
      ],
    },
  };
}
