// What a director does with the takes and notes of the open shot. Each action edits the script; some save a file to the gallery first.

import { useRef, useState } from 'react';
import { approveFilmTake, filmScript, hasUsableFilmClip, insertFilmNote, insertFilmTake, isRejectedFilmTake, moveFilmTakeFirst, rejectFilmTakes, removeFilmNote, removeFilmTake, setFilmStartStill, setFilmTakeNote, setFilmTakeReview } from '../../../lib/filmScript.js';
import useMounted from '../../../hooks/useMounted.js';
import { trimVideo, uploadGalleryImage, uploadGalleryVideo } from '../../../services/apiImageVideo.js';
import { createFilmHandoffFrame } from '../../../services/apiFilm.js';
import { publishFilmShot } from '../../../services/apiCodeAnimation.js';
import toast from '../../ui/Toast';
import useFilmTakeDelete from '../useFilmTakeDelete.js';

/**
 * The take actions of the open `shot`, with `keeping` while a take is uploaded, trimmed or saved from its 3D shot and `handingOff` while the previous
 * shot's last frame is made. `choices` are the takes the Stage offers now, and `setTakes` changes the ones tried but not saved.
 */
export default function useFilmTakeActions({
  workId, activeDraftId, body, bodyRef, shot, choices, disabled, dirty, autosaving, finishing, playback, setTakes, setStage3d,
  onChange, onDropDeleted, posterFile, onSetPoster, showRecoveryError, recoveryActionFor,
}) {
  const [keeping, setKeeping] = useState(false);
  const [handingOff, setHandingOff] = useState(false);
  const mounted = useMounted();
  const liveRef = useRef(null);
  liveRef.current = { workId, activeDraftId, finishing };
  const changeTakes = (list) => {
    if (!shot) return;
    playback.preview(shot.startSec);
    setTakes((prev) => ({ ...prev, [shot.sceneId]: list }));
  };
  // A local file is tried on the Stage; a saved take goes into the cut, which is what approving it does.
  const choose = (item) => {
    if (item.file) changeTakes([item, ...choices.filter(other => other !== item)]);
    else reviewTake(item, 'approved');
    setStage3d(false);
  };
  const onTryFiles = (event) => {
    const files = Array.from(event.target.files, (file) => ({ file, name: file.name, video: file.type.startsWith('video/') }));
    if (files.length) changeTakes([...files, ...choices]);
  };
  // The start still of the shot's clips; the take in the cut stays.
  const setStartFrame = (saved) => {
    const next = setFilmStartStill(body, shot.sceneId, saved.filename);
    if (next !== body) onChange(next, 'Use as start frame');
  };
  // Upload a local audition into the gallery, then list it in the shot's TAKE notes under its original name.
  const keepTake = async (item) => {
    if (!item.file || !shot || keeping || disabled) return;
    const { sceneId } = shot;
    const startFence = { expectedBody: bodyRef.current, expectedWorkId: workId, expectedDraftId: activeDraftId };
    setKeeping(true);
    const saved = await (item.video
      ? uploadGalleryVideo(item.file, item.file.name, { silent: true })
      : uploadGalleryImage(item.file, { silent: true })
    ).catch((err) => { if (mounted.current) toast.error(`Could not keep ${item.name}: ${err.message}`); return null; });
    if (!mounted.current) return;
    setKeeping(false);
    if (!saved) return;
    // The gallery owns the bytes now; the script may have moved on while they uploaded.
    const next = saved.filename ? insertFilmTake(bodyRef.current, sceneId, saved.filename, item.name) : bodyRef.current;
    const listed = filmScript(next).scenes.find((scene) => scene.sceneId === sceneId)?.takes.some((t) => t.filename === saved.filename);
    if (!listed) {
      showRecoveryError(
        `${item.name} is saved in the gallery, but shot ${sceneId} changed before it could be attached.`,
        recoveryActionFor(sceneId, startFence),
      );
      return;
    }
    if (next !== bodyRef.current) onChange(next, 'Keep take');
    setTakes((prev) => ({ ...prev, [sceneId]: (prev[sceneId] || []).map((entry) => (
      entry === item ? { name: item.name, video: item.video, src: `/data/${item.video ? 'videos' : 'images'}/${saved.filename}` } : entry
    )) }));
    toast.success('Take added to the script.');
    return saved.filename;
  };
  // Once `lead` is moved into the cut, the Stage follows the script again; only files tried from this computer stay listed.
  const clearTriedTakes = (sceneId, lead) => setTakes((prev) => {
    if (!prev[sceneId]?.length) return prev;
    const files = prev[sceneId].filter((item) => item.file);
    return { ...prev, [sceneId]: files.length ? [lead, ...files] : [] };
  });
  // A trimmed copy of a saved clip (the server writes a new gallery video) is listed as a take of the open shot and made its default.
  const trimTake = async (item, range) => {
    if (!shot || keeping || disabled || !item.filename) return;
    // The trim moves the clip start at once, which Discard could not take back from a script that waits for Save.
    if (dirty && !autosaving) {
      toast.error('Save the script before trimming a clip.');
      return;
    }
    const { sceneId } = shot;
    const startFence = { expectedBody: bodyRef.current, expectedWorkId: workId, expectedDraftId: activeDraftId };
    setKeeping(true);
    const id = item.filename.replace(/\.[^.]+$/, '');
    const saved = await trimVideo(id, range, { silent: true })
      .catch((err) => { if (mounted.current) toast.error(`Could not trim ${item.name}: ${err.message}`); return null; });
    if (!mounted.current) return;
    setKeeping(false);
    const filename = saved?.video?.filename;
    if (!filename) return;
    const live = liveRef.current;
    const settings = finishing.shots[sceneId];
    const latest = live.finishing.shots[sceneId];
    const unchanged = live.workId === workId && live.activeDraftId === activeDraftId && bodyRef.current === startFence.expectedBody
      && settings?.clipStartSec === latest?.clipStartSec && settings?.speedFps === latest?.speedFps;
    const added = unchanged ? insertFilmTake(bodyRef.current, sceneId, filename, 'Trimmed') : bodyRef.current;
    const next = added !== bodyRef.current ? moveFilmTakeFirst(added, sceneId, filename) : null;
    const trimmed = next && filmScript(next).scenes.find(scene => scene.sceneId === sceneId)?.takes[0];
    if (trimmed?.filename !== filename) {
      showRecoveryError(
        `The trimmed clip is saved in the gallery, but shot ${sceneId} changed before it could be attached.`,
        recoveryActionFor(sceneId, startFence),
      );
      return;
    }
    // The source in-point is already frame zero of the copy. A suggested end-only travel trim keeps its in-point.
    const started = range.startSec > 0 && settings?.clipStartSec > 0 ? { finishing: live.finishing.patchShotWithScript(sceneId, { clipStartSec: 0 }) } : undefined;
    onChange(next, 'Trim take', { settings: started });
    clearTriedTakes(sceneId, trimmed);
    toast.success('Trimmed clip is now in the cut.');
    return trimmed;
  };
  // The 3D shot of a clip has a newer final: that render joins the takes and plays in the cut. The old take and the shot's settings stay.
  const takeNewRender = async (source) => {
    if (!shot || keeping || disabled) return;
    const { sceneId } = shot;
    const startFence = { expectedBody: bodyRef.current, expectedWorkId: workId, expectedDraftId: activeDraftId };
    setKeeping(true);
    const saved = await publishFilmShot(source.projectId, source.shotId, { silent: true })
      .catch((err) => { if (mounted.current) toast.error(`Could not use the new render: ${err.message}`); return null; });
    if (!mounted.current) return;
    setKeeping(false);
    if (!saved) return;
    const live = liveRef.current;
    const takeIn = (text) => filmScript(text).scenes.find((scene) => scene.sceneId === sceneId)?.takes.find((item) => item.filename === saved.filename);
    let next = live.workId === workId && live.activeDraftId === activeDraftId ? insertFilmTake(bodyRef.current, sceneId, saved.filename, 'New 3D render') : '';
    const listed = takeIn(next);
    if (!listed) {
      showRecoveryError(
        `The new render is saved in Media History, but shot ${sceneId} changed before it could be attached.`,
        recoveryActionFor(sceneId, startFence),
      );
      return;
    }
    if (listed.review === 'rejected') next = setFilmTakeReview(next, listed, null) ?? next;
    next = moveFilmTakeFirst(next, sceneId, saved.filename);
    if (next !== bodyRef.current) onChange(next, 'Use the new render');
    clearTriedTakes(sceneId, takeIn(next));
    toast.success('The new render is now in the cut.');
  };
  // A storyboard picture, or a gallery picture or clip, becomes a take of the open shot.
  const addGalleryTake = (filename, label = 'Storyboard') => {
    if (!shot) return;
    const next = insertFilmTake(bodyRef.current, shot.sceneId, filename, label);
    if (next === bodyRef.current) {
      const current = filmScript(bodyRef.current).scenes.find((item) => item.sceneId === shot.sceneId);
      showRecoveryError(
        current?.estimated
          ? `Name shot ${shot.sceneId} before attaching takes to it.`
          : `Shot ${shot.sceneId} already uses ${filename}, or could not be found in the script.`,
        recoveryActionFor(shot.sceneId),
      );
      return;
    }
    onChange(next, 'Add take');
    toast.success('Take added to the script.');
  };
  // The last picture the cut shows of the previous shot (a still, or a clip frame the server extracts) becomes a still take of the open shot.
  const startFromPrevious = async () => {
    if (!shot || handingOff || disabled) return;
    const { sceneId } = shot;
    const startFence = { expectedBody: bodyRef.current, expectedWorkId: workId, expectedDraftId: activeDraftId };
    setHandingOff(true);
    const frame = await createFilmHandoffFrame(workId, sceneId, { silent: true })
      .catch((err) => { if (mounted.current) toast.error(`Could not start ${sceneId} from the previous shot: ${err.message}`); return null; });
    if (!mounted.current) return;
    setHandingOff(false);
    if (!frame) return;
    const added = insertFilmTake(bodyRef.current, sceneId, frame.filename, 'From previous shot');
    const current = filmScript(added).scenes.find((scene) => scene.sceneId === sceneId);
    if (!current?.takes.some((t) => t.filename === frame.filename)) {
      showRecoveryError(
        `The frame is saved in the gallery, but shot ${sceneId} changed before it could be attached.`,
        recoveryActionFor(sceneId, startFence),
      );
      return;
    }
    // A shot with no clip yet shows this still, so make it the one its clip starts from; a shot with a clip keeps showing that clip.
    const next = hasUsableFilmClip(current) ? added : moveFilmTakeFirst(added, sceneId, frame.filename);
    if (next !== bodyRef.current) onChange(next, 'Start from previous shot');
    if (!hasUsableFilmClip(current)) clearTriedTakes(sceneId, filmScript(next).scenes.find((scene) => scene.sceneId === sceneId).takes[0]);
    toast.success('Frame added to the script.');
  };
  // Approving a take also puts it in the cut. The Stage then follows the script again, so undoing it shows the earlier take.
  const putInCut = (scriptBody, target, saved) => {
    const next = approveFilmTake(scriptBody, target, saved);
    if (next === null || next === body) return;
    clearTriedTakes(target.sceneId, saved);
    onChange(next, 'Approved and in the cut');
  };
  const reviewTake = (saved, review, reasons) => {
    if (review === 'approved') return putInCut(body, shot, saved);
    const next = setFilmTakeReview(body, saved, review, reasons);
    if (next === null || next === body) return;
    onChange(next, saved.rehearsal ? 'Take the rehearsal out of the cut' : review === 'rejected' ? (reasons ? 'Change why a take is rejected' : 'Reject take') : 'Clear take review');
  };
  // Inserting and selecting a new TAKE is one undoable draft edit. Approval needs the new note's span.
  const placeIngredient = ({ filename, name }) => {
    const text = insertFilmTake(body, shot.sceneId, filename, name);
    const target = text === body ? shot : filmScript(text).scenes.find(scene => scene.sceneId === shot.sceneId);
    const saved = target?.takes.find(item => item.filename === filename);
    if (!saved || isRejectedFilmTake(saved)) {
      toast.error('Could not use this ingredient. Check the shot’s takes in the inspector.');
      return;
    }
    playback.preview(target.startSec);
    setStage3d(false);
    putInCut(text, target, saved);
  };
  const noteTake = (saved, note) => {
    const next = setFilmTakeNote(body, saved, note ?? '');
    if (next === null) {
      toast.error('The take note changed. Select the take again to add your note.');
      return;
    }
    if (next !== body) onChange(next, 'Take note');
  };
  const rejectTakes = (saved) => {
    const next = rejectFilmTakes(body, saved);
    if (next !== body) onChange(next, 'Reject unused takes');
  };
  // Notes are script lines, so adding or finishing one is a normal script edit.
  const addNote = (text) => {
    if (!shot) return;
    const next = insertFilmNote(bodyRef.current, shot.sceneId, text);
    if (next === bodyRef.current) {
      toast.error(`Could not add a note to shot ${shot.sceneId}. Add it in Script.`);
      return;
    }
    onChange(next, 'Add note');
  };
  const doneNote = (note) => {
    const next = removeFilmNote(bodyRef.current, note);
    if (next === null) {
      toast.error('The note changed. Select the shot again to finish it.');
      return;
    }
    onChange(next, 'Finish note');
  };
  const removeTake = (saved) => {
    const next = removeFilmTake(body, saved);
    if (next === null) {
      toast.error('The take note changed. Select the take again to remove it.');
      return;
    }
    onChange(next, 'Remove take');
    setTakes(prev => ({
      ...prev, [shot.sceneId]: (prev[shot.sceneId] ?? []).filter(item => item.src !== saved.src),
    }));
  };
  const deleteTake = useFilmTakeDelete({ body, onDropDeleted, setTakes, posterFile, onSetPoster });
  return {
    keeping, handingOff, changeTakes, choose, onTryFiles, setStartFrame, keepTake, trimTake, takeNewRender, addGalleryTake, startFromPrevious,
    reviewTake, placeIngredient, noteTake, rejectTakes, addNote, doneNote, removeTake, deleteTake,
  };
}
