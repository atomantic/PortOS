import { useState } from 'react';
import { Check, GitFork, Trash2 } from '../../icons';
import InlineConfirmRow from '../../ui/InlineConfirmRow';
import { FIRST_SHOT_CODE_VERSION, shotCodeClip } from '../../../../../server/lib/musicVideo/musicVideoShotCode.js';
import { isBlenderJobActive } from '../../../lib/musicVideoBlender.js';
import { takePreviewKey } from '../../../lib/musicVideoTakes.js';
import { buttonCls } from '../blender/blenderStyles.js';
import TakeMediaImage from '../TakeMediaImage.jsx';

const FRAME = 'aspect-video w-20 shrink-0 overflow-hidden rounded border border-port-border';

/** The clip a version drew, which opens full size, or that there is none. */
function VersionClip({ name, clip, onOpenPreview }) {
  if (!clip) return <span className={`${FRAME} flex items-center justify-center border-dashed p-1 text-center text-[10px] leading-tight text-port-text-muted`}>Not drawn yet</span>;
  return (
    <button type="button" onClick={() => onOpenPreview?.(takePreviewKey(clip))} aria-label={`View the clip of ${name} full size`}
      className={`${FRAME} block min-h-[44px] min-w-[44px] focus:outline-hidden focus-visible:ring-2 focus-visible:ring-port-accent`}>
      <TakeMediaImage take={clip} alt="" loading="lazy" className="block h-full w-full bg-black object-cover" />
    </button>
  );
}

/**
 * The versions of a shot's code (shotCodeVersions), like the shot's frames and clips: each with the clip it drew, and
 * one in use. `changed` names those whose code changed since, `pending` the action on its way (`fork`, or `use:` or
 * `delete:` with a version's id).
 */
export default function ShotCodeVersions({ scene, versions, jobs, changed = {}, pending, onFork, onUse, onDelete, onOpenPreview }) {
  const [deleting, setDeleting] = useState(null); // the id of the version the question is about
  const inUse = versions.find((version) => version.inUse);
  return (
    <div className="min-w-0 space-y-1.5">
      <ul aria-label="Versions of this shot's code" className="min-w-0 divide-y divide-port-border rounded border border-port-border">
        {versions.map((version) => {
          const { id, number } = version, name = `Version ${number}`;
          const origin = versions.find((other) => other.id === version.from);
          const clip = shotCodeClip(scene, id);
          const plays = !clip || clip.assetId === scene.videoHistoryId;
          const settled = version.inUse && plays;
          const drawing = jobs.some((job) => job.sceneId === scene.sceneId && job.version === id && isBlenderJobActive(job));
          // The note of the one in use is in its own field below.
          const note = !version.inUse && version.note !== origin?.note && version.note?.split('\n')[0];
          const about = [
            id === FIRST_SHOT_CODE_VERSION ? 'the project\'s own files' : origin && `from Version ${origin.number}`,
            drawing ? 'being drawn' : changed[id] && 'changed since it was drawn',
            version.inUse && !plays && 'the shot plays another clip',
            note,
          ].filter(Boolean).join(' · ');
          return (
            <li key={id} aria-label={name} className={`min-w-0 space-y-1.5 p-1.5 ${version.inUse ? 'bg-port-accent/10' : ''}`}>
              <div className="flex min-w-0 items-center gap-2">
                <VersionClip name={name} clip={clip} onOpenPreview={onOpenPreview} />
                <span className="min-w-0 flex-1 text-xs">
                  <span className="block font-medium">{name}</span>
                  <span className="line-clamp-2 break-words text-port-text-muted">{about}</span>
                </span>
                {/* One button through all its states, so using a version from the keyboard keeps the focus. */}
                <button type="button" className={`${buttonCls} shrink-0`} disabled={settled || !!pending} onClick={() => onUse(id)}
                  aria-label={settled ? `${name} is in use` : version.inUse ? `Use the clip of ${name}` : `Use ${name}`}>
                  {settled && <Check size={14} aria-hidden="true" />}
                  {settled ? 'In use' : pending === `use:${id}` ? 'Switching…' : version.inUse ? 'Use its clip' : 'Use'}
                </button>
                {id !== FIRST_SHOT_CODE_VERSION && !version.inUse && (
                  <button type="button" onClick={() => setDeleting(id)} disabled={!!pending || deleting !== null} aria-label={`Delete ${name}`} title={`Delete ${name}`}
                    className="flex min-h-[44px] min-w-[44px] shrink-0 items-center justify-center text-port-text-muted hover:text-port-error disabled:opacity-50 pointer-fine:sm:min-h-[30px] pointer-fine:sm:min-w-[30px]">
                    <Trash2 size={14} aria-hidden="true" />
                  </button>
                )}
              </div>
              {deleting === id && (
                <InlineConfirmRow autoFocus question={`Delete ${name}?`} description={`Its files are gone for good.${clip ? ' Its clip goes to the Trash.' : ''}`}
                  onConfirm={() => { setDeleting(null); onDelete(id); }} onCancel={() => setDeleting(null)} />
              )}
            </li>
          );
        })}
      </ul>
      <div className="flex min-w-0 flex-wrap items-center gap-x-2 gap-y-1 text-xs text-port-text-muted">
        <button type="button" className={buttonCls} disabled={!!pending} onClick={onFork}>
          <GitFork size={14} aria-hidden="true" /> {pending === 'fork' ? 'Forking…' : `Fork Version ${inUse.number}`}
        </button>
        <span className="min-w-0 flex-1 basis-48">A fork gets its own copies of the files, so changing them leaves {versions.length > 1 ? 'the other versions' : 'Version 1'} and the other shots as they are.</span>
      </div>
    </div>
  );
}
