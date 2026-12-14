/** Music Video project, research, and render Socket.IO contracts. */

export const MUSIC_VIDEO_SOCKET_CONTRACTS = {
  'music-video:render-cleanup': {
    direction: 'server-to-client', summary: 'Derived render cleanup changed; refresh the project render inventory.',
    payloadSchema: { type: 'object', required: ['projectId'], properties: { projectId: { type: 'string' } }, additionalProperties: false },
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
  'music-video:project:changed': Object.freeze({
    direction: 'server-to-client',
    summary: 'A music video project was created, changed or deleted after persistence; refetch the names list or the referenced project. `origin` names the socket whose own write it was, which already applied the reply.',
    payloadSchema: { type: 'object', required: ['id'], properties: { id: { type: 'string' }, origin: { type: 'string' } }, additionalProperties: false },
  }),
};
