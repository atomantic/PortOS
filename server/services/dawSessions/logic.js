/** Build DAW session records, apply atomic granular edits, and enforce revision checks. */
import { randomUUID } from 'node:crypto';
import { DAW_MAX_CLIPS_PER_LANE, DAW_MAX_SECONDS, DAW_SAMPLE_RATE } from '../../lib/daw/dawLimits.js';
import { dawExternalEditSchema, dawSessionSchema } from '../../lib/daw/dawValidation.js';
import { ServerError } from '../../lib/errorHandler.js';
import { validateRequest } from '../../lib/validateRequest.js';

const MIN_SPAN = 1 / DAW_SAMPLE_RATE;
const roundSample = (seconds) => Math.round(seconds * DAW_SAMPLE_RATE) / DAW_SAMPLE_RATE;
const MUTATION_META = Symbol('dawSessionMutation');

export const sessionRevision = (record) => (Number.isInteger(record?.revision) && record.revision >= 1 ? record.revision : 1);

/** Legacy DAW rows persisted before revisions load cleanly as revision 1. */
export function normalizeSessionRecord(record) {
  if (!record || typeof record !== 'object') return record;
  const revision = sessionRevision(record);
  const validExternalEdit = record.lastExternalEdit !== undefined && dawExternalEditSchema.safeParse(record.lastExternalEdit).success;
  if (record.revision === revision && (record.lastExternalEdit === undefined || validExternalEdit)) return record;
  const { lastExternalEdit: _dropped, ...rest } = record;
  return { ...rest, revision, ...(validExternalEdit ? { lastExternalEdit: record.lastExternalEdit } : {}) };
}

/** Drop record-level metadata before validating a DAW arrangement against `dawSessionSchema`. */
export function stripSessionMeta(record) {
  const {
    id: _id, createdAt: _createdAt, updatedAt: _updatedAt, deleted: _deleted,
    bundleImport: _bundleImport, revision: _revision, lastExternalEdit: _lastExternalEdit, ...fields
  } = record;
  return fields;
}

export function buildSession(input, { id, now }) {
  return { ...validateRequest(dawSessionSchema, input), id, revision: 1, createdAt: now, updatedAt: now, deleted: false };
}

/** Attach optimistic revision and optional attribution metadata to a session mutation. */
export function createSessionMutation(change, meta = {}) {
  return { [MUTATION_META]: true, change, ...meta };
}

export function summarizeEditOp(edits) {
  if (!Array.isArray(edits) || edits.length === 0) return 'edits';
  return edits.length === 1 ? edits[0].op : `${edits[0].op} (+${edits.length - 1})`;
}

// The server's record of a Suno upload (recordSubmission). A client autosave sends its own ingredient
// list, which lacks these fields after a lost response; keeping them stops a retry from paying twice.
const SUBMISSION_FIELDS = ['style', 'submissionId', 'songIds', 'externalSongId'];

function keepSubmissionRecord(ingredient, stored) {
  const next = { ...ingredient };
  for (const field of SUBMISSION_FIELDS) delete next[field];
  if (!stored) return next;
  next.target = stored.target;
  for (const field of SUBMISSION_FIELDS) {
    if (stored[field] !== undefined) next[field] = stored[field];
  }
  return next;
}

function keepSubmissionRecords(patch, current) {
  if (!Array.isArray(patch?.ingredients)) return patch;
  const stored = new Map((current.ingredients ?? []).map((ingredient) => [ingredient.id, ingredient]));
  return { ...patch, ingredients: patch.ingredients.map((ingredient) => keepSubmissionRecord(ingredient, stored.get(ingredient?.id))) };
}

const notFound = (message) => new ServerError(message, { status: 404, code: 'NOT_FOUND' });
const invalid = (message) => new ServerError(message, { status: 400, code: 'VALIDATION_ERROR' });

const findLaneIndex = (lanes, laneId, label = 'DAW lane not found') => {
  const index = lanes.findIndex((lane) => lane.id === laneId);
  if (index === -1) throw notFound(label);
  return index;
};

const findClipIndex = (lane, clipId) => {
  const index = lane.clips.findIndex((clip) => clip.id === clipId);
  if (index === -1) throw notFound('DAW clip not found');
  return index;
};

const mergeEq = (existing, patch) => (patch ? { ...(existing ?? { lowDb: 0, midDb: 0, highDb: 0 }), ...patch } : existing);

function applyEditOp(state, edit) {
  switch (edit.op) {
    case 'mix-lane': {
      const index = findLaneIndex(state.lanes, edit.laneId);
      const lane = state.lanes[index];
      const next = { ...lane };
      for (const field of ['name', 'gainDb', 'pan', 'muted', 'solo', 'groupId', 'duckByLaneId', 'duckAmount', 'automation', 'sends']) {
        if (edit[field] !== undefined) next[field] = edit[field];
      }
      if (edit.eq !== undefined) next.eq = mergeEq(lane.eq, edit.eq);
      if (edit.color === null) delete next.color;
      else if (edit.color !== undefined) next.color = edit.color;
      if (edit.synthMix === null) delete next.synthMix;
      else if (edit.synthMix !== undefined) next.synthMix = edit.synthMix;
      const lanes = state.lanes.with(index, next);
      return { ...state, lanes };
    }
    case 'move-clip': {
      const fromIndex = findLaneIndex(state.lanes, edit.laneId);
      const fromLane = state.lanes[fromIndex];
      const clipIndex = findClipIndex(fromLane, edit.clipId);
      const moved = { ...fromLane.clips[clipIndex], startSec: roundSample(edit.startSec) };
      if (edit.toLaneId && edit.toLaneId !== edit.laneId) {
        const toIndex = findLaneIndex(state.lanes, edit.toLaneId, 'DAW target lane not found');
        const lanes = state.lanes.map((lane, idx) => {
          if (idx === fromIndex) return { ...lane, clips: lane.clips.filter((_, cIdx) => cIdx !== clipIndex) };
          if (idx === toIndex) return { ...lane, clips: [...lane.clips, moved] };
          return lane;
        });
        return { ...state, lanes };
      }
      const lanes = state.lanes.with(fromIndex, { ...fromLane, clips: fromLane.clips.with(clipIndex, moved) });
      return { ...state, lanes };
    }
    case 'trim-clip': {
      const laneIndex = findLaneIndex(state.lanes, edit.laneId);
      const lane = state.lanes[laneIndex];
      const clipIndex = findClipIndex(lane, edit.clipId);
      const clip = lane.clips[clipIndex];
      const next = { ...clip };
      for (const field of ['label', 'startSec', 'durationSec', 'inSec', 'outSec', 'fadeInSec', 'fadeOutSec', 'gainDb', 'playbackRate', 'loop']) {
        if (edit[field] !== undefined) next[field] = edit[field];
      }
      const lanes = state.lanes.with(laneIndex, { ...lane, clips: lane.clips.with(clipIndex, next) });
      return { ...state, lanes };
    }
    case 'split-clip': {
      const laneIndex = findLaneIndex(state.lanes, edit.laneId);
      const lane = state.lanes[laneIndex];
      const clipIndex = findClipIndex(lane, edit.clipId);
      const clip = lane.clips[clipIndex];
      if (clip.loop) throw invalid('Cannot split a looped clip');
      if (lane.clips.length >= DAW_MAX_CLIPS_PER_LANE) throw invalid('Splitting would exceed the clip limit on this lane');
      const offset = roundSample(edit.atSec - clip.startSec);
      const passEnd = clip.startSec + (clip.outSec - clip.inSec) / clip.playbackRate;
      if (offset < MIN_SPAN || offset > clip.durationSec - MIN_SPAN || edit.atSec >= passEnd) {
        throw invalid('Split time must fall strictly inside the clip bounds');
      }
      const cut = roundSample(clip.inSec + offset * clip.playbackRate);
      const rightStart = roundSample(edit.atSec);
      const rightDuration = roundSample(clip.durationSec - offset);
      if (cut - clip.inSec < MIN_SPAN || clip.outSec - cut < MIN_SPAN
        || rightDuration < MIN_SPAN || rightStart + rightDuration > DAW_MAX_SECONDS) {
        throw invalid('Split time must leave both clips within the source and timeline bounds');
      }
      const left = { ...clip, durationSec: offset, outSec: cut, fadeOutSec: 0, fadeInSec: Math.min(clip.fadeInSec, offset) };
      const right = {
        ...clip,
        id: edit.newClipId ?? `clip-${randomUUID()}`,
        startSec: rightStart,
        durationSec: rightDuration,
        inSec: cut,
        fadeInSec: 0,
        fadeOutSec: Math.min(clip.fadeOutSec, rightDuration),
      };
      const clips = [...lane.clips.slice(0, clipIndex), left, right, ...lane.clips.slice(clipIndex + 1)];
      return { ...state, lanes: state.lanes.with(laneIndex, { ...lane, clips }) };
    }
    case 'duplicate-clip': {
      const laneIndex = findLaneIndex(state.lanes, edit.laneId);
      const lane = state.lanes[laneIndex];
      const clipIndex = findClipIndex(lane, edit.clipId);
      const clip = lane.clips[clipIndex];
      const startSec = edit.startSec !== undefined ? roundSample(edit.startSec) : roundSample(clip.startSec + clip.durationSec);
      const copy = { ...clip, id: edit.newClipId ?? `clip-${randomUUID()}`, startSec };
      return { ...state, lanes: state.lanes.with(laneIndex, { ...lane, clips: [...lane.clips, copy] }) };
    }
    case 'delete-clip': {
      const laneIndex = findLaneIndex(state.lanes, edit.laneId);
      const lane = state.lanes[laneIndex];
      const clipIndex = findClipIndex(lane, edit.clipId);
      const clips = lane.clips.filter((_, idx) => idx !== clipIndex);
      return { ...state, lanes: state.lanes.with(laneIndex, { ...lane, clips }) };
    }
    case 'add-lane': {
      const newLane = { ...edit.lane, id: edit.lane.id ?? `lane-${randomUUID()}` };
      if (edit.index !== undefined && edit.index > state.lanes.length) {
        throw invalid('Lane insertion index is out of range');
      }
      const lanes = edit.index === undefined
        ? [...state.lanes, newLane]
        : [...state.lanes.slice(0, edit.index), newLane, ...state.lanes.slice(edit.index)];
      return { ...state, lanes };
    }
    case 'remove-lane': {
      const laneIndex = findLaneIndex(state.lanes, edit.laneId);
      return { ...state, lanes: state.lanes.filter((_, idx) => idx !== laneIndex) };
    }
    case 'reorder-lanes': {
      const byId = new Map(state.lanes.map((lane) => [lane.id, lane]));
      if (edit.laneIds.length !== state.lanes.length || edit.laneIds.some((laneId) => !byId.has(laneId))) {
        throw invalid('Lane order must include every existing lane exactly once');
      }
      return { ...state, lanes: edit.laneIds.map((laneId) => byId.get(laneId)) };
    }
    case 'update-group': {
      const index = state.groups.findIndex((group) => group.id === edit.groupId);
      if (index === -1) throw notFound('DAW mix group not found');
      const group = state.groups[index];
      const next = { ...group };
      for (const field of ['name', 'gainDb', 'pan', 'muted', 'solo', 'automation', 'sends']) {
        if (edit[field] !== undefined) next[field] = edit[field];
      }
      if (edit.eq !== undefined) next.eq = mergeEq(group.eq, edit.eq);
      return { ...state, groups: state.groups.with(index, next) };
    }
    case 'update-master': {
      const next = { ...state.master };
      for (const field of ['gainDb', 'limiterTruePeak', 'targetLufs', 'preserveDynamics', 'automation']) {
        if (edit[field] !== undefined) next[field] = edit[field];
      }
      if (edit.eq !== undefined) next.eq = mergeEq(state.master.eq, edit.eq);
      return { ...state, master: next };
    }
    default:
      throw invalid(`Unsupported DAW edit operation: ${edit?.op}`);
  }
}

/** Fold an atomic batch of granular DAW edits over the current session state. */
export function applySessionEdits(current, edits) {
  let state = { lanes: current.lanes, groups: current.groups, master: current.master };
  for (const edit of edits) state = applyEditOp(state, edit);
  return state;
}

export function applySessionPatch(current, rawChange) {
  const isTagged = Boolean(rawChange && typeof rawChange === 'object' && rawChange[MUTATION_META]);
  const change = isTagged ? rawChange.change : rawChange;
  const expectedRevision = isTagged ? rawChange.expectedRevision : undefined;
  const editClient = isTagged ? rawChange.editClient : undefined;
  const editOp = isTagged ? rawChange.editOp : undefined;
  const currentRevision = sessionRevision(current);

  if (expectedRevision !== undefined && expectedRevision !== currentRevision) {
    throw new ServerError(
      `DAW session changed since revision ${expectedRevision} (current revision ${currentRevision})`,
      { status: 409, code: 'REVISION_CONFLICT', context: { revision: currentRevision, expectedRevision } },
    );
  }

  const { id, createdAt, deleted, bundleImport, lastExternalEdit } = current;
  const fields = stripSessionMeta(current);
  // A function change is server-side (recordSubmission, bounce, atomic edits) and keeps full control of its fields.
  const patch = typeof change === 'function' ? change(current) : keepSubmissionRecords(change, current);
  const now = new Date().toISOString();
  const clearExternalEdit = isTagged ? Boolean(rawChange.clearExternalEdit) : typeof change !== 'function';
  const nextExternalEdit = editClient
    ? { client: editClient, op: editOp || 'patch', at: now }
    : (clearExternalEdit ? undefined : lastExternalEdit);

  return {
    ...validateRequest(dawSessionSchema, { ...fields, ...patch }),
    id,
    revision: currentRevision + 1,
    createdAt,
    updatedAt: now,
    deleted,
    ...(nextExternalEdit ? { lastExternalEdit: nextExternalEdit } : {}),
    ...(bundleImport ? { bundleImport } : {}),
  };
}

export const sessionSummary = ({ id, title, trackId, bpm, bars, timeSignature, lanes, createdAt, updatedAt }) => ({
  id, title, trackId, bpm, bars, timeSignature, laneCount: lanes.length,
  kinds: [...new Set(lanes.map((lane) => lane.kind))],
  createdAt, updatedAt,
});
