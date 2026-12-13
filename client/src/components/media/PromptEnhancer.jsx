import { useState } from 'react';
import { Sparkles, Wand2, ChevronDown, ChevronUp } from '../icons';
import { DefaultModelRunsOn } from '../models/DefaultModelWidget';
import useDefaultModel, { defaultModelSelection } from '../../hooks/useDefaultModel';
import { refineMediaPrompt } from '../../services/apiMediaJobs.js';
import toast from '../ui/Toast';
import BrailleSpinner from '../BrailleSpinner';
import SentPromptPanel from './SentPromptPanel';
import { shortenedLabels } from './shortenedFields';

export default function PromptEnhancer({
  kind = 'image', // 'image' | 'video'
  prompt,
  setPrompt,
  negativePrompt = '',
  setNegativePrompt,
  renderConfig = {},
  // Hard character cap the selected render backend enforces on the prompt it
  // receives (reactor.inc fast-h3: 800, minus whatever a style preset prefixes).
  // Passed to the refiner so the model writes inside the budget instead of
  // handing back a richer prompt the renderer rejects outright. Omit when the
  // backend has no cap.
  maxPromptLength,
  disabled = false,
}) {
  const [isOpen, setIsOpen] = useState(false);
  const [enhancing, setEnhancing] = useState(false);
  // What the last Enhance sent the AI: the user's prompt inside PortOS's
  // instructions and policy clause, each listed as a chip (#11317).
  const [lastSent, setLastSent] = useState(null);
  const defaultModel = useDefaultModel();
  const selection = defaultModelSelection(defaultModel);

  const handleEnhance = async () => {
    if (!prompt || !prompt.trim()) {
      toast.error('Please enter a prompt to enhance');
      return;
    }

    setEnhancing(true);
    try {
      const result = await refineMediaPrompt({
        kind,
        prompt: prompt.trim(),
        negativePrompt: negativePrompt?.trim() || '',
        ...(selection.providerId ? { providerId: selection.providerId } : {}),
        ...(selection.model ? { model: selection.model } : {}),
        ...(selection.effort ? { effort: selection.effort } : {}),
        renderConfig,
        maxPromptLength: maxPromptLength > 0 ? maxPromptLength : undefined,
      });

      setLastSent(typeof result?.sentPrompt === 'string'
        ? { prompt: prompt.trim(), sentPrompt: result.sentPrompt, additions: result.promptAdditions || [] }
        : null);
      if (result?.prompt) {
        setPrompt(result.prompt);
        if (setNegativePrompt && result.negativePrompt != null) {
          setNegativePrompt(result.negativePrompt);
        }
        // Say so when the model overshot a cap and the server had to cut the
        // tail — otherwise the trim reads as the AI losing detail.
        const applied = setNegativePrompt && result.negativePrompt != null ? ['prompt', 'negativePrompt'] : ['prompt'];
        const shortened = shortenedLabels(result.truncatedFields ?? (result.truncated ? ['prompt'] : []), applied);
        if (shortened.length) {
          const limit = result.promptLimit ?? maxPromptLength;
          toast.warning(`Prompt enhanced, then shortened: ${shortened.join(', ')}${shortened.includes('prompt') ? ` (prompt limit ${limit} characters)` : ''}`);
        } else {
          toast.success('Prompt enhanced!');
        }
      }
    } catch {
      // refineMediaPrompt routes through request() which already toasts on error
    } finally {
      setEnhancing(false);
    }
  };

  return (
    <div className="space-y-2 my-1">
      <div className="flex items-center justify-between gap-2">
        <button
          type="button"
          onClick={() => setIsOpen((prev) => !prev)}
          disabled={disabled || enhancing}
          className="inline-flex items-center gap-1.5 text-xs text-port-accent hover:text-port-accent/80 font-medium transition-colors disabled:opacity-50 min-h-[36px] px-1"
          aria-expanded={isOpen}
          aria-label="Toggle AI prompt enhancement options"
        >
          <Sparkles className="w-3.5 h-3.5" />
          <span>Enhance with AI</span>
          {isOpen ? <ChevronUp className="w-3 h-3" /> : <ChevronDown className="w-3 h-3" />}
        </button>

        {!isOpen && (
          <button
            type="button"
            onClick={handleEnhance}
            disabled={disabled || enhancing || !prompt?.trim()}
            className="inline-flex items-center gap-1 px-2.5 py-1 rounded-lg bg-port-accent/15 border border-port-accent/30 text-port-accent text-xs font-medium hover:bg-port-accent/25 transition-colors disabled:opacity-50 min-h-[32px]"
            title="Enhance prompt with the default AI model"
          >
            {enhancing ? (
              <>
                <BrailleSpinner />
                <span>Enhancing…</span>
              </>
            ) : (
              <>
                <Wand2 className="w-3.5 h-3.5" />
                <span>Enhance</span>
              </>
            )}
          </button>
        )}
      </div>

      {isOpen && (
        <div className="p-3 bg-port-bg/70 border border-port-border rounded-lg space-y-3">
          <div className="text-xs font-semibold text-gray-300 flex items-center justify-between">
            <span>AI Prompt Enhancer Settings</span>
          </div>

          {maxPromptLength > 0 && (
            <p className="text-[11px] text-gray-500 leading-snug">
              The enhanced prompt will be kept within {maxPromptLength} characters — this render backend rejects a longer prompt.
            </p>
          )}

          <DefaultModelRunsOn />

          <div className="flex justify-end gap-2 pt-1">
            <button
              type="button"
              onClick={handleEnhance}
              disabled={disabled || enhancing || !prompt?.trim()}
              className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg bg-port-accent text-white text-xs font-medium hover:bg-port-accent/80 transition-colors disabled:opacity-50 min-h-[36px]"
            >
              {enhancing ? (
                <>
                  <BrailleSpinner />
                  <span>Enhancing Prompt…</span>
                </>
              ) : (
                <>
                  <Sparkles className="w-3.5 h-3.5" />
                  <span>Enhance Prompt</span>
                </>
              )}
            </button>
          </div>
        </div>
      )}
      {lastSent && (
        <div className="text-xs">
          <span className="block mb-1 text-gray-500">Last sent to the AI</span>
          <SentPromptPanel prompt={lastSent.prompt} sentPrompt={lastSent.sentPrompt} additions={lastSent.additions} />
        </div>
      )}
    </div>
  );
}
