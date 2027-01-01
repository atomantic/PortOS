// Waveform selection, inline voice naming, synchronized original/edited audition and peak readout.

import { useMemo } from 'react';
import { MIN_SAMPLE_FRAMES, NEUTRAL_VOICE, SAMPLE_RATE } from '../../../../../server/lib/voice/sampleControls.js';
import { commitOnEnter } from '../../../lib/a11yKeyboard';
import { formatTimecode } from '../../../lib/formatters';
import { Check, Download, Pause, Play, Repeat, Scissors, SkipBack, X } from '../../icons';
import { audioBufferPeaks } from '../../music/studio/useAudioDeck';
import { sampleUrl } from './sampleAudio';
import { activeVoiceChips } from './VoiceControls';

const time = frames => formatTimecode(frames / SAMPLE_RATE);
const percent = fraction => `${fraction * 100}%`;

function Peaks({ samples, left = 0, width = 1, className }) {
  const path = useMemo(() => {
    const buckets = 540;
    const data = audioBufferPeaks({ length: samples.length, numberOfChannels: 1, getChannelData: () => samples }, buckets);
    const points = [];
    for (let i = 0; i < buckets; i++) {
      points.push(`M${i} ${(50 - 48 * data[2 * i + 1]).toFixed(1)}V${(50 - 48 * data[2 * i]).toFixed(1)}`);
    }
    return points.join('');
  }, [samples]);
  return <svg viewBox="0 0 540 100" preserveAspectRatio="none" aria-hidden="true" style={{ left: percent(left), width: percent(width) }}
    className={`absolute inset-y-0 h-full ${className}`}>
    <path d={path} stroke="currentColor" strokeWidth="0.86" />
  </svg>;
}

function Waveform({ editor, player }) {
  const { take: { samples, range: { start, end } }, render } = editor;
  const left = start / samples.length;
  const width = (end - start) / samples.length;
  const edited = player.side === 'edit' && render.current?.samples;
  const seek = e => {
    const value = (Number(e.target.value) / 10000 - left) / width;
    player.seek(Math.max(0, Math.min(0.99999, value)));
  };
  const position = left + width * player.position;
  return <div>
    <div className="vs-wave">
      <Peaks samples={samples} className={edited ? 'text-port-text-muted opacity-40' : 'text-port-accent'} />
      {edited && <Peaks samples={edited} left={left} width={width} className="text-port-accent" />}
      <div className="absolute inset-y-0 left-0 bg-port-bg/70 border-r border-port-accent" style={{ width: percent(left) }} />
      <div className="absolute inset-y-0 right-0 bg-port-bg/70 border-l border-port-accent" style={{ width: percent(1 - left - width) }} />
      {!player.saved && <div className="absolute inset-y-0 w-0.5 bg-port-text" style={{ left: percent(position) }} />}
      <input type="range" className="absolute inset-0 h-full w-full cursor-crosshair opacity-0" aria-label="Seek in recording"
        min={0} max={10000} value={Math.round(position * 10000)} aria-valuetext={time(position * samples.length)}
        disabled={Boolean(player.saved)} onChange={seek} />
    </div>
    <div className="mt-1 flex flex-wrap justify-between font-mono text-[11px] text-port-text-muted">
      <span>0:00</span><span>{time(samples.length / 2)}</span><span>{time(samples.length)}</span>
    </div>
  </div>;
}

function Trim({ editor }) {
  const { take: { samples, range: { start, end } }, trim } = editor;
  return <div className="space-y-1 border-t border-port-border pt-2">
    <div className="flex flex-wrap items-center justify-between gap-1">
      <span className="vs-label flex items-center gap-1"><Scissors size={13} /> Trim</span>
      <button type="button" className="text-xs text-port-accent disabled:text-port-text-muted pointer-coarse:min-h-11"
        disabled={!start && end === samples.length} onClick={() => trim({ start: 0, end: samples.length })}>Full take</button>
    </div>
    <div className="grid grid-cols-[repeat(auto-fit,minmax(min(100%,9rem),1fr))] gap-x-4 gap-y-1">
      {['start', 'end'].map(key => {
        const first = key === 'start';
        const value = first ? start : end;
        return <div key={key} className="min-w-0">
          <div className="flex flex-wrap items-center justify-between gap-1 text-xs">
            <label htmlFor={`vs-${key}`}>{first ? 'Start' : 'End'}</label>
            <span className="font-mono text-port-text-muted">{time(value)}</span>
          </div>
          <input id={`vs-${key}`} type="range" className="w-full accent-port-accent" min={0} max={samples.length} step={480}
            value={value} aria-valuetext={time(value)} onChange={event => {
              const next = Number(event.target.value);
              trim(first ? { start: Math.min(next, end - MIN_SAMPLE_FRAMES), end } : { start, end: Math.max(next, start + MIN_SAMPLE_FRAMES) });
            }} />
        </div>;
      })}
    </div>
  </div>;
}

export function Transport({ editor, player }) {
  const { render, take: { range: { start, end } } } = editor;
  const frames = player.saved?.frames ?? (player.side === 'base' ? end - start : render.current?.samples?.length);
  return <div className="flex flex-wrap items-center gap-1.5">
    <button type="button" className="port-studio-btn min-w-8 port-hit-target-24 pointer-coarse:min-h-11 pointer-coarse:min-w-11"
      onClick={() => player.seek(0)} aria-label="Restart"><SkipBack size={14} /></button>
    <button type="button" className="port-studio-btn port-studio-btn-primary" onClick={player.toggle} disabled={!frames && !player.playing}>
      {player.playing ? <Pause size={14} /> : <Play size={14} />} {player.playing ? 'Pause' : 'Play'}
    </button>
    <button type="button" className="port-studio-btn" aria-pressed={player.loop} onClick={() => player.setLoop(!player.loop)}>
      <Repeat size={14} /> Loop
    </button>
    <span className="flex-1 whitespace-nowrap font-mono text-xs text-port-text-muted">{frames ? `${time(frames * player.position)} / ${time(frames)}` : '—'}</span>
    <div className="flex flex-wrap gap-1" role="group" aria-label="Compare takes">
      <button type="button" className="port-studio-btn" aria-pressed={player.side === 'base'} onClick={() => player.choose('base')}>A · Original</button>
      <button type="button" className="port-studio-btn" aria-pressed={player.side === 'edit'} onClick={() => player.choose('edit')}>B · Edit</button>
    </div>
  </div>;
}

export default function VoiceWaveform({ editor, player, profile }) {
  const { take, render, settings, change } = editor;
  const result = render.current;
  const trimmedName = take.name.trim();
  const savedName = profile?.label || '';
  const nameChanged = Boolean(profile && trimmedName && trimmedName !== savedName);
  const chips = activeVoiceChips(settings);
  return <div className="space-y-3">
    <div className="flex flex-wrap items-end gap-2">
      <div className="min-w-0 flex-1 basis-40">
        <label className="vs-label" htmlFor="sample-name">Voice name</label>
        <input
          id="sample-name"
          className="vs-field"
          value={take.name}
          maxLength={160}
          required
          placeholder="Name this voice…"
          disabled={Boolean(editor.busy)}
          onChange={e => take.setName(e.target.value)}
          onBlur={() => { if (profile) editor.renameVoice(take.name); }}
          onKeyDown={profile ? commitOnEnter : undefined}
        />
      </div>
      {nameChanged && (
        <button
          type="button"
          className="port-btn port-btn-primary min-h-9 gap-1.5"
          disabled={Boolean(editor.busy)}
          onMouseDown={e => e.preventDefault()}
          onClick={() => editor.renameVoice(take.name)}
        >
          <Check size={14} /> {editor.busy === 'rename' ? 'Saving…' : 'Save name'}
        </button>
      )}
      {profile && (
        <a className="port-studio-btn min-h-9" href={sampleUrl(profile.id, 'base.wav')} download={`${savedName || 'Voice'} - original.wav`}>
          <Download size={14} /> Original
        </a>
      )}
    </div>
    <Waveform {...{ editor, player }} />
    <Transport {...{ editor, player }} />
    {chips.length > 0 && (
      <div className="flex flex-wrap items-center gap-1" aria-label="Active voice modulations">
        {chips.map(({ field, label, valueText }) => (
          <button
            key={field}
            type="button"
            disabled={Boolean(editor.busy)}
            aria-label={`Remove ${label} modulation`}
            title={`Click to reset ${label}`}
            onClick={() => change({ ...settings, [field]: NEUTRAL_VOICE[field] })}
            className="vs-mod-chip"
          >
            <span>{label}</span>
            <span className="font-mono">{valueText}</span>
            <X size={11} aria-hidden="true" className="opacity-70" />
          </button>
        ))}
      </div>
    )}
    {player.error && <p role="alert" className="text-sm text-port-error">{player.error}</p>}
    {player.saved && <p className="break-words text-xs text-port-accent">Saved output · {player.saved.label}</p>}
    <div className="flex flex-wrap justify-between gap-1 text-xs text-port-text-muted">
      <span>48 kHz · mono · 16-bit WAV</span>
      {render.pending && <span role="status">Processing edit…</span>}
      {result?.peak && <span className="tabular-nums">Peak {(20 * Math.log10(result.peak)).toFixed(1)} dBFS
        {result.attenuation > 0 && ` · reduced ${result.attenuation.toFixed(1)} dB to protect peaks`}</span>}
    </div>
    {result?.error && <p className="text-sm text-port-error" role="alert">{result.error} <button type="button" className="underline" onClick={render.retry}>Retry</button></p>}
    <fieldset disabled={Boolean(editor.busy)} className="min-w-0"><Trim editor={editor} /></fieldset>
    {take.generator && <details className="text-xs text-port-text-muted">
      <summary className="cursor-pointer">Generated with {take.generator.engine} · Show script</summary>
      <p className="my-1 whitespace-pre-wrap break-words">{take.generator.text}</p>
      <p className="whitespace-pre-wrap break-words">{[take.generator.instructions || take.generator.voice, take.generator.direction].filter(Boolean).join('\n')}</p>
    </details>}
  </div>;
}
