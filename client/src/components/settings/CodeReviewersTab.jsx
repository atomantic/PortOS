import { useCallback, useEffect, useState } from 'react';
import { useSearchParams } from '../../lib/router/index.js';
import { CircleHelp } from '../icons';
import { PROVIDERS_PAGE_BREADCRUMB } from '../../../../server/lib/navManifest.js';
import Banner from '../ui/Banner';
import ListLoadError from '../ui/ListLoadError';
import UnsavedChangesConfirm from '../ui/UnsavedChangesConfirm';
import useSettingsSlice from '../../hooks/useSettingsSlice';
import Drawer from '../Drawer';
import { getCodeReviewDefaults, getReviewerIdentities } from '../../services/apiReview.js';
import ReviewerGroupsEditor from '../cos/ReviewerGroupsEditor';
import CodeReviewHelp from './CodeReviewHelp';
import useReviewerModelOptions from '../../hooks/useReviewerModelOptions';
import { reviewerModelsFromDefaults, reviewerModelsToDefaults, reviewerEffortsFromDefaults, reviewerEffortsToDefaults } from '../../lib/reviewerModels';
import {
  DEFAULT_REVIEW_STOP_MODE,
} from '../cos/constants';

// Global Code Review Defaults — the chain the Review Loop uses when a task or
// task-type config didn't pin its own reviewers. Owns Models → Code Reviewers.
// Every per-reviewer control (model, `~opt`, `~max`) lives in the shared
// ReviewerPicker table (#3133), so this tab owns the fetch of the model option
// lists (via useReviewerModelOptions) and the save. The help drawer holds the
// tier rules once; the cards themselves stay the controls.

const PAGE_PATH = '/models/code-reviewers';

const CONFIG_FAULT_REMEDIES = {
  NO_MODEL: 'Select a model in the review chain.',
  REVIEWER_COMMAND_PERMISSION_DENIED: 'Use a compatible non-interactive review transport or supported tool-free vendor configuration; keep command, network and write permissions disabled.',
  REVIEWER_ACCESS_DENIED: 'Select an accessible service or model, or correct provider access.',
  REVIEWER_UNSUPPORTED: `Set its command or switch it to API mode in ${PROVIDERS_PAGE_BREADCRUMB}.`,
};

const isRecord = (value) => Boolean(value) && typeof value === 'object' && !Array.isArray(value);
const validList = (value) => Array.isArray(value) && value.every((token) => typeof token === 'string' && !token.startsWith('@'));

const INITIAL_FORM = {
  usernames: [],
  optionalReviewers: [],
  reviewerMaxRounds: {},
  reviewerModels: {},
  reviewerEfforts: {},
  stopMode: DEFAULT_REVIEW_STOP_MODE,
  reviewerApplies: false,
  reviewerFallbackGroups: [],
  // What the server reports about the saved roster; shown, never edited, so never a change.
  context: { installed: {}, providerReviewUnsupported: {}, reviewerNotices: {}, reviewerHealth: {}, reviewerConfigFaults: {} },
};
const FORM_COMPARATORS = { context: () => true };

// A response with the wrong shape is a failed load, never an empty roster the next save would persist.
function readDefaults(defaults) {
  const groups = defaults?.reviewerFallbackGroups;
  if (!defaults || !(groups === undefined ? validList(defaults.reviewers) : Array.isArray(groups) && groups.every(validList))) {
    throw new Error('Malformed code review defaults');
  }
  // Persisted priority is independent of defaults.reviewers, which is the currently healthy tier for
  // execution consumers.
  const configured = groups ?? (defaults.reviewers.length ? [defaults.reviewers] : []);
  return {
    usernames: Array.isArray(defaults.usernames) ? defaults.usernames : [],
    optionalReviewers: Array.isArray(defaults.optionalReviewers) ? defaults.optionalReviewers : [],
    reviewerMaxRounds: isRecord(defaults.reviewerMaxRounds) ? defaults.reviewerMaxRounds : {},
    reviewerModels: reviewerModelsFromDefaults(defaults),
    reviewerEfforts: reviewerEffortsFromDefaults(defaults),
    stopMode: defaults.stopMode || DEFAULT_REVIEW_STOP_MODE,
    reviewerApplies: defaults.reviewerApplies === true,
    reviewerFallbackGroups: configured.map((reviewers, index) => ({ id: `tier-${index}`, reviewers })),
    context: {
      installed: isRecord(defaults.installed) ? defaults.installed : {},
      providerReviewUnsupported: isRecord(defaults.providerReviewUnsupported) ? defaults.providerReviewUnsupported : {},
      reviewerNotices: isRecord(defaults.reviewerNotices) ? defaults.reviewerNotices : {},
      reviewerHealth: isRecord(defaults.reviewerHealth) ? defaults.reviewerHealth : {},
      reviewerConfigFaults: isRecord(defaults.reviewerConfigFaults) ? defaults.reviewerConfigFaults : {},
    },
  };
}

const loadDefaults = () => getCodeReviewDefaults({ silent: true });

function writeDefaults(values) {
  const groups = values.reviewerFallbackGroups.filter((group) => group.reviewers.length);
  return {
    reviewers: groups[0]?.reviewers || [],
    reviewerFallbackGroups: groups.map((group) => group.reviewers),
    usernames: values.usernames,
    optionalReviewers: values.optionalReviewers,
    reviewerMaxRounds: values.reviewerMaxRounds,
    stopMode: values.stopMode,
    reviewerApplies: values.reviewerApplies,
    ...reviewerModelsToDefaults(values.reviewerModels),
    ...reviewerEffortsToDefaults(values.reviewerEfforts),
  };
}

// Saving drops empty tiers, so the saved snapshot does too.
const normalizeDefaults = (values) => ({
  ...values,
  reviewerFallbackGroups: values.reviewerFallbackGroups.filter((group) => group.reviewers.length),
});

export default function CodeReviewersTab() {
  const [searchParams, setSearchParams] = useSearchParams();
  const helpOpen = searchParams.get('help') === '1';
  const { values, set, state, loadError: loadFailure, retry, save, saving, discard, guard } = useSettingsSlice({
    read: readDefaults,
    write: writeDefaults,
    slicePath: 'codeReview',
    load: loadDefaults,
    normalize: normalizeDefaults,
    initial: INITIAL_FORM,
    comparators: FORM_COMPARATORS,
    successMessage: 'Code Review Defaults saved',
    failureLabel: 'Failed to save Code Review Defaults',
    guardUnsaved: true,
    guardScopePath: PAGE_PATH,
  });
  const loading = state === 'loading';
  const loadError = state === 'load-failed';
  const {
    usernames, optionalReviewers, reviewerMaxRounds, reviewerModels, reviewerEfforts, stopMode, reviewerApplies,
    reviewerFallbackGroups,
    context: { installed, providerReviewUnsupported, reviewerNotices, reviewerHealth, reviewerConfigFaults },
  } = values;
  const [reviewerIdentities, setReviewerIdentities] = useState([]);
  const modelOptions = useReviewerModelOptions();

  // Existence of the saved @login/@team reviewers on the forge. Lookups run
  // server-side and are cached, so this is a one-shot read after load and after
  // a save (the roster only changes through those), never a poll. A failed read
  // leaves the list empty: no warning is better than a fabricated one.
  const loadIdentities = useCallback(() => {
    // Same-reference bail-out when nothing changed (the common empty case).
    const apply = (next) => setReviewerIdentities((prev) => (prev.length === 0 && next.length === 0 ? prev : next));
    getReviewerIdentities({ silent: true })
      .then((result) => apply(Array.isArray(result?.identities) ? result.identities : []))
      .catch(() => apply([]));
  }, []);
  useEffect(() => {
    if (!loading && !loadError) loadIdentities();
  }, [loading, loadError, loadIdentities]);

  const setHelp = (open) => {
    setSearchParams((prev) => {
      const next = new URLSearchParams(prev);
      if (open) next.set('help', '1');
      else next.delete('help');
      return next;
    }, { replace: true });
  };

  const handleSave = async () => {
    if (await save()) loadIdentities();
  };

  return (
    <div className="space-y-4 min-w-0">
      <div className="flex flex-wrap items-center justify-end gap-2">
        <button
          type="button"
          onClick={() => setHelp(true)}
          className="inline-flex min-h-11 items-center gap-1.5 px-3 text-sm text-gray-300 border border-port-border rounded hover:text-white hover:border-port-accent"
        >
          <CircleHelp size={16} aria-hidden="true" />
          How this works
        </button>
        {!loading && (
          <button
            type="button"
            onClick={handleSave}
            disabled={saving || loadError}
            className="port-btn port-btn-primary min-h-11"
          >
            {saving ? 'Saving…' : 'Save defaults'}
          </button>
        )}
      </div>
      <p className="text-sm text-gray-400">Primary runs first. One paused reviewer skips that whole tier. Tap a fallback to make it Primary.</p>

      {loadError && <ListLoadError what="code review defaults" error={loadFailure} onRetry={retry} />}
      <UnsavedChangesConfirm
        guard={guard}
        when={!saving}
        question="Discard your unsaved Code Review Defaults?"
        label="Discard unsaved Code Review Defaults"
        onDiscard={() => { discard(); guard.proceed(); }}
      />

      {loading ? (
        <div className="text-xs text-gray-500">Loading defaults…</div>
      ) : (
        <>
          {Object.entries(reviewerConfigFaults).map(([reviewer, fault]) => (
            <Banner key={`config-${reviewer}`} tone="warning" size="sm" align="start">
              {reviewer}: the last review attempt failed ({fault.code}). {fault.message || CONFIG_FAULT_REMEDIES[fault.code] || `Enable or configure the reviewer in ${PROVIDERS_PAGE_BREADCRUMB}.`} The next successful review clears this warning.
            </Banner>
          ))}
          {reviewerIdentities.filter((entry) => entry.status === 'missing').map((entry) => (
            <Banner key={`identity-${entry.token}`} tone="warning" size="sm" align="left">
              @{entry.token}: {entry.reason}. {entry.required
                ? 'It is a required reviewer, so review-loop runs that use it are refused until you correct or remove this entry.'
                : 'It is optional, so runs skip it and continue without its review.'} Your saved list is unchanged.
            </Banner>
          ))}
          <ReviewerGroupsEditor
            headingLevel={2}
            groups={reviewerFallbackGroups}
            onGroupsChange={(groups) => set('reviewerFallbackGroups', groups)}
            reviewerHealth={reviewerHealth}
            usernames={usernames}
            optionalReviewers={optionalReviewers}
            reviewerMaxRounds={reviewerMaxRounds}
            reviewerModels={reviewerModels}
            reviewerEfforts={reviewerEfforts}
            modelOptions={modelOptions}
            installed={installed}
            providerReviewUnsupported={providerReviewUnsupported}
            reviewerNotices={reviewerNotices}
            stopMode={stopMode}
            reviewerApplies={reviewerApplies}
            disabled={saving || loadError}
            onChange={({ usernames: u, optionalReviewers: o, reviewerMaxRounds: m, reviewerModels: dm, reviewerEfforts: de, stopMode: s, reviewerApplies: a }) => {
              set('usernames', u);
              set('optionalReviewers', o);
              set('reviewerMaxRounds', m);
              set('reviewerModels', dm);
              set('reviewerEfforts', de);
              set('stopMode', s);
              set('reviewerApplies', a);
            }}
          />
        </>
      )}
      <Drawer
        open={helpOpen}
        onClose={() => setHelp(false)}
        title="How code review works"
        closeLabel="Close how code review works"
        size="md"
      >
        <CodeReviewHelp />
      </Drawer>
    </div>
  );
}
