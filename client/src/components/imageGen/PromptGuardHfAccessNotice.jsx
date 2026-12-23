import ListLoadError from '../ui/ListLoadError';
import { useEffect, useState } from 'react';
import { KeyRound } from '../icons';
import HfTokenBanner, { GatedModelList, HF_SOURCE_LABEL } from './HfTokenBanner';
import InlineStatus from '../ui/InlineStatus';

const DEFAULT_MODEL = {
  name: 'Llama Prompt Guard 2 86M',
  sourceUrl: 'https://huggingface.co/meta-llama/Llama-Prompt-Guard-2-86M',
};

/**
 * Hugging Face access prerequisite for the managed Prompt Guard classifier.
 *
 * A token and gated-model approval are separate facts: the token can already be
 * configured while the model owner still has to approve the usage request. The
 * caller supplies the central tri-state token status so an unavailable status
 * check never flashes a false "add a token" form.
 */
export default function PromptGuardHfAccessNotice({ tokenPresent, tokenSource, tokenError, onRetry, model, onSaved }) {
  const [replacing, setReplacing] = useState(false);
  const resolvedModel = {
    name: typeof model?.name === 'string' && model.name.trim() ? model.name.trim() : DEFAULT_MODEL.name,
    sourceUrl: typeof model?.sourceUrl === 'string' && model.sourceUrl.trim()
      ? model.sourceUrl.trim()
      : DEFAULT_MODEL.sourceUrl,
  };
  const accessModel = {
    label: resolvedModel.name,
    url: resolvedModel.sourceUrl,
    linkLabel: 'Open model card and submit usage request',
  };

  useEffect(() => {
    if (!tokenPresent) setReplacing(false);
  }, [tokenPresent]);

  const handleSaved = () => {
    setReplacing(false);
    onSaved?.();
  };

  const loadError = tokenError && <ListLoadError what="Hugging Face token status" error={tokenError} onRetry={onRetry} />;
  if (tokenPresent === null) {
    if (loadError) return loadError;
    return (
      <InlineStatus as="div" className="flex items-center gap-2 text-xs text-gray-400" data-testid="prompt-guard-hf-checking">Checking Hugging Face token status…</InlineStatus>
    );
  }

  if (!tokenPresent || replacing) {
    return (
      <div data-testid="prompt-guard-hf-token-entry" className="space-y-2">
        {loadError}
        <p className="text-xs text-port-warning">
          Prompt Guard is a gated Hugging Face model. Submit the usage request on its model card and accept
          any terms before installing; the token below only authenticates the download.
        </p>
        <HfTokenBanner models={[accessModel]} onSaved={handleSaved} />
      </div>
    );
  }

  return (
    <div data-testid="prompt-guard-hf-access" className="rounded-lg border border-port-border bg-port-bg/40 p-3 text-xs text-gray-400">
      {loadError}
      <div className="flex items-center gap-1.5 font-medium text-port-success">
        <KeyRound className="h-3.5 w-3.5" />
        Hugging Face token configured
        {HF_SOURCE_LABEL[tokenSource] ? ` (${HF_SOURCE_LABEL[tokenSource]})` : ''}
      </div>
      <p className="mt-1">
        A token does not grant gated access by itself. Submit the usage request and accept the model terms
        on your Hugging Face account before retrying the install:
      </p>
      <GatedModelList models={[accessModel]} linkClassName="text-port-accent hover:underline" />
      <button
        type="button"
        onClick={() => setReplacing(true)}
        className="mt-2 text-xs underline text-port-text-muted hover:text-port-text pointer-coarse:min-h-11"
      >
        Use a different token
      </button>
    </div>
  );
}
