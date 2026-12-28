/**
 * Development artifacts ("ingredients"): pure record transforms shared by
 * every owner that keeps reviewable, versioned working files.
 *
 * Owners today: a Music Video project's Cast & Sets sheets and animatics, and
 * a Film work's maps, plans and viewers.
 *
 * An owner record (the "container") carries `devArtifacts: []`; each entry is
 *
 *   {
 *     id, kind, title, status, version, file, mimeType, bytes,
 *     createdAt, updatedAt, deleted, deletedAt,
 *     versions: [{ version, file, mimeType, bytes, source, createdAt }],
 *     notes:    [{ id, text, target, version, createdAt, resolvedAt }],
 *     ...owner fields (Film adds `links`)
 *   }
 *
 * `version`/`file`/`mimeType`/`bytes` mirror the newest entry of `versions`, so
 * a reader that only wants "the current file" never walks the history. A new
 * version resets the review to `pending` unless the writer names a status.
 * Notes and review are recorded against a version, so v1's notes survive v2.
 * Deletion is a soft tombstone; version files are never unlinked.
 *
 * `createDevArtifactModel(config)` binds the owner's accepted kinds, statuses,
 * file types and id prefixes; the transforms take and return the container,
 * so the same code serves a project record and a stand-alone library document.
 *
 * With `versionReview`, every version entry carries its own `status` and a
 * note or review may name an earlier version: approving v1 never approves v2,
 * and `artifact.status` mirrors the current version's verdict.
 */

import { randomUUID } from 'node:crypto';
import { ServerError } from '../errorHandler.js';
import { trimTo } from '../textUtils.js';

export const DEV_ARTIFACT_TITLE_MAX = 200;
export const DEV_ARTIFACT_NOTE_MAX = 2000;
export const DEV_ARTIFACT_TARGET_MAX = 120;

const artifactError = (status, code, message) => new ServerError(message, { status, code });

/**
 * Normalise an extension to its canonical, dot-free lower-case form
 * (jpeg → jpg, htm → html). Returns '' for an empty input.
 */
export function canonicalDevArtifactExt(ext) {
  const key = String(ext || '').toLowerCase().replace(/^\./, '');
  if (key === 'jpeg') return 'jpg';
  if (key === 'htm') return 'html';
  return key;
}

/** Every artifact on a container (tombstones included), tolerating a record with none. */
export const containerDevArtifacts = (container) => (Array.isArray(container?.devArtifacts) ? container.devArtifacts : []);

export function createDevArtifactModel({
  kinds, statuses, types, idPrefix, noteIdPrefix, maxArtifacts = 100, maxVersions = 100, maxNotes = 500,
  versionReview = false,
}) {
  /** Live (not deleted) artifacts, newest activity first. */
  const liveDevArtifacts = (container) => containerDevArtifacts(container)
    .filter((a) => !a?.deleted)
    .sort((a, b) => String(b.updatedAt || '').localeCompare(String(a.updatedAt || '')));

  /** One live artifact, or a 404. */
  function findDevArtifact(container, artifactId) {
    const artifact = containerDevArtifacts(container).find((a) => a?.id === artifactId && !a.deleted);
    if (!artifact) throw artifactError(404, 'NOT_FOUND', 'Development artifact not found');
    return artifact;
  }

  /** The media type for a filename extension, or null when the format is not accepted. */
  const devArtifactTypeFor = (ext) => {
    const key = canonicalDevArtifactExt(ext);
    return Object.hasOwn(types, key) ? types[key] : null;
  };

  /** A fresh artifact id (also the per-artifact folder name on disk). */
  const newDevArtifactId = () => `${idPrefix}${randomUUID()}`;

  /** The version number the NEXT file of this artifact will carry (1 for a new artifact). */
  const nextDevArtifactVersion = (container, artifactId) => {
    const existing = artifactId ? containerDevArtifacts(container).find((a) => a?.id === artifactId) : null;
    return (existing?.versions || []).reduce((max, v) => Math.max(max, v.version || 0), 0) + 1;
  };

  function buildNote(input, version, now) {
    const text = trimTo(input?.text, DEV_ARTIFACT_NOTE_MAX);
    if (!text) throw artifactError(422, 'VALIDATION_ERROR', 'A note needs text');
    const target = trimTo(input?.target, DEV_ARTIFACT_TARGET_MAX);
    return {
      id: `${noteIdPrefix}${randomUUID()}`,
      text,
      target: target || null,
      version,
      createdAt: now,
      resolvedAt: input?.resolved ? now : null,
    };
  }

  /** Swap one artifact in place (by id) and stamp the container. */
  function replaceDevArtifact(container, next, now) {
    return {
      ...container,
      devArtifacts: containerDevArtifacts(container).map((a) => (a?.id === next.id ? next : a)),
      updatedAt: now,
    };
  }

  /**
   * Record a new file version. `artifactId` null creates a new artifact (then
   * `kind` and `title` are required); an id adds a version to that artifact.
   * `file` is the data-relative path the store already wrote; `extra` holds
   * owner fields set on a new artifact. Returns `{ project, artifact }`
   * (`project` is the updated container, whatever the owner calls it).
   */
  function addDevArtifactVersion(container, {
    artifactId = null, id = null, kind, title, file, mimeType, bytes = null, source = 'upload',
    status = null, notes = [], extra = null,
  }, now = new Date().toISOString()) {
    if (status != null && !statuses.includes(status)) throw artifactError(422, 'VALIDATION_ERROR', `Unknown status ${status}`);
    const existing = artifactId ? findDevArtifact(container, artifactId) : null;
    const version = nextDevArtifactVersion(container, existing?.id);
    const entry = {
      version, file, mimeType, bytes: Number.isFinite(bytes) ? bytes : null, source: trimTo(source, 40) || 'upload', createdAt: now,
      ...(versionReview ? { status: status || 'pending' } : {}),
    };
    if (existing) {
      if ((existing.versions || []).length >= maxVersions) throw artifactError(409, 'DEV_ARTIFACT_VERSION_LIMIT', `An artifact keeps at most ${maxVersions} versions`);
      const next = {
        ...existing,
        ...(title ? { title: trimTo(title, DEV_ARTIFACT_TITLE_MAX) } : {}),
        version,
        file,
        mimeType,
        bytes: entry.bytes,
        status: status || 'pending',
        versions: [...(existing.versions || []), entry],
        notes: [...(existing.notes || []), ...notes.map((n) => buildNote(n, version, now))].slice(-maxNotes),
        updatedAt: now,
      };
      return { project: replaceDevArtifact(container, next, now), artifact: next };
    }
    if (!kinds.includes(kind)) throw artifactError(422, 'VALIDATION_ERROR', `Unknown artifact kind ${kind}`);
    const cleanTitle = trimTo(title, DEV_ARTIFACT_TITLE_MAX);
    if (!cleanTitle) throw artifactError(422, 'VALIDATION_ERROR', 'An artifact needs a title');
    if (Number.isFinite(maxArtifacts) && liveDevArtifacts(container).length >= maxArtifacts) throw artifactError(409, 'DEV_ARTIFACT_LIMIT', `A project keeps at most ${maxArtifacts} development artifacts`);
    const artifact = {
      id: id || newDevArtifactId(),
      kind,
      title: cleanTitle,
      status: status || 'pending',
      version,
      file,
      mimeType,
      bytes: entry.bytes,
      versions: [entry],
      notes: notes.map((n) => buildNote(n, version, now)).slice(-maxNotes),
      ...(extra || {}),
      createdAt: now,
      updatedAt: now,
      deleted: false,
      deletedAt: null,
    };
    return {
      project: { ...container, devArtifacts: [...containerDevArtifacts(container), artifact], updatedAt: now },
      artifact,
    };
  }

  /** The version a note or review addresses: the current one unless `versionReview` names another. */
  function reviewedVersion(artifact, version) {
    if (!versionReview || version == null) return artifact.version;
    return devArtifactVersion(artifact, version).version;
  }

  /**
   * Add a review note (against the artifact's current version, or `input.version`
   * with `versionReview`). Returns `{ project, artifact, note }`.
   */
  function addDevArtifactNote(container, artifactId, input, now = new Date().toISOString()) {
    const artifact = findDevArtifact(container, artifactId);
    if ((artifact.notes || []).length >= maxNotes) throw artifactError(409, 'DEV_ARTIFACT_NOTE_LIMIT', `An artifact keeps at most ${maxNotes} notes`);
    const note = buildNote(input, reviewedVersion(artifact, input?.version), now);
    const next = { ...artifact, notes: [...(artifact.notes || []), note], updatedAt: now };
    return { project: replaceDevArtifact(container, next, now), artifact: next, note };
  }

  /** Mark a note resolved (or open again). Returns `{ project, artifact, note }`. */
  function resolveDevArtifactNote(container, artifactId, noteId, resolved, now = new Date().toISOString()) {
    const artifact = findDevArtifact(container, artifactId);
    const current = (artifact.notes || []).find((n) => n.id === noteId);
    if (!current) throw artifactError(404, 'NOT_FOUND', 'Note not found');
    const note = { ...current, resolvedAt: resolved ? (current.resolvedAt || now) : null };
    const next = { ...artifact, notes: artifact.notes.map((n) => (n.id === noteId ? note : n)), updatedAt: now };
    return { project: replaceDevArtifact(container, next, now), artifact: next, note };
  }

  /** Resolve every open note matching `predicate` in one write (a regeneration consumed them). */
  function resolveDevArtifactNotes(container, artifactId, predicate = () => true, now = new Date().toISOString()) {
    const artifact = findDevArtifact(container, artifactId);
    const notes = (artifact.notes || []).map((n) => (!n.resolvedAt && predicate(n) ? { ...n, resolvedAt: now } : n));
    const next = { ...artifact, notes, updatedAt: now };
    return { project: replaceDevArtifact(container, next, now), artifact: next };
  }

  /**
   * Set the review status (of `version` with `versionReview`, else of the
   * artifact). A request for changes may carry the note that says what to
   * change. Returns `{ project, artifact }`.
   */
  function reviewDevArtifact(container, artifactId, { status, note = null, version = null }, now = new Date().toISOString()) {
    if (!statuses.includes(status)) throw artifactError(422, 'VALIDATION_ERROR', `Unknown status ${status}`);
    const artifact = findDevArtifact(container, artifactId);
    const reviewed = reviewedVersion(artifact, version);
    const added = note && trimTo(note, DEV_ARTIFACT_NOTE_MAX) ? [buildNote({ text: note }, reviewed, now)] : [];
    const next = {
      ...artifact,
      ...(reviewed === artifact.version ? { status } : {}),
      ...(versionReview ? {
        versions: (artifact.versions || []).map((v) => (v.version === reviewed ? { ...v, status, reviewedAt: now } : v)),
      } : {}),
      notes: [...(artifact.notes || []), ...added],
      updatedAt: now,
    };
    return { project: replaceDevArtifact(container, next, now), artifact: next };
  }

  /** Soft-delete an artifact (its files stay on disk). Returns `{ project, artifact }`. */
  function deleteDevArtifact(container, artifactId, now = new Date().toISOString()) {
    const artifact = findDevArtifact(container, artifactId);
    const next = { ...artifact, deleted: true, deletedAt: now, updatedAt: now };
    return { project: replaceDevArtifact(container, next, now), artifact: next };
  }

  /** The version entry to serve: `version` null = the current one. */
  function devArtifactVersion(artifact, version = null) {
    const versions = artifact?.versions || [];
    const found = version == null
      ? versions.find((v) => v.version === artifact.version) || versions[versions.length - 1]
      : versions.find((v) => v.version === version);
    if (!found) throw artifactError(404, 'NOT_FOUND', 'Artifact version not found');
    return found;
  }

  return {
    types,
    liveDevArtifacts,
    findDevArtifact,
    devArtifactTypeFor,
    newDevArtifactId,
    nextDevArtifactVersion,
    replaceDevArtifact,
    addDevArtifactVersion,
    addDevArtifactNote,
    resolveDevArtifactNote,
    resolveDevArtifactNotes,
    reviewDevArtifact,
    deleteDevArtifact,
    devArtifactVersion,
  };
}
