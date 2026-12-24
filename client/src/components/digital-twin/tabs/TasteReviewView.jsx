import { useId } from 'react';
import { ArrowLeft, RotateCcw, Sparkles } from '../../icons';
import BrailleSpinner from '../../BrailleSpinner';
import MarkdownOutput from '../../cos/MarkdownOutput';
import InlineConfirmRow from '../../ui/InlineConfirmRow';
import ListLoadError from '../../ui/ListLoadError';
import { iconBadgeClasses } from '../constants';
import TasteProviderNotice, { NO_API_PROVIDER_TITLE } from './TasteProviderNotice';
import TasteContextSources from './TasteContextSources';
import { tasteSectionAppearance } from './tasteSectionAppearance';

export default function TasteReviewView({
  section, reviewResponses, loadingReview, reviewError, onBack, onRetry,
  providersResource, selectedProvider,
  generatingSummary, onGenerateSummary, resetting, confirmingReset,
  onRequestReset, onConfirmReset, onCancelReset, ref,
}) {
  const headingId = useId();
  const { Icon, color } = tasteSectionAppearance(section?.id);
  return (
    <div ref={ref} role="group" aria-labelledby={headingId} className="max-w-2xl mx-auto px-1">
      <div className="mb-6">
        <button
          onClick={onBack}
          className="flex items-center gap-2 text-gray-400 hover:text-white mb-4 py-2 min-h-[44px]"
        >
          <ArrowLeft size={18} />
          Back to sections
        </button>
        <div className="flex items-center gap-3">
          <div className={`p-2.5 rounded-lg ${iconBadgeClasses(color).bg}`}>
            <Icon className={`w-5 h-5 ${iconBadgeClasses(color).text}`} />
          </div>
          <div>
            <h2 id={headingId} className="text-xl font-semibold text-white">{section?.label} — Responses</h2>
            {!loadingReview && !reviewError && (
              <p className="text-sm text-gray-400">{reviewResponses.length} responses recorded</p>
            )}
          </div>
        </div>
      </div>

      {loadingReview ? (
        <div className="flex items-center justify-center h-48">
          <BrailleSpinner text="Loading" />
        </div>
      ) : reviewError ? (
        // A failed read must not look like "0 responses recorded", and the
        // summary / reset actions below act on responses the user never saw.
        <ListLoadError what="your responses" error={reviewError} onRetry={onRetry} />
      ) : (
        <div className="space-y-4">
          {reviewResponses.map((r, i) => (
            <div key={i} className={`bg-port-card rounded-lg border ${r.isPersonalized ? 'border-port-accent-2/30' : 'border-port-border'} p-4`}>
              <div className="flex items-start gap-2 mb-2">
                {r.isPersonalized ? (
                  <span className="text-xs px-2 py-0.5 bg-port-accent-2/20 text-port-accent-2 rounded">personalized</span>
                ) : r.isFollowUp ? (
                  <span className="text-xs px-2 py-0.5 bg-port-accent/20 text-port-accent rounded">follow-up</span>
                ) : null}
                <p className="text-sm text-gray-400">{r.questionText}</p>
              </div>
              <p className="text-white whitespace-pre-wrap">{r.answer}</p>
              <TasteContextSources sources={r.identityContextUsed} />
            </div>
          ))}

          {section?.summary && (
            <div className="bg-port-card rounded-lg border border-port-accent-2/30 p-4">
              <h3 className="text-sm font-medium text-port-accent-2 mb-2 flex items-center gap-2">
                <Sparkles size={14} />
                AI Summary
              </h3>
              <div className="text-sm mb-3"><MarkdownOutput content={section.summary} /></div>
            </div>
          )}

          <TasteProviderNotice
            providersResource={providersResource}
            selectedProvider={selectedProvider}
            actionLabel="Generate Summary needs one"
          />
          <div className="flex flex-col sm:flex-row gap-3 pt-2">
            <button
              onClick={onGenerateSummary}
              disabled={generatingSummary || !selectedProvider || reviewResponses.length === 0}
              title={!selectedProvider ? NO_API_PROVIDER_TITLE : ''}
              className="flex items-center justify-center gap-2 px-4 py-3 min-h-[44px] bg-port-accent-2 text-port-on-accent-2 rounded-lg text-sm hover:bg-port-accent-2/80 disabled:opacity-50"
            >
              {generatingSummary ? <BrailleSpinner /> : <Sparkles size={16} />}
              {section?.summary ? 'Regenerate Summary' : 'Generate Summary'}
            </button>
            <button
              onClick={onRequestReset}
              disabled={resetting}
              className="flex items-center justify-center gap-2 px-4 py-3 min-h-[44px] text-port-error border border-port-error/30 rounded-lg text-sm hover:bg-port-error/10 disabled:opacity-50"
            >
              <RotateCcw size={16} />
              Reset Section
            </button>
          </div>
          {confirmingReset && (
            <InlineConfirmRow
              question="Reset all responses and summary for this section? This cannot be undone."
              confirmText="Reset Section"
              onConfirm={onConfirmReset}
              onCancel={onCancelReset}
              autoFocus
              aria-label="Confirm section reset"
            />
          )}
        </div>
      )}
    </div>
  );
}
