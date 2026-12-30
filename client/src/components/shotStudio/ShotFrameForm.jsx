// The form a shot's still frames render from, in Film and Music Video.

import { ArrowRight } from '../icons';
import { RenderOptionSelect } from '../media/RenderOnSelect.jsx';
import InfoTooltip from '../ui/InfoTooltip';
import { ShotActions, ShotNotices, ShotPicture, ShotPrice, ShotToggle } from './ShotFormParts.jsx';
import ShotPrompt from './ShotPrompt.jsx';
import ShotReferences from './ShotReferences.jsx';
import ShotRenderer from './ShotRenderer.jsx';
import ShotRequest from './ShotRequest.jsx';

function ShotFrame({ frame, slots = {} }) {
  const { picture, prompt, request, notices, price, actions, help, from, sources } = frame;
  return (
    <div className="min-w-0 space-y-1.5">
      {picture && <ShotPicture picture={picture} />}
      {prompt && <ShotPrompt prompt={prompt} />}
      {request && <ShotRequest request={request} />}
      <ShotNotices notices={notices} />
      <ShotPrice price={price} />
      <ShotActions actions={actions}>
        {help && <InfoTooltip label={help.label} placement="below" align="start" width={280}>{help.text}</InfoTooltip>}
        {from && (
          <RenderOptionSelect id={from.id} label={from.label} title={from.title} value={from.value} disabled={from.disabled} onChange={from.onChange}>
            {from.options.map((option) => <option key={option.value} value={option.value}>{option.label}</option>)}
          </RenderOptionSelect>
        )}
      </ShotActions>
      {slots.edit}
      {sources && <ShotActions actions={sources.actions} />}
      {sources?.toggle && <ShotToggle toggle={sources.toggle} />}
      {slots.takes}
    </div>
  );
}

function FrameHeader({ header }) {
  return (
    <div className="flex flex-wrap items-center justify-between gap-2">
      <h4 className="text-xs font-medium text-port-text">{header.title}</h4>
      {header.toggle && <ShotToggle toggle={header.toggle} />}
    </div>
  );
}

/** Which of the shot's frames the form is on, for a suite that renders one at a time. */
function FramePick({ pick }) {
  return (
    <div role="group" aria-label={pick.label} className="flex flex-wrap items-center gap-1.5">
      {pick.options.map((option) => (
        <button key={option.value} type="button" aria-pressed={option.value === pick.value} disabled={pick.disabled}
          className={`port-studio-btn ${option.value === pick.value ? 'port-studio-btn-primary' : ''}`} onClick={() => pick.onChange(option.value)}>{option.label}</button>
      ))}
    </div>
  );
}

/**
 * Each suite maps its shot to `form` and saves what the controls report. Every part but `frames` can be left out:
 * `{ header?, pick?, renderer?, references?, frames, joins? }`:
 * - `header` is `{ title, toggle? }`, and `pick` is `{ label, value, options, onChange, disabled? }`.
 * - `renderer`, `references`, `prompt` and `request` are what `ShotRenderer`, `ShotReferences`, `ShotPrompt` and `ShotRequest` take.
 * - `frames` holds one frame, or the start and end side by side: `{ id, picture?, prompt?, request?, notices?, price?, actions, help?, from?, sources? }`.
 *   `actions` starts with its render. `from` picks the frame it renders from, and `sources` (`{ actions, toggle? }`) fills it without a render.
 * - `joins` are the actions on both frames.
 * `slots` holds what only one suite has: `setup` and `guides` around the references, and `frames[id]` as `{ edit, takes }`.
 */
export default function ShotFrameForm({ form, referenceTarget = null, slots = {} }) {
  const { header, pick, renderer, references, frames, joins } = form;
  const [start, end] = frames.map((frame) => <ShotFrame key={frame.id} frame={frame} slots={slots.frames?.[frame.id]} />);
  return (
    <div className="@container min-w-0 space-y-2">
      {header && <FrameHeader header={header} />}
      {pick && <FramePick pick={pick} />}
      {renderer && <ShotRenderer renderer={renderer} />}
      {slots.setup}
      {references && <ShotReferences references={references} target={referenceTarget} />}
      {slots.guides}
      {end ? (
        <div role="group" aria-label="Start and end frames" className="grid gap-3 @sm:grid-cols-[minmax(0,1fr)_auto_minmax(0,1fr)]">
          {start}
          <ArrowRight size={14} aria-hidden="true" className="hidden self-start text-port-text-muted @sm:mt-12 @sm:block" />
          {end}
        </div>
      ) : start}
      <ShotActions actions={joins} />
    </div>
  );
}
