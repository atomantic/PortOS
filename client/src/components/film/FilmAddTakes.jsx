// The "add a take" row of a Film shot. `children` are the caller's own buttons, placed after the upload button.

import FilePickerButton from '../ui/FilePickerButton.jsx';
import FilmStoryboardPicks from './FilmStoryboardPicks.jsx';
import FilmGalleryPick from './links/FilmGalleryPick.jsx';

export default function FilmAddTakes({ workId, shotId, onUpload, startFromPrevious, onStoryboardTake, moodBoardId, children }) {
  const pickGallery = (filename) => onStoryboardTake(filename, 'Gallery');
  return (
    <div className="space-y-1.5 rounded border border-port-border/70 bg-port-bg/30 p-2">
      <div className="flex flex-wrap items-center gap-1.5">
        <FilePickerButton className="port-studio-btn" multiple accept="video/*,image/*" onChange={onUpload}>
          Upload frames or clips
        </FilePickerButton>
        {children}
        {startFromPrevious && (
          <button type="button" className="port-studio-btn" disabled={Boolean(startFromPrevious.blocked) || startFromPrevious.busy} onClick={startFromPrevious.onStart}>
            {startFromPrevious.busy ? 'Taking the frame…' : 'Start from previous shot'}
          </button>
        )}
        {workId && onStoryboardTake && <FilmStoryboardPicks key={`${workId}:${shotId}`} workId={workId} onPick={onStoryboardTake} />}
        {onStoryboardTake && <FilmGalleryPick moodBoardId={moodBoardId} onPick={pickGallery} onPickClip={pickGallery} />}
      </div>
      {startFromPrevious?.blocked && <p className="text-[11px] text-port-text-muted">{startFromPrevious.blocked}</p>}
      <p className="text-xs text-port-text-muted">Choose local files to preview. Keep a take to upload it to the gallery.</p>
    </div>
  );
}
