// Film's shot, batch and test pickers share the install's available video backends and start-frame models.

import { useId, useMemo, useState } from 'react';
import useVideoContext from '../../../hooks/useVideoContext.js';
import { filmClipLaneOptions, filmClipModelOptions } from '../../../lib/filmClipLanes.js';
import ShotRenderer from '../../shotStudio/ShotRenderer.jsx';
import ListLoadError from '../../ui/ListLoadError.jsx';

const LANES = filmClipLaneOptions();

export function useFilmClipRenderer(enabled = true) {
  const { context, error, retry } = useVideoContext(enabled);
  const [lane, setLane] = useState('');
  const [model, setModel] = useState('');
  const models = useMemo(() => filmClipModelOptions(lane, context?.models), [lane, context]);
  const available = context?.usableBackends;
  const selected = models?.find(option => option.id === model);
  const ready = Boolean(available?.includes(lane) && (!models || selected));
  const label = LANES.find(option => option.id === lane)?.label;
  return {
    lane, model, models, available, error, retry, ready, label, modelLabel: selected?.label,
    pickLane: value => { setLane(value); setModel(''); }, setModel,
  };
}

export default function FilmClipRenderer({ target, label, disabled = false, onPick }) {
  const id = useId();
  const { lane, model, models, available, error, retry, pickLane, setModel } = target;
  if (error) return <ListLoadError what="video renderers" error={error} onRetry={retry} />;
  const options = LANES.filter(option => available?.includes(option.id)).map(option => ({ value: option.id, label: option.label }));
  const placeholder = !available ? 'Loading renderers…' : options.length ? 'Choose a renderer' : 'No video renderers';
  return (
    <ShotRenderer renderer={{
      id, label, value: lane, disabled: disabled || !options.length, options: [{ value: '', label: placeholder }, ...options],
      onChange: value => { pickLane(value); onPick?.(value); },
      settings: [available?.includes(lane) && models && {
        id: `${id}-model`, label: 'Model', value: model, disabled: !models.length, onChange: setModel,
        options: [{ value: '', label: models.length ? 'Choose a model' : 'No image-to-video models' }, ...models.map(option => ({ value: option.id, label: option.label }))],
      }],
      notices: [lane === 'local' && available && !models.length && {
        id: 'no-model', tone: 'warning', text: 'No compatible local model takes a start frame. Choose another renderer.',
      }],
    }} />
  );
}
