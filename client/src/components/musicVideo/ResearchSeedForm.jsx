import { useEffect, useRef, useState } from 'react';
import { Search } from '../icons';
import ProviderModelSelector from '../ProviderModelSelector.jsx';
import SentPromptPanel from '../media/SentPromptPanel.jsx';
import InfoTooltip from '../ui/InfoTooltip';
import JobProgress from '../ui/JobProgress.jsx';
import useProviderModels from '../../hooks/useProviderModels.js';
import { supportsWebOnlyOneShot } from '../../lib/providers/providerSelection.js';
import { subscribeSocketEvent } from '../../hooks/useSocketEvent';
import useMusicVideoResearchRuns from '../../hooks/useMusicVideoResearchRuns.js';
import { cancelMusicVideoResearch } from '../../services/apiMusicVideoStories.js';

const BUTTON = 'inline-flex min-h-[44px] items-center gap-1 rounded border border-port-border px-3 py-1.5 text-sm disabled:opacity-50 pointer-fine:sm:min-h-0';
const COUNTS = [1, 2, 3, 4];
const OPEN_HINT = 'Opens a short form first (subject, photo count, agent); nothing runs until you press Find photos there.';

/** What the agent can do while it reads untrusted pages. A composed pick has no record here to judge by. */
const toolsNote = (picked) => {
  if (supportsWebOnlyOneShot(picked)) return 'This agent gets web search and page reading only. Its other tools are off while it reads web pages.';
  if (picked) return 'This agent keeps its other tools (such as commands, files and MCP servers) while it reads web pages.';
  return 'Only the Claude Code CLI can be limited to web search and page reading. Any other agent keeps its other tools while it reads web pages.';
};

/**
 * Research and seed (#14822), shared by a shot and a roster cameo: the subject,
 * how many photos, and the agent that searches (agent CLIs only: a direct API
 * model has no web search). `start(body)` posts the request; the result
 * arrives as `music-video:research-seed` for `match` (`{ sceneId }` or
 * `{ cameoId }`), and `onSaved(project)` applies the saved record.
 */
export default function ResearchSeedForm({ projectId, match, start, onSaved, room, limitNote, defaultSubject = '', disabled = false, intro }) {
  const [open, setOpen] = useState(false);
  const [subject, setSubject] = useState(defaultSubject);
  const [count, setCount] = useState(3);
  const llm = useProviderModels({ withEffort: true, silent: true, enabled: open });
  const [effort, setEffort] = useState('');
  const [executionOptions, setExecutionOptions] = useState({});
  const [status, setStatus] = useState(null); // null | 'running' | { error } | { added }
  const [sent, setSent] = useState(null);
  const [runId, setRunId] = useState(null);
  const [canceling, setCanceling] = useState(false);
  const flight = useRef(false);
  const saved = useRef(onSaved);
  saved.current = onSaved;
  const searchProviders = (llm.providers || []).filter((p) => p?.type !== 'api');
  const picked = (llm.providers || []).find((p) => p?.id === llm.selectedProviderId);
  const providerId = picked?.type === 'api' ? '' : llm.selectedProviderId;
  const webOnly = supportsWebOnlyOneShot(picked);
  const [key, value] = Object.entries(match)[0];
  const fieldId = `mv-research-${value}`;

  useEffect(() => {
    const receive = (event) => {
      if (event?.projectId !== projectId || event?.[key] !== value) return;
      if (event.status === 'running') { setStatus('running'); setRunId(event.runId ?? null); return; }
      setRunId(null);
      setCanceling(false);
      if (event.status === 'canceled') { setStatus(null); return; }
      if (event.status === 'failed') { setStatus({ error: event.error || 'Research found no usable photos.' }); return; }
      if (event.project) saved.current(event.project);
      setStatus({ added: event.added || 0 });
    };
    const stopResearchSeed = subscribeSocketEvent('music-video:research-seed', receive);
    return () => stopResearchSeed();
  }, [projectId, key, value]);

  // A reload loses the run this form started; the project-wide run list (one shared request) reattaches
  // it so it shows and cancels without the form being opened.
  const runs = useMusicVideoResearchRuns(projectId);
  const current = runs.find((r) => r[key] === value);
  const currentRunId = current?.runId;
  const currentCanceling = current?.status === 'cancelling';
  useEffect(() => {
    if (!currentRunId) return;
    setStatus((prev) => prev ?? 'running');
    setRunId((prev) => prev ?? currentRunId);
    setCanceling(currentCanceling);
  }, [currentRunId, currentCanceling]);

  const cancel = async () => {
    setCanceling(true);
    // A failed request toasts; the run is still live, so Cancel becomes available again.
    await cancelMusicVideoResearch(projectId, runId).catch(() => setCanceling(false));
  };

  const run = async (preview = false) => {
    if (flight.current || disabled || subject.trim().length < 2 || !providerId) return;
    flight.current = true;
    if (!preview) setStatus('running');
    const result = await start({
      subject: subject.trim(), count: Math.min(count, Math.max(room, 1)), providerId,
      model: llm.selectedModel || undefined, effort: effort || undefined, executionOptions, preview,
    }).catch((err) => { setStatus(preview ? null : { error: err?.message || 'Could not start research.' }); return null; });
    flight.current = false;
    if (result?.runId) setRunId((prev) => prev ?? result.runId);
    if (result) setSent({ prompt: subject.trim(), sentPrompt: result.sentPrompt, additions: result.promptAdditions || [] });
  };

  const running = status === 'running';
  const ready = !running && !disabled && subject.trim().length >= 2 && !!providerId;
  return (
    <div className="space-y-1">
      {!open && (
        <span className="inline-flex items-center">
          <button type="button" onClick={() => { setSubject((s) => s || defaultSubject); setOpen(true); }} disabled={disabled} title={OPEN_HINT}
            className="inline-flex min-h-[44px] items-center gap-1 text-[11px] underline pointer-fine:sm:min-h-0">
            <Search size={12} aria-hidden="true" /> Research and seed
          </button>
          <InfoTooltip label="About researching photos" placement="below" align="start" width={280}>
            {OPEN_HINT} An agent with web search then looks for real photos of the subject; {intro}
          </InfoTooltip>
        </span>
      )}
      {running && (
        <JobProgress className="text-[11px] text-port-text-muted" icon={null} label={canceling ? 'Canceling research…' : 'Searching for photos…'}
          onCancel={cancel} cancelLabel={canceling ? 'Canceling…' : 'Cancel research'} cancelClassName={BUTTON} cancelDisabled={!runId || canceling} />
      )}
      {open && (
        <section aria-label="Research and seed settings" className="space-y-2 rounded border border-port-border p-2">
          <p className="text-xs text-port-text-muted">An agent CLI that can search the web (Claude Code, Codex, Gemini, Grok) looks for real photos of the subject; {intro} Each keeps a link to where it came from.</p>
          <label htmlFor={`${fieldId}-subject`} className="block text-xs text-port-text-muted">Subject
            <input id={`${fieldId}-subject`} value={subject} maxLength={200} onChange={(e) => setSubject(e.target.value)} disabled={running}
              placeholder="For example: Bernedoodle (Bernese Mountain Dog × Poodle), adult"
              className="w-full min-w-0 rounded border border-port-border bg-port-bg px-2 py-1.5 text-sm" />
          </label>
          <label htmlFor={`${fieldId}-count`} className="block text-xs text-port-text-muted">Photos
            <select id={`${fieldId}-count`} value={count} onChange={(e) => setCount(Number(e.target.value))} disabled={running}
              className="ml-2 min-h-[44px] rounded border border-port-border bg-port-bg px-2 text-sm pointer-fine:sm:min-h-0">
              {COUNTS.map((n) => <option key={n} value={n}>{n}</option>)}
            </select>
          </label>
          <ProviderModelSelector providers={searchProviders} composeMethods={['cli', 'tui']} emptyProviderOption="Pick an agent that can search the web" selectedProviderId={providerId} selectedModel={llm.selectedModel}
            availableModels={llm.availableModels} onProviderChange={(id) => { llm.setSelectedProviderId(id); setEffort(''); setExecutionOptions({}); }} onModelChange={llm.setSelectedModel}
            effort={effort} onEffortChange={setEffort} executionOptions={executionOptions} onExecutionOptionsChange={setExecutionOptions}
            hideExecutionOptions={webOnly} loading={llm.loading} disabled={running || disabled} />
          {providerId && <p className="text-xs text-port-text-muted">{toolsNote(picked)}</p>}
          <div className="flex flex-wrap gap-2">
            <button type="button" className={BUTTON} disabled={!ready || room < 1} onClick={() => run()}>
              <Search size={14} aria-hidden="true" /> {running ? 'Researching…' : 'Find photos'}
            </button>
            <button type="button" className={BUTTON} disabled={!ready} onClick={() => run(true)}>Preview prompt</button>
            <button type="button" className={BUTTON} onClick={() => setOpen(false)}>Close</button>
          </div>
          {room < 1 && <p className="text-xs text-port-text-muted">{limitNote}</p>}
          {sent && <SentPromptPanel {...sent} />}
        </section>
      )}
      {status?.error && <p role="alert" className="text-xs text-port-error">{status.error}</p>}
      {status?.added > 0 && <p role="status" className="text-xs text-port-text-muted">Added {status.added} photo{status.added === 1 ? '' : 's'}. Remove any that look wrong before rendering.</p>}
    </div>
  );
}
