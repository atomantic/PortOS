// Film "Test this shot first" (#25125): the shared panel bound to this work. A clip test needs a renderer, so the
// renderer pickers sit beside the shot; a layout test renders a still and ignores them.

import { useEffect, useMemo, useState } from 'react';
import { filmClipLaneOptions, filmClipModelOptions } from '../../../lib/filmClipLanes.js';
import { listVideoModels } from '../../../services/apiImageVideo';
import { listFilmShotTests, previewFilmShotTest, recordFilmShotTest, submitFilmShotTest, suggestFilmShotTest } from '../../../services/apiFilm';
import ShotTestPanel from '../../shotTest/ShotTestPanel.jsx';

const FIELD = 'min-w-0 max-w-full rounded border border-port-border bg-port-bg px-2 py-1 text-xs text-port-text pointer-coarse:min-h-11';
const LANES = filmClipLaneOptions();

/** `scenes` are the plan's shots, `revision` the saved draft `{ id, contentHash }`, `blocked` why testing is unavailable. */
export default function FilmShotTests({ workId, revision, scenes, blocked }) {
  const [lane, setLane] = useState('');
  const [model, setModel] = useState('');
  const [localModels, setLocalModels] = useState([]);
  useEffect(() => {
    if (lane !== 'local') return undefined;
    let current = true;
    listVideoModels({ silent: true }).then((models) => { if (current) setLocalModels(models); }).catch(() => { if (current) setLocalModels([]); });
    return () => { current = false; };
  }, [lane]);
  const modelOptions = useMemo(() => filmClipModelOptions(lane, localModels), [lane, localModels]);
  const base = useMemo(() => (revision?.id && revision.contentHash ? {
    draftVersionId: revision.id, expectedContentHash: revision.contentHash,
    ...(lane ? { lane } : {}), ...(lane && modelOptions && model ? { model } : {}),
  } : null), [revision?.id, revision?.contentHash, lane, model, modelOptions]);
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
  const controls = (
    <>
      <label className="flex items-center gap-1">Clip renderer
        <select className={FIELD} value={lane} onChange={(event) => { setLane(event.target.value); setModel(''); }}>
          <option value="">Choose…</option>
          {LANES.map((option) => <option key={option.id} value={option.id}>{option.label}</option>)}
        </select>
      </label>
      {modelOptions && (
        <label className="flex items-center gap-1">Model
          <select className={FIELD} value={model} onChange={(event) => setModel(event.target.value)}>
            <option value="">Choose…</option>
            {modelOptions.map((option) => <option key={option.id} value={option.id}>{option.label}</option>)}
          </select>
        </label>
      )}
    </>
  );
  if (!api) return null;
  return <ShotTestPanel shots={shots} api={api} shotField="shotId" base={base} blocked={blocked} controls={controls} acceptUnpriced batchField="batchShotIds" />;
}
