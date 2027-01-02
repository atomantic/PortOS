/** Creative workbench, pipeline, and universe Socket.IO contracts. */

export const CREATIVE_SOCKET_CONTRACTS = {
  'writers-room:film-development': {
    direction: 'server-to-client',
    summary: "A Film work's Development library changed (a file imported, versioned, restored, relinked, reviewed, noted or removed); refetch that work's library.",
    payloadSchema: {
      type: 'object', required: ['workId', 'artifactId'], additionalProperties: false,
      properties: { workId: { type: 'string' }, artifactId: { type: ['string', 'null'] } },
    },
  },
  'writers-room:film-title': {
    direction: 'server-to-client',
    summary: "The designed titles in progress for a Film work changed; `runs` replaces the page's list. A finished design leaves the list and arrives with the shot's finishing.",
    payloadSchema: {
      type: 'object', required: ['workId', 'runs'], additionalProperties: false,
      properties: {
        workId: { type: 'string' },
        runs: {
          type: 'array',
          items: {
            type: 'object', required: ['draftId', 'shotId', 'status', 'stage', 'startedAt'], additionalProperties: false,
            properties: {
              draftId: { type: 'string' }, shotId: { type: 'string' }, status: { type: 'string', enum: ['running', 'failed'] },
              stage: { type: ['string', 'null'], enum: ['designing', 'checking', 'fixing', null] }, startedAt: { type: 'string' }, message: { type: 'string' },
            },
          },
        },
      },
    },
  },
  'writers-room:film-cuts': {
    direction: 'server-to-client',
    summary: "A cut prepared from a Film work was created or deleted in Video Timeline; refetch that work's cut list.",
    payloadSchema: { type: 'object', required: ['workId'], additionalProperties: false, properties: { workId: { type: 'string' } } },
  },
  'writers-room:work-changed': {
    direction: 'server-to-client',
    summary: "A work's saved state changed from any client: part is body (draft text, a new version or the active version), soundtrack, finishing, previz, audioCue (one draft's Film slot) or meta (title, status, folder, kind, style); all means a draft's text changed together with its settings, a peer sync replaced the work, or a change no other part names (re-read everything), and deleted means a peer sync removed it; refetch or merge that part. ingredients means a Film clip or frame rating changed. analysis means an analysis snapshot was saved (a run, or a storyboard scene picture). spend means a Film render's cost was recorded (re-read the film's spend). repair-pins means a shot's take repair pin changed (re-read the film's pins). take-skipped means a finished Film render could not be filed (with its shotId) and stayed in Media History: reason inactive or shot-gone, or text-pending while the script's latest text has not arrived from another machine (the take is filed when it does). `origin` names the socket whose own Film save this was. That tab gets the saved part in the reply of its save, which can arrive after this event.",
    payloadSchema: {
      type: 'object', required: ['workId', 'draftId', 'part'], additionalProperties: false,
      properties: {
        workId: { type: 'string' },
        draftId: { type: ['string', 'null'] },
        part: { type: 'string', enum: ['body', 'soundtrack', 'finishing', 'previz', 'audioCue', 'meta', 'all', 'deleted', 'take-skipped', 'spend', 'repair-pins', 'analysis', 'ingredients'] },
        shotId: { type: 'string' },
        reason: { type: 'string', enum: ['inactive', 'shot-gone', 'text-pending'] },
        origin: { type: 'string' },
      },
    },
  },
  'code-animation:changed': {
    direction: 'server-to-client',
    summary: 'Invalidate bounded Code Animation job/project galleries and matching details after a durable change; kind "poster" means only the gallery thumbnail changed.',
    payloadSchema: { type: 'object', properties: { id: { type: 'string' }, kind: { type: 'string', enum: ['poster'] } }, required: ['id'], additionalProperties: false },

  },
  'media-publish:changed': {
    direction: 'server-to-client',
    summary: 'A release for a Film or Timeline render has been saved. Refresh its publishing details.',
    payloadSchema: { type: 'object', properties: { id: { type: 'string' } }, required: ['id'], additionalProperties: false },
  },
  'video-timeline:changed': {
    direction: 'server-to-client',
    summary: 'A Video Timeline project was saved by any client; updatedAt is its new revision. An open editor empties its undo list when the save was not its own.',
    payloadSchema: { type: 'object', properties: { id: { type: 'string' }, updatedAt: { type: 'string' } }, required: ['id', 'updatedAt'], additionalProperties: false },
  },
  'video-timeline-proposals:changed': {
    direction: 'server-to-client',
    summary: 'The AI edit proposals of a Video Timeline project changed: one was staged, accepted or dismissed. Refetch the list.',
    payloadSchema: { type: 'object', properties: { id: { type: 'string' } }, required: ['id'], additionalProperties: false },
  },
  'world-project:changed': {
    direction: 'server-to-client',
    summary: 'A World Builder project was created, changed or deleted; refetch it.',
    payloadSchema: { type: 'object', properties: { id: { type: 'string' } }, required: ['id'], additionalProperties: false },
  },
  'tabletop:changed': {
    direction: 'server-to-client',
    summary: 'A tabletop game record was created, saved or deleted (including a render filed onto a component from any client); refetch it.',
    payloadSchema: { type: 'object', properties: { id: { type: 'string' } }, required: ['id'], additionalProperties: false },
  },
  'creative-sketch:changed': {
    direction: 'server-to-client',
    summary: 'Creative sketches were created, finished, rated or decided; refetch the list, or the open sketch when `ids` names it.',
    payloadSchema: { type: 'object', properties: { ids: { type: 'array', items: { type: 'string' } } }, required: ['ids'], additionalProperties: false },
  },
  'mood-board:analyze': {
    direction: 'server-to-client',
    summary: 'Progress of a mood board analyze run (prompt-from-media over pins, then style compose) so a reopened board page can resume showing it.',
    payloadSchema: {
      type: 'object',
      properties: {
        boardId: { type: 'string' },
        status: { type: 'string', enum: ['running', 'done', 'failed'] },
        phase: { type: ['string', 'null'] },
        total: { type: 'integer' },
        done: { type: 'integer' },
        failures: { type: 'integer' },
        error: { type: ['string', 'null'] },
        startedAt: { type: 'string' },
        finishedAt: { type: ['string', 'null'] },
      },
      required: ['boardId', 'status'],
      additionalProperties: false,
    },
  },
  'mood-board:generate': {
    direction: 'server-to-client',
    summary: 'Mood board prompt-writing and image enqueue progress; render progress uses media jobs.',
    payloadSchema: {
      type: 'object',
      properties: {
        boardId: { type: 'string' }, requestId: { type: 'string' },
        status: { type: 'string', enum: ['running', 'queued', 'failed'] },
        phase: { type: ['string', 'null'] }, total: { type: 'integer' },
        error: { type: ['string', 'null'] }, revision: { type: 'integer' }, epoch: { type: 'string' },
        items: { type: 'array', items: { type: 'object', properties: {
          itemId: { type: ['string', 'null'] }, jobId: { type: ['string', 'null'] },
        }, required: ['itemId', 'jobId'], additionalProperties: false } },
        // The exact prompt-writing request and the blocks PortOS added (#11317).
        sentInput: { type: 'object', properties: {
          sentPrompt: { type: 'string' },
          promptAdditions: { type: 'array', items: { type: 'object', properties: {
            id: { type: 'string' }, label: { type: 'string' }, text: { type: 'string' },
          }, required: ['id', 'label', 'text'], additionalProperties: false } },
        }, required: ['sentPrompt', 'promptAdditions'], additionalProperties: false },
      },
      required: ['boardId', 'requestId', 'status', 'revision', 'epoch', 'items'], additionalProperties: false,
    },
  },
  'storyboard:make': {
    direction: 'server-to-client',
    summary: 'A storyboard panel maker node started, finished, failed, or received a frame; reload the board.',
    payloadSchema: {
      type: 'object',
      properties: {
        storyboardId: { type: 'string' },
        panelId: { type: 'string' },
        nodeId: { type: 'string' },
        status: { type: 'string', enum: ['running', 'queued', 'frame', 'done', 'failed'] },
        error: { type: 'string' },
      },
      required: ['storyboardId', 'panelId', 'nodeId', 'status'],
      additionalProperties: false,
    },
  },
  'storyboard:make-batch': {
    direction: 'server-to-client',
    summary: 'Make empty panels (or Redraw all) progress, completion, and cancellation on a storyboard.',
    payloadSchema: {
      type: 'object',
      properties: {
        storyboardId: { type: 'string' },
        runId: { type: 'string', format: 'uuid' },
        status: { type: 'string', enum: ['running', 'canceling', 'canceled', 'done'] },
        redraw: { type: 'boolean' },
        total: { type: 'number' },
        done: { type: 'number' },
        failed: { type: 'number' },
        startedAt: { type: 'string' },
      },
      required: ['storyboardId', 'runId', 'status', 'total', 'done', 'failed'],
      additionalProperties: false,
    },
  },
  'mood-board:item-render': {
    direction: 'server-to-client',
    summary: 'A mood board text note render was queued, finished (the note is now an image item) or failed; reload the board.',
    payloadSchema: {
      type: 'object',
      properties: {
        boardId: { type: 'string' },
        itemId: { type: 'string' },
        status: { type: 'string', enum: ['queued', 'done', 'failed'] },
        error: { type: 'string' },
      },
      required: ['boardId', 'itemId', 'status'],
      additionalProperties: false,
    },
  },
  'creative-director:project:changed': Object.freeze({
    direction: 'server-to-client',
    summary: 'A Creative Director project changed after persistence; fetch only a referenced project.',
    payloadSchema: { type: 'object', required: ['id'], properties: { id: { type: 'string' } }, additionalProperties: false },
  }),
  'commission:changed': Object.freeze({
    direction: 'server-to-client',
    summary: 'A creative commission changed after persistence.',
    payloadSchema: { type: 'object', required: ['id'], properties: { id: { type: 'string' } }, additionalProperties: false },
  }),
  'storyboard:changed': Object.freeze({
    direction: 'server-to-client',
    summary: 'A storyboard changed or was deleted after persistence; refetch the referenced storyboard.',
    payloadSchema: { type: 'object', required: ['id'], properties: { id: { type: 'string' } }, additionalProperties: false },
  }),
  'pipeline-audio:attached': Object.freeze({
    direction: 'server-to-client',
    summary: 'A queued music render was attached to a Pipeline issue after persistence.',
    payloadSchema: { type: 'object', required: ['id'], properties: { id: { type: 'string' } }, additionalProperties: false },
  }),
  'pipeline-series:changed': Object.freeze({
    direction: 'server-to-client',
    summary: 'A pipeline series was created, changed or deleted after persistence; refetch the names list or the referenced series.',
    payloadSchema: { type: 'object', required: ['id'], properties: { id: { type: 'string' } }, additionalProperties: false },
  }),
  'universe:changed': Object.freeze({
    direction: 'server-to-client',
    summary: 'A universe was created, changed or deleted after persistence; refetch the names list or the referenced universe.',
    payloadSchema: { type: 'object', required: ['id'], properties: { id: { type: 'string' } }, additionalProperties: false },
  }),
  'story-builder:changed': Object.freeze({
    direction: 'server-to-client',
    summary: 'A Story Builder session was created, changed, deleted or synced after persistence; refetch the session list.',
    payloadSchema: { type: 'object', required: ['id'], properties: { id: { type: 'string' } }, additionalProperties: false },
  }),
  'deck:changed': Object.freeze({
    direction: 'server-to-client',
    summary: 'A deck, its cards or a card render changed, was synced or deleted after persistence; refetch the deck list or the referenced deck.',
    payloadSchema: { type: 'object', required: ['id'], properties: { id: { type: 'string' } }, additionalProperties: false },
  }),
  'media-collection:analysis': Object.freeze({
    direction: 'server-to-client',
    summary: 'A collection prompt analysis job changed; refetch the referenced collection analysis status.',
    payloadSchema: { type: 'object', required: ['id'], properties: { id: { type: 'string' } }, additionalProperties: false },
  }),
  'media-collection:changed': Object.freeze({
    direction: 'server-to-client',
    summary: 'A media collection changed or was deleted after persistence; refetch the referenced collection.',
    payloadSchema: { type: 'object', required: ['id'], properties: { id: { type: 'string' } }, additionalProperties: false },
  }),
  'mood-board:changed': Object.freeze({
    direction: 'server-to-client',
    summary: 'A mood board changed or was deleted after persistence; refetch the referenced board.',
    payloadSchema: { type: 'object', required: ['id'], properties: { id: { type: 'string' } }, additionalProperties: false },
  }),
  'daw:changed': Object.freeze({
    direction: 'server-to-client',
    summary: 'A DAW project was created, saved, imported or deleted after persistence; open editors compare revision to adopt remote changes or flag conflicts.',
    payloadSchema: {
      type: 'object',
      required: ['id'],
      properties: {
        id: { type: 'string' },
        revision: { type: 'integer', minimum: 1 },
        deleted: { type: 'boolean' },
        lastExternalEdit: {
          type: 'object',
          required: ['client', 'op', 'at'],
          properties: {
            client: { type: 'string' },
            op: { type: 'string' },
            at: { type: 'string' },
          },
          additionalProperties: false,
        },
      },
      additionalProperties: false,
    },
  }),
  'track:changed': Object.freeze({
    direction: 'server-to-client',
    summary: 'A music track changed or was deleted after persistence; refetch the referenced track.',
    payloadSchema: { type: 'object', required: ['id'], properties: { id: { type: 'string' } }, additionalProperties: false },
  }),
  'album:changed': Object.freeze({
    direction: 'server-to-client',
    summary: 'A music album changed or was deleted after persistence; refetch the referenced album.',
    payloadSchema: { type: 'object', required: ['id'], properties: { id: { type: 'string' } }, additionalProperties: false },
  }),
  'artist:changed': Object.freeze({
    direction: 'server-to-client',
    summary: 'A music artist changed or was deleted after persistence; refetch the referenced artist.',
    payloadSchema: { type: 'object', required: ['id'], properties: { id: { type: 'string' } }, additionalProperties: false },
  }),
  'author:changed': Object.freeze({
    direction: 'server-to-client',
    summary: 'An author changed or was deleted after persistence; refetch the referenced author.',
    payloadSchema: { type: 'object', required: ['id'], properties: { id: { type: 'string' } }, additionalProperties: false },
  }),
  'html-page-run:changed': {
    direction: 'server-to-client',
    summary: 'Invalidate one HTML Pages bench run after a persisted change, including progress, completion and deletion; identity only, no generated HTML.',
    payloadSchema: { type: 'object', required: ['id'], properties: { id: { type: 'string' } }, additionalProperties: false },
  },
  'project-review:changed': {
    direction: 'server-to-client',
    summary: 'A director review of a Film or Music Video project was queued, started, reported, decided or settled; refetch that project\'s review list.',
    payloadSchema: {
      type: 'object', required: ['kind', 'targetId', 'reviewId'], additionalProperties: false,
      properties: { kind: { type: 'string', enum: ['music-video', 'film'] }, targetId: { type: 'string' }, reviewId: { type: 'string' } },
    },
  },
};
