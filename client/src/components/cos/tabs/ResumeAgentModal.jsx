import AppContextPicker from '../../AppContextPicker.jsx';
import ProviderModelSelector from '../../ProviderModelSelector.jsx';
import { taskExecutionOptions } from '../../../../../server/lib/executionOptions.js';
import { useState, useRef } from 'react';
import { X, RotateCcw, Image, Loader2 } from '../../icons';
import { processScreenshotUploads } from '../../../services/apiMedia';
import toast from '../../ui/Toast';
import Modal from '../../ui/Modal';
import FilePickerButton from '../../ui/FilePickerButton';
import { FormField } from '../../ui/FormField';
import { effortAwareModelOptions, effortSurvivingModel, seedModelEffort } from '../../../lib/providers/providerModels';
import { isAgentHandoff, isAwaitingGithubCi, agentHandoffReason } from '../../../lib/agentOutcome';
import { resumePins } from '../../../lib/agentResumeOutcome';
import AgentResultLine from '../AgentResultLine';

export default function ResumeAgentModal({ agent, taskType = 'user', providers, providersLoaded = true, apps, onSubmit, onClose }) {
  // A paused agent resumes IN PLACE: its own task is requeued on the worktree its
  // run left behind. Everything else (a completed/failed run, whose task is long
  // settled) can only be continued by queueing a new task.
  const isPaused = agent.status === 'paused';
  const taskDescription = agent.metadata?.taskDescription || agent.taskId || 'Resume previous task';
  const outputSummary = agent.output?.length > 0
    ? agent.output.slice(-20).map(o => o.line).join('\n')
    : '';
  // A run retired by Resume/Relaunch never reached a verdict. This string is
  // pasted into the NEW run's context, so calling it a failure would tell the
  // agent its predecessor broke when the user simply moved it to another provider.
  // The same holds for a run waiting for GitHub CI.
  const waiting = isAwaitingGithubCi(agent);
  const resultInfo = agent.result
    ? (isAgentHandoff(agent)
      ? `Previous run: Handed off - ${agentHandoffReason(agent)}`
      : waiting ? 'Previous run: Waiting for GitHub'
        : agent.result.success ? 'Previous run: Completed successfully' : `Previous run: Failed - ${agent.result.error || 'Unknown error'}`)
    : '';
  const pauseInfo = isPaused
    ? `Previous run: Paused${agent.metadata?.pauseReason ? ` - ${agent.metadata.pauseReason}` : ''}`
    : '';
  const resumeWorkspace = agent.metadata?.resumeWorkspacePath || agent.metadata?.workspacePath;
  const worktreeInfo = [
    resumeWorkspace ? `Resume Workspace: ${resumeWorkspace}` : '',
    agent.metadata?.worktreeBranch ? `Worktree Branch: ${agent.metadata.worktreeBranch}` : '',
    agent.metadata?.isWorktree ? 'The previous worktree and any uncommitted changes were intentionally preserved. Continue from that workspace instead of starting over.' : ''
  ].filter(Boolean).join('\n');

  const initialContext = [
    '## Previous Agent Context',
    `Agent ID: ${agent.id}`,
    `Original Task: ${taskDescription}`,
    pauseInfo || resultInfo,
    worktreeInfo ? `\n## Preserved Workspace\n${worktreeInfo}` : '',
    outputSummary ? `\n## Last Output:\n\`\`\`\n${outputSummary}\n\`\`\`` : ''
  ].filter(Boolean).join('\n');

  const [opened] = useState(() => {
    const provider = agent.metadata?.providerId || agent.metadata?.provider || '';
    // The agent being resumed may have run on a pre-split Antigravity id
    // (`gemini-3.6-flash-high`), which the Model select no longer lists. Seed the
    // two controls from its halves so the resumed run keeps the same tier.
    const seeded = seedModelEffort(
      providers?.find(p => p.id === provider),
      agent.metadata?.model,
      agent.metadata?.effort,
    );
    return {
      refinedInstructions: '',
      provider,
      model: seeded.model,
      effort: seeded.effort,
      executionOptions: taskExecutionOptions(agent.metadata?.executionOptions),
      app: agent.metadata?.taskApp || agent.metadata?.app || ''
    };
  });
  const [formData, setFormData] = useState(opened);
  const [screenshots, setScreenshots] = useState([]);
  const [isSubmitting, setIsSubmitting] = useState(false);

  const handleFileSelect = async (e) => {
    await processScreenshotUploads(e.target.files, {
      onSuccess: (fileInfo) => setScreenshots(prev => [...prev, fileInfo]),
      onError: (msg) => toast.error(msg)
    });
  };

  const removeScreenshot = (id) => {
    setScreenshots(prev => prev.filter(s => s.id !== id));
  };

  // The modal carries its own Thinking Effort select and submits it, so
  // Antigravity lists BASE models with the tier picked separately.
  const selectedProvider = providers?.find(p => p.id === formData.provider);
  const availableModels = effortAwareModelOptions(selectedProvider, formData.model);

  const submittingRef = useRef(false);
  const handleSubmit = async (e) => {
    e.preventDefault();
    if (submittingRef.current) return;
    submittingRef.current = true;
    setIsSubmitting(true);

    const fullContext = formData.refinedInstructions.trim()
      ? `## Additional Instructions\n${formData.refinedInstructions}\n\n${initialContext}`
      : initialContext;

    await onSubmit({
      description: `[Resume] ${taskDescription}`,
      context: fullContext,
      ...resumePins(opened, formData),
      executionOptions: formData.executionOptions,
      app: formData.app,
      type: taskType,
      screenshots: screenshots.length > 0 ? screenshots.map(s => s.path) : undefined
    }).then(() => {
      onClose();
    }).catch(err => {
      toast.error(err?.message || 'Failed to resume agent');
      submittingRef.current = false;
      setIsSubmitting(false);
    });
  };

  return (
    <Modal
      open
      onClose={onClose}
      // Resume modal historically had neither backdrop dismiss nor Esc; an
      // accidental dismiss would lose user-typed refined instructions.
      closeOnBackdrop={false}
      closeOnEsc={false}
      size="lg"
      // Pre-refactor overlay had no padding — `fixed inset-0 ... flex
      // items-center justify-center` with no `p-*`. Preserve that so the
      // panel still reaches viewport edges on small screens. `align='none'`
      // applies the same flex centring without the default `p-4`.
      align="none"
      backdropClassName="bg-black/50"
      panelClassName="bg-port-card border border-port-border rounded-xl p-6"
      ariaLabelledBy="resume-agent-title"
    >
      <div className="flex items-center justify-between mb-4">
          <h2 id="resume-agent-title" className="text-xl font-bold text-white">
            Resume {taskType === 'internal' ? 'System ' : ''}Agent Task
          </h2>
          <button
            onClick={onClose}
            aria-label="Close resume agent modal"
            className="text-gray-500 hover:text-white transition-colors min-h-[44px] min-w-[44px] flex items-center justify-center"
          >
            <X size={20} aria-hidden="true" />
          </button>
        </div>

        {/* Previous Task Info */}
        <div className="mb-4 p-3 bg-port-bg border border-port-border rounded-lg">
          <div className="text-sm text-gray-400 mb-1">
            {isPaused ? 'Paused Task (will be resumed in place)' : 'Original Task'}
          </div>
          <div className="text-white">{taskDescription}</div>
          {isPaused && (
            <div className="text-sm text-gray-400 mt-2">
              This requeues the same task on the worktree the paused run left behind — no second agent, and nothing to clean up afterward.
            </div>
          )}
          <AgentResultLine agent={agent} className="mt-2" />
          {waiting && (
            <div className="text-sm text-gray-400 mt-1">PortOS resumes this task by itself if GitHub finishes within six hours.</div>
          )}
        </div>

        <form onSubmit={handleSubmit} className="space-y-4">
          {/* Refined Instructions */}
          <FormField label="Additional Instructions (optional)">
            <textarea
              value={formData.refinedInstructions}
              onChange={e => setFormData({ ...formData, refinedInstructions: e.target.value })}
              placeholder="Provide refined or additional instructions for the resumed task..."
              rows={4}
              className="w-full px-3 py-2 bg-port-bg border border-port-border rounded-lg text-white text-sm focus:border-port-accent focus:outline-hidden resize-none"
              autoFocus
            />
          </FormField>

          {/* Screenshot Upload */}
          <div>
            <div className="flex items-center gap-3 flex-wrap">
              <FilePickerButton
                accept="image/*"
                multiple
                onChange={handleFileSelect}
                ariaLabel="Add screenshots"
                className="flex items-center gap-2 px-3 py-2 bg-port-bg border border-port-border rounded-lg text-gray-400 hover:text-white text-sm transition-colors"
              >
                <Image size={16} aria-hidden="true" />
                Add Screenshot
              </FilePickerButton>
              {screenshots.length > 0 && (
                <span className="text-xs text-gray-500">{screenshots.length} screenshot{screenshots.length > 1 ? 's' : ''}</span>
              )}
            </div>
            {screenshots.length > 0 && (
              <div className="flex gap-2 flex-wrap mt-2">
                {screenshots.map(s => (
                  <div key={s.id} className="relative group">
                    <img
                      src={s.preview}
                      alt={s.filename}
                      className="w-20 h-20 object-cover rounded-lg border border-port-border"
                    />
                    <button
                      type="button"
                      onClick={() => removeScreenshot(s.id)}
                      className="port-hit-target-24 absolute -top-2 -right-2 w-5 h-5 pointer-coarse:-top-3 pointer-coarse:-right-3 pointer-coarse:w-11 pointer-coarse:h-11 flex items-center justify-center [@media(hover:hover)]:md:opacity-0 md:group-hover:opacity-100 focus-visible:opacity-100 md:focus-visible:opacity-100 transition-opacity"
                      aria-label={`Remove screenshot ${s.filename}`}
                    >
                      <span className="flex w-5 h-5 bg-port-error rounded-full items-center justify-center"><X size={12} aria-hidden="true" /></span>
                    </button>
                  </div>
                ))}
              </div>
            )}
          </div>

          <AppContextPicker
            apps={apps ?? []}
            value={formData.app}
            onChange={app => setFormData(d => ({ ...d, app }))}
            showRepoPath={false}
            label="Target App"
          />

          <ProviderModelSelector providers={providers || []} composeMethods={['cli', 'tui']} selectedProviderId={formData.provider}
            selectedModel={formData.model} availableModels={availableModels} loading={!providersLoaded}
            onProviderChange={provider => setFormData(d => ({ ...d, provider, model: '', effort: '', executionOptions: {} }))}
            onModelChange={model => setFormData(d => ({ ...d, model, effort: effortSurvivingModel(selectedProvider, model, d.effort) }))}
            effort={formData.effort} onEffortChange={effort => setFormData(d => ({ ...d, effort }))}
            executionOptions={formData.executionOptions} onExecutionOptionsChange={executionOptions => setFormData(d => ({ ...d, executionOptions }))}
            emptyProviderOption="Auto (default)" emptyModelOption="Select model..." alwaysShowModel />

          {/* Context Preview (collapsed) */}
          <details className="text-sm">
            <summary className="text-gray-400 cursor-pointer hover:text-white transition-colors">
              View context to be included
            </summary>
            <pre className="mt-2 p-3 bg-port-bg border border-port-border rounded-lg text-gray-400 text-xs overflow-auto max-h-48 whitespace-pre-wrap break-all">
              {initialContext}
            </pre>
          </details>

          {/* Actions */}
          <div className="flex justify-end gap-2 pt-2">
            <button
              type="button"
              onClick={onClose}
              className="px-4 py-2 text-sm text-gray-400 hover:text-white transition-colors"
            >
              Cancel
            </button>
            <button
              type="submit"
              disabled={isSubmitting}
              className="port-btn port-btn-tint flex items-center gap-2 px-4 py-2 rounded-lg text-sm disabled:opacity-50 disabled:cursor-not-allowed"
            >
              {isSubmitting ? <Loader2 size={14} className="animate-spin" /> : <RotateCcw size={14} />}
              {isSubmitting ? 'Queuing...' : (isPaused ? 'Resume Agent' : 'Queue Resume Task')}
            </button>
          </div>
        </form>
    </Modal>
  );
}
