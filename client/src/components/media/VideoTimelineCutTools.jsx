/**
 * Slip and roll trim for the selected Video Timeline clip: frame steps, edge pictures and an explicit Apply.
 *
 * Everything chosen here is temporary. Apply plans the edit again from the newest lane and writes it as one
 * `updateLanes` call, so it saves once and one undo takes both sides back.
 */

import { useEffect, useId, useMemo, useRef, useState } from 'react';
import { clamp } from '../../lib/formatters';
import { assetUrl, segmentName, timelineFps } from '../../lib/videoTimelineModel';
import { cutEditBasis, planCutEdit, playedSegments } from '../../lib/videoTimelineCutEdits';
import { pictureCropStyle } from '../../lib/videoFrame.js';
import { clipSpeedRate } from '../../lib/musicVideoLayers.js';
import { edgeSourceSec } from '../../../../server/lib/video/videoTimelineCutFrames.js';

const signed = (frames) => (frames > 0 ? `+${frames}` : String(frames));
const BUTTON = 'port-btn port-btn-secondary text-xs pointer-coarse:min-h-11 pointer-coarse:min-w-11 aria-disabled:opacity-40 aria-disabled:cursor-not-allowed';

// One picture of the planned edit, at the source time the render reads there.
function EdgePicture({ label, segment, edge, fps, meta }) {
  const still = segment.type === 'still';
  const sec = still ? null : edgeSourceSec(segment, edge, fps);
  const videoRef = useRef(null);
  const seek = () => { if (videoRef.current && sec != null) videoRef.current.currentTime = sec; };
  useEffect(seek, [sec]);
  const style = pictureCropStyle(segment.crop, segment.mirror);
  const className = `w-full aspect-video rounded bg-port-bg object-contain ${segment.mirror ? '-scale-x-100' : ''}`;
  return (
    <figure className="min-w-0 space-y-0.5">
      {still && <img src={assetUrl(segment.assetKind, segment.assetFile)} alt={label} style={style} className={className} />}
      {!still && meta?.filename && (
        <video ref={videoRef} src={`/data/videos/${meta.filename}`} aria-label={label} muted playsInline preload="auto" onLoadedMetadata={seek} style={style} className={className} />
      )}
      <figcaption className="text-[10px] text-port-text-muted">
        {label}: {still ? 'still' : <span className="tabular-nums">source {sec.toFixed(3)}s</span>}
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
            className="w-full px-2 py-1.5 bg-port-bg border border-port-border rounded text-port-text text-sm focus:outline-hidden focus:border-port-accent pointer-coarse:min-h-11" />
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
          <p className="text-port-text">Applies {signed(plan.delta)} frames ({(plan.delta / fps).toFixed(3)}s {kind === 'slip' ? 'of source' : 'on the timeline'}).</p>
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

/** Mount with `key={segmentKey}`, so choosing another clip drops the pending edit. */
export default function VideoTimelineCutTools({ segments, segmentKey, metaFor, imageFor, isSegmentMissing, updateLanes }) {
  const [open, setOpen] = useState(null);
  const [text, setText] = useState('0');
  const openers = useRef(new Map());
  const reasonId = useId();
  const played = useMemo(() => playedSegments(segments, metaFor), [segments, metaFor]);
  const selected = segments.findIndex((segment) => segment._key === segmentKey);
  if (selected < 0) return null;

  const planFor = (lane, tool, delta) => {
    const index = lane.findIndex((segment) => segment._key === segmentKey) + tool.offset;
    return { index, ...planCutEdit(tool.kind, { segments: lane, index, delta, metaFor, isMissing: isSegmentMissing }) };
  };
  const tools = TOOLS.map((tool) => {
    const { reason } = planFor(played, tool, 0);
    const noNeighbour = tool.id === 'before' ? selected === 0 : tool.id === 'after' && selected === segments.length - 1;
    return { ...tool, reason: noNeighbour ? `This is the ${tool.id === 'before' ? 'first' : 'last'} clip.` : reason };
  });

  const active = open && tools.find((tool) => tool.id === open.id);
  const start = (id) => { setText('0'); setOpen({ id, basis: cutEditBasis(segments, metaFor) }); };
  const close = () => {
    openers.current.get(open.id)?.focus();
    setOpen(null);
  };

  const apply = () => {
    let applied = false;
    const name = segmentName(segments[selected], metaFor(segments[selected].clipId), imageFor(segments[selected].assetFile));
    updateLanes((prev) => {
      // Planned again from the newest lane: anything that changed it since the panel opened refuses the edit.
      if (cutEditBasis(prev.segments, metaFor) !== open.basis) return prev;
      const plan = planFor(playedSegments(prev.segments, metaFor), active, Number(text));
      if (plan.reason || plan.refusal || !plan.delta) return prev;
      applied = true;
      return { ...prev, segments: prev.segments.map((segment, index) => plan.changes[index] ?? segment) };
    }, `${active.kind} of ${name}`);
    if (applied) close();
  };

  let panel = null;
  if (active) {
    const typed = Number(text);
    const plan = planFor(played, active, Number.isInteger(typed) ? typed : 0);
    const shown = (index) => plan.changes?.[index] ?? played[index];
    let pictures = [];
    if (active.kind === 'slip' && played[plan.index]?.type === 'clip') {
      pictures = [
        { label: 'First picture', segment: shown(plan.index), edge: 'first' },
        { label: 'Last picture', segment: shown(plan.index), edge: 'last' },
      ];
    } else if (active.kind === 'roll' && played[plan.index] && played[plan.index + 1]) {
      pictures = [
        { label: 'Before the cut', segment: shown(plan.index), edge: 'last' },
        { label: 'After the cut', segment: shown(plan.index + 1), edge: 'first' },
      ];
    }
    panel = (
      <CutEditPanel
        title={active.label} kind={active.kind} plan={plan} fps={timelineFps(played, metaFor)} text={text} setText={setText}
        stale={cutEditBasis(segments, metaFor) !== open.basis} onRestart={() => start(active.id)} onApply={apply} onCancel={close}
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
