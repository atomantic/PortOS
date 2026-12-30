import { useCallback, useRef, useState } from 'react';
import { isTextOverLimit } from '../../ui/LimitedTextarea.jsx';
import { runwayCreativePreview } from '../../../services/apiRunwayCreative.js';
import { RUNWAY_CREATIVE_OPTIONS as OPTIONS } from './runwayCreativeConstants.js';

const PROMPT_LIMIT = 1000;
// Mirrors the server's gallery-filename and 16 MiB checks; the server re-reads each file's bytes.
const REFERENCE_NAME = /^[a-zA-Z0-9][a-zA-Z0-9_.-]*\.(?:png|jpe?g|webp)$/i;
const REFERENCE_MAX_BYTES = 16 * 1024 * 1024;
const REFERENCE_TASK_ID = /^[A-Za-z0-9_-]{8,120}$/;

function imageSettings(kind, choice, ratio, stills) {
  // Derived from the current model so a stale choice is never submitted after switching models.
  const ratios = kind === 'image' ? choice?.ratios ?? [] : [];
  const sentRatio = ratios.includes(ratio) ? ratio : '';
  const stillLimits = kind === 'image' ? choice?.references : null;
  const sentStills = stillLimits ? stills.slice(0, stillLimits.max) : [];
  const tooFewStills = sentStills.length > 0 && sentStills.length < stillLimits.min;
  return { ratios, sentRatio, stillLimits, sentStills, tooFewStills };
}

function videoSettings(kind, choice, { startFrame, endFrame, videoRatio, resolution, duration, audio }) {
  // Video settings follow the selected model's advertised controls, so a stale choice is never submitted after switching models.
  const frameLimits = kind === 'video' ? choice?.frames : null;
  const sentStart = frameLimits ? startFrame : null;
  const sentEnd = frameLimits?.end && sentStart ? endFrame : null;
  const defaultRatio = choice?.defaults?.ratio;
  const defaultResolution = choice?.defaults?.resolution;
  const defaultDuration = choice?.defaults?.duration;
  const clipRatios = kind === 'video' ? sentStart ? frameLimits.ratios : choice?.ratios ?? [] : [];
  // Frames need a ratio the model lists for image-to-video, so prefer the catalog default when offered rather than a literal fallback.
  const sentVideoRatio = clipRatios.includes(videoRatio) ? videoRatio : sentStart ? clipRatios.find(value => value === defaultRatio) ?? clipRatios[0] ?? '' : '';
  const clipResolutions = kind === 'video' ? choice?.resolutions ?? [] : [];
  const sentResolution = clipResolutions.some(item => item.value === resolution) ? resolution : '';
  const clipDurations = (sentResolution ? clipResolutions.find(item => item.value === sentResolution)?.durations : choice?.durations) ?? [];
  const sentDuration = clipDurations.includes(Number(duration)) ? Number(duration) : undefined;
  const sentAudio = kind === 'video' && !!choice?.audio && audio;
  return {
    frameLimits, sentStart, sentEnd, defaultRatio, defaultResolution, defaultDuration,
    clipRatios, sentVideoRatio, clipResolutions, sentResolution, clipDurations, sentDuration, sentAudio,
  };
}

function audioSettings(choice, referenceFile, referenceTaskId) {
  const reference = choice?.videoReference;
  const maxVideoBytes = reference?.maxBytes ?? 128 * 1024 * 1024;
  const videoFile = reference?.localUpload ? referenceFile : null;
  const referenceId = reference && !reference.taskUnavailable && !videoFile ? referenceTaskId.trim() : '';
  const soundtrack = !!(referenceId || videoFile);
  const invalidFile = Boolean(videoFile && (!/\.mp4$/i.test(videoFile.name) || videoFile.size === 0 || videoFile.size > maxVideoBytes));
  const invalidReferenceId = Boolean(referenceId && !REFERENCE_TASK_ID.test(referenceId));
  return { reference, videoFile, maxVideoBytes, referenceId, soundtrack, invalidFile, invalidReferenceId };
}

function requestInput({ kind, selected, prompt, referenceId, image, video }) {
  const input = { kind, model: selected, prompt: prompt.trim() };
  if (referenceId) input.referenceTaskId = referenceId;
  if (image.sentRatio) input.ratio = image.sentRatio;
  if (image.sentStills.length) input.referenceImages = image.sentStills.map(still => still.filename);
  if (video.sentVideoRatio) input.ratio = video.sentVideoRatio;
  if (video.sentResolution) input.resolution = video.sentResolution;
  if (video.sentDuration) input.duration = video.sentDuration;
  if (video.sentAudio) input.audio = true;
  if (video.sentStart) input.startFrame = video.sentStart.filename;
  if (video.sentEnd) input.endFrame = video.sentEnd.filename;
  return input;
}

export default function useRunwayCreativeForm({ connected, models, act }) {
  const [kind, setKind] = useState('video');
  const [model, setModel] = useState('');
  const [prompt, setPrompt] = useState('');
  const [referenceTaskId, setReferenceTaskId] = useState('');
  const [referenceFile, setReferenceFile] = useState(null);
  const [ratio, setRatio] = useState('');
  const [stills, setStills] = useState([]);
  const [pickerTarget, setPickerTarget] = useState(null);
  const [videoRatio, setVideoRatio] = useState('');
  const [resolution, setResolution] = useState('');
  const [duration, setDuration] = useState('');
  const [audio, setAudio] = useState(false);
  const [startFrame, setStartFrame] = useState(null);
  const [endFrame, setEndFrame] = useState(null);
  const [preview, setPreview] = useState(null);
  const [stillError, setStillError] = useState(null);
  const videoInputRef = useRef(null);

  const clearReferenceFile = useCallback(() => {
    setReferenceFile(null);
    if (videoInputRef.current) videoInputRef.current.value = '';
  }, []);

  const choices = kind === 'audio'
    ? (models?.audio ?? []).filter(item => !item.source)
    : models?.[kind] ?? [];
  const selected = choices.some(({ id }) => id === model) ? model : choices[0]?.id ?? '';
  const choice = choices.find(item => item.id === selected);
  const promptLimit = choice?.promptLimit ?? PROMPT_LIMIT;
  const image = imageSettings(kind, choice, ratio, stills);
  const video = videoSettings(kind, choice, { startFrame, endFrame, videoRatio, resolution, duration, audio });
  const referenceSettings = audioSettings(choice, referenceFile, referenceTaskId);
  const { reference, videoFile, invalidFile, invalidReferenceId, referenceId, soundtrack } = referenceSettings;
  const { sentStills, tooFewStills } = image;
  const { sentStart } = video;
  const input = requestInput({ kind, selected, prompt, referenceId, image, video });
  const previewInput = videoFile ? { ...input, uploadedReference: true } : input;
  const requestKey = JSON.stringify(previewInput);
  const addStill = (item) => {
    setStillError(null);
    if (!REFERENCE_NAME.test(item.filename ?? '') || (item.fileSizeBytes ?? 0) > REFERENCE_MAX_BYTES) {
      setStillError('Choose a PNG, JPEG or WebP gallery still up to 16 MiB.');
      return;
    }
    const picked = { filename: item.filename, thumbnailUrl: item.thumbnailUrl };
    if (pickerTarget === 'start') {
      setStartFrame(picked);
      if (endFrame?.filename === picked.filename) setEndFrame(null);
    } else if (pickerTarget === 'end') {
      if (sentStart?.filename === picked.filename) setStillError('Choose a different still for the end frame.');
      else setEndFrame(picked);
    } else if (stills.some(still => still.filename === item.filename)) {
      setStillError('That still is already a reference.');
    } else setStills([...sentStills, picked]);
  };
  const clearStartFrame = () => {
    setStartFrame(null);
    setEndFrame(null);
  };
  const moveStill = (index, offset) => {
    const next = [...sentStills];
    [next[index], next[index + offset]] = [next[index + offset], next[index]];
    setStills(next);
  };
  const canGenerate = !!connected && !!selected && !!prompt.trim() && !tooFewStills
    && !invalidFile && !invalidReferenceId && !isTextOverLimit(prompt, promptLimit);

  const hydrateForm = useCallback((form) => {
    setKind(form.kind);
    setModel(form.model);
    setPrompt(form.prompt);
    setRatio(form.ratio);
    setVideoRatio(form.videoRatio);
    setResolution(form.resolution);
    setDuration(form.duration);
    setAudio(form.audio);
    setStartFrame(form.startFrame);
    setEndFrame(form.endFrame);
    setStills(form.stills);
    setReferenceTaskId('');
    setReferenceFile(null);
    if (videoInputRef.current) videoInputRef.current.value = '';
    setStillError(null);
  }, []);
  const showPreview = () => act('preview', async () => {
    setPreview({ key: requestKey, ...await runwayCreativePreview(previewInput, OPTIONS) });
  });

  return {
    kind, setKind, selected, setModel, choices, choice, prompt, setPrompt, promptLimit,
    soundtrack, canGenerate, input, videoFile,
    hydrateForm, showPreview, preview: connected && preview?.key === requestKey ? preview : null,
    picker: { open: pickerTarget !== null, onClose: () => setPickerTarget(null), onSelect: addStill },
    imageFields: {
      ...image, choice, setRatio, stillError, moveStill, chooseStill: () => setPickerTarget('still'),
      removeStill: (index) => setStills(sentStills.filter((_, i) => i !== index)),
    },
    videoFields: {
      ...video, choice, stillError, openPicker: setPickerTarget, clearStartFrame, setEndFrame,
      setVideoRatio, setResolution, setDuration, setAudio,
    },
    audioFields: reference
      ? { ...referenceSettings, referenceTaskId, setReferenceTaskId, setReferenceFile, clearReferenceFile, videoInputRef }
      : null,
  };
}
