// Save, compare, rename, recall and export named versions without replacing the original recording.

import { useState } from 'react';
import { MAX_SAMPLE_OUTPUTS, SAMPLE_RATE } from '../../../../../server/lib/voice/sampleControls.js';
import { Link } from '../../../lib/router';
import { downloadBlob } from '../../../lib/downloadBlob';
import { formatTimecode, formatDateTime } from '../../../lib/formatters';
import { Check, Download, Layers, Pause, Pencil, Play, Plus, RotateCcw, Save, Trash2, X } from '../../icons';
import InlineConfirmRow from '../../ui/InlineConfirmRow';
import { sampleUrl, sampleWav } from './sampleAudio';
import { summarizeVoiceSettings } from './VoiceControls';

function SaveRow({ editor, profile }) {
  const { outputName, render, busy, take, outputs } = editor;
  const samples = render.current?.samples;
  const canSave = Boolean(samples && !busy && take.name.trim() && outputs.length < MAX_SAMPLE_OUTPUTS);
  return <div className="space-y-2">
    <div className="flex flex-wrap items-end gap-2">
      {!profile && (
        <div className="min-w-0 flex-1 basis-36">
          <label htmlFor="sample-library-voice" className="vs-label">Library voice name</label>
          <input
            id="sample-library-voice"
            className="vs-field"
            maxLength={160}
            value={take.name}
            disabled={Boolean(busy)}
            placeholder="Name this voice…"
            onChange={e => take.setName(e.target.value)}
          />
        </div>
      )}
      <div className="min-w-0 flex-1 basis-32">
        <label htmlFor="sample-output" className="vs-label">Output name</label>
        <input id="sample-output" className="vs-field" maxLength={160} value={editor.label} disabled={Boolean(busy)}
          placeholder={outputName} onChange={e => editor.changeLabel(e.target.value)} />
      </div>
      <button type="button" className="port-btn port-btn-primary" disabled={!canSave} onClick={editor.save}>
        <Save size={15} />{busy === 'save' ? 'Saving…' : 'Save output'}
      </button>
      <button type="button" className="port-btn port-btn-secondary" disabled={!samples}
        onClick={() => downloadBlob(sampleWav(samples), `${take.name || 'Voice'} - ${outputName}.wav`, 'audio/wav')}>
        <Download size={15} /> WAV
      </button>
    </div>
    {!profile ? (
      <p className="text-xs text-port-text-muted">
        {take.name.trim()
          ? `First save creates “${take.name.trim()}” in your Voice Library along with its original recording and “${outputName}”.`
          : 'Enter a voice name to save this recording and take to your library.'}
      </p>
    ) : (
      <p className="text-xs text-port-text-muted">
        Saving variations under <strong className="font-medium text-port-text">{profile.label}</strong>. Rename the voice anytime in the Editor header.
      </p>
    )}
    {outputs.length >= MAX_SAMPLE_OUTPUTS && <p className="text-xs text-port-warning">Remove a clip to save another output.</p>}
    {render.pending && <p className="text-xs text-port-text-muted">Rendering the latest edit…</p>}
    {render.current?.error && <p role="alert" className="text-xs text-port-error">{render.current.error}</p>}
  </div>;
}

function OutputRow({ item, profile, editor, player, params }) {
  const [confirm, setConfirm] = useState(false);
  const [renaming, setRenaming] = useState(false);
  const [draftLabel, setDraftLabel] = useState(item.label);
  const playing = player.side === item.id && player.playing;
  const reuse = new URLSearchParams(params);
  reuse.set('recipe', profile.id);
  reuse.set('output', item.id);
  const startRename = () => {
    setDraftLabel(item.label);
    setConfirm(false);
    setRenaming(true);
  };
  const submitRename = async event => {
    event?.preventDefault();
    const clean = draftLabel.trim();
    if (!clean) {
      setDraftLabel(item.label);
      setRenaming(false);
      return;
    }
    if (clean !== item.label) await editor.renameOutput(item.id, clean);
    setRenaming(false);
  };
  return <li className="space-y-2 border-t border-port-border py-2">
    <div className="flex flex-wrap items-center gap-2">
      <button type="button" className="port-studio-btn min-w-8 port-hit-target-24 pointer-coarse:min-h-11 pointer-coarse:min-w-11"
        aria-label={`${playing ? 'Pause' : 'Play'} ${item.label}`}
        onClick={() => player.playSaved(item.id)}>{playing ? <Pause size={14} /> : <Play size={14} />}</button>
      <div className="min-w-0 flex-1 basis-36">
        {renaming ? (
          <form onSubmit={submitRename} className="flex flex-wrap items-center gap-1.5">
            <input
              aria-label={`Rename output ${item.label}`}
              className="vs-field !mt-0 min-w-0 flex-1 basis-28 py-1"
              maxLength={160}
              value={draftLabel}
              disabled={Boolean(editor.busy)}
              onChange={e => setDraftLabel(e.target.value)}
              onKeyDown={e => {
                if (e.key === 'Escape') {
                  e.preventDefault();
                  setDraftLabel(item.label);
                  setRenaming(false);
                }
              }}
            />
            <button type="submit" aria-label={`Save name for ${item.label}`} disabled={Boolean(editor.busy) || !draftLabel.trim()}
              className="port-studio-btn port-hit-target-24 pointer-coarse:min-h-11 pointer-coarse:min-w-11">
              <Check size={13} />
            </button>
            <button type="button" aria-label="Cancel output rename" disabled={Boolean(editor.busy)}
              onClick={() => { setDraftLabel(item.label); setRenaming(false); }}
              className="port-studio-btn port-hit-target-24 pointer-coarse:min-h-11 pointer-coarse:min-w-11">
              <X size={13} />
            </button>
          </form>
        ) : (
          <h3 className="text-sm font-medium break-words" title={formatDateTime(item.createdAt)}>{item.label}</h3>
        )}
        <p className="text-xs text-port-text-muted tabular-nums break-words">
          {formatTimecode(item.frames / SAMPLE_RATE)} · {summarizeVoiceSettings(item.settings)}
        </p>
      </div>
      <div className="flex flex-wrap gap-1">
        <button type="button" className="port-studio-btn" disabled={Boolean(editor.busy)}
          onClick={() => { player.choose('edit', false); editor.recall(item); }}><RotateCcw size={13} /> Recall</button>
        <Link className="port-studio-btn" to={`/voices?${reuse}`} title="Use these settings on another recording"><Plus size={13} /> New take</Link>
        <a className="port-studio-btn" href={sampleUrl(profile.id, `${item.id}.wav`)} download={`${profile.label} - ${item.label}.wav`}
          aria-label={`Download ${item.label} WAV`}><Download size={14} /> WAV</a>
        {!renaming && (
          <button type="button" aria-label={`Rename ${item.label}`} title="Rename output"
            className="port-studio-btn port-hit-target-24 pointer-coarse:min-h-11 pointer-coarse:min-w-11"
            onClick={startRename} disabled={Boolean(editor.busy)}><Pencil size={13} /></button>
        )}
        <button type="button" aria-label={`Delete ${item.label}`} className="port-studio-btn port-hit-target-24 pointer-coarse:min-h-11 pointer-coarse:min-w-11"
          onClick={() => setConfirm(true)} disabled={Boolean(editor.busy)}><Trash2 size={14} /></button>
      </div>
    </div>
    {confirm && <InlineConfirmRow question={`Delete “${item.label}” and its WAV?`} onConfirm={() => editor.remove(item.id)}
      confirmDisabled={Boolean(editor.busy)} onCancel={() => setConfirm(false)} />}
  </li>;
}

export default function VoiceOutputs({ editor, player, profile, params }) {
  const [confirm, setConfirm] = useState(false);
  return <div className="space-y-3">
    {editor.take.samples && <SaveRow {...{ editor, profile }} />}
    {editor.error && <p role="alert" className="text-sm text-port-error">{editor.error}</p>}
    {editor.outputs.length ? <ul>
      {editor.outputs.map(item => <OutputRow key={item.id} {...{ item, editor, player, profile, params }} />)}
    </ul> : <div className="flex flex-col items-center gap-2 rounded-lg border border-dashed border-port-border px-3 py-5 text-center text-sm">
      <Layers size={24} className="text-port-text-muted" aria-hidden="true" />
      <h3 className="font-medium">No saved outputs yet</h3>
      <p className="max-w-xs text-xs text-port-text-muted">Save different takes from one recording. Download a WAV or reuse a sound on a new line.</p>
    </div>}
    {profile && (confirm ? <InlineConfirmRow question="Delete this voice, the original and all saved outputs?"
      onConfirm={editor.deleteVoice} confirmDisabled={Boolean(editor.busy)} onCancel={() => setConfirm(false)} />
      : <button type="button" className="text-xs text-port-error underline pointer-coarse:min-h-11" disabled={Boolean(editor.busy)}
        onClick={() => setConfirm(true)}>Delete sample voice</button>)}
  </div>;
}
