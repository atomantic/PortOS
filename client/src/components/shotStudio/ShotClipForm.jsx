// The form a shot's clip renders from, in Film and Music Video.

import { ShotActions, ShotFramePick, ShotNotices, ShotPrice, ShotToggle } from './ShotFormParts.jsx';
import ShotPrompt from './ShotPrompt.jsx';
import ShotReferences from './ShotReferences.jsx';
import ShotRenderer from './ShotRenderer.jsx';
import ShotRequest from './ShotRequest.jsx';

/**
 * Each suite maps its shot to `form` and saves what the controls report. Every part but `actions` can be left out:
 * `{ renderer?, frames?, joins?, options?, frameNotices?, references?, prompt?, request?, notices?, price?, actions, actionsTestId?, refusals? }`:
 * - `renderer`, `references`, `prompt` and `request` are what `ShotRenderer`, `ShotReferences`, `ShotPrompt` and `ShotRequest` take.
 * - `frames` are the `ShotFramePick`s it starts and ends on, `joins` the actions on them, and `options` the `ShotToggle`s for how they are sent.
 * - `actions` starts with the render, and `refusals` say under it why it is off.
 * `slots` holds what only one suite has: `renderer` beside the renderer, `direction` under the prompt and `coverage` under the request.
 */
export default function ShotClipForm({ form, referenceTarget = null, slots = {} }) {
  const { renderer, frames = [], joins, options = [], frameNotices, references, prompt, request, notices, price, actions, actionsTestId, refusals } = form;
  return (
    <div className="min-w-0 space-y-2">
      {renderer && <ShotRenderer renderer={renderer}>{slots.renderer}</ShotRenderer>}
      {frames.filter(Boolean).map((frame) => <ShotFramePick key={frame.id} frame={frame} />)}
      <ShotActions actions={joins} />
      {options.filter(Boolean).map((option) => <ShotToggle key={option.id} toggle={option} />)}
      <ShotNotices notices={frameNotices} />
      {references && <ShotReferences references={references} target={referenceTarget} />}
      {prompt && <ShotPrompt prompt={prompt} />}
      {slots.direction}
      {request && <ShotRequest request={request} />}
      {slots.coverage}
      <ShotNotices notices={notices} />
      <ShotPrice price={price} />
      <ShotActions actions={actions} testId={actionsTestId} />
      <ShotNotices notices={refusals} />
    </div>
  );
}
