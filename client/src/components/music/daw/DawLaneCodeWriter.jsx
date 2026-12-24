/** Propose a change to the selected lane without writing to the arrangement until Apply. */
import { useState } from 'react';
import LimitedTextarea, { isTextOverLimit } from '../../ui/LimitedTextarea.jsx';
import { DefaultModelRunsOn } from '../../models/DefaultModelWidget';
import useDefaultModel, { defaultModelSelection } from '../../../hooks/useDefaultModel';
import useMounted from '../../../hooks/useMounted';
import { focusGroup } from '../../../lib/a11yKeyboard';
import { downloadBlob } from '../../../lib/downloadBlob.js';
import { CodePanelWriter, useCodeWriter } from '../CodePanelWriter';
import { FIELD_CLASS, GHOST_BTN, PRIMARY_BTN } from '../designerStyles';
import { ComposerOptions } from '../studio/ComposerOptions';
import SynthAudioReference from '../studio/SynthAudioReference.jsx';
import useSynthComposer from './useSynthComposer.js';

const BRIEF_MAX = 4000;
const GUIDANCE_MAX = 4000;

export default function DawLaneCodeWriter(props) {
  // null before first use; collapsing does not discard a draft or an in-flight request.
  const [opened, setOpened] = useState(null);
  const Writer = props.language === 'synth' ? SynthLaneWriter : LaneWriter;
  return (
    <section aria-label="AI code editor" className="rounded border border-port-border p-2">
      <button type="button" className={GHOST_BTN} aria-expanded={!!opened} onClick={() => setOpened(!opened)}>AI code editor</button>
      {opened !== null && <div hidden={!opened}><Writer {...props} /></div>}
    </section>
  );
}

/** PortOS Synth adds a reference to write from and the Composer's limits on a revision. */
function SynthLaneWriter({ loopRange, ...props }) {
  const composer = useSynthComposer({ source: props.source, loopRange });
  const [audioReference, setAudioReference] = useState('');
  return (
    <>
      <iframe {...composer.frameProps} />
      <LaneWriter {...props} composer={composer} audioReference={audioReference} onAudioReference={setAudioReference} />
    </>
  );
}

function LaneWriter({ language, source, bpm, meter, durationSec, maxLength, onApply, disabled = false, composer, audioReference = '', onAudioReference }) {
  const [description, setDescription] = useState('');
  const [writing, setWriting] = useState(null);
  const [writeError, setWriteError] = useState('');
  const [proposal, setProposal] = useState(null);
  const mountedRef = useMounted();
  const selection = defaultModelSelection(useDefaultModel());
  const brief = description.trim() || audioReference;
  const hasCode = !!source.trim();
  const briefOverLimit = isTextOverLimit(description, BRIEF_MAX);
  const codeOverLimit = isTextOverLimit(source, maxLength);
  const request = {
    instructions: [`This is one lane in a DAW arrangement at ${bpm} BPM in ${meter.join('/')}. Write only this lane's source. Keep the result compatible with the session grid.`,
      composer?.guidance].filter(Boolean).join('\n'),
    constrained: composer?.constrained,
    canRevise: composer?.canRevise,
  };
  // A limited proposal is shown at once and can be applied only after its compiled score passes the check.
  const propose = async (code) => {
    const next = { code, base: source };
    if (!composer?.constrained) { setProposal(next); return; }
    const pending = { ...next, checking: true };
    setProposal(pending);
    const issue = await composer.check(code);
    if (mountedRef.current) setProposal((current) => (current === pending ? { ...next, issue } : current));
  };
  const writer = useCodeWriter({
    mountedRef, briefOverLimit, codeOverLimit, brief, description, lyrics: '', scene: '', audioReference,
    fixedLengthSec: durationSec, code: source, language, ...selection, request,
    replaceCode: propose, writing, setWriting, writeError, setWriteError,
  });
  const stale = !!proposal && proposal.base !== source;
  const tooLong = !!proposal && isTextOverLimit(proposal.code, maxLength);
  const locked = disabled || !!writing;
  const leave = (event) => {
    focusGroup(event.currentTarget.closest('section'));
    setProposal(null);
  };
  const tools = composer && (
    <>
      <SynthAudioReference summary={audioReference} onChange={onAudioReference} disabled={locked} />
      <ComposerOptions score={composer.score} options={composer.options} onChange={composer.setOptions}
        names={composer.names} loop={composer.loop} disabled={locked} />
      {request.instructions.length > GUIDANCE_MAX && <p role="alert">Direction exceeds 4,000 characters. Reduce the number of locked tracks.</p>}
      {!composer.canRevise && (
        <p role="status" className="break-words text-xs text-port-text-muted">
          {composer.compileError
            ? `Fix this lane's code before limiting a revision: ${composer.compileError}`
            : 'Checking the lane before a limited revision…'}
        </p>
      )}
    </>
  );
  return (
    <div className="mt-2 space-y-2">
      <CodePanelWriter {...{
        writer, request, tools, hasCode, locked, brief, briefOverLimit, codeOverLimit, description, language, disabled, audioReference,
        compact: true, code: source, lyrics: '', scene: '', fixedLengthSec: durationSec,
        providerPicker: <DefaultModelRunsOn />,
        briefField: <LimitedTextarea value={description} aria-label="Describe the lane or an edit"
          placeholder={hasCode ? 'Describe a change to this lane…' : 'Describe what this lane should play…'}
          limit={BRIEF_MAX} rows={2} disabled={locked} className={FIELD_CLASS} onChange={(event) => setDescription(event.target.value)} />,
      }} />
      {proposal && (
        <div className="space-y-2 border-t border-port-border pt-2">
          <p role="status" className={`break-words text-xs ${proposal.issue ? 'text-port-error' : 'text-port-text-muted'}`}>
            {stale ? 'The lane changed while this proposal was open. Write a new revision or download this draft.'
              : tooLong ? 'The proposal exceeds the lane source limit. Download it to keep the complete result.'
                : proposal.checking ? 'Checking that the proposal keeps what you chose…'
                  : proposal.issue ? `${proposal.issue} Write again or download the proposal.`
                    : 'Review the proposed source before replacing the lane’s code.'}
          </p>
          <textarea aria-label="Proposed lane source" className={FIELD_CLASS} readOnly rows={8} value={proposal.code} />
          <div className="flex flex-wrap gap-2">
            <button type="button" className={PRIMARY_BTN} disabled={locked || stale || tooLong || proposal.checking || !!proposal.issue || proposal.code === source}
              onClick={(event) => { leave(event); onApply(proposal.code, proposal.base); }}>Apply to lane</button>
            <button type="button" className={GHOST_BTN} onClick={() => downloadBlob(proposal.code, language === 'supercollider' ? 'lane.scd' : 'lane.js', 'text/plain')}>Download proposal</button>
            <button type="button" className={GHOST_BTN} disabled={!!writing} onClick={leave}>Discard proposal</button>
          </div>
        </div>
      )}
    </div>
  );
}
