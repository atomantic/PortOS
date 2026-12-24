// Docked voice creation workspace for local recording, synthesis, editing and export.

import { useState } from 'react';
import { Link } from '../../../lib/router';
import useDockLayout from '../../../hooks/useDockLayout';
import { useStickyTopOffset } from '../../../hooks/useStickyTopOffset';
import PageHeader from '../../PageHeader';
import { AudioLines, Plus, Wand2, Layers, SlidersHorizontal } from '../../icons';
import DockWorkspace from '../../ui/dock/DockWorkspace';
import DockLayoutMenu from '../../ui/dock/DockLayoutMenu';
import UnsavedChangesConfirm from '../../ui/UnsavedChangesConfirm';
import InlineConfirmRow from '../../ui/InlineConfirmRow';
import VoiceControls from './VoiceControls';
import VoiceOutputs from './VoiceOutputs';
import VoiceWaveform, { Transport } from './VoiceWaveform';
import VoiceSource from './VoiceSource';
import useVoiceEditor from './useVoiceEditor';
import useVoicePlayback from './useVoicePlayback';
import { VOICE_DOCK, VOICE_PANELS } from './voiceDockLayout';
import './voiceStudio.css';

export default function VoiceSampleStudio(props) {
  const { profile, params, reference, recipe, status, library, cast, reset, refresh } = props;
  const dock = useDockLayout(VOICE_DOCK);
  const transportRef = useStickyTopOffset();
  const [confirm, setConfirm] = useState(false);
  const editor = useVoiceEditor(props);
  const player = useVoicePlayback(editor, profile);
  const { take } = editor;
  const locked = take.mic.unsaved || take.mic.opening;
  const content = {
    editor: take.samples ? <>
      <VoiceWaveform {...{ editor, player, profile }} />
      <div className="vs-narrow mt-4 flex flex-wrap gap-2">
        <button type="button" className="port-btn port-btn-tint" onClick={() => dock.showPanel('controls')}><SlidersHorizontal size={15} /> Shape voice</button>
        <button type="button" className="port-btn port-btn-secondary" onClick={() => dock.showPanel('outputs')}><Layers size={15} /> Save & export</button>
      </div>
    </> :
      <VoiceSource {...{ take, status, reference, recipe }} showSetup={() => dock.showPanel('cast')} />,
    controls: <>
      {take.samples && <div ref={transportRef} className="vs-narrow sticky top-0 z-10 mb-3 border-b border-port-border bg-port-card pb-2">
        <Transport {...{ editor, player }} />
        <button type="button" className="port-studio-btn mt-1.5" onClick={() => dock.showPanel('outputs')}>Save & export</button>
      </div>}
      <VoiceControls editor={editor} />
    </>,
    outputs: <VoiceOutputs {...{ editor, player, profile, params }} />,
    library, cast,
  };
  const panels = VOICE_PANELS.map(panel => ({ ...panel, content: content[panel.id],
    badge: panel.id === 'outputs' ? editor.outputs.length : undefined }));
  const applyPreset = id => {
    dock.applyPreset(id);
    dock.showPanel(VOICE_DOCK.presets.find(preset => preset.id === id).main);
  };
  const actions = <>
    {(profile || reference || recipe) ? <Link to={`/voices?${params}`} className="port-studio-btn"><Plus size={14} /> New sample</Link>
      : take.samples && <button type="button" className="port-studio-btn" disabled={Boolean(editor.busy)} onClick={() => setConfirm(true)}>Discard take</button>}
    <Link to={`/voices/new?${params}`} className="port-studio-btn"><Wand2 size={14} /> Design & cast</Link>
    {!locked && <DockLayoutMenu presets={VOICE_DOCK.presets} activePresetId={dock.activePresetId} panels={VOICE_PANELS}
      onApplyPreset={applyPreset} onFocusPanel={dock.showPanel} onResetLayout={() => { dock.resetLayout(); dock.showPanel('editor'); }}
      label="Voice Studio layout" buttonText="Layout" />}
  </>;
  return <div className="voice-studio flex h-full min-h-0 min-w-0 flex-col overflow-y-auto">
    <PageHeader icon={AudioLines} title="Voice Studio" compact actions={actions} />
    {refresh && <p role="alert" className="px-3 pb-2 text-sm text-port-warning">Couldn’t refresh this voice. Your open edit is still available.
      {' '}<button type="button" className="underline" onClick={refresh}>Retry</button></p>}
    {confirm && <InlineConfirmRow variant="separator" question="Discard this unsaved take and start over?"
      onConfirm={reset} onCancel={() => setConfirm(false)} confirmText="Discard" />}
    <UnsavedChangesConfirm guard={editor.guard} when={!editor.busy} label="Unsaved sample"
      question="Leave without saving this voice edit?" onDiscard={editor.guard.proceed} />
    <UnsavedChangesConfirm guard={take.mic.guard} when={!take.mic.saving} label="Discard recording"
      question="Leave and discard your microphone recording?" onDiscard={take.mic.guard.proceed} />
    <DockWorkspace ariaLabel="Voice Studio workspace" layout={dock.layout} onLayoutChange={dock.setLayout}
      panelRequest={dock.panelRequest} panels={panels} initialMobilePanel="editor" mobileOverride={locked ? 'editor' : null}
      interactivePanelId={locked ? 'editor' : null} className="flex-[1_0_min(100%,24rem)]" />
  </div>;
}
