import { useEffect, useRef, useState } from 'react';
import SentPromptPanel from '../../media/SentPromptPanel';

const DEBOUNCE_MS = 400;

/**
 * "What this will send" for a Publish-stage model call: the exact prompt and
 * its labeled additions from the server's own builder (the same one the run
 * route uses), fetched once the section is opened and refreshed, debounced,
 * when `inputKey` (the serialized request body) changes. No provider is called.
 * `load` receives request options and returns `{ prompt, promptAdditions }`.
 */
export default function PromptPreview({ summary, load, inputKey, disabled = false }) {
  const [open, setOpen] = useState(false);
  const [result, setResult] = useState(null);
  // A preview from before a title or request change is not the current prompt.
  const preview = result?.key === inputKey ? result.preview : null;
  const failed = result?.key === inputKey && result.failed;
  // `load` is a fresh closure each render; `inputKey` names the request it sends.
  const loadRef = useRef(load);
  loadRef.current = load;
  useEffect(() => {
    if (!open || disabled) return undefined;
    let active = true;
    const timer = setTimeout(() => {
      loadRef.current({ silent: true })
        .then((res) => { if (active) setResult({ key: inputKey, preview: res || null, failed: !res }); })
        .catch(() => { if (active) setResult({ key: inputKey, preview: null, failed: true }); });
    }, DEBOUNCE_MS);
    return () => { active = false; clearTimeout(timer); };
  }, [open, disabled, inputKey]);
  return (
    <details open={open} onToggle={(e) => setOpen(e.currentTarget.open)} className="space-y-1">
      <summary className="cursor-pointer min-h-[44px] pointer-fine:sm:min-h-0 flex items-center">{summary}</summary>
      {preview && <SentPromptPanel prompt="" sentPrompt={preview.prompt} additions={preview.promptAdditions || []} alwaysShowFull />}
      {open && !preview && <p role="status" className="text-[11px] text-port-text-muted">{failed ? 'The prompt could not be previewed right now. Fix what the form flags and try again.' : 'Loading the prompt…'}</p>}
    </details>
  );
}
