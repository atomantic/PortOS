/** Ask one web research question: the question, its depth and the agent, with the exact prompt on request. */
import { useId, useRef, useState } from 'react';
import { Link } from '../../../lib/router/index.js';
import { RESEARCH_DEPTH_IDS, RESEARCH_DEPTHS, RESEARCH_QUESTION_MAX_CHARS } from '../../../../../server/lib/brain/researchSpec.js';
import { PROVIDERS_PAGE_PATH } from '../../../../../server/lib/navManifest.js';
import useProviderModels from '../../../hooks/useProviderModels.js';
import { supportsWebOnlyOneShot } from '../../../lib/providers/providerSelection.js';
import { previewResearch, startResearch } from '../../../services/apiResearch.js';
import SentPromptPanel from '../../media/SentPromptPanel.jsx';
import ProviderModelSelector from '../../ProviderModelSelector.jsx';
import FormAlert from '../../ui/FormAlert.jsx';
import LimitedTextarea from '../../ui/LimitedTextarea.jsx';
import ListLoadError from '../../ui/ListLoadError.jsx';

const FIELD = 'w-full rounded-lg border border-port-border bg-port-bg px-3 py-2 text-sm text-port-text';

export default function ResearchForm({ onStarted }) {
  const id = useId();
  const [question, setQuestion] = useState('');
  const [depth, setDepth] = useState('quick');
  const [effort, setEffort] = useState('');
  const [preview, setPreview] = useState(null);
  const [busy, setBusy] = useState(null); // null | 'preview' | 'start'
  const [error, setError] = useState(null);
  const llm = useProviderModels({ filter: supportsWebOnlyOneShot, withEffort: true, silent: true });
  const wording = useRef('');
  wording.current = `${depth}\n${question}`;

  const asked = question.trim().length > 0 && question.length <= RESEARCH_QUESTION_MAX_CHARS;
  const noProvider = !llm.loading && !llm.error && llm.providers.length === 0;

  const change = (apply) => (value) => {
    apply(value);
    // The prompt on show belongs to the wording it was made from.
    setPreview(null);
    setError(null);
  };

  const act = async (kind, work) => {
    if (busy) return;
    setBusy(kind);
    setError(null);
    await work().catch((err) => setError(err.message));
    setBusy(null);
  };
  const showPrompt = () => act('preview', async () => {
    const from = wording.current;
    const result = await previewResearch({ question, depth }, { silent: true });
    if (wording.current === from) setPreview({ question, ...result });
  });
  const start = () => act('start', async () => {
    onStarted(await startResearch({
      question, depth, providerId: llm.selectedProviderId, model: llm.selectedModel || undefined, effort: effort || undefined,
    }, { silent: true }));
  });

  return (
    <form
      aria-label="Ask a research question"
      aria-describedby={error ? `${id}-error` : undefined}
      className="space-y-3 rounded-lg border border-port-border bg-port-card p-3 sm:p-4"
      onSubmit={(event) => { event.preventDefault(); if (asked && llm.selectedProviderId) start(); }}
    >
      <div>
        <label htmlFor={`${id}-question`} className="mb-1 block text-sm text-port-text">Question</label>
        <LimitedTextarea
          id={`${id}-question`} rows={3} limit={RESEARCH_QUESTION_MAX_CHARS} value={question} className={FIELD}
          onChange={(event) => change(setQuestion)(event.target.value)}
        />
      </div>
      <div className="flex flex-wrap items-end gap-3">
        <div>
          <label htmlFor={`${id}-depth`} className="mb-1 block text-xs text-port-text-muted">Depth</label>
          <select id={`${id}-depth`} value={depth} onChange={(event) => change(setDepth)(event.target.value)}
            className="min-h-[36px] rounded-lg border border-port-border bg-port-bg px-2 py-1.5 text-sm text-port-text pointer-coarse:min-h-11">
            {RESEARCH_DEPTH_IDS.map((key) => {
              const { label, minutes, lookups } = RESEARCH_DEPTHS[key];
              return <option key={key} value={key}>{`${label}: up to ${minutes} minutes, about ${lookups} lookups`}</option>;
            })}
          </select>
        </div>
        <div className="min-w-0 flex-1 basis-72">
          <ProviderModelSelector
            providers={llm.providers} selectedProviderId={llm.selectedProviderId} selectedModel={llm.selectedModel}
            availableModels={llm.availableModels} onModelChange={llm.setSelectedModel}
            onProviderChange={(value) => { llm.setSelectedProviderId(value); setEffort(''); }}
            effort={effort} onEffortChange={setEffort} compose={false} loading={llm.loading}
            emptyProviderOption={noProvider ? 'No agent available' : undefined} disabled={noProvider}
          />
        </div>
      </div>
      {llm.error && <ListLoadError what="agents" error={llm.error} onRetry={llm.retry} />}
      {noProvider && (
        <p className="text-sm text-port-text-muted">
          Web research needs the Claude Code CLI, because it can switch off every tool except web search and page reading.{' '}
          <Link to={PROVIDERS_PAGE_PATH} className="text-port-accent hover:underline">Open Providers</Link> to turn it on.
        </p>
      )}
      <p className="text-xs text-port-text-muted">The agent can search the web and read pages. It cannot run commands or open your files, and PortOS adds none of your records to the question.</p>
      <FormAlert id={`${id}-error`}>{error}</FormAlert>
      <div className="flex flex-wrap gap-2">
        <button type="submit" className="port-btn port-btn-primary" disabled={!asked || !llm.selectedProviderId || busy !== null}>
          {busy === 'start' ? 'Starting…' : 'Start research'}
        </button>
        <button type="button" className="port-btn port-btn-secondary" disabled={!asked || busy !== null} onClick={showPrompt}>
          {busy === 'preview' ? 'Loading…' : 'Preview prompt'}
        </button>
      </div>
      {preview && (
        <div className="text-xs">
          <SentPromptPanel prompt={preview.question} sentPrompt={preview.sentPrompt} additions={preview.promptAdditions} initiallyExpanded />
        </div>
      )}
    </form>
  );
}
