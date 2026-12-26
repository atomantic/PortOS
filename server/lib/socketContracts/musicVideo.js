/** Music Video project, research, and render Socket.IO contracts. */

// Every project-scoped frame names its project; the snapshot a frame carries is the persisted project record.
const sceneTakeFrame = (summary, properties) => ({
  direction: 'server-to-client', summary,
  payloadSchema: {
    type: 'object', required: ['projectId', 'sceneId'],
    properties: { projectId: { type: 'string' }, sceneId: { type: 'string' }, takes: { type: 'array', items: { type: 'object' } }, lastFailure: { type: ['object', 'null'] }, takeId: { type: ['string', 'null'] }, ...properties },
  },
});
// A run advancing: the run presented to the client plus the project it was persisted on.
const runFrame = (summary, extra = {}, required = []) => ({
  direction: 'server-to-client', summary,
  payloadSchema: {
    type: 'object', required: ['projectId', 'runId', 'run', 'project', ...required],
    properties: { projectId: { type: 'string' }, runId: { type: 'string' }, run: { type: 'object' }, project: { type: 'object' }, ...extra },
  },
});
// A project change broadcast with the persisted snapshot.
const projectFrame = (summary, extra = {}, required = []) => ({
  direction: 'server-to-client', summary,
  payloadSchema: {
    type: 'object', required: ['projectId', ...required],
    properties: { projectId: { type: 'string' }, project: { type: 'object' }, ...extra },
  },
});

export const MUSIC_VIDEO_SOCKET_CONTRACTS = {
  'music-video:render-cleanup': {
    direction: 'server-to-client', summary: 'Derived render cleanup changed; refresh the project render inventory.',
    payloadSchema: { type: 'object', required: ['projectId'], properties: { projectId: { type: 'string' } }, additionalProperties: false },
  },
  'music-video:cuts': {
    direction: 'server-to-client', summary: "A cut of the project was saved, restored or deleted; read the project's list of cuts again.",
    payloadSchema: { type: 'object', required: ['projectId'], properties: { projectId: { type: 'string' } }, additionalProperties: false },
  },
  'music-video:shot-code': {
    direction: 'server-to-client', summary: "A code file behind the project's shots was written, uploaded, copied or deleted, or a shot was drawn from them; read the list of code files again.",
    payloadSchema: { type: 'object', required: ['projectId'], properties: { projectId: { type: 'string' } }, additionalProperties: false },
  },
  'music-video:shot-code-render': {
    direction: 'server-to-client',
    summary: "A shot being drawn from its code was queued, advanced (at most four times a second) or ended; apply the job. The clip itself arrives as `music-video:scene-video`.",
    payloadSchema: { type: 'object', required: ['projectId', 'job'], additionalProperties: false, properties: {
      projectId: { type: 'string' },
      job: { type: 'object', required: ['id', 'kind', 'sceneId', 'version', 'status'], properties: {
        id: { type: 'string' }, kind: { type: 'string', enum: ['shot-code'] }, sceneId: { type: 'string' }, version: { type: 'string' },
        status: { type: 'string', enum: ['queued', 'running', 'done', 'error', 'canceled'] },
        progress: { type: 'number', minimum: 0, maximum: 1 }, line: { type: 'string' }, error: { type: 'string' },
        videoHistoryId: { type: 'string' }, durationSec: { type: 'number' },
        queuedAt: { type: 'string' }, startedAt: { type: 'string' }, finishedAt: { type: 'string' },
      } },
    } },
  },
  'music-video:render-spend': {
    direction: 'server-to-client', summary: "A paid render reached the project's spend ledger, or a spend adjustment changed; apply the project's new render spend summary.",
    payloadSchema: { type: 'object', required: ['projectId', 'renderSpend'], properties: { projectId: { type: 'string' }, renderSpend: { type: 'object' } }, additionalProperties: false },
  },
  'music-video:blender': {
    direction: 'server-to-client',
    summary: 'A Blender film job (sync, shot render, cut) was queued, advanced or ended (`kind: job`, at most four a second per job), or the film changed outside a job (`kind: state`); re-read the film state on `state` and on a job that ended.',
    payloadSchema: { type: 'object', required: ['projectId', 'kind'], additionalProperties: false, properties: {
      projectId: { type: 'string' }, kind: { type: 'string', enum: ['job', 'state'] },
      job: { type: 'object', required: ['id', 'kind', 'status'], properties: {
        id: { type: 'string' }, kind: { type: 'string', enum: ['sync', 'render', 'cut'] },
        status: { type: 'string', enum: ['queued', 'running', 'encoding', 'done', 'error', 'canceled'] },
        shotId: { type: 'string' }, quality: { type: 'string', enum: ['still', 'preview', 'final'] },
        frame: { type: 'integer' }, index: { type: 'integer' }, total: { type: 'integer' }, secPerFrame: { type: 'number' },
        queuedAt: { type: 'string' }, startedAt: { type: 'string' }, finishedAt: { type: 'string' },
        error: { type: 'string' }, code: { type: 'string' }, problems: { type: 'array', items: { type: 'string' } }, logFile: { type: 'string' },
      } },
    } },
  },
  'music-video:research-seed': {
    direction: 'server-to-client', summary: 'Research and seed for a shot (sceneId) or cameo (cameoId) started, imported photos (with the saved project), was canceled, or failed.',
    payloadSchema: { type: 'object', required: ['projectId', 'status'], properties: {
      projectId: { type: 'string' }, runId: { type: 'string' }, sceneId: { type: 'string' }, cameoId: { type: 'string' }, status: { type: 'string', enum: ['running', 'done', 'failed', 'canceled'] },
      subject: { type: 'string' }, added: { type: 'integer' }, error: { type: 'string' }, project: { type: 'object' },
    }, additionalProperties: false },
  },
  'music-video:song-revision': {
    direction: 'server-to-client', summary: 'A song revision changed; apply the persisted project snapshot.',
    payloadSchema: { type: 'object', required: ['projectId', 'project'], properties: { projectId: { type: 'string' }, project: { type: 'object' } } },
  },
  'music-video:making-of-draft': {
    direction: 'server-to-client',
    summary: 'A Making-Of X thread draft tab was queued, filling, filled (open), closed by hand, discarded, or cleared after posting.',
    payloadSchema: {
      type: 'object',
      required: ['projectId', 'postId', 'state'],
      additionalProperties: false,
      properties: {
        projectId: { type: 'string' },
        postId: { type: 'string' },
        draftId: { type: 'string' },
        state: { type: 'string', enum: ['queued', 'filling', 'open', 'closed', 'discarded', 'posted'] },
        message: { type: 'string' },
      },
    },
  },
  'music-video:media-pool:changed': {
    direction: 'server-to-client',
    summary: 'A completed render was filed into a music video collection; refresh the project media pool.',
    payloadSchema: { type: 'object', required: ['projectId'], properties: { projectId: { type: 'string' } }, additionalProperties: false },
  },
  'music-video:scene-image': sceneTakeFrame(
    'A scene reference or end frame was filed durably as a take; apply the scene\'s take list and selected frame ids.',
    { referenceImageId: { type: ['string', 'null'] }, endImageId: { type: ['string', 'null'] } },
  ),
  'music-video:scene-video': sceneTakeFrame(
    'A scene clip was filed durably as a take (render, sequence split, upscale, trim, or drawn from the shot\'s code); apply the scene\'s take list and selected clip.',
    { videoHistoryId: { type: ['string', 'null'] }, offsetFrames: { type: ['integer', 'null'] }, codeClip: { type: 'boolean' } },
  ),
  'music-video:scene-failure': {
    direction: 'server-to-client',
    summary: 'A scene render failed, or its recorded failure was cleared (`lastFailure: null`).',
    payloadSchema: {
      type: 'object', required: ['projectId', 'sceneId', 'lastFailure'], additionalProperties: false,
      properties: { projectId: { type: 'string' }, sceneId: { type: 'string' }, lastFailure: { type: ['object', 'null'] } },
    },
  },
  'music-video:shot-render': {
    direction: 'server-to-client',
    summary: 'A shot\'s cached render segment is rendering (with progress, at most every 5%), rendered, canceled or failed.',
    payloadSchema: {
      type: 'object', required: ['projectId', 'sceneId', 'state'], additionalProperties: false,
      properties: {
        projectId: { type: 'string' }, sceneId: { type: 'string' },
        state: { type: 'string', enum: ['rendering', 'rendered', 'canceled', 'failed'] },
        progress: { type: 'number', minimum: 0, maximum: 1 }, startedAt: { type: 'number' },
        error: { type: ['string', 'null'] }, failedAt: { type: 'string' },
      },
    },
  },
  'music-video:auto-review': runFrame('An opt-in auto-review run advanced; apply the run, the action it took and the project.', { action: { type: ['object', 'null'] } }),
  'music-video:production': runFrame('A server-owned production run advanced; apply the run, the action it took and the project.', { action: { type: ['object', 'null'] } }),
  'music-video:autonomous': runFrame('A fully autonomous run (prompt, lyrics, song, video) advanced; apply the run and the project.'),
  'music-video:cast-and-sets': projectFrame(
    'The Cast & Sets check-in advanced; apply its stage and the presented project.',
    { stage: { type: ['object', 'null'] } }, ['project'],
  ),
  'music-video:cover-art': projectFrame('The release cover art was composed, or its source image was queued or failed; apply the project.', {}, ['project']),
  'music-video:dev-artifact': projectFrame(
    'A development artifact changed (`artifactId` null when the project changed without one); apply the project.',
    { artifactId: { type: ['string', 'null'] } }, ['artifactId', 'project'],
  ),
  'music-video:publish-draft': {
    direction: 'server-to-client',
    summary: 'A publish draft tab was queued, filling, filled (open), closed by hand, discarded or recorded as posted (with the post `url` and the saved project).',
    payloadSchema: {
      type: 'object', required: ['projectId', 'target', 'state'], additionalProperties: false,
      properties: {
        projectId: { type: 'string' }, draftId: { type: 'string' }, target: { type: 'string' }, state: { type: 'string' },
        message: { type: 'string' }, url: { type: 'string' }, project: { type: 'object' },
      },
    },
  },
  'music-video:project:changed': Object.freeze({
    direction: 'server-to-client',
    summary: 'A music video project was created, changed or deleted after persistence; refetch the names list or the referenced project. `origin` names the socket whose own write it was, which already applied the reply.',
    payloadSchema: { type: 'object', required: ['id'], properties: { id: { type: 'string' }, origin: { type: 'string' } }, additionalProperties: false },
  }),
};
