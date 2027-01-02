/**
 * Declarative 1:1 emitter → operator Socket.IO bridges.
 */
import { aiStatusEvents } from '../aiStatusEvents.js';
import { catalogEvents } from '../catalog/catalogEvents.js';
import { catalogIdentityEvents } from '../catalogIdentity/events.js';
import { eidoverseWorldEvents } from '../eidoverse/eidoverseWorldEvents.js';
import { githubNotificationEvents } from '../github/githubNotificationEvents.js';
import { guardCandidateEvents } from '../modelAbuseGuardCandidateEvents.js';
import { importerEvents } from '../importerEvents.js';
import { jevEvents } from '../jevEvents.js';
import { layaMlxEvents } from '../layaMlxEvents.js';
import { meatspaceEvents } from '../meatspace/meatspaceEvents.js';
import { modelLifecycleEvents } from '../modelLifecycleEvents.js';
import { musicVideoEvents } from '../musicVideo/events.js';
import { openProjectView } from '../musicVideo/projects/openProjectView.js';
import { nativeUsageEvents } from '../nativeUsageEvents.js';
import { projectReviewEvents } from '../projectReview/projectReviewEvents.js';
import { providerQuotaEvents } from '../provider/providerQuotaEvents.js';
import { settingsEvents } from './settingsEvents.js';
import { emitToOperators } from '../socketIo.js';
import { updateEvents } from './updateEvents.js';
import { usageBackfillEvents } from '../usage/usageBackfillEvents.js';
import { callStateEvents } from '../voice/callStateEvents.js';
import { fineTuningEvents } from '../voice/fineTuningEvents.js';
import { writersRoomEvents } from '../writersRoomEvents.js';

const noPayload = () => ({});
// These frames carry the project record; they leave out what the open-project read leaves out (#24738, #25799).
const openProjectFrame = (frame) => (frame?.project ? { ...frame, project: openProjectView(frame.project) } : frame);

// 1:1 emitter → Socket.IO bridges. `payload` maps the event args to the frame;
// omitted means forward the first argument unchanged.
export const SIMPLE_BRIDGES = [
  { emitter: modelLifecycleEvents, event: 'image-to-3d:changed', channel: 'image-to-3d:changed' },
  { emitter: modelLifecycleEvents, event: 'blender-model:changed', channel: 'blender-model:changed' },
  { emitter: modelLifecycleEvents, event: 'world-project:changed', channel: 'world-project:changed' },
  { emitter: modelLifecycleEvents, event: 'threejs-model:changed', channel: 'threejs-model:changed' },
  { emitter: modelLifecycleEvents, event: 'video-timeline:changed', channel: 'video-timeline:changed' },
  { emitter: modelLifecycleEvents, event: 'video-timeline-proposals:changed', channel: 'video-timeline-proposals:changed' },
  { emitter: modelLifecycleEvents, event: 'html-page-run:changed', channel: 'html-page-run:changed' },
  { emitter: meatspaceEvents, event: 'death-clock:changed', channel: 'meatspace:death-clock:changed' },
  { emitter: meatspaceEvents, event: 'changed', channel: 'meatspace:changed' },
  { emitter: usageBackfillEvents, event: 'updated', channel: 'usage-backfill:updated', payload: noPayload },
  { emitter: nativeUsageEvents, event: 'updated', channel: 'usage:native-history-updated', payload: noPayload },
  { emitter: eidoverseWorldEvents, event: 'updated', channel: 'eidoverse:projection', payload: noPayload },
  { emitter: jevEvents, event: 'status', channel: 'jev:status', payload: noPayload },
  { emitter: jevEvents, event: 'stats', channel: 'jev:stats', payload: noPayload },
  { emitter: jevEvents, event: 'heads', channel: 'jev:heads', payload: noPayload },
  { emitter: jevEvents, event: 'examples', channel: 'jev:examples', payload: noPayload },
  { emitter: layaMlxEvents, event: 'updated', channel: 'laya:status', payload: noPayload },
  { emitter: guardCandidateEvents, event: 'status', channel: 'guard-candidate:status', payload: noPayload },
  { emitter: guardCandidateEvents, event: 'agreement', channel: 'guard-candidate:agreement', payload: noPayload },
  { emitter: providerQuotaEvents, event: 'updated', channel: 'provider-quota:updated', payload: noPayload },
  { emitter: settingsEvents, event: 'usage:fleet-billing-updated', channel: 'usage:fleet-billing-updated', payload: noPayload },
  { emitter: settingsEvents, event: 'usage:provider-classes-updated', channel: 'usage:provider-classes-updated', payload: noPayload },
  { emitter: updateEvents, event: 'update:available', channel: 'portos:update:available' },
  { emitter: updateEvents, event: 'update:checked', channel: 'portos:update:checked' },
  { emitter: updateEvents, event: 'update:install-state', channel: 'portos:update:install-state' },
  // Importer analyze-phase stage progress; each frame carries a `runId` so the
  // client ignores stragglers from a prior run.
  { emitter: importerEvents, event: 'progress', channel: 'importer:progress' },
  { emitter: catalogEvents, event: 'progress', channel: 'catalog:extract:progress' },
  { emitter: catalogEvents, event: 'primitive-changed', channel: 'catalog:primitive-changed' },
  // Local depth estimation started, completed or failed for a catalog record's image.
  { emitter: catalogEvents, event: 'local-depth', channel: 'catalog:local-depth' },
  // An Environments photoreal (Blender) render started, finished or failed.
  { emitter: catalogEvents, event: 'photoreal', channel: 'catalog:photoreal' },
  // Previz work in flight (greybox drafts, AI proposals); carries the whole snapshot.
  { emitter: catalogEvents, event: 'previz-jobs', channel: 'catalog:previz-jobs' },
  { emitter: catalogEvents, event: 'photoreal-scene', channel: 'catalog:photoreal-scene' },
  // A record's media rows changed (an image added, removed or re-roled).
  { emitter: catalogEvents, event: 'assets-changed', channel: 'catalog:assets-changed' },
  // An ingredient was linked to or unlinked from a host record (a Film work's Cast tab).
  { emitter: catalogEvents, event: 'refs-changed', channel: 'catalog:refs-changed' },
  { emitter: catalogIdentityEvents, event: 'changed', channel: 'catalog:identity-changed' },
  // A GitHub notification inbox sync, triage or action changed stored rows.
  { emitter: githubNotificationEvents, event: 'changed', channel: 'github:notifications:changed' },
  // A director review of a Film or Music Video project changed (identity only; the drawer refetches).
  { emitter: projectReviewEvents, event: 'changed', channel: 'project-review:changed' },
  { emitter: aiStatusEvents, event: 'status', channel: 'ai:status' },
  // The call-host tab already gets `voice:call:state` from its own socket
  // handler (server/sockets/voice.js); this fans it out to every OTHER tab.
  { emitter: callStateEvents, event: 'state', channel: 'voice:call:state' },
  // A Voice Lab fine-tuning run changed status, sealed a checkpoint, or
  // advanced (throttled) — the Fine-Tuning tab applies the job frame (#10400).
  { emitter: fineTuningEvents, event: 'updated', channel: 'voice:fine-tune:updated' },
  // A storyboard render filed durably by writersRoomSceneImageHook (#1363).
  { emitter: writersRoomEvents, event: 'scene-image', channel: 'writers-room:scene-image' },
  // A Film work's Development library changed (import, version, note, review, link, delete).
  { emitter: writersRoomEvents, event: 'film-development', channel: 'writers-room:film-development' },
  // A designed title for a Film shot started, moved to its check, finished or failed.
  { emitter: writersRoomEvents, event: 'film-title', channel: 'writers-room:film-title' },
  // A cut prepared from a film was created or deleted in Video Timeline.
  { emitter: writersRoomEvents, event: 'film-cuts', channel: 'writers-room:film-cuts' },
  // A work's saved draft text, active version, Film slot or metadata changed, from any client.
  { emitter: writersRoomEvents, event: 'work-changed', channel: 'writers-room:work-changed' },
  // Scene reference frame / i2v clip filed durably by the music-video hooks
  // (#1760), an opt-in auto-review run advancing (#8988), and a server-owned
  // production run advancing (#9066) — all without a client refetch.
  { emitter: musicVideoEvents, event: 'scene-image', channel: 'music-video:scene-image' },
  { emitter: musicVideoEvents, event: 'scene-video', channel: 'music-video:scene-video' },
  // A scene render failed (or its recorded failure cleared) — #10154.
  { emitter: musicVideoEvents, event: 'scene-failure', channel: 'music-video:scene-failure' },
  // Research and seed for a shot or cameo started, imported its photos, or found none (#14822).
  { emitter: musicVideoEvents, event: 'research-seed', channel: 'music-video:research-seed' },
  { emitter: musicVideoEvents, event: 'auto-review', channel: 'music-video:auto-review', payload: openProjectFrame },
  { emitter: musicVideoEvents, event: 'production', channel: 'music-video:production', payload: openProjectFrame },
  // A fully-autonomous run (prompt → lyrics → Suno song → video) advancing.
  { emitter: musicVideoEvents, event: 'autonomous', channel: 'music-video:autonomous' },
  { emitter: musicVideoEvents, event: 'song-revision', channel: 'music-video:song-revision' },
  // The Cast & Sets check-in advancing, and a development artifact changing.
  { emitter: musicVideoEvents, event: 'cast-and-sets', channel: 'music-video:cast-and-sets', payload: openProjectFrame },
  { emitter: musicVideoEvents, event: 'dev-artifact', channel: 'music-video:dev-artifact', payload: openProjectFrame },
  // A code file behind the shots was written, uploaded or deleted.
  { emitter: musicVideoEvents, event: 'shot-code', channel: 'music-video:shot-code' },
  // A shot being drawn from its code was queued, advanced or ended.
  { emitter: musicVideoEvents, event: 'shot-code-render', channel: 'music-video:shot-code-render' },
  // A publish draft's tab was filled, closed by hand, or discarded.
  { emitter: musicVideoEvents, event: 'publish-draft', channel: 'music-video:publish-draft' },
  // A Making-Of X thread draft was queued, filled, closed, discarded, or posted.
  { emitter: musicVideoEvents, event: 'making-of-draft', channel: 'music-video:making-of-draft' },
  // The release cover art was composed, or its source image was queued or failed.
  { emitter: musicVideoEvents, event: 'cover-art', channel: 'music-video:cover-art', payload: openProjectFrame },
  // A shot's cached render segment rendering, rendered, or failed (shotSegment*.js).
  { emitter: musicVideoEvents, event: 'render-cleanup', channel: 'music-video:render-cleanup' },
  // A cut of a project was saved, restored or deleted (cuts/cuts.js).
  { emitter: musicVideoEvents, event: 'cuts', channel: 'music-video:cuts' },
  // A paid render reached a project's spend ledger, or a spend adjustment changed (#16506).
  { emitter: musicVideoEvents, event: 'render-spend', channel: 'music-video:render-spend' },
  { emitter: musicVideoEvents, event: 'shot-render', channel: 'music-video:shot-render' },
  // A Blender film job (sync, shot render, cut) advancing, or the film's state changing outside a job.
  { emitter: musicVideoEvents, event: 'blender', channel: 'music-video:blender' },
];

export function setupSimpleBridges() {
  for (const { emitter, event, channel, payload } of SIMPLE_BRIDGES) {
    emitter.on(event, (...args) => emitToOperators(channel, payload ? payload(...args) : args[0]));
  }
}
