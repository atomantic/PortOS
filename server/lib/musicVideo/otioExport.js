/** Serialize a frame-aligned rough cut as portable OpenTimelineIO JSON. */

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

function clip({ label, target, sourceStart = 0, frames, availableFrames, mediaFps = null }, fps) {
  if (!/^media\/[\w-]+\.[a-z0-9]+$/.test(target)) throw new Error('Invalid OTIO media reference');
  // Clip.1 opens in both newer OTIO releases and NLEs with older adapters.
  return {
    ...item('Clip.1', label, range(sourceStart, frames, fps)),
    media_reference: {
      ...named('ExternalReference.1', target.slice('media/'.length)),
      target_url: target,
      available_range: range(0, availableFrames, mediaFps ?? fps),
    },
  };
}

export function buildOtioTimeline({ fps, segments, markers, coldOpenFrames, audioFrames }) {
  const video = segments.map(segment => segment.target
    ? clip(segment, fps)
    : gap(segment.label, segment.frames, fps));
  const audio = [
    ...(coldOpenFrames > 0 ? [gap('Cold open silence', coldOpenFrames, fps)] : []),
    clip({ label: 'Song master', target: 'media/song-master.wav', frames: audioFrames, availableFrames: audioFrames }, fps),
  ];
  return {
    ...named('Timeline.1', 'Music video rough cut'),
    global_start_time: rational(0, fps),
    tracks: {
      ...item('Stack.1', 'Tracks', null),
      children: [
        track('V1', 'Video', video, markers.map(entry => marker(entry, fps))),
        track('A1', 'Audio', audio),
      ],
    },
  };
}
