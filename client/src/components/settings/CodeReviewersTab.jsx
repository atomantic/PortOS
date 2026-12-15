import { useCallback, useEffect, useState } from 'react';
import { useLocation, useNavigate, useSearchParams } from '../../lib/router/index.js';
import { CircleHelp, ListTree, ScanSearch } from '../icons';
import { PROVIDERS_PAGE_BREADCRUMB } from '../../../../server/lib/navManifest.js';
import Banner from '../ui/Banner';
import ListLoadError from '../ui/ListLoadError';
import UnsavedChangesConfirm from '../ui/UnsavedChangesConfirm';
import useSettingsSlice from '../../hooks/useSettingsSlice';
import Drawer from '../Drawer';
import TabPills, { tabButtonId } from '../ui/TabPills';
import { getCodeReviewDefaults, getReviewerIdentities } from '../../services/apiCodeReview.js';
import ReviewerGroupsEditor from '../cos/ReviewerGroupsEditor';
import GoalFidelityControls from './GoalFidelityControls';
import CodeReviewHelp from './CodeReviewHelp';
import useReviewerModelOptions from '../../hooks/useReviewerModelOptions';
import { reviewerModelsFromDefaults, reviewerModelsToDefaults, reviewerEffortsFromDefaults, reviewerEffortsToDefaults } from '../../lib/reviewerModels';
import { DEFAULT_GOAL_FIDELITY_FOLLOW_UP_TRIGGER } from '../../lib/reviewerPins';
import {
  DEFAULT_REVIEW_STOP_MODE,
} from '../cos/constants';

// Global Code Review Defaults — the chain the Review Loop uses when a task or
// task-type config didn't pin its own reviewers. Owns Models → Code Reviewers.
// Every per-reviewer control (model, `~opt`, `~max`) lives in the shared
// ReviewerPicker table (#3133), so this tab owns the fetch of the model option
// lists (via useReviewerModelOptions), the save, and which task view is open.
//
// Review chain and Follow-up are route-backed task views. The help drawer holds
// the tier rules once; the cards themselves stay the controls.

const REVIEW_VIEWS = [
  { id: 'chain', label: 'Review chain', icon: ListTree },
  { id: 'follow-up', label: 'Follow-up', icon: ScanSearch },
];
const CHAIN_PATH = '/models/code-reviewers';
const FOLLOW_UP_PATH = '/models/code-reviewers/follow-up';

const CONFIG_FAULT_REMEDIES = {
  NO_MODEL: 'Select a model on Review chain.',
  REVIEWER_COMMAND_PERMISSION_DENIED: 'Use a compatible non-interactive review transport or supported tool-free vendor configuration; keep command, network and write permissions disabled.',
  REVIEWER_ACCESS_DENIED: 'Select an accessible service or model, or correct provider access.',
  REVIEWER_UNSUPPORTED: 'Set its command or switch it to API mode in AI Providers.',
};

// `null` when the URL is not this page (unit tests render the panel alone).
// A slug under the page that is not a known view is returned so the caller can
// replace it with the chain.
function viewFromPath(pathname) {
  const path = String(pathname || '').replace(/\/+$/, '');
  if (path === CHAIN_PATH) return 'chain';
  if (!path.startsWith(`${CHAIN_PATH}/`)) return null;
  return path.slice(CHAIN_PATH.length + 1).split('/')[0] || 'chain';
}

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
  goalFidelity: {
    enabled: true, backend: null, model: null, effort: null,
    fileIssue: false, queueTask: false, followUpOn: DEFAULT_GOAL_FIDELITY_FOLLOW_UP_TRIGGER,
  },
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
    // `enabled` defaults ON, so an absent block must read as on — not as a stored `false` the next save
    // would then persist.
    goalFidelity: {
      enabled: defaults.goalFidelity?.enabled !== false,
      backend: defaults.goalFidelity?.backend || null,
      model: defaults.goalFidelity?.model || null,
      effort: defaults.goalFidelity?.effort || null,
      // Both follow-up actions default OFF — filing on a tracker and spawning an unattended run are each
      // opt-in — so an absent block must read as off, the mirror image of `enabled` above.
      fileIssue: defaults.goalFidelity?.fileIssue === true,
      queueTask: defaults.goalFidelity?.queueTask === true,
      followUpOn: defaults.goalFidelity?.followUpOn || DEFAULT_GOAL_FIDELITY_FOLLOW_UP_TRIGGER,
    },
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
  const { goalFidelity } = values;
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
    // Absent keys are dropped rather than sent as null: the schema treats an absent scalar as
    // "inherit", and persisting an explicit null would be a pin the resolver can't tell from a
    // deliberate one.
    goalFidelity: {
      enabled: goalFidelity.enabled,
      ...(goalFidelity.backend ? { backend: goalFidelity.backend } : {}),
      ...(goalFidelity.model ? { model: goalFidelity.model } : {}),
      ...(goalFidelity.effort ? { effort: goalFidelity.effort } : {}),
      // Booleans always ride: unlike the scalars above, `false` here is the user turning an action
      // OFF, not "inherit", so dropping it would make the switch un-clearable once it had been on.
      // The trigger is the other way round — it only means something once an action is armed, so an
      // install that never armed one is left inheriting the shipped default rather than pinned to
      // today's value forever.
      fileIssue: goalFidelity.fileIssue === true,
      queueTask: goalFidelity.queueTask === true,
      ...(goalFidelity.fileIssue || goalFidelity.queueTask ? { followUpOn: goalFidelity.followUpOn } : {}),
    },
  };
}

// Saving drops empty tiers, so the saved snapshot does too.
const normalizeDefaults = (values) => ({
  ...values,
  reviewerFallbackGroups: values.reviewerFallbackGroups.filter((group) => group.reviewers.length),
});

export default function CodeReviewersTab({ view } = {}) {
  const location = useLocation();
  const navigate = useNavigate();
  const [searchParams, setSearchParams] = useSearchParams();
  const pathView = viewFromPath(location.pathname);
  const requested = pathView ?? (view === 'follow-up' ? 'follow-up' : 'chain');
  const activeView = requested === 'follow-up' ? 'follow-up' : 'chain';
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
    guardScopePath: CHAIN_PATH,
  });
  const loading = state === 'loading';
  const loadError = state === 'load-failed';
  const {
    usernames, optionalReviewers, reviewerMaxRounds, reviewerModels, reviewerEfforts, stopMode, reviewerApplies,
    goalFidelity, reviewerFallbackGroups,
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

  useEffect(() => {
    if (pathView && pathView !== 'chain' && pathView !== 'follow-up') {
      navigate({ pathname: CHAIN_PATH, search: location.search }, { replace: true });
    }
  }, [location.search, navigate, pathView]);

  const openView = (next) => {
    navigate({ pathname: next === 'follow-up' ? FOLLOW_UP_PATH : CHAIN_PATH, search: location.search });
  };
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
      <div className="flex flex-wrap items-center justify-between gap-3">
        <TabPills
          tabs={REVIEW_VIEWS}
          activeTab={activeView}
          onChange={openView}
          ariaLabel="Code review tasks"
          controlsIdPrefix="code-review-task"
          mobileCompact
        />
        <div className="flex flex-wrap items-center gap-2">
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
              className="min-h-11 px-3 text-sm bg-port-accent hover:bg-port-accent/80 disabled:opacity-50 text-white rounded transition-colors"
            >
              {saving ? 'Saving…' : 'Save defaults'}
            </button>
          )}
        </div>
      </div>
      <p className="text-sm text-gray-400">
        {activeView === 'follow-up'
          ? 'After a run ships, compare its diff with the task it was given.'
          : 'Primary runs first. One paused reviewer skips that whole tier. Tasks with their own reviewers keep that override.'}
      </p>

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
          {activeView === 'chain' ? (
            <div role="tabpanel" id="code-review-task-chain" aria-labelledby={tabButtonId('code-review-task', 'chain')}>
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
            </div>
          ) : (
            <div role="tabpanel" id="code-review-task-follow-up" aria-labelledby={tabButtonId('code-review-task', 'follow-up')}>
              <GoalFidelityControls
                value={goalFidelity}
                modelOptions={modelOptions}
                disabled={saving || loadError}
                onChange={(next) => set('goalFidelity', next)}
              />
            </div>
          )}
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
