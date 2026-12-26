// Docked voice creation workspace for local recording, synthesis, editing and export.

import { useEffect, useRef, useState } from 'react';
import { Link, useNavigate } from '../../../lib/router';
import useDockLayout from '../../../hooks/useDockLayout';
import useKeyCapture from '../../../hooks/useKeyCapture';
import { useStickyTopOffset } from '../../../hooks/useStickyTopOffset';
import PageHeader from '../../PageHeader';
import { AudioLines, Plus, Wand2, Layers, SlidersHorizontal } from '../../icons';
import DockWorkspace from '../../ui/dock/DockWorkspace';
import DockLayoutMenu from '../../ui/dock/DockLayoutMenu';
import TabPills, { TabPanel } from '../../ui/TabPills';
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

const EDITOR_MODE_TABS = [
  { id: 'sample', label: 'Sample editor', icon: AudioLines, to: '/voices' },
  { id: 'design', label: 'Design voice', icon: Wand2, to: '/voices/new' },
];

export default function VoiceSampleStudio(props) {
  const {
    profile,
    profileId,
    mode = 'sample',
    workspaceContent = null,
    renderHeader,
    params,
    context = '',
    reference,
    recipe,
    sessionKey,
    focusEditorTick = 0,
    status,
    library,
    cast,
    reset,
    refresh,
  } = props;
  const dock = useDockLayout(VOICE_DOCK);
  const transportRef = useStickyTopOffset();
  const [confirm, setConfirm] = useState(false);
  const editor = useVoiceEditor(props);
  const player = useVoicePlayback(editor, profile, sessionKey);
  const { take } = editor;
  const locked = take.mic.unsaved || take.mic.opening;
  const isDesignMode = mode === 'design';
  const isSampleMode = mode === 'sample';
  useKeyCapture({
    enabled: isSampleMode && Boolean(take.samples),
    onKeyDown: event => {
      if (event.repeat || event.metaKey || event.ctrlKey || event.altKey) return false;
      if (event.code !== 'Space' && event.key !== ' ') return false;
      player.toggle();
      return true;
    },
  });
  const prevFocusTick = useRef(focusEditorTick);
  useEffect(() => {
    if (prevFocusTick.current === focusEditorTick) return;
    prevFocusTick.current = focusEditorTick;
    dock.showPanel('editor');
  }, [focusEditorTick, dock.showPanel]);
  const prevConfirmSession = useRef(sessionKey);
  useEffect(() => {
    if (prevConfirmSession.current === sessionKey) return;
    prevConfirmSession.current = sessionKey;
    setConfirm(false);
  }, [sessionKey]);
  const navigate = useNavigate();
  const activeModeTab = isSampleMode ? 'sample' : isDesignMode ? 'design' : null;
  const modeTabs = (
    <TabPills
      tabs={EDITOR_MODE_TABS}
      activeTab={activeModeTab}
      onChange={tab => navigate(tab === 'design' ? `/voices/new${context}` : `/voices${context}`)}
      size="xs"
      ariaLabel="Editor modes"
      controlsIdPrefix="voice-studio-mode"
      className="mb-3"
    />
  );
  const sampleEditorContent = take.samples ? <>
    <VoiceWaveform {...{ editor, player, profile }} />
    <div className="vs-narrow mt-4 flex flex-wrap gap-2">
      <button type="button" className="port-btn port-btn-tint" onClick={() => dock.showPanel('controls')}><SlidersHorizontal size={15} /> Shape voice</button>
      <button type="button" className="port-btn port-btn-secondary" onClick={() => dock.showPanel('outputs')}><Layers size={15} /> Save & export</button>
    </div>
  </> :
    <VoiceSource {...{ take, status, reference, recipe }} showSetup={() => dock.showPanel('cast')} />;
  const content = {
    editor: <>
      {modeTabs}
      <TabPanel prefix="voice-studio-mode" tabId={activeModeTab} errorLabel="Voice editor">
        {isSampleMode ? sampleEditorContent : workspaceContent}
      </TabPanel>
    </>,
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
    {(profile || profileId || reference || recipe) ? <Link to={`/voices${context}`} className="port-studio-btn" onClick={() => dock.showPanel('editor')}><Plus size={14} /> New sample</Link>
      : take.samples && <button type="button" className="port-studio-btn" disabled={Boolean(editor.busy)} onClick={() => setConfirm(true)}>Discard take</button>}
    <Link to={`/voices/new${context}`} className="port-studio-btn" onClick={() => dock.showPanel('editor')}><Wand2 size={14} /> Design & cast</Link>
    {!locked && <DockLayoutMenu presets={VOICE_DOCK.presets} activePresetId={dock.activePresetId} panels={VOICE_PANELS}
      onApplyPreset={applyPreset} onFocusPanel={dock.showPanel} onResetLayout={() => { dock.resetLayout(); dock.showPanel('editor'); }}
      label="Voice Studio layout" buttonText="Layout" />}
  </>;
  const header = renderHeader
    ? renderHeader(actions)
    : <PageHeader icon={AudioLines} title="Voice Studio" compact actions={actions} />;
  return <div className="voice-studio flex h-full min-h-0 min-w-0 flex-col overflow-y-auto">
    {header}
    {refresh && <p role="alert" className="px-3 pb-2 text-sm text-port-warning">Couldn’t refresh this voice. Your open edit is still available.
      {' '}<button type="button" className="underline" onClick={refresh}>Retry</button></p>}
    {confirm && <InlineConfirmRow variant="separator" question="Discard this unsaved take and start over?"
      onConfirm={() => { setConfirm(false); dock.showPanel('editor'); reset(); }} onCancel={() => setConfirm(false)} confirmText="Discard" />}
    <UnsavedChangesConfirm guard={editor.guard} when={!editor.busy} label="Unsaved sample"
      question="Leave without saving this voice edit?" onDiscard={editor.guard.proceed} />
    <UnsavedChangesConfirm guard={take.mic.guard} when={!take.mic.saving} label="Discard recording"
      question="Leave and discard your microphone recording?" onDiscard={take.mic.guard.proceed} />
    <DockWorkspace ariaLabel="Voice Studio workspace" layout={dock.layout} onLayoutChange={dock.setLayout}
      panelRequest={dock.panelRequest} panels={panels} initialMobilePanel="editor" mobileOverride={locked ? 'editor' : null}
      interactivePanelId={locked ? 'editor' : null} className="flex-[1_0_min(100%,24rem)]" />
  </div>;
}
