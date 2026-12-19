import { useState } from 'react';
import { Copy } from '../icons';
import MediaImage from '../MediaImage';
import { copyToClipboard } from '../../lib/clipboard';

/**
 * What a model actually received, beside the prompt the user wrote (#11317):
 * one chip per block PortOS added (tap to read it), and a "Show full prompt"
 * view of the exact final text with Copy. Renders nothing for a record made
 * before sent prompts were recorded. The Image Gen form shows the same panel
 * from the server's preview before the render (`asWrittenText` names the tense).
 */
export default function SentPromptPanel({
  prompt = '', sentPrompt = null, sentNegativePrompt = null, additions = [],
  segmentPrompts, alwaysShowFull = false, initiallyExpanded = false,
  asWrittenText = 'Sent to the model exactly as written.',
}) {
  const [openChip, setOpenChip] = useState(null);
  const [showFull, setShowFull] = useState(initiallyExpanded);
  if (typeof sentPrompt !== 'string') return null;

  const asWritten = !additions.length && !sentNegativePrompt && sentPrompt.trim() === (prompt || '').trim();
  if (asWritten && !alwaysShowFull && !segmentPrompts) return <p className="text-[11px] text-port-text-muted">{asWrittenText}</p>;

  const positive = segmentPrompts?.map((text, index) => `Segment ${index + 1}:\n${text}`).join('\n\n') ?? sentPrompt;
  const base = sentNegativePrompt ? `${positive}\n\nNegative prompt: ${sentNegativePrompt}` : positive;
  // A request setting (not prose) travels with the copied text so the copy matches the request.
  const expansion = additions.find((addition) => addition.id === 'prompt-expansion');
  const fullText = expansion ? `${base}\n\n${expansion.text}` : base;
  const opened = additions.find((addition) => addition.id === openChip);

  return (
    <div className="space-y-2">
      {additions.length > 0 && (
        <div>
          <span className="block mb-1 text-port-text-muted uppercase tracking-wide">Added to the prompt</span>
          <div className="flex flex-wrap gap-1">
            {additions.map((addition) => (
              <button
                key={addition.id}
                type="button"
                aria-pressed={openChip === addition.id}
                onClick={() => setOpenChip(openChip === addition.id ? null : addition.id)}
                className={`min-h-[32px] px-2 py-1 rounded-full border text-[11px] ${openChip === addition.id
                  ? 'border-port-accent text-port-text bg-port-accent/20'
                  : 'border-port-border text-port-text hover:bg-port-border/30'}`}
              >
                + {addition.label}
              </button>
            ))}
          </div>
          {opened && <div className="mt-1 space-y-2 rounded border border-port-border bg-port-bg p-2">
            <p className="whitespace-pre-wrap break-words text-port-text">{opened.text}</p>
            <div className="flex flex-wrap gap-2">
              {opened.referenceImages?.map(filename => <MediaImage key={filename} thumbnail loading="lazy" src={`/data/images/${encodeURIComponent(filename)}`}
                alt={filename} className="h-20 max-w-full rounded object-contain" />)}
              {opened.referenceUrls?.filter(url => /^\/api\/continuity\/reports\/[a-f0-9-]+\/frames\/[a-f0-9-]+-f[1-5]\.jpg$/.test(url))
                .map(url => <img key={url} src={url} alt="Verified previous exit frame" className="h-20 max-w-full rounded object-contain" />)}
            </div>
          </div>}
        </div>
      )}
      <div className="flex items-center justify-between">
        <button
          type="button"
          aria-expanded={showFull}
          onClick={() => setShowFull(!showFull)}
          className="min-h-[44px] px-2 py-1 rounded text-port-accent hover:bg-port-border/30"
        >
          {showFull ? 'Hide full prompt' : 'Show full prompt'}
        </button>
        {showFull && (
          <button
            type="button"
            onClick={() => copyToClipboard(fullText, 'Full prompt copied')}
            className="min-h-[44px] min-w-[44px] inline-flex items-center justify-center gap-1 px-2 py-1 rounded text-port-text-muted hover:bg-port-border/50"
            aria-label="Copy full prompt"
          >
            <Copy className="w-3 h-3" /> Copy
          </button>
        )}
      </div>
      {showFull && <pre className="p-2 rounded bg-port-bg border border-port-border text-port-text whitespace-pre-wrap break-words font-mono text-[11px]">{fullText}</pre>}
    </div>
  );
}
