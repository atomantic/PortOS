import { useState } from 'react';
import { ImagePlus, Trash2 } from '../icons';
import { analyzeUniverseStyleReference, WORLD_STYLE_REFERENCES_MAX } from '../../services/apiUniverseBuilder.js';
import MediaImage from '../MediaImage';
import toast from '../ui/Toast';
import StyleAnalysisModal from './StyleAnalysisModal';

export default function UniverseStyleReferences({
  universe,
  saved,
  onPersist,
  onRemove,
}) {
  const references = Array.isArray(universe?.styleReferences) ? universe.styleReferences : [];
  const [open, setOpen] = useState(false);

  const handleAnalyze = ({ image, title, prompt, vision }) => analyzeUniverseStyleReference({
    image,
    title,
    prompt,
    styleNotes: universe.styleNotes || '',
    influences: universe.influences || {},
    locked: universe.locked || {},
    providerId: vision.providerId || undefined,
    model: vision.model,
  }, { silent: true }).catch((error) => {
    toast.error(`Style analysis failed: ${error.message}`);
    return null;
  });

  const handlePersist = ({ analysis, title, prompt, adopt }) => onPersist?.({
    ...analysis,
    reference: { ...analysis.reference, title, prompt },
    adopt,
  });

  return (
    <section className="mt-4 pt-4 border-t border-port-border space-y-3">
      <div className="flex items-start justify-between gap-3 flex-wrap">
        <div>
          <h3 className="text-sm font-medium text-white">Art style references</h3>
          <p className="text-xs text-gray-500">
            Uploaded visual references with vision-authored recreation prompts.
          </p>
        </div>
        <button
          type="button"
          onClick={() => setOpen(true)}
          disabled={!saved || references.length >= WORLD_STYLE_REFERENCES_MAX}
          title={!saved
            ? 'Save the universe before adding references'
            : references.length >= WORLD_STYLE_REFERENCES_MAX
              ? `A universe can hold up to ${WORLD_STYLE_REFERENCES_MAX} art references`
              : 'Upload or choose an art style reference'}
          className="inline-flex min-h-[38px] items-center gap-1.5 rounded border border-port-accent/40 px-2.5 py-1.5 text-xs text-port-accent hover:bg-port-accent/10 disabled:opacity-50"
        >
          <ImagePlus size={14} />
          Add art reference
        </button>
      </div>

      {references.length ? (
        <div className="grid grid-cols-1 lg:grid-cols-2 gap-3">
          {references.map((reference) => {
            const filename = reference.imageRefs?.[0];
            return (
              <article key={reference.id} className="flex gap-3 rounded-lg border border-port-border bg-port-bg/40 p-2">
                <MediaImage
                  thumbnail
                  loading="lazy"
                  src={`/data/images/${encodeURIComponent(filename || '')}`}
                  alt={reference.title}
                  className="h-24 w-24 shrink-0 rounded object-cover bg-port-bg"
                />
                <div className="min-w-0 flex-1">
                  <div className="flex items-start justify-between gap-2">
                    <h4 className="text-sm font-medium text-white">{reference.title}</h4>
                    <button
                      type="button"
                      onClick={() => onRemove?.(reference.id)}
                      className="min-h-[44px] min-w-[44px] inline-flex items-center justify-center shrink-0 rounded p-1 text-gray-500 hover:bg-white/5 hover:text-port-error"
                      aria-label={`Remove ${reference.title}`}
                      title="Remove art reference"
                    >
                      <Trash2 size={13} />
                    </button>
                  </div>
                  <p className="mt-1 line-clamp-3 text-xs text-gray-400">{reference.prompt}</p>
                </div>
              </article>
            );
          })}
        </div>
      ) : (
        <p className="text-xs text-gray-600">No art style references yet.</p>
      )}

      <StyleAnalysisModal
        open={open}
        onClose={() => setOpen(false)}
        ariaLabel="Add universe art style reference"
        heading="Add art style reference"
        subtitle="Choose an image, analyze it, then preview whether to adopt its style."
        imageAspectClass="aspect-square"
        imageAlt="Selected art reference"
        titleId="style-reference-title"
        promptId="style-reference-prompt"
        editablePrompt
        visionLabel="Vision model for style analysis"
        analyzeLabel="Analyze image"
        addOnlyLabel="Add reference only"
        onAnalyze={handleAnalyze}
        onPersist={handlePersist}
      />
    </section>
  );
}
