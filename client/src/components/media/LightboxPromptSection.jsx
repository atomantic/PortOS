import LimitedTextarea, { isTextOverLimit } from '../ui/LimitedTextarea.jsx';
import { useEffect, useState } from 'react';
import { Copy } from '../icons';

const PROMPT_MAX = 8000;
// A title names an uploaded/downloaded video that has no prompt; display-only.
const shownText = (item) => (item.prompt === '(no prompt)' && item.title ? item.title : item.prompt);
const savedPromptOf = (item) => (item.prompt === '(no prompt)' ? '' : (item.prompt || ''));
// Prompts edited but not saved, by item key: Next, Previous and closing the viewer must not drop the text.
const unsavedPrompts = new Map();
const draftOf = (item) => unsavedPrompts.get(item.key) ?? savedPromptOf(item);

// The prompt block: a read-only preview while a compact list item hydrates,
// an editable textarea when the host passes onPromptChange, otherwise a
// copyable read-only view.
export default function LightboxPromptSection({ item, onPromptChange, copy }) {
  const [promptDraft, setPromptDraft] = useState('');
  const [promptStatus, setPromptStatus] = useState('idle');
  const [promptSaving, setPromptSaving] = useState(false);
  useEffect(() => {
    setPromptDraft(draftOf(item));
    setPromptStatus('idle');
  }, [item?.key, item?.prompt]);
  const editPrompt = (text) => {
    setPromptDraft(text);
    setPromptStatus('idle');
    if (item.key && text !== savedPromptOf(item)) unsavedPrompts.set(item.key, text);
    else unsavedPrompts.delete(item.key);
  };
  const savePrompt = async () => {
    if (!onPromptChange || promptSaving) return;
    setPromptSaving(true);
    setPromptStatus('saving');
    await onPromptChange(item, promptDraft).then(
      () => {
        if (unsavedPrompts.get(item.key) === promptDraft) unsavedPrompts.delete(item.key);
        setPromptStatus('saved');
      },
      () => setPromptStatus('error'),
    );
    setPromptSaving(false);
  };

  if (item.compact) {
    return (
      <div>
        <span className="block mb-1 text-gray-500 uppercase tracking-wide">Prompt</span>
        <p className="text-gray-400 whitespace-pre-wrap">{shownText(item)}</p>
        {item.detailError
          ? <p role="alert" className="mt-1 text-port-error">Full details could not be loaded. Close and reopen to retry.</p>
          : <p role="status" className="mt-1 text-gray-500">Loading full details…</p>}
      </div>
    );
  }
  if (onPromptChange) {
    return (
      <div>
        <div className="flex items-center justify-between mb-1">
          <label htmlFor="media-prompt" className="text-gray-500 uppercase tracking-wide">Prompt</label>
          <div className="flex items-center gap-2 text-[10px] text-gray-500">
            {promptStatus === 'idle' && promptDraft !== savedPromptOf(item) && <span>Not saved</span>}
            {promptStatus === 'saving' && <span>Saving…</span>}
            {promptStatus === 'saved' && <span className="text-port-success">Saved</span>}
            {promptStatus === 'error' && <span role="alert" className="text-port-error">Save failed</span>}
          </div>
        </div>
        <LimitedTextarea id="media-prompt" value={promptDraft}
          onChange={(e) => editPrompt(e.target.value.slice(0, PROMPT_MAX))}
          placeholder="Add the prompt used to create this media" rows={5} limit={PROMPT_MAX}
          className="w-full bg-port-bg border border-port-border rounded p-2 text-xs text-port-text placeholder:text-port-text-subtle focus:outline-none focus:border-port-accent resize-y" />
        <div className="flex justify-end mt-1">
          <button type="button" onClick={savePrompt} disabled={promptSaving || isTextOverLimit(promptDraft, PROMPT_MAX) || promptDraft === savedPromptOf(item)} className="port-btn port-btn-primary min-h-[44px] min-w-[44px]">Save prompt</button>
        </div>
      </div>
    );
  }
  if (!item.prompt) return null;
  return (
    <div>
      <div className="flex items-center justify-between mb-1">
        <span className="text-gray-500 uppercase tracking-wide">Prompt</span>
        <button
          type="button"
          onClick={() => copy(item.prompt, 'Prompt')}
          className="min-h-[44px] min-w-[44px] inline-flex items-center justify-center p-1 rounded text-gray-400 hover:text-white hover:bg-port-border/50"
          title="Copy prompt" aria-label="Copy prompt"
        >
          <Copy className="w-3 h-3" />
        </button>
      </div>
      <p className="text-gray-200 whitespace-pre-wrap">{shownText(item)}</p>
    </div>
  );
}
