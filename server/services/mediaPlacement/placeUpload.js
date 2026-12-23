/**
 * Put a just-uploaded gallery file on a Music Video or Film shot as a take.
 *
 * The file is already saved when this runs, so a placement that fails is reported in
 * `placement.error` instead of failing the upload: the caller never sends the file twice.
 */

async function placeOnMusicVideo({ projectId, sceneId, use }, { kind, assetId, originalName, provider, prompt }) {
  const { appendSceneTakes, selectSceneTake } = await import('../musicVideo/projects/projectBoardEdits.js');
  // `autoSelect: false` keeps an empty slot empty unless the caller asked for the take to be used.
  const { appended: [take] } = await appendSceneTakes(projectId, sceneId, [{
    kind, assetId, source: 'imported', provider: provider ?? null, originalName, prompt: prompt ?? null, autoSelect: false,
  }]);
  if (!use) return { take: { ...take, selected: false }, placement: { placed: true } };
  // The take is filed by now: a refused selection keeps it in the answer.
  return selectSceneTake(projectId, sceneId, take.takeId).then(
    () => ({ take: { ...take, selected: true }, placement: { placed: true } }),
    (err) => ({ take: { ...take, selected: false }, ...failed(`Added the take, but could not select it: ${err.message}`, err) }),
  );
}

async function placeOnFilm({ workId, draftId, shotId, use }, { kind, filename, model }) {
  const [{ editDescendantDraftBody }, { filmScript, filmTakeLabel, insertFilmTake, moveFilmTakeFirst }] = await Promise.all([
    import('../writersRoom/drafts.js'),
    import('../../lib/film/filmScript.js'),
  ]);
  const shotsIn = (body) => filmScript(body).scenes.filter((shot) => shot.sceneId === shotId);
  const result = await editDescendantDraftBody(workId, draftId, (body) => {
    const next = insertFilmTake(body, shotId, filename, filmTakeLabel(shotsIn(body)[0], { kind, modelId: model }));
    return use && next !== body ? moveFilmTakeFirst(next, shotId, filename) : next;
  });
  if (result.status === 'inactive') return failed('That draft is not the active version or an ancestor of it; the script was not changed.');
  if (result.status !== 'saved') return failed(`Shot "${shotId}" is not exactly one [[SHOT]] in the active script; the script was not changed.`);
  const [shot] = shotsIn(result.body);
  const { label } = shot.takes.find((take) => take.filename === filename);
  return {
    take: { filename, label, shotId, workId, draftId: result.manifest.activeDraftVersionId, selected: shot.takes[0].filename === filename },
    placement: { placed: true },
  };
}

function failed(message, err) {
  const log = err && !(err.status < 500) ? console.error : console.log;
  log(`🎞️ upload not placed: ${message}`);
  return { placement: { placed: false, error: message, ...(err?.code ? { code: err.code } : {}) } };
}

/**
 * The upload response: `item` alone without a target, else `item` with `placement` and, when filed, `take`.
 * `media` is `{ kind: 'image'|'video', assetId, filename, originalName, prompt, model, provider }`.
 */
export async function placeUpload(item, target, media) {
  if (!target) return item;
  const place = target.kind === 'film' ? placeOnFilm : placeOnMusicVideo;
  const outcome = await place(target, media).catch((err) => failed(err.message, err));
  return { ...item, ...outcome };
}
