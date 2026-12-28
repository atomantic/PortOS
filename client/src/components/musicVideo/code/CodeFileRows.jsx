import { useState } from 'react';
import { ChevronDown, ChevronRight } from '../../icons';
import CollapsibleSection from '../../ui/CollapsibleSection.jsx';
import { formatBytes, formatCount } from '../../../lib/formatters.js';
import { pluralize } from '../../../lib/textUtils.js';
import CodeFileEditor from './CodeFileEditor.jsx';
import { useCodeDraft } from './codeDrafts.js';

const FIRST_ROWS = 200;

function CodeFileRow({ projectId, file, name, note, actions, aside, open, targetLine, onToggle }) {
  const unsaved = useCodeDraft(projectId, file.path) !== null;
  const Chevron = open ? ChevronDown : ChevronRight;
  return (
    <li>
      <div className="flex min-w-0 items-center">
        <button type="button" aria-expanded={open} onClick={onToggle} title={file.path}
          className="flex min-h-[44px] min-w-0 flex-1 items-center gap-1.5 px-2 py-1 text-left text-xs hover:bg-port-bg focus:outline-hidden focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-port-accent pointer-fine:sm:min-h-[30px]">
          <Chevron size={13} aria-hidden="true" className="shrink-0" />
          {/* Where both do not fit side by side, what follows the name goes under it. */}
          <span className="flex min-w-0 flex-1 flex-wrap items-center gap-x-2">
            <span className="min-w-[45%] flex-1 break-all font-mono">{name}</span>
            <span className="min-w-0 text-[11px] text-port-text-muted">
              {unsaved && <span className="text-port-warning">unsaved </span>}{note && `${note} · `}<span className="whitespace-nowrap">{formatBytes(file.bytes)}</span>
            </span>
          </span>
        </button>
        {aside}
      </div>
      {open && <div className="p-2 pt-1"><CodeFileEditor projectId={projectId} file={file} actions={actions} targetLine={targetLine} /></div>}
    </li>
  );
}

/**
 * Code files as rows, each opening in place. `code` is useProjectCode; `folder` is left out of the names.
 * `noteOf(file)`, `actionsOf(file)` (inside the open file) and `asideOf(file)` (beside its row) add what the caller knows.
 */
export default function CodeFileRows({ code, files, label, folder = '', noteOf = null, actionsOf = null, asideOf = null }) {
  const [all, setAll] = useState(false);
  const { projectId, openPath, setOpenPath, openLine } = code;
  return (
    <>
      <ul aria-label={label} className="min-w-0 divide-y divide-port-border rounded border border-port-border">
        {(all ? files : files.slice(0, FIRST_ROWS)).map((file) => (
          <CodeFileRow key={file.path} projectId={projectId} file={file} name={file.path.slice(folder.length)}
            note={noteOf?.(file)} actions={actionsOf?.(file)} aside={asideOf?.(file)}
            open={openPath === file.path} targetLine={openLine?.path === file.path ? openLine : null}
            onToggle={() => setOpenPath(openPath === file.path ? null : file.path)} />
        ))}
      </ul>
      {!all && files.length > FIRST_ROWS && (
        <button type="button" className="min-h-[44px] text-xs text-port-accent hover:underline pointer-fine:sm:min-h-0" onClick={() => setAll(true)}>
          Show all {formatCount(files.length)} files
        </button>
      )}
    </>
  );
}

/** One folder of code files, under its path or a `title`, closed until it is pressed or one of its files is open. Takes what CodeFileRows takes. */
export function CodeFolder({ title = '', note = '', headerActions = null, startOpen = false, ...rows }) {
  const { code, files, folder } = rows;
  const [pressed, setPressed] = useState(startOpen);
  const holdsOpenFile = files.some((file) => file.path === code.openPath);
  const summary = [pluralize(files.length, 'file', undefined, formatCount), formatBytes(files.reduce((sum, file) => sum + file.bytes, 0)), note].filter(Boolean).join(' · ');
  return (
    <CollapsibleSection size="bar" label={title || <span className="break-all font-mono">{folder || 'Top level'}</span>} summary={summary} headerActions={headerActions}
      open={pressed || holdsOpenFile} onOpenChange={(open) => { setPressed(open); if (!open && holdsOpenFile) code.setOpenPath(null); }}
      className="min-w-0 rounded border border-port-border" buttonClassName="px-2 sm:min-h-[32px]" bodyClassName="p-2 pt-0">
      <CodeFileRows label={`Files in ${title || folder || 'the top level'}`} {...rows} />
    </CollapsibleSection>
  );
}
