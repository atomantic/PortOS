import { FormField } from '../ui/FormField';
import AutoSizeTextarea from '../ui/AutoSizeTextarea';
import ModelInputPreview from '../media/ModelInputPreview';
import GenerationDraftNotice from '../media/GenerationDraftNotice';
import { formatCount } from '../../lib/formatters';

/**
 * The VideoGen prompt box with its submitted-length counter, the backend cap
 * warning, and the exact model-input preview. `promptFields` is the form's
 * prompt group; `gates` is `useVideoGenSubmitGates()`.
 */
export default function VideoGenPromptField({ promptFields, draft, gates, modelInputPreview, houseRules }) {
  const { prompt, setPrompt } = promptFields;
  const { promptCap, promptCapLabel, submittedPromptLength, promptOverLimit, showNegativePromptHint } = gates;
  return (
    <FormField label="Prompt" labelClassName="block text-xs font-medium text-port-text-muted mb-1">
      <AutoSizeTextarea
        value={prompt}
        onChange={(e) => setPrompt(e.target.value)}
        rows={3}
        className="w-full bg-port-bg border border-port-border rounded-lg px-3 py-2 text-sm text-port-text focus:outline-hidden focus:border-port-accent disabled:opacity-50 min-h-[80px] @3xl/video-form:min-h-[160px]"
        placeholder="Describe the video you want to generate..."
      />
      {/* The count is the SUBMITTED length, so a style preset that
          pushes a short-looking prompt past reactor's cap is visible
          here instead of surfacing as a 400 after Generate. */}
      <p className={`mt-1 text-[11px] leading-snug ${promptOverLimit ? 'text-port-error' : 'text-port-text-muted'}`}>
        {promptCap != null
          ? `${formatCount(submittedPromptLength)} / ${formatCount(promptCap)} characters`
          : `${formatCount(submittedPromptLength)} characters`}
      </p>
      <GenerationDraftNotice notice={draft?.notice} onStartEmpty={draft?.startEmpty} />
      {/* Only crossing the cap is worth announcing; the count itself
          changes on every keystroke and would be pure noise. */}
      {promptOverLimit && (
        <p className="mt-1 text-[11px] text-port-error leading-snug" role="status">
          {promptCapLabel} will reject this — shorten the prompt. Style presets count toward the limit.
        </p>
      )}
      <div className="mt-2">
        <ModelInputPreview preview={modelInputPreview} prompt={prompt} houseRules={houseRules} />
      </div>
      {/* negativePromptSupported is already true for Grok and Runway, so this only fires on local lanes. */}
      {showNegativePromptHint && (
        <p className="mt-1 text-[11px] text-port-text-muted leading-snug">
          This model does not use a negative prompt.
        </p>
      )}
    </FormField>
  );
}
