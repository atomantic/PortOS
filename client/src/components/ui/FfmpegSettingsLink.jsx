// The way out of a "ffmpeg is not installed" error. Failed jobs carry only their text, so it matches the server's message.
import { Link } from '../../lib/router/index.js';
import { FFMPEG_MISSING_MESSAGE } from '../../../../server/lib/ffmpeg/missing.js';

export default function FfmpegSettingsLink({ error }) {
  if (!String(error ?? '').includes(FFMPEG_MISSING_MESSAGE)) return null;
  return (
    <Link to="/settings/software" className="ml-1 inline-flex min-h-[44px] items-center underline pointer-fine:sm:min-h-0">
      Open Settings → Software
    </Link>
  );
}
