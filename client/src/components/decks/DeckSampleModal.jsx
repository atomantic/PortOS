import toast from '../ui/Toast';
import StyleAnalysisModal from '../universeBuilder/StyleAnalysisModal';
import { addDeckSample, analyzeDeckSample } from '../../services/apiDecks.js';

/**
 * "Add sample design" flow: choose or upload a gallery image (a poster, another
 * card, a painting), analyze it with a vision model into a proposed deck style
 * guide, review the diff, then persist the sample alone or adopt the proposal
 * with it.
 */
export default function DeckSampleModal({ deck, open, onClose, onSaved }) {
  const handleAnalyze = ({ image, title, vision }) => analyzeDeckSample(deck.id, {
    image,
    title,
    providerId: vision.providerId || undefined,
    model: vision.model,
  }, { silent: true }).catch((error) => {
    toast.error(`Sample analysis failed: ${error.message}`);
    return null;
  });

  const handlePersist = async ({ analysis, title, adopt }) => {
    const next = await addDeckSample(deck.id, {
      sample: { ...analysis.sample, title },
      adopt: adopt ? analysis.proposed : undefined,
    }, { silent: true }).catch((error) => {
      toast.error(`Failed to save sample: ${error.message}`);
      return null;
    });
    if (!next) return false;
    toast.success(adopt ? 'Style guide adopted from sample' : 'Sample added');
    onSaved?.(next);
    return true;
  };

  return (
    <StyleAnalysisModal
      open={open}
      onClose={onClose}
      ariaLabel="Add a sample design"
      heading="Add sample design"
      subtitle="A poster, another card, a painting — anything whose visual language this deck should share."
      imageAspectClass="aspect-[2/3]"
      imageAlt="Selected sample design"
      titleId="deck-sample-title"
      visionLabel="Vision model for sample analysis"
      diffDescription="Review before deciding whether the sample should update the deck's style guide."
      analyzeLabel="Analyze sample"
      addOnlyLabel="Add sample only"
      onAnalyze={handleAnalyze}
      onPersist={handlePersist}
      renderExtraDiff={(analysis) => {
        const layoutDiff = analysis?.diff?.layoutPrompt;
        if (!layoutDiff?.changed) return null;
        return (
          <section className="rounded-lg border border-port-border bg-port-bg/60 p-3 space-y-1">
            <h3 className="text-sm font-medium text-white">Card layout</h3>
            <p className="text-xs text-gray-500 line-through">{layoutDiff.before || 'None'}</p>
            <p className="text-xs text-gray-200">{layoutDiff.after}</p>
          </section>
        );
      }}
    />
  );
}
