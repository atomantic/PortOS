// The Follow shots switch of one score or effects track, and the shots its sound does not cover.

import { useState } from 'react';
import { Link } from '../../../lib/router/index.js';
import { filmShotPath } from '../../../lib/filmFiling.js';
import { formatCount } from '../../../lib/formatters.js';

const STATUS = {
  saving: 'Reading the shots…',
  building: 'Building the sound for these shots…',
  unsaved: 'Save your shot changes to hear this track with them.',
};

export default function FilmFollowShots({ label, track, workId, follow, disabled, scriptDirty, onChange }) {
  // Turning it off forgets which sound belongs to which shot, and the shots may have moved since.
  const [stopping, setStopping] = useState(false);
  if (!track.followShots) {
    return (
      <div className="flex flex-wrap items-center gap-1.5 text-[11px] text-port-text-muted">
        <label className="flex min-h-7 items-center gap-1 pointer-coarse:min-h-11">
          <input type="checkbox" aria-label={`${label} follows shots`} checked={false} disabled={disabled || scriptDirty} onChange={() => onChange({ followShots: {} })} />
          Follow shots
        </label>
        <span>{scriptDirty ? 'Save the script first.' : 'Keep each shot\'s part of this sound under it when shots move or change length.'}</span>
      </div>
    );
  }
  const { status, error, silentShotIds } = follow.read(track);
  return (
    <div className="space-y-1 text-[11px] text-port-text-muted">
      <div className="flex flex-wrap items-center gap-1.5">
        <span className="font-semibold text-port-text">Follows shots</span>
        {stopping ? (
          <>
            <span>Play the whole file again? The saved shot positions are lost.</span>
            <button type="button" className="port-studio-btn" aria-label={`Stop following shots for ${label}`} disabled={disabled} onClick={() => { setStopping(false); onChange({ followShots: undefined }); }}>Turn off</button>
            <button type="button" className="port-studio-btn" onClick={() => setStopping(false)}>Keep</button>
          </>
        ) : <button type="button" className="port-studio-btn" aria-label={`Turn off Follow shots for ${label}`} disabled={disabled} onClick={() => setStopping(true)}>Turn off</button>}
      </div>
      {STATUS[status] && <p role="status">{STATUS[status]}</p>}
      {error && (
        <p role="alert" className="text-port-error">
          {error} <button type="button" className="port-studio-btn" onClick={follow.retry}>Try again</button>
        </p>
      )}
      {silentShotIds.length > 0 && (
        <p className="text-port-warning">
          {silentShotIds.length === 1 ? '1 shot has' : `${formatCount(silentShotIds.length)} shots have`} no sound in this track:{' '}
          {silentShotIds.map((shotId, index) => (
            <span key={shotId}>{index > 0 && ', '}<Link to={filmShotPath({ workId, shotId })} className="underline">{shotId}</Link></span>
          ))}
        </p>
      )}
    </div>
  );
}
