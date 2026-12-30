// Film "Test this shot first" (#25125): the shared panel bound to this work. A clip test needs a renderer, so the
// renderer pickers sit beside the shot; a layout test renders a still and ignores them.

import { useMemo, useState } from 'react';
import FilmClipRenderer, { useFilmClipRenderer } from '../render/FilmClipRenderer.jsx';
import { listFilmShotTests, previewFilmShotTest, recordFilmShotTest, submitFilmShotTest, suggestFilmShotTest } from '../../../services/apiFilm';
import ShotTestPanel from '../../shotTest/ShotTestPanel.jsx';

/** `scenes` are the plan's shots, `revision` the saved draft `{ id, contentHash }`, `blocked` why testing is unavailable. */
export default function FilmShotTests({ workId, revision, scenes, blocked }) {
  const [requested, setRequested] = useState(false);
  const target = useFilmClipRenderer(requested);
  const { lane, model } = target;
  const base = useMemo(() => (revision?.id && revision.contentHash ? {
    draftVersionId: revision.id, expectedContentHash: revision.contentHash,
    expectedFinishingRevision: revision.finishing?.revision ?? null,
    ...(lane ? { lane } : {}), ...(lane && model ? { model } : {}),
  } : null), [revision?.id, revision?.contentHash, revision?.finishing?.revision, lane, model]);
  const api = useMemo(() => base && {
    list: () => listFilmShotTests(workId, base, { silent: true }),
    suggest: (body) => suggestFilmShotTest(workId, { draftVersionId: body.draftVersionId, expectedContentHash: body.expectedContentHash }, { silent: true }),
    preview: (body) => previewFilmShotTest(workId, body, { silent: true }),
    submit: (body) => submitFilmShotTest(workId, body, { silent: true }),
    record: (testId, body) => recordFilmShotTest(workId, testId, body, { silent: true }),
  }, [workId, base]);
  const shots = useMemo(() => scenes.map((shot) => ({
    id: shot.sceneId, label: `${shot.sceneId} · ${shot.direction || shot.heading || ''}`.trim(),
    takes: shot.takes.map((take) => ({ value: take.filename, label: take.filename })),
  })), [scenes]);
  const controls = <FilmClipRenderer target={target} label="Clip renderer" />;
  if (!api) return null;
  return <ShotTestPanel shots={shots} api={api} shotField="shotId" base={base} blocked={blocked} controls={controls}
    onOpen={() => setRequested(true)} acceptUnpriced batchField="batchShotIds" />;
}
