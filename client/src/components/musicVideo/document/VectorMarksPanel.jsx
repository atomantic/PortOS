import { useId, useRef, useState } from 'react';
import { authorMusicVideoMark, musicVideoMarkPreviewUrl, deleteMusicVideoMark, renameMusicVideoMark, uploadMusicVideoMark } from '../../../services/apiMusicVideo.js';
import { MARK_LIMIT, MARK_MAX_BYTES } from '../../../../../server/lib/musicVideo/vectorMarkLimits.js';
import { MARK_DESCRIPTION_MAX, buildVectorMarkPrompt } from '../../../../../server/lib/musicVideo/vectorMarkPrompt.js';
import SentPromptPanel from '../../media/SentPromptPanel.jsx';
import CollapsibleListItem from '../../ui/CollapsibleListItem.jsx';
import ConfirmButtonPair from '../../ui/ConfirmButtonPair';
import useConfirmDelete from '../../../hooks/useConfirmDelete';
import { compactButtonClass as button, inputXsClass as input } from '../controlClasses.js';

function MarkRow({ projectId, mark, busy, confirming, onRequestDelete, onCancelDelete, rename, remove }) {
  const id = useId();
  const [name, setName] = useState(mark.name);
  const deleteTriggerRef = useRef(null);
  return <div className="flex flex-wrap items-center gap-2">
    <img key={mark.svg} src={musicVideoMarkPreviewUrl(projectId, mark.id)} alt={mark.name} loading="lazy" className="size-12 rounded bg-gray-200" />
    <label htmlFor={id} className="sr-only">Mark name for {mark.name}</label>
    <input id={id} value={name} maxLength={100} onChange={e => setName(e.target.value)} className={input} />
    <button type="button" className={button} disabled={busy || !name.trim() || name.trim() === mark.name} onClick={() => rename(name)}>Rename</button>
    {confirming ? (
      <ConfirmButtonPair
        confirmText="Confirm delete"
        busy={busy}
        returnFocusRef={deleteTriggerRef}
        ariaLabel={`Confirm delete mark ${mark.name}`}
        onConfirm={remove}
        onCancel={onCancelDelete}
      />
    ) : (
      <button ref={deleteTriggerRef} type="button" className={button} disabled={busy} onClick={onRequestDelete}>Delete</button>
    )}
  </div>;
}

export default function VectorMarksPanel({ project, busy, run, provider, authoringValid }) {
  const id = useId();
  const [description, setDescription] = useState('');
  const [name, setName] = useState('');
  const [removed, setRemoved] = useState(null);
  const { isConfirming, requestDelete, cancelDelete } = useConfirmDelete();
  const marks = project.marks || [];
  const rows = [...marks];
  if (removed && !marks.some(mark => mark.id === removed.mark.id)) rows.splice(removed.index, 0, removed.mark);
  const full = marks.length >= MARK_LIMIT;
  const options = { silent: true };
  const composed = buildVectorMarkPrompt(description);
  const author = async () => {
    const saved = await run('author-mark', () => authorMusicVideoMark(project.id, { ...provider, name, description }, options), 'Original mark added');
    if (saved) { setName(''); setDescription(''); }
  };
  const upload = file => run('upload-mark', async () => {
    if (file.size > MARK_MAX_BYTES) throw new Error('Each SVG mark must fit in 64 KiB');
    const svg = await file.text();
    return uploadMusicVideoMark(project.id, { name: file.name.replace(/\.svg$/i, '').trim().slice(0, 100) || 'Mark', svg }, options);
  }, 'Mark added');
  return <details className="space-y-2 rounded border border-port-border p-2 text-xs">
    <summary className="cursor-pointer min-h-11">Marks ({marks.length}/{MARK_LIMIT})</summary>
    {rows.map((mark, index) => <CollapsibleListItem key={mark.id} removing={removed?.mark.id === mark.id && !marks.some(m => m.id === mark.id)}
      onExited={() => setRemoved(null)}>
      <MarkRow projectId={project.id} key={mark.name} mark={mark} busy={!!busy} confirming={isConfirming(mark.id)}
        onRequestDelete={() => requestDelete(mark.id)} onCancelDelete={cancelDelete}
        rename={value => run('rename-mark', () => renameMusicVideoMark(project.id, mark.id, value, options), 'Mark renamed')}
        remove={async () => {
          const result = await run('delete-mark', () => deleteMusicVideoMark(project.id, mark.id, options), 'Mark deleted');
          cancelDelete();
          if (result) setRemoved({ mark, index });
        }} />
    </CollapsibleListItem>)}
    <label htmlFor={id + '-file'} className="block">Upload SVG · up to 64 KiB</label>
    <input id={id + '-file'} type="file" accept=".svg,image/svg+xml" className="max-w-full" disabled={!!busy || full}
      onChange={event => { const file = event.target.files?.[0]; event.target.value = ''; if (file) upload(file); }} />
    <label htmlFor={id + '-name'} className="block">New mark name</label>
    <input id={id + '-name'} className={input} value={name} maxLength={100} onChange={event => setName(event.target.value)} />
    <label htmlFor={id + '-brief'} className="block">Describe the original mark</label>
    <textarea id={id + '-brief'} className={input + ' w-full'} rows={2} value={description} onChange={event => setDescription(event.target.value)} />
    <p>{description.length} / {MARK_DESCRIPTION_MAX} characters</p>
    {!!description && <SentPromptPanel prompt={description} sentPrompt={composed.sentPrompt} additions={composed.promptAdditions} />}
    <button type="button" className={button} disabled={!!busy || full || !authoringValid || !name.trim() || !description.trim() || description.length > MARK_DESCRIPTION_MAX}
      onClick={author}>{busy === 'author-mark' ? 'Authoring mark…' : 'Author original mark'}</button>
  </details>;
}
