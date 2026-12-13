import { useEffect } from 'react';
import { request } from '../../services/apiCore.js';
import toast from '../ui/Toast';
import { GENERATION_MODE_LABELS } from '../../../../server/lib/generationModes.js';

/** Resolve an opaque Review Hub link into editable text; never selects or starts a provider. */
export function useMindRenderProposal({
  id, kind, setSearchParams, setPrompt, setNegativePrompt, setStylePreset, setSelectedUniverse,
}) {
  useEffect(() => {
    if (!id) return undefined;
    const controller = new AbortController();
    request(`/notifications/render-proposal/${encodeURIComponent(id)}`, { signal: controller.signal, silent: true })
      .then((draft) => {
        if (controller.signal.aborted) return;
        if (draft?.kind !== kind || typeof draft.prompt !== 'string') throw new Error('This draft is for a different media type.');
        setPrompt(draft.prompt);
        setNegativePrompt('');
        setStylePreset(null);
        setSelectedUniverse(null);
        setSearchParams((previous) => {
          const next = new URLSearchParams(previous);
          if (next.get('mindRenderProposal') === id) next.delete('mindRenderProposal');
          return next;
        }, { replace: true });
        const provider = Object.hasOwn(GENERATION_MODE_LABELS, draft.backend) ? GENERATION_MODE_LABELS[draft.backend] : null;
        toast.success(provider
          ? `Prompt loaded. Review it, then choose ${provider} or another provider.`
          : 'Prompt loaded. Review it, choose a provider, then render.');
      })
      .catch((error) => {
        if (!controller.signal.aborted) toast.error(error.message || 'Could not open the render proposal.');
      });
    return () => controller.abort();
  }, [id, kind, setSearchParams, setPrompt, setNegativePrompt, setStylePreset, setSelectedUniverse]);
}
