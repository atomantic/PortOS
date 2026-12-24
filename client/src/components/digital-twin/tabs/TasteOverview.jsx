import ProgressBar from '../../ui/ProgressBar.jsx';
import { Check, ChevronDown, ChevronRight, ChevronUp, Eye, Palette, Sparkles } from '../../icons';
import { formatDateNumeric } from '../../../lib/formatters';
import MarkdownOutput from '../../cos/MarkdownOutput';
import ListLoadError from '../../ui/ListLoadError';
import ObservedTasteEvidence from '../ObservedTasteEvidence';
import TasteChoices from './TasteChoices';
import TasteMemory from './TasteMemory';
import TwinProviderPicker from '../TwinProviderPicker.jsx';
import { iconBadgeClasses } from '../constants';
import { tasteSectionAppearance } from './tasteSectionAppearance';
import TasteSummaryOutdated from './TasteSummaryOutdated';

export default function TasteOverview({
  profile, profileError, providersResource, providers, selectedProvider,
  expandedSummary, onToggleSummary, onRetry, onStartSection, onReviewSection,
  onProviderChange, lastSection, cardRef, reviewButtonRef,
  changedTexts, onTextChanged, onLeave, exitConfirm,
}) {
  return (
    <div className="space-y-6">
      <TasteMemory onChanged={onRetry} changedTexts={changedTexts} onTextChanged={onTextChanged} onLeave={onLeave} exitConfirm={exitConfirm} />

      {/* What the user chose, beside what the user listens to and watches */}
      <div className="grid grid-cols-1 items-start gap-6 xl:grid-cols-2">
        <TasteChoices />
        <ObservedTasteEvidence />
      </div>

      {/* Overall Progress */}
      {profileError && !profile ? (
        <ListLoadError what="your taste profile" error={profileError} onRetry={onRetry} />
      ) : (
        <div className="bg-port-card rounded-lg border border-port-border p-6">
          <div className="flex flex-wrap items-center justify-between gap-2 mb-4">
            <div className="flex items-center gap-3">
              <Palette className="w-6 h-6 text-port-accent-2" />
              <h2 className="text-lg font-semibold text-white">Aesthetic Taste Profile</h2>
            </div>
            <span className="text-gray-400">
              {profile?.completedCount || 0}/{profile?.totalSections || 7} sections complete
            </span>
          </div>

          <ProgressBar
            percent={profile?.overallPercentage || 0}
            label="Taste profile progress"
            valueText={`${profile?.completedCount || 0} of ${profile?.totalSections || 7} sections complete`}
            tone="accent2"
            track="border"
            size="md"
          />

          {profile?.lastSessionAt && (
            <p className="text-sm text-gray-500 mt-3">
              Last session: {formatDateNumeric(profile.lastSessionAt)}
            </p>
          )}
        </div>
      )}

      {/* Section Grid */}
      <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 gap-3 sm:gap-4">
        {(profile?.sections || []).map((section) => {
          const { Icon, color } = tasteSectionAppearance(section.id);
          const isComplete = section.status === 'completed';
          const isStarted = section.status === 'in_progress';

          return (
            <div
              key={section.id}
              className={`bg-port-card rounded-lg border transition-all ${
                isComplete ? 'border-port-success/30' : isStarted ? 'border-port-accent/30' : 'border-port-border'
              }`}
            >
              {/* A div, so the heading and progressbar keep their roles; the button's ::after stretches over it. */}
              <div className="relative p-4 min-h-[120px] hover:bg-port-border/20 rounded-t-lg transition-colors has-[button:focus-visible]:ring-2 has-[button:focus-visible]:ring-port-accent">
                <div className="flex items-start justify-between mb-3">
                  <div className={`p-2 rounded-lg ${iconBadgeClasses(color).bg}`}>
                    <Icon className={`w-5 h-5 ${iconBadgeClasses(color).text}`} />
                  </div>
                  {isComplete ? (
                    <Check className="w-5 h-5 text-port-success" />
                  ) : (
                    <ChevronRight className="w-5 h-5 text-gray-500" />
                  )}
                </div>

                <h3 className="font-semibold text-white mb-1">
                  <button
                    ref={section.id === lastSection ? cardRef : undefined}
                    type="button"
                    onClick={() => onStartSection(section.id)}
                    className="text-left focus-visible:outline-hidden after:absolute after:inset-0 after:rounded-t-lg"
                  >
                    {section.label}
                  </button>
                </h3>
                <p className="text-sm text-gray-400 mb-3 line-clamp-2">{section.description}</p>

                <div className="flex items-center justify-between text-xs">
                  <span className="text-gray-500">
                    {section.progress?.coreAnswered || 0}/{section.progress?.coreTotal || 0} core
                    {section.progress?.followUpsAnswered > 0 && ` + ${section.progress.followUpsAnswered} follow-ups`}
                  </span>
                  <span className={isComplete ? 'text-port-success' : 'text-gray-500'}>
                    {section.progress?.percentage || 0}%
                  </span>
                </div>

                {/* Mini progress bar */}
                <ProgressBar
                  percent={section.progress?.percentage || 0}
                  label={`${section.label} taste profile progress`}
                  valueText={`${section.progress?.percentage || 0}%`}
                  tone={isComplete ? 'success' : 'accent2'}
                  track="border"
                  className="mt-2"
                />
              </div>

              {/* Review button for sections with responses */}
              {(section.progress?.coreAnswered > 0 || section.progress?.followUpsAnswered > 0) && (
                <div className="px-4 pb-3 flex gap-2">
                  <button
                    ref={section.id === lastSection ? reviewButtonRef : undefined}
                    aria-label={`Review ${section.label}`}
                    onClick={() => onReviewSection(section.id)}
                    className="text-xs text-gray-400 flex items-center gap-1 px-2 py-1 min-h-[36px] pointer-coarse:min-h-11 border border-port-border rounded-lg hover:text-white hover:border-port-accent focus-visible:border-port-accent"
                  >
                    <Eye size={12} />
                    Review
                  </button>
                </div>
              )}

              {/* Expandable summary */}
              {section.summary && (
                <div className="px-4 pb-3">
                  <button
                    aria-label={`Summary of ${section.label}`}
                    onClick={() => onToggleSummary(section.id)}
                    aria-expanded={expandedSummary === section.id}
                    className="text-xs text-port-accent-2 flex items-center gap-1 px-2 py-1 min-h-[36px] pointer-coarse:min-h-11 border border-port-border rounded-lg hover:border-port-accent-2 focus-visible:border-port-accent-2"
                  >
                    <Sparkles size={12} />
                    Summary
                    {expandedSummary === section.id ? <ChevronUp size={12} /> : <ChevronDown size={12} />}
                  </button>
                  {expandedSummary === section.id && (
                    <div className="mt-2 p-3 bg-port-bg rounded-lg max-h-72 overflow-auto">
                      {section.summaryOutdated && <TasteSummaryOutdated />}
                      <MarkdownOutput content={section.summary} />
                    </div>
                  )}
                </div>
              )}
            </div>
          );
        })}
      </div>

      {/* A summary saved by an earlier version. The server stops sending it once the memory has an entry. */}
      {profile?.profileSummary && (
        <div className="bg-port-card rounded-lg border border-port-border p-4 sm:p-6">
          <h3 className="text-base font-semibold text-white mb-1">Unified taste profile</h3>
          <p className="mb-3 text-sm text-port-text-muted">An earlier version wrote this from your answers. What you like and avoid takes its place once it has an entry.</p>
          <div className="text-sm"><MarkdownOutput content={profile.profileSummary} /></div>
        </div>
      )}

      {/* Info */}
      <div className="bg-port-card rounded-lg border border-port-border p-4">
        <div className="flex items-start gap-4">
          <Palette className="w-6 h-6 text-port-accent-2 shrink-0" />
          <div className="min-w-0 flex-1">
            <h3 className="font-medium text-white mb-1">How the Taste Questionnaire Works</h3>
            <p className="text-sm text-gray-400">
              Each section explores a different domain of aesthetic taste through a conversational Q&A flow.
              Core questions establish your baseline preferences. Based on your answers, follow-up questions
              dig deeper into specific areas — if you mention visual elements in your movie preferences,
              you'll get questions about cinematography style. A finished section can get a summary, and
              your answers go into your Aesthetic Preferences document below what you like and avoid.
            </p>
            <div className="mt-4 max-w-md">
              {providersResource.state === 'error' ? (
                <ListLoadError what="AI providers" error={providersResource.error} onRetry={providersResource.retry} />
              ) : (
                <TwinProviderPicker label="Model for section summaries and personal questions"
                  providers={providers} selected={selectedProvider} onChange={onProviderChange} />
              )}
            </div>
          </div>
        </div>
      </div>
    </div>
  );
}
