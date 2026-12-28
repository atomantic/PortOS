import { useRef } from 'react';
import { Terminal, Trash2 } from '../icons';
import { formatDateNumeric } from '../../lib/formatters';
import InlineConfirmRow from '../ui/InlineConfirmRow';
import JobNotepad from './JobNotepad';
import { isAgentJobType } from './jobCardConfig';

export default function JobDetailsPanel({ job, recordLabel, providers, onDelete, deleteConfirmation }) {
  const { isConfirming, requestDelete, cancelDelete, confirmDelete } = deleteConfirmation;
  const deleteButtonRef = useRef(null);
  const isShell = job.type === 'shell';

  return (
    <>
      <p className="text-sm text-port-text">{job.description}</p>
      {isShell && job.command && (
        <div className="flex items-center gap-2 text-xs">
          <Terminal size={12} className="text-port-success shrink-0" />
          <code className="min-w-0 break-all text-port-success bg-port-bg px-2 py-1 rounded font-mono">{job.command}</code>
        </div>
      )}
      <div className="flex flex-wrap gap-4 text-xs text-port-text-muted">
        {isAgentJobType(job.type) && job.providerId && (
          <span>AI: <span className="text-port-text">{providers?.find(p => p.id === job.providerId)?.name || job.providerId}{job.model ? ` / ${job.model}` : ''}{job.effort ? ` · ${job.effort}` : ''}</span></span>
        )}
        <span>Created: <span className="text-port-text">{formatDateNumeric(job.createdAt, '—')}</span></span>
      </div>
      {isShell && job.lastOutput && (
        <details className="group">
          <summary className="text-xs text-port-text-muted cursor-pointer hover:text-port-text transition-colors">Last output (exit {job.lastExitCode})</summary>
          <pre className="mt-2 p-3 bg-port-bg border border-port-border rounded-lg text-xs text-port-text font-mono whitespace-pre-wrap break-all max-h-48 overflow-y-auto">{job.lastOutput}</pre>
        </details>
      )}
      {isAgentJobType(job.type) && (
        <details className="group">
          <summary className="text-xs text-port-text-muted cursor-pointer hover:text-port-text transition-colors">View prompt template</summary>
          <pre className="mt-2 p-3 bg-port-bg border border-port-border rounded-lg text-xs text-port-text font-mono whitespace-pre-wrap break-words max-h-48 overflow-y-auto">{job.promptTemplate}</pre>
        </details>
      )}
      <JobNotepad jobId={job.id} jobName={job.name} />
      {job.builtIn ? (
        <p className="text-xs text-port-text">Built-in job. Turn it off to stop it.</p>
      ) : isConfirming(job.id) ? (
        <InlineConfirmRow
          autoFocus
          aria-label={`Confirm delete job ${recordLabel}`}
          returnFocusRef={deleteButtonRef}
          question="Delete this job? This cannot be undone."
          confirmTitle="Confirm delete"
          cancelTitle="Cancel delete"
          onConfirm={() => confirmDelete(() => onDelete(job.id))}
          onCancel={cancelDelete}
        />
      ) : (
        <div className="flex justify-end">
          <button
            ref={deleteButtonRef}
            type="button"
            onClick={() => requestDelete(job.id)}
            className="port-btn port-btn-danger gap-1 text-xs pointer-coarse:min-h-11"
          >
            <Trash2 size={12} /> Delete
          </button>
        </div>
      )}
    </>
  );
}
