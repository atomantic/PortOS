// Music Video "Test this shot first" (#25125): the shared panel bound to this project. The clip renderer is the
// project's own video setting, so the test is priced and routed exactly as the shot's footage would be.

import { useMemo } from 'react';
import {
  listMusicVideoShotTests, previewMusicVideoShotTest, recordMusicVideoShotTest, submitMusicVideoShotTest, suggestMusicVideoShotTest,
} from '../../../services/apiMusicVideoScenes';
import ShotTestPanel from '../../shotTest/ShotTestPanel.jsx';

const NO_BASE = Object.freeze({});

export default function MusicVideoShotTests({ projectId, scenes, blocked = null }) {
  const api = useMemo(() => ({
    list: () => listMusicVideoShotTests(projectId, { silent: true }),
    suggest: () => suggestMusicVideoShotTest(projectId, {}, { silent: true }),
    preview: (body) => previewMusicVideoShotTest(projectId, body, { silent: true }),
    submit: (body) => submitMusicVideoShotTest(projectId, body, { silent: true }),
    record: (testId, body) => recordMusicVideoShotTest(projectId, testId, body, { silent: true }),
  }), [projectId]);
  const shots = useMemo(() => scenes.map((scene) => ({
    id: scene.sceneId, label: `${scene.label || scene.sceneId}`,
    takes: (scene.takes || []).map((take) => ({ value: take.assetId, label: `${take.kind} · ${take.assetId}` })),
  })), [scenes]);
  return <ShotTestPanel shots={shots} api={api} shotField="sceneId" base={NO_BASE} blocked={blocked} batchField="batchSceneIds" />;
}
