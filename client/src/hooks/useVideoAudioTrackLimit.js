// Follow the shared audio track limit in Film, Music Video and Video Timeline.
import { videoAudioTrackLimit } from '../../../server/lib/video/videoTimelineConstraints.js';
import { getSettings } from '../services/apiSystem.js';
import { useSocketResource } from './useSocketResource.js';

const events = ['video:audio-track-limit'];
const readLimit = async ({ signal }) => videoAudioTrackLimit(await getSettings({ signal, silent: true }));

export default function useVideoAudioTrackLimit() {
  // An unavailable read leaves enforcement to the write, never a stale hardcoded cap.
  return useSocketResource(readLimit, { events }).data;
}
