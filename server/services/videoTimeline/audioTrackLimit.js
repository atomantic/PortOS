// Enforce the installation's audio track limit only when an edit adds tracks.
import { ServerError } from '../../lib/errorHandler.js';
import { audioTrackLimitMessage, videoAudioTrackLimit } from '../../lib/video/videoTimelineConstraints.js';

export async function getVideoAudioTrackLimit() {
  const { getSettings } = await import('../settings.js');
  return videoAudioTrackLimit(await getSettings());
}

// Existing or imported cuts remain playable and editable after lowering the setting.
export async function checkAudioTrackGrowth(before, after, code = 'AUDIO_TRACK_LIMIT') {
  if (after <= before) return;
  const limit = await getVideoAudioTrackLimit();
  if (after > limit) throw new ServerError(audioTrackLimitMessage(limit), { status: 422, code });
}
