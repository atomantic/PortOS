// The one classification guard for the conflict journal: every field a synced kind's
// update path accepts is either restorable (the Conflicts diff lists it and a restore
// writes it back) or a named exception with a reason. An unclassified field is one a
// sync overwrite loses silently.
import { describe, it, expect } from 'vitest';
import { RESTORABLE_FIELDS, RESTORE_COMPANIONS, RESTORE_COMPANION_LABELS } from '../lib/conflictJournal.js';
import { resolveSchema } from '../lib/conflictJournalValidation.js';
import { sanitizeRecordForWire } from '../lib/syncWire.js';
import { universePatchSchema } from '../lib/universe/universeBuilderValidation.js';
import { seriesPatchSchema } from '../lib/arcValidation.js';
import { patchSchema as mediaCollectionPatchSchema } from '../lib/mediaCollectionsValidation.js';
import { patchSchema as authorPatchSchema } from '../lib/authorValidation.js';
import { patchSchema as artistPatchSchema } from '../lib/artistValidation.js';
import { patchSchema as albumPatchSchema } from '../lib/albumValidation.js';
import { patchSchema as trackPatchSchema } from '../lib/trackValidation.js';
import { issuePatchSchema } from '../lib/pipeline/pipelineMediaValidation.js';
import { creativeDirectorProjectCreateSchema, creativeDirectorProjectUpdateSchema } from '../lib/creative/creativeDirectorValidation.js';
import { moodBoardUpdateSchema } from '../lib/moodBoardValidation.js';
import { writersRoomExerciseCreateSchema, writersRoomExerciseFinishSchema, writersRoomFolderCreateSchema, writersRoomWorkUpdateSchema } from '../lib/writersRoomValidation.js';
import { commissionFeedbackSchema, creativeCommissionUpdateSchema } from '../lib/creative/creativeCommissionValidation.js';
import { deckUpdateSchema } from '../lib/deckValidation.js';
import { storyboardUpdateSchema } from '../lib/storyboard/storyboardValidation.js';
import { sanitizeStoryboard } from '../lib/storyboard/storyboardRecord.js';
import { loomPatchSchema } from '../lib/fableLoom/fableLoomValidation.js';
import { musicVideoProjectUpdateSchema } from '../lib/musicVideo/routeValidation/project.js';
import { sanitizeSeries } from './pipeline/seriesSanitize.js';
import { buildProjectRecord as buildDirectorRecord } from './creativeDirector/projectsLogic.js';
import { buildProjectRecord as buildMusicVideoRecord } from './musicVideo/projects/projectRecordLogic.js';
import { EXERCISE_RESTORABLE, WORK_PATCHABLE_FIELDS } from './writersRoom/local.js';

const keys = (schema) => Object.keys(schema.shape);
const because = (reason, ...fields) => Object.fromEntries(fields.map((field) => [field, reason]));
const RECORD_KEYS = because('identity, clocks and tombstone are owned by the store and sync', 'id', 'createdAt', 'updatedAt', 'deleted', 'deletedAt');
const LOCAL_PIN = because('names a provider on this machine only; never synced', 'imageMode', 'imageModelId');

const deckWire = () => sanitizeRecordForWire('deck', {
  id: 'd-1', name: 'Deck', kind: 'tarot', universeId: null, description: '', styleNotes: '', influences: [],
  layoutPrompt: '', cardOrientation: 'portrait', cardOrientationPrompt: null, samples: [],
  imageMode: null, imageModelId: null, cardSize: { width: 1, height: 1 }, promptLlm: null,
  completion: {}, cards: [], createdAt: '2026-05-01T00:00:00Z', updatedAt: '2026-05-01T00:00:00Z',
});
const storyboardWire = () => sanitizeRecordForWire('storyboard', sanitizeStoryboard({ id: 'sb-1', name: 'Board' }));
const stamp = { now: '2026-05-01T00:00:00Z' };
const seriesWire = () => sanitizeRecordForWire('series', sanitizeSeries({ id: 'ser-1', name: 'Series' }));
const directorWire = () => sanitizeRecordForWire('creativeDirectorProject', buildDirectorRecord(
  {
    name: 'Short', workspace: 'video', aspectRatio: '16:9', quality: 'draft', modelId: 'example-model', targetDurationSeconds: 30,
    // Conditional keys: a record carries them only when they are set.
    storyboardId: 'sb-1', styleReferenceImages: [{ kind: 'image', filename: 'example.png' }],
  },
  { ...stamp, id: 'cd-1', collectionId: null },
));
const musicVideoWire = () => sanitizeRecordForWire('musicVideoProject',
  buildMusicVideoRecord({ name: 'Film' }, { ...stamp, id: 'mv-1', sourceFilm: { projectId: 'mv-0' } }));

// Fields later steps write onto a synced record, which no schema or new record shows.
const DIRECTOR_LATER = {
  ...because('render history and state of the Video cut', 'videoRoughCut', 'videoFinalCut', 'videoCutHistory', 'videoWorkRevision'),
  ...because('snapshot of the planning inputs, rebuilt from the sources', 'videoPlanningContext'),
  ...because('review decisions bound to the owner\'s cuts, made only on that machine', 'videoReview'),
};
const SERIES_LATER = because('state of one autopilot run, which a restore must not resume', 'autopilot');
const MUSIC_VIDEO_LATER = {
  ...because('derived from the song', 'midiTranscription', 'midiTranscriptionError'),
  ...because('counts and records song changes on each machine', 'audioRevision', 'audioTimingRevisions'),
  ...because('render history, review notes and exports', 'excerpts', 'revisions', 'autoReviews', 'dcpExports'),
  ...because('run state of one render', 'renderDependencies', 'renderingOn', 'renderPartialFilename', 'renderResume', 'renderAudioRevision'),
  ...because('import lineage and code trust, never rolled back', 'bundleImport', 'importedCodeInert'),
};

// kind -> what its update path accepts (schema, patch list or wire shape) and what it leaves out.
const KINDS = {
  universe: {
    accepts: keys(universePatchSchema),
    except: {
      ...LOCAL_PIN,
      ...because('per-machine style renders; never synced', 'styleImageRefs'),
      ...because('legacy prompt strings, folded into influences on write', 'stylePrompt', 'negativePrompt'),
      ...because('request flag, not a record field', 'replaceCategories'),
      ...because('provenance set when the universe is made', 'origin'),
      ...because('local-only sync opt-out', 'ephemeral'),
    },
  },
  series: {
    accepts: [...keys(seriesPatchSchema), ...Object.keys(seriesWire()), ...Object.keys(SERIES_LATER)],
    except: {
      ...RECORD_KEYS,
      ...SERIES_LATER,
      ...LOCAL_PIN,
      ...because('structural link to another record', 'universeId', 'writersRoomWorkId'),
      ...because('local-only sync opt-out', 'ephemeral'),
      ...because('pointer at a rendered cover', 'coverImage'),
      ...because('provenance of an imported series', 'origin'),
    },
  },
  mediaCollection: { accepts: keys(mediaCollectionPatchSchema), except: because('local-only provenance, never synced', 'source') },
  author: { accepts: keys(authorPatchSchema), except: {} },
  artist: { accepts: keys(artistPatchSchema), except: {} },
  album: { accepts: keys(albumPatchSchema), except: {} },
  track: { accepts: keys(trackPatchSchema), except: {} },
  issue: {
    accepts: keys(issuePatchSchema),
    except: {
      ...because('issue numbers are allocated by the series', 'number'),
      ...because('local-only sync opt-out', 'ephemeral'),
    },
  },
  creativeDirectorProject: {
    accepts: [...keys(creativeDirectorProjectUpdateSchema), ...keys(creativeDirectorProjectCreateSchema), ...Object.keys(directorWire()), ...Object.keys(DIRECTOR_LATER)],
    except: {
      ...RECORD_KEYS,
      ...DIRECTOR_LATER,
      ...because('fixed when the project is made', 'workspace', 'sourceIssueId', 'videoOwnerInstanceId', 'styleReferenceImages'),
      ...because('create-only input that becomes `cast`', 'catalogIngredientIds'),
      ...because('structural link to another record', 'storyboardId', 'collectionId', 'timelineProjectId'),
      ...because('points at or derives from a render output', 'finalVideoId', 'musicBed'),
      ...because('run state and render history', 'failureReason', 'runs', 'generateFirstPass'),
    },
  },
  moodBoard: { accepts: keys(moodBoardUpdateSchema), except: {} },
  writersRoomCharacters: { accepts: ['characters'], except: {} },
  writersRoomPlaces: { accepts: ['places'], except: {} },
  writersRoomObjects: { accepts: ['objects'], except: {} },
  writersRoomDraftBody: { accepts: ['body'], except: {} },
  writersRoomWork: { accepts: [...WORK_PATCHABLE_FIELDS, ...keys(writersRoomWorkUpdateSchema)], except: {} },
  writersRoomFolder: { accepts: keys(writersRoomFolderCreateSchema), except: {} },
  writersRoomExercise: {
    accepts: [...keys(writersRoomExerciseCreateSchema), ...keys(writersRoomExerciseFinishSchema), ...EXERCISE_RESTORABLE],
    except: {},
    // restoreExercise drops anything outside its own list.
    writes: EXERCISE_RESTORABLE,
  },
  commissionFeedback: { accepts: keys(commissionFeedbackSchema), except: because('identifies the run reacted to', 'runId') },
  creativeCommission: {
    accepts: keys(creativeCommissionUpdateSchema),
    except: because('arms or runs work on this machine only; never synced', 'enabled', 'schedule', 'assignment', 'dailySynth', 'sketchSet'),
  },
  deck: {
    accepts: [...keys(deckUpdateSchema), ...Object.keys(deckWire())],
    except: {
      ...RECORD_KEYS,
      ...LOCAL_PIN,
      ...because('per-user provider pick; never synced', 'promptLlm'),
      ...because('mints the card roster', 'kind'),
      ...because('cards restore with the deck row', 'cards'),
    },
  },
  storyboard: {
    accepts: [...keys(storyboardUpdateSchema), ...Object.keys(storyboardWire())],
    except: {
      ...RECORD_KEYS,
      ...because('per-user provider pick', 'plotLlm'),
      ...because('set when the board is made, never edited', 'source'),
    },
  },
  fableLoom: { accepts: keys(loomPatchSchema), except: because('structural link to another record', 'universeId', 'seriesId') },
  musicVideoProject: {
    accepts: [...keys(musicVideoProjectUpdateSchema), ...Object.keys(musicVideoWire()), ...Object.keys(MUSIC_VIDEO_LATER)],
    except: {
      ...RECORD_KEYS,
      ...MUSIC_VIDEO_LATER,
      ...because('request-only merge bases, not a record field', 'catalogDescriptionBases'),
      ...because('lineage, fixed when the version is made', 'version', 'parentProjectId', 'rootProjectId', 'sourceFilm'),
      ...because('points at a render output', 'renderHistoryId'),
      ...because('diagnostic of a render on this machine; never synced', 'renderError'),
      ...because('derived note of the last shot re-anchoring', 'lyricAnchorSync'),
    },
  },
};

describe('conflict journal restorable-field classification', () => {
  it.each(Object.keys(RESTORABLE_FIELDS))('lets one merge request name every restorable %s field', (kind) => {
    expect(resolveSchema.safeParse({ action: 'merge-fields', fields: RESTORABLE_FIELDS[kind] }).success).toBe(true);
  });

  it('names every companion field for the merge list', () => {
    const companions = Object.values(RESTORE_COMPANIONS).flatMap((byField) => Object.values(byField).flat());
    expect(companions.filter((field) => !RESTORE_COMPANION_LABELS[field])).toEqual([]);
  });

  it('covers every kind in RESTORABLE_FIELDS', () => {
    expect(Object.keys(KINDS).sort()).toEqual(Object.keys(RESTORABLE_FIELDS).sort());
  });

  it.each(Object.keys(KINDS))('classifies every %s field as restorable or a named exception', (kind) => {
    const { accepts, except, writes } = KINDS[kind];
    const restorable = new Set([...RESTORABLE_FIELDS[kind], ...Object.values(RESTORE_COMPANIONS[kind] || {}).flat()]);
    expect([...new Set(accepts)].filter((field) => !restorable.has(field) && !except[field])).toEqual([]);
    // A field is one or the other, and an exception nothing accepts is stale.
    expect(Object.keys(except).filter((field) => restorable.has(field))).toEqual([]);
    expect(Object.keys(except).filter((field) => !accepts.includes(field) && !RECORD_KEYS[field])).toEqual([]);
    if (writes) expect(RESTORABLE_FIELDS[kind].filter((field) => !writes.includes(field))).toEqual([]);
  });
});
