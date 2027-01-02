/**
 * Read, change and compare the pinned repair baselines of Film and Music Video shots (#25126) through one service.
 *
 * Storage: `db-primary` — the pins are a `takeRepairPins` map (shot ID → pin) on the record that
 * owns the shots: the Music Video project, or the Writers Room work for a Film (so a pin outlives
 * draft version switches and records the version it came from). They federate with that record.
 * Each pin carries its own revision, so a write is refused when another editor changed that
 * shot's pin, and no write touches takes, selections, approvals, grades or the script.
 */

import { randomUUID } from 'node:crypto';
import { ServerError } from '../../../lib/errorHandler.js';
import {
  TAKE_REPAIR_CHECKS_MAX, normalizeTakeRepairRequest, summarizeTakeRepairCheck, takeRepairCheckTimes,
  takeRepairNeighbors, takeRepairRequestDiff,
} from '../../../lib/film/takeRepair/takeRepairPin.js';

const conflict = () => new ServerError('This repair pin changed elsewhere. Reload the shot to see the current pin.', {
  status: 409, code: 'TAKE_REPAIR_PIN_CONFLICT',
});
const shotGone = () => new ServerError('Shot not found', { status: 404, code: 'NOT_FOUND' });
const takeGone = () => new ServerError('That take is no longer on this shot. Reload the shot and choose the take again.', { status: 409, code: 'TAKE_REPAIR_TAKE_GONE' });
const noPin = () => new ServerError('This shot has no repair pin', { status: 404, code: 'TAKE_REPAIR_PIN_NOT_FOUND' });

/**
 * The open project leaves out the prompt of a take its shot does not use (#25799), so a pin may arrive without it,
 * marked `promptOmitted` or (from an older tab) just empty. Fill it in from the stored take, so the baseline never
 * records "no prompt" for a take that has one. Pure.
 */
function withStoredPrompt(write, scene) {
  const { pin } = write;
  if (!pin || (pin.request?.prompt && !pin.request.promptOmitted)) return write;
  const takes = (scene.takes || []).filter((take) => take.assetId === pin.media.id);
  const take = takes.find((item) => item.takeId === pin.media.takeId) ?? takes.find((item) => item.prompt) ?? takes[0];
  if (!take && pin.request?.promptOmitted) throw takeGone();
  return { ...write, pin: { ...pin, request: { ...pin.request, prompt: take?.prompt ?? null } } };
}

/** Set or clear one shot's pin. Pure; throws a 409 when `baseRevision` is not the pin's current revision. */
function applyTakeRepairPinWrite(pins, shotId, { baseRevision, pin }, now = new Date().toISOString()) {
  const current = pins?.[shotId] ?? null;
  if ((current?.revision ?? null) !== baseRevision) throw conflict();
  const { [shotId]: _cleared, ...rest } = pins || {};
  // Clearing removes the pin. Nothing stands in for it: the editor shows no baseline.
  if (!pin) return rest;
  const sameMedia = current?.media.id === pin.media.id;
  const next = {
    shotId,
    media: { kind: pin.media.kind, id: pin.media.id, takeId: pin.media.takeId ?? null, label: pin.media.label || pin.media.id },
    version: pin.version ?? null,
    range: pin.media.kind === 'clip' ? pin.range ?? null : null,
    preserve: pin.preserve ?? [],
    fault: pin.fault ?? '',
    // The baseline's request is fixed when its media is pinned; an edit to the notes keeps it.
    request: sameMedia ? current.request : normalizeTakeRepairRequest(pin.request),
    pinnedAt: sameMedia ? current.pinnedAt : now,
    // An explicit promotion remembers the baseline it replaced, so the editor can show where a repair came from.
    promotedFrom: sameMedia ? current.promotedFrom ?? null : current ? { id: current.media.id, label: current.media.label } : null,
    checks: sameMedia ? current.checks ?? [] : [],
    revision: randomUUID(),
    updatedAt: now,
  };
  return { ...rest, [shotId]: next };
}

/** Record one candidate's check against the pin, replacing that candidate's earlier check. Pure. */
function applyTakeRepairCheck(pins, shotId, { baseRevision, check }, now = new Date().toISOString()) {
  const current = pins?.[shotId];
  if (!current) throw noPin();
  if (current.revision !== baseRevision) throw conflict();
  // Only the pin's own details are kept, so a renamed detail never carries a stale result.
  const details = Object.fromEntries(current.preserve.map((detail) => [detail, check.details?.[detail] ?? 'unchecked']));
  const entry = {
    candidateId: check.candidateId,
    candidateLabel: check.candidateLabel || check.candidateId,
    details,
    fault: check.fault,
    ...(current.media.kind === 'still' ? { fullImage: check.fullImage ?? 'unchecked' } : {}),
    note: check.note || '',
    checkedAt: now,
  };
  const checks = [...(current.checks ?? []).filter((item) => item.candidateId !== check.candidateId), entry].slice(-TAKE_REPAIR_CHECKS_MAX);
  return { ...pins, [shotId]: { ...current, checks, revision: randomUUID(), updatedAt: now } };
}

// ---------- record adapters ----------
// `read(ownerId)` → { pins, shots, takeIds(shot) }; `mutate(ownerId, shotId, change)` writes the
// owning record under its lock and resolves to the new pins map. Music Video also gives `change` the stored shot.

const musicVideo = {
  async read(projectId) {
    const { requireProject } = await import('../requireProject.js');
    const project = await requireProject(projectId);
    return { pins: project.takeRepairPins || {}, shots: project.scenes || [], takeIds: (shot) => (shot.takes || []).map((take) => take.assetId) };
  },
  async mutate(projectId, shotId, change) {
    const { mutateProjectRecord } = await import('../projects/projects.js');
    const outcome = await mutateProjectRecord(projectId, (current) => {
      if (!current) throw new ServerError('Project not found', { status: 404, code: 'NOT_FOUND' });
      const scene = (current.scenes || []).find((item) => item.sceneId === shotId);
      if (!scene) throw shotGone();
      return { project: { ...current, takeRepairPins: change(current.takeRepairPins || {}, scene) } };
    }, { sceneOnly: true });
    return outcome.project.takeRepairPins || {};
  },
};

const film = {
  async read(workId) {
    const { getWorkWithBody } = await import('../../writersRoom/workManifest.js');
    const { filmScript } = await import('../../../lib/film/filmScript.js');
    const { manifest, body } = await getWorkWithBody(workId);
    return { pins: manifest.takeRepairPins || {}, shots: filmScript(body).scenes, takeIds: (shot) => (shot.takes || []).map((take) => take.filename) };
  },
  async mutate(workId, shotId, change) {
    const { queueWorkWrite, nowIso } = await import('../../writersRoom/_shared.js');
    const { getWork, saveManifest, announceWorkChanged } = await import('../../writersRoom/workManifest.js');
    return queueWorkWrite(workId, async () => {
      const manifest = await getWork(workId);
      const pins = change(manifest.takeRepairPins || {});
      await saveManifest(workId, { ...manifest, takeRepairPins: pins, updatedAt: nowIso() }, { ownEvent: true });
      announceWorkChanged(workId, null, 'repair-pins');
      return pins;
    });
  },
};

const ADAPTERS = { musicVideo, film };
function adapterFor(domain) {
  const adapter = ADAPTERS[domain];
  if (!adapter) throw new Error(`Unknown take repair domain ${domain}`);
  return adapter;
}

/** Every pinned shot of a project or film. */
export async function readTakeRepairPins(domain, ownerId) {
  return { pins: (await adapterFor(domain).read(ownerId)).pins };
}

/** Set (or, with `pin: null`, clear) one shot's pin; answers with every pin. */
export async function writeTakeRepairPin(domain, ownerId, shotId, body) {
  const adapter = adapterFor(domain);
  if (domain === 'film') {
    // Film shots live in the draft text, so the shot is checked against the active draft before the write.
    const { shots } = await adapter.read(ownerId);
    if (body.pin && !shots.some((shot) => shot.sceneId === shotId)) throw shotGone();
  }
  return { pins: await adapter.mutate(ownerId, shotId, (pins, scene) => applyTakeRepairPinWrite(pins, shotId, scene ? withStoredPrompt(body, scene) : body)) };
}

/** Record a candidate's visual check against the pin; answers with every pin. */
export async function recordTakeRepairCheck(domain, ownerId, shotId, body) {
  return { pins: await adapterFor(domain).mutate(ownerId, shotId, (pins) => applyTakeRepairCheck(pins, shotId, body)) };
}

/**
 * Compare a proposed request (and optionally a candidate) with the shot's pin. Reads only: no
 * render, and no take is selected, approved or promoted. A pinned file that is no longer one of
 * the shot's takes answers `mediaStatus: 'missing'`, never another take in its place.
 */
export async function compareTakeRepairPin(domain, ownerId, shotId, { proposed, candidateId = null, baselineSec = null, candidateSec = null }) {
  const { pins, shots, takeIds } = await adapterFor(domain).read(ownerId);
  const pin = pins[shotId];
  if (!pin) throw noPin();
  const shot = shots.find((item) => item.sceneId === shotId) ?? null;
  const { previous, next } = takeRepairNeighbors(shots, shotId);
  const check = candidateId ? (pin.checks ?? []).findLast((item) => item.candidateId === candidateId) ?? null : null;
  return {
    pin,
    mediaStatus: !shot ? 'shot-missing' : takeIds(shot).includes(pin.media.id) ? 'available' : 'missing',
    diff: takeRepairRequestDiff(pin.request, proposed, pin.preserve),
    checkTimes: takeRepairCheckTimes(pin, { baselineSec, candidateSec }),
    neighbors: { previous: previous?.sceneId ?? null, next: next?.sceneId ?? null },
    check: candidateId ? { ...summarizeTakeRepairCheck(pin, check), recorded: Boolean(check) } : null,
  };
}
