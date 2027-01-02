import { RecordButton } from '../../videoEditor/VideoEditorWorkspace.jsx';
import { ArrowLeft, ArrowRight, ArrowUpDown, FilePlus2, Film, Maximize2, Pause, Play, Repeat, Scissors, SkipBack, SkipForward, Undo2, Zap, ZoomIn, ZoomOut } from '../../icons';
import { formatTimecode } from '../../../lib/formatters.js';
import { modKey } from '../../../lib/platform.js';
import { TIMELINE_ZOOM_STEP, canReorderShot, timelineSplitAt } from '../../../lib/musicVideoTimeline.js';
import { MUSIC_VIDEO_SHOT_GLITCH_LIMIT } from '../../../../../server/lib/musicVideo/musicVideoTransitions.js';
import FilePickerButton from '../../ui/FilePickerButton.jsx';
import { AUDIO_LAYER_ACCEPT } from './ShotTimelineAudioLayers.jsx';
import WaveformToggle from '../../media/waveform/WaveformToggle.jsx';
import FilmUndoButtons from '../../film/undo/FilmUndoButtons.jsx';

const zoomButtonCls = 'flex min-h-[44px] min-w-[44px] shrink-0 items-center justify-center rounded border border-port-border bg-port-bg text-port-text hover:border-port-accent disabled:opacity-40 pointer-fine:sm:min-h-[28px] pointer-fine:sm:min-w-[28px]';

// A danger action swaps the text and hover colors rather than stacking a second text color on the shared class.
const dangerButtonCls = zoomButtonCls.replace('text-port-text', 'text-port-error').replace('hover:border-port-accent', 'hover:border-port-error');
// Keep move and merge labels visible even in compact docks so editing can't be mistaken for playback navigation.
const labeledEditButtonCls = 'gap-1 px-1.5 text-xs font-medium @max-[42rem]:w-min @max-[42rem]:leading-3 [&>svg]:shrink-0';
const moveButtonCls = `${zoomButtonCls} ${labeledEditButtonCls}`;
const labelCls = '@max-[60rem]:sr-only';

export default function ShotTimelineToolbar({
  playhead, effects, recording, musicStartSec, durationSec, cutDrag, draggedCut, onTogglePlay, onReorder, activeIndex, savedShots, onSplitShot, shotActions = null, editHistory = null,
  onNavigateShot, previousShot, nextShot, currentShotNumber, onArrangeTracks,
  effectOptions, onEditShot, onAddAudioLayer, boardUndo = null, onUndoBoardEdit = null, undoingBoard = false, addingLayer, addLayer, zoomBy, zoomTo, atFit, atMax, fitLabel = 'Fit the whole song',
}) {
  const { readoutRef, playing, beforeSong, canSplit, timeRef } = playhead;
  const { playheadShot, playheadGlitches, addEffect, loopOn, loopRange, setLoopOn } = effects;
  return (
    <div className="flex min-w-0 flex-wrap items-center gap-2 px-2 py-1 @max-[60rem]:gap-x-1 @max-[38rem]:gap-x-0.5 @max-[38rem]:px-1">
      <div className="contents" inert={recording || undefined}>
      {onTogglePlay && (
        <button type="button" className={zoomButtonCls} onClick={onTogglePlay} aria-label={playing ? 'Pause' : 'Play'} title={playing ? 'Pause (Space)' : 'Play (Space)'}>
          {playing ? <Pause size={14} aria-hidden="true" /> : <Play size={14} aria-hidden="true" />}
        </button>
      )}
      <output ref={readoutRef} aria-label="Playhead time" className="text-sm font-medium tabular-nums text-port-text">{formatTimecode(0)}</output>
      <span className="text-xs tabular-nums text-port-text-muted">/ {formatTimecode(durationSec)}</span>
      {musicStartSec > 0 && (
        <span className="text-xs tabular-nums text-port-accent" title="Music cue on the timeline">
          Music starts at {formatTimecode(musicStartSec)}
        </span>
      )}
      {savedShots.length > 0 && (
        <div className="flex items-center gap-1">
          <span title="Shot at the playhead" className="shrink-0 rounded border border-port-border bg-port-bg px-2 py-1 text-xs font-medium tabular-nums text-port-text">
            {currentShotNumber == null ? 'No shot' : `Shot ${currentShotNumber}`}
          </span>
          {onNavigateShot && (
            <div role="group" aria-label="Timeline shot navigation" className="flex items-center gap-1">
              <button type="button" className={zoomButtonCls} onClick={() => onNavigateShot(previousShot)} disabled={!previousShot}
                aria-label="Previous shot on timeline" title="Previous shot on timeline">
                <SkipBack size={16} aria-hidden="true" />
              </button>
              <button type="button" className={zoomButtonCls} onClick={() => onNavigateShot(nextShot)} disabled={!nextShot}
                aria-label="Next shot on timeline" title="Next shot on timeline">
                <SkipForward size={16} aria-hidden="true" />
              </button>
            </div>
          )}
        </div>
      )}
      {cutDrag && draggedCut && (
        <span role="status" className={`truncate text-xs tabular-nums ${cutDrag.snapped ? 'text-port-success' : 'text-port-text-muted'}`}>
          Cut {formatTimecode(cutDrag.t)} ({cutDrag.t >= draggedCut.t ? '+' : '−'}{Math.abs(cutDrag.t - draggedCut.t).toFixed(2)}s)
        </span>
      )}
      {onSplitShot && (
        <button type="button" className={zoomButtonCls} onClick={() => { const at = timelineSplitAt(savedShots, timeRef.current); if (at) onSplitShot(at.sceneId, at.atSec); }}
          disabled={!canSplit} aria-label="Split the shot at the playhead" title={canSplit ? 'Split the shot at the playhead' : 'Move the playhead inside the shot to split it'}>
          <Scissors size={14} aria-hidden="true" />
        </button>
      )}
      {editHistory && <FilmUndoButtons {...editHistory} iconClassName={zoomButtonCls} />}
      {shotActions?.map(({ id, label, icon: Icon, title, disabled, onSelect, tone }) => {
        const merge = id === 'merge-previous' || id === 'merge-next';
        return (
          <button key={id} type="button" className={`${tone === 'danger' ? dangerButtonCls : zoomButtonCls} ${merge ? labeledEditButtonCls : 'gap-1 text-xs @min-[38rem]:px-2'}`} onClick={onSelect} disabled={disabled} title={title} aria-label={merge ? label : undefined}>
            <Icon size={14} aria-hidden="true" /><span className={merge ? undefined : labelCls}>{merge ? 'Merge' : label}</span>
          </button>
        );
      })}
      {onUndoBoardEdit && boardUndo?.count > 0 && (
        <button type="button" className={`${zoomButtonCls} gap-1 px-2`} onClick={() => onUndoBoardEdit()} disabled={undoingBoard}
          aria-label={`Undo ${boardUndo.label}`} title={`Undo ${boardUndo.label} (${modKey}+Z)`}>
          <Undo2 size={14} aria-hidden="true" />{boardUndo.count > 1 && <span className="text-xs tabular-nums">{boardUndo.count}</span>}
        </button>
      )}
      {effectOptions && onEditShot && (
        <button type="button" className={zoomButtonCls} onClick={() => addEffect()}
          disabled={!playheadShot || playheadGlitches.length >= MUSIC_VIDEO_SHOT_GLITCH_LIMIT}
          aria-label="Add an effect at the playhead" title="Add an effect at the playhead">
          <Zap size={14} aria-hidden="true" />
        </button>
      )}
      {onTogglePlay && effectOptions && (
        <button type="button" className={`${zoomButtonCls} ${loopOn && loopRange ? 'border-port-accent text-port-accent' : ''}`} onClick={() => setLoopOn((on) => !on)}
          aria-pressed={loopOn} aria-label="Loop the selected effect" title="Loop the selected effect while it plays">
          <Repeat size={14} aria-hidden="true" />
        </button>
      )}
      </div>
      <RecordButton />
      <div className="contents" inert={recording || undefined}>
      {onAddAudioLayer && (
        <FilePickerButton accept={AUDIO_LAYER_ACCEPT} disabled={addingLayer || beforeSong} className={zoomButtonCls}
          ariaLabel="Add an audio layer at the playhead" title={beforeSong ? 'Move the playhead onto the song to add an audio layer' : addingLayer ? 'Adding the audio layer…' : 'Add an audio file as a layer at the playhead'}
          onChange={(event) => addLayer(event.target.files?.[0])}>
          <FilePlus2 size={14} aria-hidden="true" />
        </FilePickerButton>
      )}
      {onReorder && activeIndex >= 0 && (
        <div role="group" aria-label="Reorder shot" className="flex max-w-full flex-wrap items-center gap-1">
          <span className={`mr-1 text-xs font-medium text-port-text-muted ${labelCls}`}>Reorder shot</span>
          <button type="button" className={moveButtonCls} onClick={() => onReorder(activeIndex, activeIndex - 1)}
            disabled={!canReorderShot(savedShots, activeIndex, activeIndex - 1)} aria-label="Move earlier" title="Move shot earlier in the timeline">
            <ArrowLeft size={14} aria-hidden="true" /><Film size={14} aria-hidden="true" className="@max-[38rem]:hidden" /><span>Move</span>
          </button>
          <button type="button" className={moveButtonCls} onClick={() => onReorder(activeIndex, activeIndex + 1)}
            disabled={!canReorderShot(savedShots, activeIndex, activeIndex + 1)} aria-label="Move later" title="Move shot later in the timeline">
            <span>Move</span><Film size={14} aria-hidden="true" className="@max-[38rem]:hidden" /><ArrowRight size={14} aria-hidden="true" />
          </button>
        </div>
      )}
      {onArrangeTracks && (
        <button type="button" className={`${zoomButtonCls} gap-1 px-2 text-xs`} onClick={onArrangeTracks}
          aria-haspopup="dialog" title="Arrange timeline tracks">
          <ArrowUpDown size={14} aria-hidden="true" /><span className={labelCls}>Track order</span>
        </button>
      )}
      <div role="group" aria-label="Zoom" className="ml-auto flex items-center gap-1">
        <WaveformToggle className="mr-1 text-xs text-port-text-muted" />
        <button type="button" className={zoomButtonCls} onClick={() => zoomBy(1 / TIMELINE_ZOOM_STEP)} disabled={atFit} aria-label="Zoom out" title="Zoom out">
          <ZoomOut size={14} aria-hidden="true" />
        </button>
        <button type="button" className={zoomButtonCls} onClick={() => zoomTo(null)} disabled={atFit} aria-label={fitLabel} title={fitLabel}>
          <Maximize2 size={14} aria-hidden="true" />
        </button>
        <button type="button" className={zoomButtonCls} onClick={() => zoomBy(TIMELINE_ZOOM_STEP)} disabled={atMax} aria-label="Zoom in" title="Zoom in">
          <ZoomIn size={14} aria-hidden="true" />
        </button>
      </div>
      </div>
    </div>
  );
}
