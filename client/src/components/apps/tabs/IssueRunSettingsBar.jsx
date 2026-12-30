import LimitedTextarea, { isTextOverLimit } from '../../ui/LimitedTextarea.jsx';
import { useEffect, useId, useState } from 'react';
import { Bot } from '../../icons';
import { CLAIM_PR_COMPLETION_OPTIONS, DEFAULT_PR_COMPLETION, prCompletionOption, prCompletionReviews } from '../../cos/constants';
import PrCompletionField from '../../cos/PrCompletionField';
import ProviderModelSelector from '../../ProviderModelSelector';
import useRunWithPicker from '../../../hooks/useRunWithPicker';
import useClaimReviewers from '../../../hooks/useClaimReviewers';
import ClaimReviewerSource from '../ClaimReviewerSource';
import ReviewerPicker from '../../cos/ReviewerPicker';
import useReviewerModelOptions from '../../../hooks/useReviewerModelOptions';
import { buildReviewersCsv } from '../../../../../server/lib/reviewerConfig.js';

function ClaimReviewOverride({ defaults, overrides, onChange, modelOptions }) {
  return (
    <ReviewerPicker
      {...defaults}
      {...overrides}
      defaults={defaults}
      modelOptions={modelOptions}
      showRunFlags={false}
      onChange={({ reviewers, usernames, optionalReviewers, reviewerMaxRounds, reviewerModels, reviewerEfforts }) =>
        onChange(Object.fromEntries(Object.entries({ reviewers, usernames, optionalReviewers, reviewerMaxRounds, reviewerModels, reviewerEfforts })
          .filter(([, value]) => value !== undefined)))}
    />
  );
}

const RUN_FIELD_LABEL = 'block text-[10px] uppercase tracking-wide text-port-text-muted';
const INHERIT_APP_COMPLETION = { value: '', label: 'Use each app’s configured behavior', description: 'Each Claim uses its app’s configured PR policy. Choosing another option overrides it for Claims on this page only.' };
const AGGREGATE_COMPLETION_OPTIONS = [INHERIT_APP_COMPLETION, ...CLAIM_PR_COMPLETION_OPTIONS];
const emptyReviewRoster = () => ({ reviewers: [], usernames: [], optionalReviewers: [], reviewerMaxRounds: {}, reviewerModels: {}, reviewerEfforts: {} });

const ISSUE_CONTEXT_LIMIT = 4000;

export function useIssueRunSettings(appId, { aggregate = false, enabled = true } = {}) {
  // Page-level provider/model/effort pin for every Claim AND Replan button on this tab —
  // left untouched (blank), a claim resolves the install's active provider,
  // same as the bare button always did (POST /tasks/slashdo -> resolveAgentProviderAndModel;
  // this manual path does NOT consult the app's scheduled claim-work override for
  // the PROVIDER — that pin is read only by the automated claim-work task).
  // Scoped to the provider deliberately: the REVIEWERS below do come from that
  // override, which is precisely the mismatch `claimReviewers` exists to surface.
  // This picker never persists across a reload; it's a session convenience for
  // "claim the next several issues with model X" without reopening the Agent
  // Operations drawer each time.
  const picker = useRunWithPicker({ enabled });
  const [overrideContext, setOverrideContext] = useState('');
  // The reviewers a Claim launched from this tab will actually run — NOT the
  // Models → Code Reviewers list, whenever a claim-work override is in play (see
  // `GET /apps/:id/claim-reviewers`). Untouched fields remain inherited.
  const claimReviewers = useClaimReviewers(appId);
  const [prCompletion, setPrCompletion] = useState(aggregate ? '' : DEFAULT_PR_COMPLETION);
  const [prCompletionTouched, setPrCompletionTouched] = useState(false);
  useEffect(() => {
    if (!prCompletionTouched && claimReviewers?.prCompletion) {
      setPrCompletion(claimReviewers.prCompletion);
    }
  }, [claimReviewers?.prCompletion, prCompletionTouched]);
  const [reviewOverrides, setReviewOverrides] = useState({});
  const [draftReviewOverrides, setDraftReviewOverrides] = useState(null);
  const [showReviewOverride, setShowReviewOverride] = useState(false);
  const reviewerModelOptions = useReviewerModelOptions({ enabled: enabled && (!aggregate || showReviewOverride) });
  // A claim needs someone it can wait on: a non-Copilot AI reviewer or a
  // GitHub/GitLab user. Copilot alone has no CLI for the claim agent to run.
  const invalidReviewOverride = prCompletionReviews(prCompletion)
    && Array.isArray(reviewOverrides.reviewers)
    && !reviewOverrides.reviewers.some(reviewer => reviewer !== 'copilot')
    && !(reviewOverrides.usernames ?? claimReviewers?.usernames ?? []).length;
  const [showSettings, setShowSettings] = useState(false);
  // An invalid committed review override must never hide behind the collapsed summary
  // because it disables Claim buttons. Valid overrides appear in the summary, so Hide stays available.
  const settingsForcedOpen = prCompletionReviews(prCompletion) && invalidReviewOverride;
  const settingsOpen = showSettings || settingsForcedOpen;
  useEffect(() => {
    setOverrideContext('');
    setReviewOverrides({});
    setDraftReviewOverrides(null);
    setShowReviewOverride(false);
    setPrCompletion(aggregate ? '' : DEFAULT_PR_COMPLETION);
    setPrCompletionTouched(false);
  }, [appId, aggregate]);

  return {
    aggregate, picker, pin: picker.pin, overrideContext, setOverrideContext, claimReviewers,
    contextOverLimit: isTextOverLimit(overrideContext, ISSUE_CONTEXT_LIMIT),
    prCompletion, setPrCompletion, prCompletionTouched, setPrCompletionTouched,
    reviewOverrides, setReviewOverrides, draftReviewOverrides, setDraftReviewOverrides,
    reviewerModelOptions, invalidReviewOverride,
    showReviewOverride, setShowReviewOverride, setShowSettings, settingsForcedOpen, settingsOpen
  };
}

export default function IssueRunSettingsBar({ settings }) {
  const {
    aggregate, picker, overrideContext, setOverrideContext, claimReviewers,
    prCompletion, setPrCompletion, setPrCompletionTouched, reviewOverrides,
    setReviewOverrides, draftReviewOverrides, setDraftReviewOverrides,
    reviewerModelOptions, invalidReviewOverride, showReviewOverride,
    setShowReviewOverride, setShowSettings, settingsForcedOpen, settingsOpen
  } = settings;
  const runSettingsId = useId();
  const overrideContextId = useId();
  const providersList = reviewerModelOptions?.providers?.length
    ? reviewerModelOptions.providers
    : (picker.providers || []);
  const hasOverrides = Object.keys(reviewOverrides).length > 0;
  const reviewsEnabled = (aggregate || claimReviewers) && prCompletionReviews(prCompletion);
  const reviewerDefaults = aggregate ? null : claimReviewers;
  const showInheritedRoster = aggregate && !hasOverrides;
  let reviewerCsv = null;
  if (reviewsEnabled && !invalidReviewOverride && !showInheritedRoster) {
    const resolveProviderNames = claimReviewers?.csv?.includes('provider:') && providersList.length > 0;
    reviewerCsv = hasOverrides || resolveProviderNames
      ? buildReviewersCsv(
          reviewOverrides.reviewers ?? claimReviewers?.reviewers,
          reviewOverrides.usernames ?? claimReviewers?.usernames,
          reviewOverrides.optionalReviewers ?? claimReviewers?.optionalReviewers,
          reviewOverrides.reviewerMaxRounds ?? claimReviewers?.reviewerMaxRounds,
          reviewOverrides.reviewerModels ?? claimReviewers?.reviewerModels,
          reviewOverrides.reviewerEfforts ?? claimReviewers?.reviewerEfforts,
          providersList
        )
      : claimReviewers?.csv;
  }
  const pickedProvider = picker.providers?.find(p => p.id === picker.selectedProviderId);
  const runSettingsSummary = [
    pickedProvider?.name || picker.selectedProviderId || 'Auto',
    picker.selectedModel || pickedProvider?.defaultModel || null,
    picker.effort || pickedProvider?.effort || null,
    prCompletionOption(prCompletion)?.label ?? (aggregate ? INHERIT_APP_COMPLETION.label : prCompletion),
    showInheritedRoster && reviewsEnabled ? 'configured reviewers per app' : reviewerCsv,
    overrideContext.trim() ? '+ context' : null,
  ].filter(Boolean).join(' · ');

  const handleReviewOverrideChange = (next) => {
    setDraftReviewOverrides(next);
    setReviewOverrides(next);
  };
  const handleResetReviewOverrides = () => {
    setReviewOverrides({});
    setDraftReviewOverrides(null);
    if (aggregate) setShowReviewOverride(false);
  };
  const handleToggleReviewOverride = () => {
    if (showReviewOverride) {
      const currentDraft = draftReviewOverrides ?? reviewOverrides;
      const isEmptyRoster = !(currentDraft?.reviewers?.length) && !(currentDraft?.usernames?.length);
      if (aggregate && isEmptyRoster) {
        setReviewOverrides({});
      }
      setDraftReviewOverrides(null);
      setShowReviewOverride(false);
      return;
    }
    setDraftReviewOverrides(aggregate && !hasOverrides ? emptyReviewRoster() : reviewOverrides);
    setShowReviewOverride(true);
  };

  return (
    <div className="px-3 py-2 bg-port-card border border-port-border rounded-lg space-y-3">
      <div className="flex items-center gap-x-2.5 gap-y-1">
        <Bot size={14} className="text-port-text-muted shrink-0" />
        <span data-testid="run-settings-summary" className="flex-1 min-w-0 text-xs text-port-text break-words">{runSettingsSummary}</span>
        {!settingsForcedOpen && (
          <button
            type="button"
            aria-expanded={settingsOpen}
            aria-controls={runSettingsId}
            onClick={() => setShowSettings(value => !value)}
            className="inline-flex items-center justify-center min-h-11 min-w-11 sm:min-h-8 pointer-coarse:min-h-11 pointer-coarse:min-w-11 px-2 text-xs text-port-accent hover:underline shrink-0"
          >
            {settingsOpen ? 'Hide' : 'Change'}
          </button>
        )}
      </div>
      {settingsOpen && (
        <div id={runSettingsId} className="space-y-3">
          <div className="space-y-1">
            <span className={RUN_FIELD_LABEL}>Agent</span>
            <ProviderModelSelector
              {...picker.selectorProps}
              compact
            />
          </div>
          {aggregate && <p className="text-xs text-port-text-muted">These settings apply to new runs from this page, not to app defaults or scheduled tasks.</p>}
          <PrCompletionField
            value={prCompletion}
            options={aggregate ? AGGREGATE_COMPLETION_OPTIONS : CLAIM_PR_COMPLETION_OPTIONS}
            onChange={value => { setPrCompletion(value); setPrCompletionTouched(!aggregate || Boolean(value)); }}
            labelClassName={RUN_FIELD_LABEL}
            selectClassName="w-full sm:w-auto min-h-9 px-2.5 bg-port-bg border border-port-border rounded-lg text-xs text-port-text focus:border-port-accent focus:outline-hidden"
          />
          {reviewsEnabled && (
            <div className="space-y-1">
              <div className="flex items-center gap-2">
                <span className={RUN_FIELD_LABEL}>Reviewers</span>
                <span className="flex-1" />
                {hasOverrides && (
                  <button type="button" aria-label="Use configured reviewers" onClick={handleResetReviewOverrides} className="text-xs text-port-accent hover:underline min-h-7">
                    Reset
                  </button>
                )}
                <button
                  type="button"
                  aria-expanded={showReviewOverride}
                  aria-label={showReviewOverride ? 'Done editing reviewers' : aggregate && !hasOverrides ? 'Override reviewers for all apps' : 'Edit reviewers'}
                  onClick={handleToggleReviewOverride}
                  className="text-xs text-port-accent hover:underline min-h-7"
                >
                  {showReviewOverride ? 'Done' : aggregate && !hasOverrides ? 'Override' : 'Edit'}
                </button>
              </div>
              {!showReviewOverride && (
                <p className="text-xs text-port-text break-words">
                  {showInheritedRoster ? 'Use each app’s configured reviewers' : reviewerCsv ? <span>{reviewerCsv}</span> : <span className="text-port-text-muted">None</span>}
                  {!aggregate && !hasOverrides && <ClaimReviewerSource source={claimReviewers.source} />}
                </p>
              )}
              {invalidReviewOverride && (
                <p className="text-xs text-port-warning" role="alert">Add an AI reviewer or a GitHub/GitLab user.</p>
              )}
              {aggregate && hasOverrides && <p className="text-xs text-port-text-muted">This preferred reviewer roster applies to Claims that run review. System fallback tiers still apply.</p>}
              {showReviewOverride && (
                <ClaimReviewOverride defaults={reviewerDefaults} overrides={draftReviewOverrides ?? reviewOverrides} onChange={handleReviewOverrideChange} modelOptions={reviewerModelOptions} />
              )}
            </div>
          )}
          <div className="space-y-1">
            <label htmlFor={overrideContextId} className={RUN_FIELD_LABEL}>Extra context</label>
            <LimitedTextarea
              id={overrideContextId}
              value={overrideContext}
              onChange={e => setOverrideContext(e.target.value)}
              limit={ISSUE_CONTEXT_LIMIT}
              rows={2}
              placeholder="Optional guidance for Claim and Replan"
              className="w-full px-3 py-2 bg-port-bg border border-port-border rounded-lg text-port-text text-sm placeholder:text-port-text-muted focus:border-port-accent focus:outline-hidden resize-y"
            />
          </div>
        </div>
      )}
    </div>
  );
}
