import { useId, useState } from 'react';
import { FileCode, FilePlus, FolderPlus, Upload } from '../../icons';
import FilePickerButton from '../../ui/FilePickerButton';
import InlineConfirmRow from '../../ui/InlineConfirmRow';
import JobProgress from '../../ui/JobProgress.jsx';
import toast from '../../ui/Toast';
import { saveMusicVideoShotCodeFile } from '../../../services/apiMusicVideo.js';
import { SHOT_CODE_LIMITS, isShotCodePath } from '../../../../../server/lib/musicVideo/musicVideoShotCode.js';
import { formatCount } from '../../../lib/formatters.js';
import { buttonCls, inputCls, labelCls } from '../blender/blenderStyles.js';

export const STARTER_SCRIPT_CONTENT = `"""Starter Music Video shot script.

PortOS passes the output movie path ({out}) and optional shot times ({start} {end}).
"""
import subprocess
import sys

out_path = sys.argv[1]
start_sec = float(sys.argv[2]) if len(sys.argv) > 2 else 0.0
end_sec = float(sys.argv[3]) if len(sys.argv) > 3 else 2.0
duration = max(0.5, end_sec - start_sec)

subprocess.run(
    [
        "ffmpeg",
        "-y",
        "-f", "lavfi",
        "-i", f"color=c=0x111827:s=1280x720:r=24:d={duration:.2f}",
        "-pix_fmt", "yuv420p",
        out_path,
    ],
    check=True,
)
`;

function nextStarterPath(folder, files) {
  const existing = new Set((files || []).map((file) => file.path.toLowerCase()));
  let path = `${folder}shot.py`;
  for (let n = 2; existing.has(path.toLowerCase()); n += 1) path = `${folder}shot-${n}.py`;
  return path;
}

/**
 * Adds code to the project: files or a whole folder from this computer, a new empty file, or an optional
 * runnable starter script. A file the project already has is only replaced after a question.
 * `target()` names the folder they go to ('' or ending in `/`), read once for each press. `keepFolderName`
 * keeps the name of a picked folder. `onAdded(paths, folder, meta)` follows once they are stored.
 */
export default function AddCode({ code, target, keepFolderName = false, starter = false, onAdded = null, children = null }) {
  const nameId = useId();
  const [name, setName] = useState(null); // the typed name while a new file is being named
  const [creating, setCreating] = useState(false);
  const busy = !code.files || !!code.adding || !!code.asking || creating;
  const taken = code.asking?.paths || [];

  const pick = async (event) => {
    const folder = target();
    const added = await code.add(event.target.files, (file) => {
      const inFolder = file.webkitRelativePath || file.name;
      return folder + (keepFolderName || !file.webkitRelativePath ? inFolder : inFolder.slice(inFolder.indexOf('/') + 1));
    });
    if (added.length) onAdded?.(added, folder, { starter: false });
  };
  const create = async (event) => {
    event.preventDefault();
    const folder = target(), path = folder + name.trim();
    if (!isShotCodePath(path)) { toast.error('Use a file name like shot.py, without spaces at the ends or a leading dot'); return; }
    setCreating(true);
    try {
      await saveMusicVideoShotCodeFile(code.projectId, { path, content: '', baseRevision: null }, { silent: true });
      setName(null);
      await code.refetch();
      code.setOpenPath(path);
      onAdded?.([path], folder, { starter: false });
    } catch (err) {
      toast.error(err?.message || `Could not create ${path}`);
    } finally {
      setCreating(false);
    }
  };
  const createStarter = async () => {
    const folder = target();
    const path = nextStarterPath(folder, code.files);
    setCreating(true);
    try {
      await saveMusicVideoShotCodeFile(code.projectId, { path, content: STARTER_SCRIPT_CONTENT, baseRevision: null }, { silent: true });
      setName(null);
      await code.refetch();
      code.setOpenPath(path);
      onAdded?.([path], folder, { starter: true });
    } catch (err) {
      toast.error(err?.message || `Could not create ${path}`);
    } finally {
      setCreating(false);
    }
  };

  return (
    <div className="min-w-0 space-y-1.5">
      <div className="flex min-w-0 flex-wrap items-center gap-1.5">
        <FilePickerButton multiple onChange={pick} disabled={busy} className={buttonCls}><Upload size={14} aria-hidden="true" /> Add files</FilePickerButton>
        <FilePickerButton directory onChange={pick} disabled={busy} className={buttonCls}><FolderPlus size={14} aria-hidden="true" /> Add folder</FilePickerButton>
        <button type="button" className={buttonCls} disabled={busy} aria-expanded={name !== null} onClick={() => setName(name === null ? '' : null)}>
          <FilePlus size={14} aria-hidden="true" /> New file
        </button>
        {starter && (
          <button type="button" className={buttonCls} disabled={busy} onClick={createStarter}>
            <FileCode size={14} aria-hidden="true" /> Starter script
          </button>
        )}
        {children}
        {code.adding && <JobProgress label="Adding" detail={`${formatCount(code.adding.done + 1)} of ${formatCount(code.adding.total)}`} className="text-xs text-port-text-muted" />}
      </div>
      {code.asking && (
        <InlineConfirmRow autoFocus tone="warning" confirmText="Replace" cancelText="Keep" aria-label="Files the project already has"
          onConfirm={() => code.asking.answer(true)} onCancel={() => code.asking.answer(false)}
          question={taken.length === 1 ? `The project already has ${taken[0]}. Replace it?` : `The project already has ${formatCount(taken.length)} of these files, such as ${taken[0]}. Replace them?`} />
      )}
      {code.truncated && (
        <p role="status" className="text-xs text-port-warning">
          This project has more than {formatCount(SHOT_CODE_LIMITS.files)} code files, so not all of them are listed. In Project settings, Code, delete what the shots do not need, such as rendered pictures.
        </p>
      )}
      {name !== null && (
        <form onSubmit={create} className="flex min-w-0 items-end gap-1.5">
          <span className="min-w-0 flex-1">
            <label htmlFor={nameId} className={labelCls}>Name of the new file</label>
            <input id={nameId} value={name} onChange={(event) => setName(event.target.value)} placeholder="shot.py" spellCheck={false} autoCapitalize="off" autoCorrect="off" className={`${inputCls} font-mono`} />
          </span>
          <button type="submit" className={buttonCls} disabled={busy || !name.trim()}>{creating ? 'Creating…' : 'Create'}</button>
        </form>
      )}
    </div>
  );
}
