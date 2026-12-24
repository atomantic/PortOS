import { useState } from 'react';
import useSwapFocus from '../../../hooks/useSwapFocus.js';
import { useNavigate } from '../../../lib/router/index.js';
import {Upload,
  ArrowLeft,
  ArrowRight,
  Check,
  CheckCircle2,
  AlertCircle,
  FileJson,
  ExternalLink,
  X,
  Sparkles} from '../../icons';
import { previewChatgptImport, uploadChatgptZip, runChatgptImport } from '../../../services/apiBrain.js';
import toast from '../../ui/Toast';
import Banner from '../../ui/Banner';
import BrailleSpinner from '../../BrailleSpinner';
import { formatBytes, formatCount, formatDateShort } from '../../../lib/formatters';
import FilePickerButton from '../../ui/FilePickerButton';

// Import sources. `available` ones run a wizard here; `see-other` ones link to the page that hosts the importer.
const SOURCES = [
  {
    id: 'chatgpt',
    label: 'ChatGPT',
    blurb: 'Conversations and projects from chatgpt.com',
    status: 'available'
  },
  {
    id: 'obsidian',
    label: 'Obsidian',
    blurb: 'Already supported via Brain → Notes',
    status: 'see-other',
    href: '/brain/notes'
  },
  // The bulk-history importers live on the Timeline page (Import history).
  ...[
    ['gmail', 'Gmail', 'Mailbox (.mbox) exports from Google Takeout'],
    ['spotify', 'Spotify', 'Streaming history export'],
    ['location', 'Google location history', 'Takeout location history'],
    ['discord', 'Discord', 'Data package message history'],
    ['whatsapp', 'WhatsApp', 'Exported chat transcripts'],
    ['browser', 'Browser history', 'Visited pages from your browser'],
    ['youtube', 'YouTube', 'Watch history from Google Takeout']
  ].map(([id, label, blurb]) => ({
    id,
    label,
    blurb: `${blurb} — imported on the Timeline`,
    status: 'see-other',
    href: '/timeline'
  }))
];

const STEPS = [
  { id: 'instructions', label: 'Get your data' },
  { id: 'upload', label: 'Upload' },
  { id: 'review', label: 'Review & import' },
  { id: 'run', label: 'Import' },
  { id: 'done', label: 'Done' }
];

export default function ImportTab() {
  const navigate = useNavigate();
  const [source, setSource] = useState(null);
  const swapRef = useSwapFocus(source);

  return (
    <div ref={swapRef} role="group" aria-label={source ? 'Import from ChatGPT' : 'Import sources'}>
      {source === 'chatgpt'
        ? <ChatGPTWizard onExit={() => setSource(null)} navigate={navigate} />
        : <SourcePicker onPick={setSource} navigate={navigate} />}
    </div>
  );
}

function SourcePicker({ onPick, navigate }) {
  return (
    <div className="max-w-4xl mx-auto">
      <div className="mb-6">
        <h2 className="text-lg font-semibold text-white flex items-center gap-2">
          <Sparkles size={20} className="text-port-accent" aria-hidden="true" />
          Import from a third-party source
        </h2>
        <p className="text-sm text-gray-400 mt-1">
          Bring conversations, notes, and history from other tools into your second brain.
          Each source has a guided step-by-step wizard.
        </p>
      </div>

      <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
        {SOURCES.map((s) => {
          const available = s.status === 'available';
          const seeOther = s.status === 'see-other';
          const onClick = available
            ? () => onPick(s.id)
            : seeOther
              ? () => navigate(s.href)
              : undefined;
          return (
            <button
              key={s.id}
              onClick={onClick}
              className={`text-left p-4 rounded-lg border transition-colors min-h-[80px] flex flex-col justify-between
                ${available
                  ? 'bg-port-card border-port-border hover:border-port-accent hover:bg-port-card/70'
                  : seeOther
                    ? 'bg-port-card border-port-border hover:border-port-accent/50'
                    : 'bg-port-card border-port-border'}`}
            >
              <div className="flex items-center justify-between">
                <span className="font-medium text-white">{s.label}</span>
                {available && (
                  <span className="text-xs px-2 py-0.5 rounded bg-port-accent/20 text-port-accent">Available</span>
                )}
                {seeOther && (
                  <ExternalLink size={14} className="text-gray-400" aria-hidden="true" />
                )}
              </div>
              <p className="text-xs text-gray-400 mt-2">{s.blurb}</p>
            </button>
          );
        })}
      </div>
    </div>
  );
}

function ChatGPTWizard({ onExit, navigate }) {
  const [stepIdx, setStepIdx] = useState(0);
  const stepRef = useSwapFocus(stepIdx);
  const [parsedRaw, setParsedRaw] = useState(null);   // legacy JSON path: the parsed conversations.json
  const [zipFile, setZipFile] = useState(null);       // ZIP path: the raw File to stream-upload
  const [preview, setPreview] = useState(null);       // JSON path only — ZIPs are parsed server-side
  const [fileMeta, setFileMeta] = useState(null);
  const [uploading, setUploading] = useState(false);
  const [importing, setImporting] = useState(false);
  const [tagsInput, setTagsInput] = useState('chatgpt-import');
  const [skipEmpty, setSkipEmpty] = useState(true);
  const [result, setResult] = useState(null);
  const [error, setError] = useState(null);

  const step = STEPS[stepIdx];
  const goNext = () => setStepIdx((i) => Math.min(i + 1, STEPS.length - 1));
  const goBack = () => setStepIdx((i) => Math.max(i - 1, 0));

  const handleFile = async (file) => {
    if (!file) return;
    const isZip = /\.zip$/i.test(file.name);
    const isJson = /\.json$/i.test(file.name);
    if (!isZip && !isJson) {
      setError('Select your ChatGPT export .zip (recommended) or the conversations.json inside it.');
      return;
    }
    setError(null);
    setFileMeta({ name: file.name, size: file.size, isZip });

    // ZIP path: no browser-side parse — the whole archive streams to the server
    // which extracts conversations + image/voice/file assets. Just stash the
    // File and advance to the options step.
    if (isZip) {
      setZipFile(file);
      setParsedRaw(null);
      setPreview(null);
      goNext();
      return;
    }

    // Legacy JSON path: parse + preview in the browser as before.
    setUploading(true);
    const text = await file.text();
    let parsed;
    try {
      parsed = JSON.parse(text);
    } catch (err) {
      setError(`Could not parse JSON: ${err.message}`);
      setUploading(false);
      return;
    }

    const res = await previewChatgptImport(parsed).catch((err) => ({ error: err.message }));
    setUploading(false);
    if (res?.error || !res?.ok) {
      setError(res?.error || 'Server rejected the upload.');
      return;
    }
    setZipFile(null);
    setParsedRaw(parsed);
    setPreview(res);
    goNext();
  };

  const runImport = async () => {
    const tags = tagsInput
      .split(',')
      .map((t) => t.trim())
      .filter(Boolean);
    setImporting(true);
    setError(null);

    let res;
    if (zipFile) {
      res = await uploadChatgptZip(zipFile, { tags: tags.join(','), skipEmpty, silent: true })
        .catch((err) => ({ error: err.message }));
    } else if (parsedRaw) {
      res = await runChatgptImport(parsedRaw, { tags, skipEmpty })
        .catch((err) => ({ error: err.message }));
    } else {
      setImporting(false);
      return;
    }

    setImporting(false);
    if (res?.error || !res?.ok) {
      setError(res?.error || 'Import failed.');
      setStepIdx(STEPS.findIndex((s) => s.id === 'review'));
      return;
    }
    setResult(res);
    const assetNote = res.assetStats?.assetCount ? ` and ${res.assetStats.assetCount} assets` : '';
    toast.success(`Imported ${res.imported} conversation${res.imported === 1 ? '' : 's'}${assetNote} into Memory`);
    setStepIdx(STEPS.findIndex((s) => s.id === 'done'));
  };

  return (
    <div ref={stepRef} role="group" aria-label={`Step ${stepIdx + 1} of ${STEPS.length}: ${step.label}`} className="max-w-4xl mx-auto">
      <Header onExit={onExit} />
      <Stepper steps={STEPS} activeIdx={stepIdx} />
      {error && (
        <Banner
          tone="error"
          size="md"
          icon={AlertCircle}
          className="mb-4"
          actions={
            <button className="port-hit-target-24 pointer-coarse:min-h-11 pointer-coarse:min-w-11 text-gray-400 hover:text-white" onClick={() => setError(null)} aria-label="Dismiss">
              <X size={14} />
            </button>
          }
        >
          {error}
        </Banner>
      )}

      {step.id === 'instructions' && <StepInstructions onNext={goNext} />}

      {step.id === 'upload' && (
        <StepUpload
          uploading={uploading}
          fileMeta={fileMeta}
          onFile={handleFile}
          onBack={goBack}
        />
      )}

      {step.id === 'review' && (preview || zipFile) && (
        <StepReview
          preview={preview}
          isZip={!!zipFile}
          fileMeta={fileMeta}
          tagsInput={tagsInput}
          setTagsInput={setTagsInput}
          skipEmpty={skipEmpty}
          setSkipEmpty={setSkipEmpty}
          onBack={goBack}
          onRun={() => { setStepIdx(STEPS.findIndex((s) => s.id === 'run')); runImport(); }}
        />
      )}

      {step.id === 'run' && (
        <div className="text-center py-12">
          <BrailleSpinner />
          <p className="text-white">
            {zipFile ? 'Uploading & extracting your export…' : 'Importing conversations into Memory…'}
          </p>
          <p className="text-xs text-gray-500 mt-1">
            {importing
              ? (zipFile ? 'Large exports can take a minute — don\'t close this tab.' : 'Don\'t close this tab.')
              : 'Finalising…'}
          </p>
        </div>
      )}

      {step.id === 'done' && result && (
        <StepDone result={result} onExit={onExit} navigate={navigate} />
      )}
    </div>
  );
}

function Header({ onExit }) {
  return (
    <div className="flex items-center justify-between mb-6">
      <div className="flex items-center gap-3">
        <Upload size={24} className="text-port-accent" aria-hidden="true" />
        <div>
          <h2 className="text-lg font-semibold text-white">Import from ChatGPT</h2>
          <p className="text-xs text-gray-400">Bring all your conversations into Brain → Memory</p>
        </div>
      </div>
      <button
        onClick={onExit}
        className="text-sm text-gray-400 hover:text-white flex items-center gap-1"
      >
        <ArrowLeft size={14} aria-hidden="true" /> All sources
      </button>
    </div>
  );
}

function Stepper({ steps, activeIdx }) {
  return (
    <ol className="hidden sm:flex items-center gap-2 mb-6 text-xs">
      {steps.map((s, i) => {
        const active = i === activeIdx;
        const done = i < activeIdx;
        return (
          <li key={s.id} className="flex items-center gap-2">
            <span
              className={`flex items-center justify-center w-6 h-6 rounded-full border text-xs
                ${active ? 'bg-port-accent text-port-on-accent border-port-accent' :
                  done ? 'bg-port-success/20 text-port-success border-port-success/40' :
                  'bg-port-card text-gray-500 border-port-border'}`}
            >
              {done ? <Check size={12} /> : i + 1}
            </span>
            <span className={active ? 'text-white' : done ? 'text-gray-300' : 'text-gray-500'}>{s.label}</span>
            {i < steps.length - 1 && <span className="text-gray-700">›</span>}
          </li>
        );
      })}
    </ol>
  );
}

function StepInstructions({ onNext }) {
  return (
    <div className="space-y-4">
      <p className="text-sm text-gray-300">
        OpenAI lets you export everything you've ever said to ChatGPT as a downloadable archive.
        Follow these steps in your ChatGPT account, then come back here to upload the file.
      </p>
      <ol className="space-y-3 list-decimal list-inside text-sm text-gray-300">
        <li>
          Open <span className="font-mono text-port-accent">chatgpt.com</span> and sign in.
        </li>
        <li>
          Click your avatar → <span className="font-medium text-white">Settings</span> →
          {' '}<span className="font-medium text-white">Data Controls</span> →
          {' '}<span className="font-medium text-white">Export data</span> → <span className="font-medium text-white">Confirm export</span>.
        </li>
        <li>
          OpenAI emails you a download link (usually within a few minutes; the link expires in 24 hours).
        </li>
        <li>
          Download the <span className="font-mono text-port-accent">.zip</span>. You don't need to unzip it.
        </li>
        <li>
          On the next step, upload the whole <span className="font-mono text-port-accent">.zip</span> — PortOS extracts your conversations
          {' '}<span className="text-white">and their images, voice clips, and files</span> for you. (You can still upload a
          {' '}lone <span className="font-mono text-port-accent">conversations.json</span> instead, but it won't include images.)
        </li>
      </ol>
      <div className="flex items-center justify-between pt-4">
        <a
          href="https://help.openai.com/en/articles/7260999-how-do-i-export-my-chatgpt-history-and-data"
          target="_blank"
          rel="noreferrer"
          className="text-xs text-port-accent hover:underline flex items-center gap-1"
        >
          Official OpenAI help page <ExternalLink size={12} aria-hidden="true" />
        </a>
        <button
          onClick={onNext}
          className="port-btn port-btn-primary flex gap-1 min-h-[40px]"
        >
          I have the file <ArrowRight size={14} aria-hidden="true" />
        </button>
      </div>
    </div>
  );
}

function StepUpload({ uploading, fileMeta, onFile, onBack }) {
  const handleDrop = (e) => {
    e.preventDefault();
    const file = e.dataTransfer.files?.[0];
    if (file) onFile(file);
  };

  return (
    <div className="space-y-4">
      <p className="text-sm text-gray-300">
        Drop your ChatGPT export <span className="font-mono text-port-accent">.zip</span> here, or click to browse.
        The file stays on this device — nothing is uploaded to OpenAI or any third party.
      </p>

      <FilePickerButton
        accept=".zip,application/zip,.json,application/json"
        onChange={(e) => onFile(e.target.files?.[0])}
        onDragOver={(e) => e.preventDefault()}
        onDrop={handleDrop}
        className="block border-2 border-dashed border-port-border rounded-lg p-8 text-center hover:border-port-accent hover:bg-port-card/40 transition-colors"
      >
        <FileJson size={32} className="text-gray-500 mx-auto mb-3" aria-hidden="true" />
        {fileMeta ? (
          <div>
            <p className="text-white font-medium">{fileMeta.name}</p>
            <p className="text-xs text-gray-400 mt-1">{formatBytes(fileMeta.size)}</p>
          </div>
        ) : (
          <>
            <p className="text-white font-medium">Drop your export .zip here</p>
            <p className="text-xs text-gray-400 mt-1">or click to browse — no size limit</p>
          </>
        )}
        {uploading && (
          <div className="mt-3 text-xs text-port-accent flex items-center justify-center gap-1">
            <BrailleSpinner /> Parsing…
          </div>
        )}
      </FilePickerButton>

      <div className="flex items-center justify-between pt-2">
        <button
          onClick={onBack}
          className="px-4 py-2 text-sm text-gray-400 hover:text-white flex items-center gap-1 min-h-[40px]"
        >
          <ArrowLeft size={14} aria-hidden="true" /> Back
        </button>
        <p className="text-xs text-gray-500">
          The whole <span className="font-mono">.zip</span> is fine — it streams straight to your PortOS, no size cap.
        </p>
      </div>
    </div>
  );
}

function StepReview({ preview, isZip, fileMeta, tagsInput, setTagsInput, skipEmpty, setSkipEmpty, onBack, onRun }) {
  const summary = preview?.summary;
  const conversations = preview?.conversations || [];
  const sample = conversations.slice(0, 8);
  const remaining = conversations.length - sample.length;

  return (
    <div className="@container/import min-w-0 space-y-4">
      <div className="grid grid-cols-1 @5xl/import:grid-cols-[minmax(0,1fr)_320px] gap-6 items-start">
        {/* Left — preview of what was found */}
        <div className="space-y-4 min-w-0">
          {isZip ? (
            <>
              <p className="text-sm text-gray-300">
                Ready to import <span className="font-mono text-gray-200">{fileMeta?.name}</span>
                {' '}(<span className="text-white">{formatBytes(fileMeta?.size || 0)}</span>).
              </p>
              <Banner tone="info" size="sm">
                The full archive — every conversation plus all images, voice clips, and files — streams to your
                PortOS and is extracted here. Counts appear once the import finishes. This can take a minute for
                large exports.
              </Banner>
            </>
          ) : (
            <>
              <p className="text-sm text-gray-300">
                Found <span className="text-white font-medium">{summary.totalConversations}</span> conversations
                in <span className="font-mono text-gray-200">{fileMeta?.name}</span>. Quick stats:
              </p>

              <div className="grid grid-cols-2 sm:grid-cols-3 gap-2">
                <Stat label="Conversations" value={formatCount(summary.totalConversations)} />
                <Stat label="Messages" value={formatCount(summary.totalMessages)} />
                <Stat label="Total chars" value={formatCount(summary.totalChars)} />
                <Stat label="Custom GPTs" value={summary.gizmoCount.toString()} />
                <Stat label="Earliest" value={formatDateShort(summary.earliest)} />
                <Stat label="Latest" value={formatDateShort(summary.latest)} />
              </div>

              <div className="border border-port-border rounded">
                <div className="px-3 py-2 border-b border-port-border text-xs font-medium text-gray-400 uppercase">
                  Sample conversations
                </div>
                <ul className="divide-y divide-port-border">
                  {sample.map((c) => (
                    <li key={c.id || c.title} className="px-3 py-2 flex items-center justify-between gap-2">
                      <span className="text-sm text-white truncate">{c.title}</span>
                      <span className="text-xs text-gray-500 flex-shrink-0">
                        {c.messageCount} msg · {formatDateShort(c.createTime)}
                      </span>
                    </li>
                  ))}
                  {remaining > 0 && (
                    <li className="px-3 py-2 text-xs text-gray-500">
                      …and {formatCount(remaining)} more
                    </li>
                  )}
                </ul>
              </div>
            </>
          )}
        </div>

        {/* Right — import options */}
        <div className="space-y-4 @5xl/import:sticky @5xl/import:top-4 self-start">
          <p className="text-sm text-gray-300">
            Each conversation becomes a Memory entry in Brain → Memory. The full transcript
            {isZip ? ' (with inline images and asset links)' : ''} is also archived to
            <span className="font-mono text-port-accent"> data/brain/imports/chatgpt</span>.
          </p>

          <div>
            <label htmlFor="import-tags" className="block text-sm text-white mb-1">Tags</label>
            <input
              id="import-tags"
              type="text"
              value={tagsInput}
              onChange={(e) => setTagsInput(e.target.value)}
              placeholder="chatgpt-import, archive"
              className="w-full px-3 py-2 bg-port-card border border-port-border rounded text-sm text-white focus:outline-none focus:border-port-accent min-h-[40px]"
            />
            <p className="text-xs text-gray-500 mt-1">
              Comma-separated. Each conversation gets these tags so you can filter on them later in Memory.
            </p>
          </div>

          <label htmlFor="import-skip-empty" className="flex items-center gap-2 text-sm text-gray-300 select-none">
            <input
              id="import-skip-empty"
              type="checkbox"
              checked={skipEmpty}
              onChange={(e) => setSkipEmpty(e.target.checked)}
              className="rounded border-port-border bg-port-card"
            />
            Skip empty conversations (chats started but never sent)
          </label>

          <button
            onClick={onRun}
            className="w-full px-4 py-2 bg-port-success text-white text-sm font-medium rounded hover:bg-port-success/90 flex items-center justify-center gap-1 min-h-[40px]"
          >
            Run import <ArrowRight size={14} aria-hidden="true" />
          </button>
        </div>
      </div>

      <div className="flex items-center pt-2">
        <button
          onClick={onBack}
          className="px-4 py-2 text-sm text-gray-400 hover:text-white flex items-center gap-1 min-h-[40px]"
        >
          <ArrowLeft size={14} aria-hidden="true" /> Back
        </button>
      </div>
    </div>
  );
}

function Stat({ label, value }) {
  return (
    <div className="p-3 bg-port-card border border-port-border rounded">
      <div className="text-xs text-gray-500 uppercase">{label}</div>
      <div className="text-base text-white font-medium">{value}</div>
    </div>
  );
}

function StepDone({ result, onExit, navigate }) {
  return (
    <div className="space-y-4">
      <div className="text-center py-6">
        <CheckCircle2 size={48} className="text-port-success mx-auto mb-3" aria-hidden="true" />
        <h3 className="text-lg font-semibold text-white">Import complete</h3>
        <p className="text-sm text-gray-400 mt-1">
          {result.imported} imported
          {result.updated ? ` · ${result.updated} updated` : ''}
          {result.unchanged ? ` · ${result.unchanged} unchanged` : ''}
          {' '}· {result.skipped} skipped · {result.archived} archived
          {result.assetStats?.assetCount ? ` · ${result.assetStats.assetCount} assets` : ''}
        </p>
      </div>

      <div className="grid grid-cols-1 sm:grid-cols-2 gap-2">
        <button
          onClick={() => navigate('/brain/memory')}
          className="port-btn port-btn-primary min-h-[44px] py-3"
        >
          View in Memory
        </button>
        <button
          onClick={onExit}
          className="px-4 py-3 bg-port-card border border-port-border text-white text-sm font-medium rounded hover:bg-port-card/70 min-h-[44px]"
        >
          Import another source
        </button>
      </div>

      <details className="text-xs text-gray-400">
        <summary className="cursor-pointer hover:text-white">Per-conversation results ({result.results.length})</summary>
        <ul className="mt-2 max-h-64 overflow-auto divide-y divide-port-border border border-port-border rounded">
          {result.results.map((r, i) => (
            <li key={r.id || i} className="px-2 py-1 flex items-center justify-between gap-2">
              <span className="truncate text-gray-300">{r.title || '(untitled)'}</span>
              <span className={r.status === 'imported' || r.status === 'updated' ? 'text-port-success' : 'text-gray-500'}>
                {r.status === 'imported' || r.status === 'updated'
                  ? `${r.status} · ${r.messageCount} msg${r.assetCount ? ` · ${r.assetCount} assets` : ''}`
                  : r.reason || r.status}
              </span>
            </li>
          ))}
        </ul>
      </details>
    </div>
  );
}
