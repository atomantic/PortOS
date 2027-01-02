/**
 * Slip and roll trim for the selected Video Timeline clip: frame steps, edge pictures and an explicit Apply.
 *
 * Everything chosen here is temporary. Apply plans the edit again from the newest lane and writes it as one
 * `updateLanes` call, so it saves once and one undo takes both sides back.
 */

import { useId, useMemo, useRef, useState } from 'react';
import { clamp } from '../../lib/formatters';
import { segmentDuration, segmentName, timelineFps } from '../../lib/videoTimelineModel';
import { cutEditBasis, planCutEdit } from '../../lib/videoTimelineCutEdits';
import { playLanes } from '../../lib/videoTimelineSourceEdit.js';
import { clipSpeedRate } from '../../lib/musicVideoLayers.js';
import { edgeSourceSec } from '../../../../server/lib/video/videoTimelineCutFrames.js';
import { timelineFrameBoundaries } from '../../../../server/lib/video/videoTimelineSourceSpans.js';
import VideoTimelineEdgePicture from './VideoTimelineEdgePicture';

const signed = (frames) => (frames > 0 ? `+${frames}` : String(frames));
const BUTTON = 'port-btn port-btn-secondary text-xs pointer-coarse:min-h-11 pointer-coarse:min-w-11 aria-disabled:opacity-40 aria-disabled:cursor-not-allowed';

// One picture of the planned edit, at the source time the render reads there.
function EdgePicture({ label, segment, edge, frames, fps, meta }) {
  const sec = segment.type === 'still' ? null : edgeSourceSec(segment, edge, fps, frames);
  return (
    <figure className="min-w-0 space-y-0.5">
      <VideoTimelineEdgePicture segment={segment} clip={meta} sourceSec={sec} progress={edge === 'first' ? 0 : 1} label={label} />
      <figcaption className="text-[10px] text-port-text-muted">
        {label}: {sec == null ? 'still' : <span className="tabular-nums">source {sec.toFixed(3)}s</span>}
      </figcaption>
    </figure>
  );
}

function CutEditPanel({ title, kind, plan, fps, text, setText, stale, onRestart, onApply, onCancel, pictures, segment, metaFor }) {
  const inputId = useId();
  const statusId = useId();
  const typed = Number(text);
  const invalid = text.trim() === '' || !Number.isInteger(typed);
  const rate = segment.type === 'still' ? 1 : clipSpeedRate(segment);

  let blocked = null;
  if (stale) blocked = 'The timeline changed since this opened, so nothing was applied.';
  else if (plan.reason) blocked = plan.reason;
  else if (invalid) blocked = 'Enter a whole number of frames.';
  else if (plan.refusal) blocked = plan.refusal;
  else if (!plan.delta) blocked = plan.limitedBy ? `No room that way: ${plan.limitedBy} is reached.` : 'Choose a frame offset to apply.';

  const at = invalid || plan.reason ? 0 : plan.limitedBy ? plan.delta : typed;
  const step = (by) => setText(String(clamp(at + by, plan.min, plan.max)));
  const stepButton = (by) => {
    const end = stale || Boolean(plan.reason) || (by < 0 ? at <= plan.min : at >= plan.max);
    return (
      <button type="button" className={BUTTON} aria-disabled={end || undefined}
        aria-label={`${by < 0 ? '−1' : '+1'} frame`} onClick={() => { if (!end) step(by); }}>
        {by < 0 ? '−1' : '+1'}
      </button>
    );
  };

  return (
    <div role="group" aria-label={title} className="space-y-2 rounded border border-port-border p-2"
      onKeyDown={(event) => { if (event.key === 'Escape') { event.stopPropagation(); onCancel(); } }}>
      <h3 className="text-xs text-port-text">{title}</h3>
      <p className="text-[10px] text-port-text-muted">
        {kind === 'slip'
          ? `Frames of source footage at ${fps} fps. + shows a later picture of the shot. Length and start stay.`
          : `Timeline frames at ${fps} fps. + moves the cut later: the first clip grows and the second shortens. The total stays.`}
        {kind === 'slip' && rate !== 1 && ` At ${Number(rate.toFixed(2))}× speed one source frame is ${Number((1 / rate).toFixed(2))} timeline frames.`}
        {segment.reverse && kind === 'slip' && ' This clip plays reversed, so a later picture is earlier in its file.'}
      </p>
      <div className="flex items-end gap-1">
        {stepButton(-1)}
        <div className="min-w-0 flex-1">
          <label htmlFor={inputId} className="block text-[10px] text-port-text-muted">Offset (frames)</label>
          <input id={inputId} type="number" step={1} value={text} onChange={(event) => setText(event.target.value)}
            aria-invalid={invalid || undefined} aria-describedby={statusId}
            className="w-full mt-1 px-2 py-1.5 bg-port-bg border border-port-border rounded text-port-text text-sm focus:outline-hidden focus:border-port-accent pointer-coarse:min-h-11" />
        </div>
        {stepButton(1)}
      </div>
      {!plan.reason && (
        <p className="text-[10px] text-port-text-muted">Available: {signed(plan.min)} to {signed(plan.max)} frames. Back: {plan.minBy}. Forward: {plan.maxBy}.</p>
      )}
      {pictures.length > 0 && (
        <div className="grid grid-cols-2 gap-1">
          {pictures.map((picture) => <EdgePicture key={picture.label} {...picture} fps={fps} meta={metaFor(picture.segment.clipId)} />)}
        </div>
      )}
      <div id={statusId} role="status" className="space-y-1 text-[11px]">
        {!blocked && (
          <p className="text-port-text">Applies {signed(plan.delta)} {Math.abs(plan.delta) === 1 ? 'frame' : 'frames'} ({(plan.delta / fps).toFixed(3)}s {kind === 'slip' ? 'of source' : 'on the timeline'}).</p>
        )}
        {!blocked && plan.limitedBy && (
          <p className="text-port-warning">Limited from {signed(typed)} by {plan.limitedBy}.</p>
        )}
        {blocked && <p className={plan.refusal || stale || invalid ? 'text-port-warning' : 'text-port-text-muted'}>{blocked}</p>}
        {!blocked && plan.notes.map((note) => <p key={note} className="text-port-warning">{note}</p>)}
      </div>
      <div className="flex flex-wrap gap-2">
        {stale
          ? <button type="button" className={BUTTON} onClick={onRestart}>Start over</button>
          : <button type="button" className="port-btn port-btn-primary text-xs pointer-coarse:min-h-11 aria-disabled:opacity-40 aria-disabled:cursor-not-allowed"
              aria-disabled={blocked ? true : undefined} aria-describedby={statusId} onClick={() => { if (!blocked) onApply(); }}>Apply</button>}
        <button type="button" className={BUTTON} onClick={onCancel}>Cancel</button>
      </div>
    </div>
  );
}

// The three edits offered for the selected clip. A roll is named by the side of the clip its cut is on.
const TOOLS = [
  { id: 'slip', kind: 'slip', offset: 0, label: 'Slip source' },
  { id: 'before', kind: 'roll', offset: -1, label: 'Roll cut before' },
  { id: 'after', kind: 'roll', offset: 0, label: 'Roll cut after' },
];

/** Mount with `key={segmentKey}`, so choosing another clip drops the pending edit. `storedFps` is the rate stored with the cut. */
export default function VideoTimelineCutTools({ segments, storedFps, segmentKey, metaFor, imageFor, isSegmentMissing, updateLanes }) {
  const [open, setOpen] = useState(null);
  const [text, setText] = useState('0');
  const openers = useRef(new Map());
  const reasonId = useId();
  const played = useMemo(() => playLanes(segments, metaFor), [segments, metaFor]);
  const selected = segments.findIndex((segment) => segment._key === segmentKey);
  if (selected < 0) return null;

  const planFor = (lane, tool, delta) => {
    const index = lane.findIndex((segment) => segment._key === segmentKey) + tool.offset;
    return { index, ...planCutEdit(tool.kind, { segments: lane, index, delta, metaFor, storedFps, isMissing: isSegmentMissing }) };
  };
  const basisOf = (lane) => cutEditBasis(lane, metaFor, storedFps);
  const tools = TOOLS.map((tool) => {
    const { reason } = planFor(played, tool, 0);
    const noNeighbour = tool.id === 'before' ? selected === 0 : tool.id === 'after' && selected === segments.length - 1;
    return { ...tool, reason: noNeighbour ? `This is the ${tool.id === 'before' ? 'first' : 'last'} clip.` : reason };
  });

  const active = open && tools.find((tool) => tool.id === open.id);
  const start = (id) => { setText('0'); setOpen({ id, basis: basisOf(segments) }); };
  const close = () => {
    openers.current.get(open.id)?.focus();
    setOpen(null);
  };

  const apply = () => {
    const name = segmentName(segments[selected], metaFor(segments[selected].clipId), imageFor(segments[selected].assetFile));
    updateLanes((prev) => {
      // Planned again from the newest lane: anything that changed it since the panel opened refuses the edit.
      if (basisOf(prev.segments) !== open.basis) return prev;
      const plan = planFor(playLanes(prev.segments, metaFor), active, Number(text));
      if (plan.reason || plan.refusal || !plan.delta) return prev;
      return { ...prev, segments: prev.segments.map((segment, index) => plan.changes[index] ?? segment) };
      // The panel stays while the user decides about attached overlays and sounds, and after they cancel.
    }, `${active.kind} of ${name}`, { onApplied: close });
  };

  let panel = null;
  if (active) {
    const typed = Number(text);
    const plan = planFor(played, active, Number.isInteger(typed) ? typed : 0);
    const fps = timelineFps(played, metaFor, storedFps);
    const lane = played.map((segment, index) => plan.changes?.[index] ?? segment);
    const bounds = timelineFrameBoundaries(lane.map(segmentDuration), fps);
    const picture = (label, index, edge) => ({ label, segment: lane[index], edge, frames: bounds[index + 1] - bounds[index] });
    let pictures = [];
    if (active.kind === 'slip' && played[plan.index]?.type === 'clip') {
      pictures = [
        picture('First picture', plan.index, 'first'),
        picture('Last picture', plan.index, 'last'),
      ];
    } else if (active.kind === 'roll' && played[plan.index] && played[plan.index + 1]) {
      pictures = [
        picture('Before the cut', plan.index, 'last'),
        picture('After the cut', plan.index + 1, 'first'),
      ];
    }
    panel = (
      <CutEditPanel
        title={active.label} kind={active.kind} plan={plan} fps={fps} text={text} setText={setText}
        stale={basisOf(segments) !== open.basis} onRestart={() => start(active.id)} onApply={apply} onCancel={close}
        pictures={pictures} segment={played[selected]} metaFor={metaFor}
      />
    );
  }

  return (
    <div className="space-y-2">
      <div className="flex flex-wrap gap-1">
        {tools.map((tool) => (
          <button
            key={tool.id}
            ref={(element) => { if (element) openers.current.set(tool.id, element); }}
            type="button"
            className={BUTTON}
            aria-expanded={open?.id === tool.id}
            aria-disabled={tool.reason ? true : undefined}
            aria-describedby={tool.reason ? `${reasonId}-${tool.id}` : undefined}
            onClick={() => {
              if (open?.id === tool.id) close();
              else if (!tool.reason) start(tool.id);
            }}
          >
            {tool.label}
          </button>
        ))}
      </div>
      {tools.filter((tool) => tool.reason).map((tool) => (
        <p key={tool.id} id={`${reasonId}-${tool.id}`} className="text-[10px] text-port-text-muted">{tool.label}: {tool.reason}</p>
      ))}
      {panel}
    </div>
  );
}
