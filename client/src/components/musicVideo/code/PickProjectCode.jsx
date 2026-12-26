import { useId, useState } from 'react';
import toast from '../../ui/Toast';
import { isShotCodeRef, shotCodeRefCovers } from '../../../../../server/lib/musicVideo/musicVideoShotCode.js';
import { buttonCls, inputCls, labelCls } from '../blender/blenderStyles.js';

const SUGGESTIONS = 400;

/** Every folder on the way to the files, each ending in `/`. */
const foldersOf = (files) => [...new Set(files.flatMap(({ path }) => path.split('/').slice(0, -1).map((_, index, names) => `${names.slice(0, index + 1).join('/')}/`)))];

/** Picks a file or folder the project already has, by its path. What the references in `held` cover is not suggested. */
export default function PickProjectCode({ files, held, action, disabled = false, onPick }) {
  const inputId = useId(), listId = useId();
  const [text, setText] = useState('');
  const options = [...foldersOf(files), ...files.map((file) => file.path)].filter((path) => !held.some((ref) => shotCodeRefCovers(ref, path)));
  const pick = (event) => {
    event.preventDefault();
    const typed = text.trim();
    // A folder may be typed without its closing slash.
    const ref = [typed, `${typed}/`].find((entry) => isShotCodeRef(entry) && files.some((file) => shotCodeRefCovers(entry, file.path)));
    if (!ref) { toast.error(`The project has no code file or folder called ${typed}`); return; }
    setText('');
    onPick(ref);
  };
  return (
    <form onSubmit={pick} className="flex min-w-0 items-end gap-1.5">
      <span className="min-w-0 flex-1">
        <label htmlFor={inputId} className={labelCls}>File or folder of this project</label>
        <input id={inputId} list={listId} value={text} onChange={(event) => setText(event.target.value)} placeholder="engine/" spellCheck={false}
          autoCapitalize="off" autoCorrect="off" className={`${inputCls} font-mono`} />
        <datalist id={listId}>{options.slice(0, SUGGESTIONS).map((path) => <option key={path} value={path} />)}</datalist>
      </span>
      <button type="submit" className={buttonCls} disabled={disabled || !text.trim()}>{action}</button>
    </form>
  );
}
