// Own a non-destructive sample session above the dock so playback and draft settings survive panel moves.

import { useEffect, useRef, useState } from 'react';
import { NEUTRAL_VOICE, MAX_SAMPLE_SECONDS } from '../../../../../server/lib/voice/sampleControls.js';
import {
  addSampleOutput,
  createSampleVoice,
  deleteSampleOutput,
  deleteVoiceProfile,
  renameSampleOutput,
  renameStudioVoice,
  renderStudioBase,
} from '../../../services/apiVoice';
import useMounted from '../../../hooks/useMounted';
import useUnsavedChangesGuard from '../../../hooks/useUnsavedChangesGuard';
import useMicTake from '../../music/useMicTake';
import { arrayBufferToBase64 } from '../../../lib/audioRecorder';
import { decodeSample, loadSample, sampleWav } from './sampleAudio';
import useVoiceRender from './useVoiceRender';

const MIC = { echoCancellation: false, noiseSuppression: false, autoGainControl: false };
const options = { silent: true };
const hydrateSettings = raw => ({ ...NEUTRAL_VOICE, ...raw });

function createInitialDraft(initialGenerator, reference) {
  return {
    open: Boolean(initialGenerator && !reference),
    engine: initialGenerator?.engine,
    choice: initialGenerator?.voice ?? '',
    text: initialGenerator?.text ?? 'I thought I knew this place. Then I heard the river calling my name.',
    direction: initialGenerator?.direction ?? '',
    referenceId: initialGenerator?.referenceId ?? '',
    instructions: initialGenerator?.instructions ?? '',
    seed: initialGenerator?.seed ?? 42,
  };
}

function useBaseTake(reference, initial, initialGenerator, sessionKey) {
  const mounted = useMounted();
  const sessionKeyRef = useRef(sessionKey);
  const generationRef = useRef(0);
  if (sessionKeyRef.current !== sessionKey) {
    sessionKeyRef.current = sessionKey;
    generationRef.current += 1;
  }
  const [recording, setRecording] = useState(null);
  const [draft, setDraft] = useState(() => createInitialDraft(initialGenerator, reference));
  const patch = fields => setDraft(current => ({ ...current, ...fields }));
  const [generator, setGenerator] = useState(initialGenerator);
  const [name, setName] = useState(reference?.label || '');
  const syncedLabelRef = useRef(reference?.label || '');
  const [range, setRange] = useState({ start: 0, end: 0 });
  const [busy, setBusy] = useState('');
  const [error, setError] = useState('');
  const [attempt, setAttempt] = useState(0);
  const importControllerRef = useRef(null);
  const prevSessionKey = useRef(sessionKey);
  useEffect(() => {
    if (prevSessionKey.current === sessionKey) return;
    prevSessionKey.current = sessionKey;
    importControllerRef.current?.abort();
    importControllerRef.current = null;
    setRecording(null);
    setDraft(createInitialDraft(initialGenerator, reference));
    setGenerator(initialGenerator);
    const nextLabel = reference?.label || '';
    syncedLabelRef.current = nextLabel;
    setName(nextLabel);
    setRange({ start: 0, end: 0 });
    setBusy('');
    setError('');
    setAttempt(0);
  }, [sessionKey, initialGenerator, reference]);
  useEffect(() => {
    const incoming = reference?.label || '';
    if (!reference || incoming === syncedLabelRef.current) return;
    const previous = syncedLabelRef.current;
    syncedLabelRef.current = incoming;
    setName(current => (current === previous ? incoming : current));
  }, [reference?.id, reference?.label, reference]);
  useEffect(() => () => {
    importControllerRef.current?.abort();
    importControllerRef.current = null;
  }, []);
  const referenceId = reference?.id;
  useEffect(() => {
    if (!referenceId) return undefined;
    const gen = generationRef.current;
    const controller = new AbortController();
    setBusy('Opening recording…');
    setError('');
    loadSample(reference, controller.signal).then(data => {
      if (controller.signal.aborted || generationRef.current !== gen) return;
      setRecording(data);
      setRange({ start: initial?.start ?? 0, end: initial?.end ?? data.samples.length });
    }).catch(err => {
      if (!controller.signal.aborted && generationRef.current === gen) setError(err.message);
    }).finally(() => {
      if (!controller.signal.aborted && generationRef.current === gen) setBusy('');
    });
    // The base is immutable. Output invalidations must not reset a local selection.
    return () => controller.abort();
  }, [referenceId, attempt, sessionKey]);

  const accept = async (blob, label, recipe, gen = generationRef.current, signal) => {
    const data = await decodeSample(blob);
    if (!mounted.current || generationRef.current !== gen || signal?.aborted) return;
    setRecording(data);
    setName(label.slice(0, 160));
    setRange({ start: 0, end: data.samples.length });
    setGenerator(recipe);
    setError('');
  };
  const mic = useMicTake({ constraints: MIC, maxMs: (MAX_SAMPLE_SECONDS - 0.5) * 1000, sessionKey,
    save: ({ blob }) => accept(blob, 'Microphone take') });
  const cancelImport = () => {
    if (!importControllerRef.current) return;
    importControllerRef.current.abort();
    importControllerRef.current = null;
    setBusy('');
    setError('');
  };
  const importTake = async (file, recipe) => {
    const gen = generationRef.current;
    if (importControllerRef.current || mic.unsaved || mic.opening) return;
    const controller = new AbortController();
    importControllerRef.current = controller;
    setBusy(recipe ? 'Generating base voice…' : 'Decoding recording…');
    setError('');
    try {
      const blob = file || new Blob([await renderStudioBase(recipe, { ...options, signal: controller.signal })], { type: 'audio/wav' });
      if (!mounted.current || generationRef.current !== gen || controller.signal.aborted) return;
      await accept(blob, file ? file.name.replace(/\.[^.]+$/, '') : recipe.voice || ({ auk: 'AuK voice', 'qwen-design': 'Qwen3 voice', 'zonos-small': 'Zonos voice' })[recipe.engine] || 'Voice', recipe, gen, controller.signal);
    } catch (err) {
      if (mounted.current && generationRef.current === gen && !controller.signal.aborted && err?.name !== 'AbortError') setError(err.message);
    } finally {
      if (importControllerRef.current === controller) {
        importControllerRef.current = null;
        if (mounted.current && generationRef.current === gen) setBusy('');
      }
    }
  };
  return { ...recording, generator, name, setName, range, setRange, mic, busy, error, draft, patch,
    retry: () => setAttempt(n => n + 1), importTake, cancelImport, clearError: () => setError('') };
}

export default function useVoiceEditor({ profile, reference, recipe, generator, sessionKey, onCreated, onChanged, onDeleted }) {
  const mounted = useMounted();
  const sessionKeyRef = useRef(sessionKey);
  const generationRef = useRef(0);
  if (sessionKeyRef.current !== sessionKey) {
    sessionKeyRef.current = sessionKey;
    generationRef.current += 1;
  }
  const initial = profile?.sample?.outputs?.[0];
  const take = useBaseTake(reference, initial, generator, sessionKey);
  const [settings, setSettings] = useState(() => hydrateSettings(initial?.settings ?? recipe?.settings));
  const [label, setLabel] = useState('');
  const [dirty, setDirty] = useState(false);
  const [saved, setSaved] = useState(false);
  const [busy, setBusy] = useState('');
  const [error, setError] = useState('');
  const prevSessionKey = useRef(sessionKey);
  useEffect(() => {
    if (prevSessionKey.current === sessionKey) return;
    prevSessionKey.current = sessionKey;
    setSettings(hydrateSettings(initial?.settings ?? recipe?.settings));
    setLabel('');
    setDirty(false);
    setSaved(false);
    setBusy('');
    setError('');
  }, [sessionKey, initial?.settings, recipe?.settings]);
  const lockRef = useRef(null);
  const { start, end } = take.range;
  const render = useVoiceRender(take.samples, settings, start, end);
  const unsaved = Boolean(take.samples && (dirty || (!profile && !saved)));
  const guard = useUnsavedChangesGuard(unsaved || Boolean(busy) || Boolean(take.busy && !reference), { searchParam: ['base', 'recipe', 'output'] });
  const outputs = profile?.sample?.outputs ?? [];
  const outputName = label.trim() || `Take ${outputs.length + 1}`;

  const change = next => { setSettings(hydrateSettings(next)); setDirty(true); };
  const recall = output => {
    setSettings(hydrateSettings(output.settings));
    take.setRange({ start: output.start, end: output.end });
    setDirty(false);
    setLabel('');
  };
  const mutate = async (action, run) => {
    const gen = generationRef.current;
    if (lockRef.current === gen) return;
    lockRef.current = gen;
    setBusy(action);
    setError('');
    try {
      const result = await run();
      if (!mounted.current || generationRef.current !== gen) return;
      if (action === 'save' || action === 'delete') {
        setSaved(true);
        setDirty(false);
        setLabel('');
      }
      if (action === 'delete') onDeleted();
      else if (profile) onChanged(result.profile);
      else onCreated(result.profile);
      return result?.profile;
    } catch (err) {
      if (mounted.current && generationRef.current === gen) setError(err.message);
      return null;
    } finally {
      if (lockRef.current === gen) lockRef.current = null;
      if (mounted.current && generationRef.current === gen) setBusy('');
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
  const renameVoice = nextName => {
    const clean = (nextName ?? take.name).trim();
    if (!profile) {
      take.setName(nextName ?? '');
      return Promise.resolve(null);
    }
    if (!clean) {
      take.setName(profile.label || '');
      return Promise.resolve(null);
    }
    take.setName(clean);
    if (clean === (profile.label || '')) return Promise.resolve(profile);
    return mutate('rename', () => renameStudioVoice(profile.id, clean, options));
  };
  const renameOutput = (outputId, nextLabel) => {
    const clean = nextLabel.trim();
    if (!profile || !clean) return Promise.resolve(null);
    const existing = outputs.find(item => item.id === outputId);
    if (!existing || existing.label === clean) return Promise.resolve(profile);
    return mutate('rename-output', () => renameSampleOutput(profile.id, outputId, clean, options));
  };
  return {
    take, settings, render, label, outputName, outputs, guard, busy, error,
    change, save, recall, renameVoice, renameOutput,
    changeLabel: value => { setLabel(value); setDirty(true); },
    trim: range => { take.setRange(range); setDirty(true); },
    remove: id => mutate('remove', () => deleteSampleOutput(profile.id, id, options)),
    deleteVoice: () => mutate('delete', () => deleteVoiceProfile(profile.id, options)),
  };
}
