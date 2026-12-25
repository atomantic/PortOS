// Own a non-destructive sample session above the dock so playback and draft settings survive panel moves.

import { useEffect, useRef, useState } from 'react';
import { NEUTRAL_VOICE, MAX_SAMPLE_SECONDS } from '../../../../../server/lib/voice/sampleControls.js';
import { addSampleOutput, createSampleVoice, deleteSampleOutput, deleteVoiceProfile, renderStudioBase } from '../../../services/apiVoice';
import useMounted from '../../../hooks/useMounted';
import useUnsavedChangesGuard from '../../../hooks/useUnsavedChangesGuard';
import useMicTake from '../../music/useMicTake';
import { arrayBufferToBase64 } from '../../../lib/audioRecorder';
import { decodeSample, loadSample, sampleWav } from './sampleAudio';
import useVoiceRender from './useVoiceRender';

const MIC = { echoCancellation: false, noiseSuppression: false, autoGainControl: false };
const options = { silent: true };

function createInitialDraft(initialGenerator, reference) {
  return {
    open: Boolean(initialGenerator && !reference),
    engine: initialGenerator?.engine,
    choice: initialGenerator?.voice ?? '',
    text: initialGenerator?.text ?? 'I thought I knew this place. Then I heard the river calling my name.',
    instructions: initialGenerator?.instructions ?? '',
    seed: initialGenerator?.seed ?? 42,
  };
}

function useBaseTake(reference, initial, initialGenerator, sessionKey) {
  const mounted = useMounted();
  const [recording, setRecording] = useState(null);
  const [draft, setDraft] = useState(() => createInitialDraft(initialGenerator, reference));
  const patch = fields => setDraft(current => ({ ...current, ...fields }));
  const [generator, setGenerator] = useState(initialGenerator);
  const [name, setName] = useState(reference?.label || '');
  const [range, setRange] = useState({ start: 0, end: 0 });
  const [busy, setBusy] = useState('');
  const [error, setError] = useState('');
  const [attempt, setAttempt] = useState(0);
  const prevSessionKey = useRef(sessionKey);
  useEffect(() => {
    if (prevSessionKey.current === sessionKey) return;
    prevSessionKey.current = sessionKey;
    setRecording(null);
    setDraft(createInitialDraft(initialGenerator, reference));
    setGenerator(initialGenerator);
    setName(reference?.label || '');
    setRange({ start: 0, end: 0 });
    setBusy('');
    setError('');
    setAttempt(0);
  }, [sessionKey, initialGenerator, reference]);
  const referenceId = reference?.id;
  useEffect(() => {
    if (!referenceId) return undefined;
    const controller = new AbortController();
    setBusy('Opening recording…');
    setError('');
    loadSample(reference, controller.signal).then(data => {
      if (controller.signal.aborted) return;
      setRecording(data);
      setRange({ start: initial?.start ?? 0, end: initial?.end ?? data.samples.length });
    }).catch(err => {
      if (!controller.signal.aborted) setError(err.message);
    }).finally(() => { if (!controller.signal.aborted) setBusy(''); });
    // The base is immutable. Output invalidations must not reset a local selection.
    return () => controller.abort();
  }, [referenceId, attempt, sessionKey]);

  const accept = async (blob, label, recipe) => {
    const data = await decodeSample(blob);
    if (!mounted.current) return;
    setRecording(data);
    setName(label.slice(0, 160));
    setRange({ start: 0, end: data.samples.length });
    setGenerator(recipe);
    setError('');
  };
  const mic = useMicTake({ constraints: MIC, maxMs: (MAX_SAMPLE_SECONDS - 0.5) * 1000,
    save: ({ blob }) => accept(blob, 'Microphone take') });
  const lock = useRef(false);
  const importTake = async (file, recipe) => {
    if (lock.current || mic.unsaved || mic.opening) return;
    lock.current = true;
    setBusy(recipe ? 'Generating base voice…' : 'Decoding recording…');
    setError('');
    try {
      const blob = file || new Blob([await renderStudioBase(recipe, options)], { type: 'audio/wav' });
      if (mounted.current) await accept(blob, file ? file.name.replace(/\.[^.]+$/, '') : recipe.voice || 'AuK voice', recipe);
    } catch (err) {
      if (mounted.current) setError(err.message);
    } finally {
      lock.current = false;
      if (mounted.current) setBusy('');
    }
  };
  return { ...recording, generator, name, setName, range, setRange, mic, busy, error, draft, patch,
    retry: () => setAttempt(n => n + 1), importTake, clearError: () => setError('') };
}

export default function useVoiceEditor({ profile, reference, recipe, generator, sessionKey, onCreated, onChanged, onDeleted }) {
  const mounted = useMounted();
  const initial = profile?.sample?.outputs?.[0];
  const take = useBaseTake(reference, initial, generator, sessionKey);
  const [settings, setSettings] = useState(() => initial?.settings ?? recipe?.settings ?? NEUTRAL_VOICE);
  const [label, setLabel] = useState('');
  const [dirty, setDirty] = useState(false);
  const [saved, setSaved] = useState(false);
  const [busy, setBusy] = useState('');
  const [error, setError] = useState('');
  const prevSessionKey = useRef(sessionKey);
  useEffect(() => {
    if (prevSessionKey.current === sessionKey) return;
    prevSessionKey.current = sessionKey;
    setSettings(initial?.settings ?? recipe?.settings ?? NEUTRAL_VOICE);
    setLabel('');
    setDirty(false);
    setSaved(false);
    setBusy('');
    setError('');
  }, [sessionKey, initial?.settings, recipe?.settings]);
  const lock = useRef(false);
  const { start, end } = take.range;
  const render = useVoiceRender(take.samples, settings, start, end);
  const unsaved = Boolean(take.samples && (dirty || (!profile && !saved)));
  const guard = useUnsavedChangesGuard(unsaved || Boolean(busy) || Boolean(take.busy && !reference), { searchParam: ['base', 'recipe', 'output'] });
  const outputs = profile?.sample?.outputs ?? [];
  const outputName = label.trim() || `Take ${outputs.length + 1}`;

  const change = next => { setSettings(next); setDirty(true); };
  const recall = output => {
    setSettings(output.settings);
    take.setRange({ start: output.start, end: output.end });
    setDirty(false);
    setLabel('');
  };
  const mutate = async (action, run) => {
    if (lock.current) return;
    lock.current = true;
    setBusy(action);
    setError('');
    try {
      const result = await run();
      if (!mounted.current) return;
      if (action === 'save' || action === 'delete') {
        setSaved(true);
        setDirty(false);
        setLabel('');
      }
      if (action === 'delete') onDeleted();
      else if (profile) onChanged(result.profile);
      else onCreated(result.profile);
    } catch (err) {
      if (mounted.current) setError(err.message);
    } finally {
      lock.current = false;
      if (mounted.current) setBusy('');
    }
  };
  const save = () => {
    if (!render.current?.samples || !take.name.trim()) return;
    return mutate('save', () => {
      const output = { settings, start, end, label: outputName, audioBase64: arrayBufferToBase64(sampleWav(render.current.samples)) };
      if (profile) return addSampleOutput(profile.id, output, options);
      return createSampleVoice({ label: take.name.trim(), baseBase64: arrayBufferToBase64(take.baseWav),
        output, from: reference?.id, generator: take.generator }, options);
    });
  };
  return { take, settings, render, label, outputName, outputs, guard, busy, error, change, save, recall,
    changeLabel: value => { setLabel(value); setDirty(true); },
    trim: range => { take.setRange(range); setDirty(true); },
    remove: id => mutate('remove', () => deleteSampleOutput(profile.id, id, options)),
    deleteVoice: () => mutate('delete', () => deleteVoiceProfile(profile.id, options)) };
}
