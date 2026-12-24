import { useState, useEffect, useLayoutEffect, useMemo, useCallback, useRef } from 'react';
import { getJiraInstances, getJiraProjects, getJiraBoards, getJiraBoardSprints, getJiraIssue, searchJiraEpics } from '../../services/apiJira.js';
import { Link } from '../../lib/router/index.js';
import { Save, Loader2, X } from '../icons';
import useClickOutside from '../../hooks/useClickOutside';

import { updateApp } from '../../services/apiApps.js';
import toast from '../ui/Toast';
import Banner from '../ui/Banner';
import FormAlert from '../ui/FormAlert';
import ListLoadError from '../ui/ListLoadError';
import UnsavedChangesConfirm from '../ui/UnsavedChangesConfirm';
import useListResource from '../../hooks/useListResource';
import useUnsavedChangesGuard from '../../hooks/useUnsavedChangesGuard';
import { changedFormKeys } from './editAppPayload';
import { INPUT_CLASS } from './constants';

// A JIRA issue key like PROJ-1553 — used to tell "user typed a key to validate"
// from "user is searching an epic by name" in the epic field.
const EPIC_KEY_RE = /^[A-Za-z][A-Za-z0-9]*-\d+$/;

const EMPTY = Object.freeze([]);
const PROJECT_LISTBOX_ID = 'app-jira-project-listbox';
const EPIC_LISTBOX_ID = 'app-jira-epic-listbox';
const projectOptionId = (key) => `app-jira-project-option-${key}`;
const epicOptionId = (key) => `app-jira-epic-option-${key}`;

/**
 * Shared WAI-ARIA combobox interaction state (matching EntityCombobox.jsx):
 * ArrowDown/ArrowUp/Enter/Escape navigation, active-option scroll-into-view,
 * container blur containment, and click-outside dismissal without blur timers.
 */
function useCombobox({ items, open, setOpen, onSelect, onOpen, onClose, hasEmptyState = false }) {
  const wrapRef = useRef(null);
  const listboxRef = useRef(null);
  const activeOptionRef = useRef(null);
  const [activeIdx, setActiveIdx] = useState(0);

  const close = useCallback(() => {
    setOpen(false);
    onClose?.();
  }, [setOpen, onClose]);

  useClickOutside(wrapRef, open, close);

  // Reset on result change so Enter never activates a stale option.
  useEffect(() => { setActiveIdx(0); }, [items]);

  const listOpen = open && items.length > 0;
  const popoverOpen = listOpen || (open && hasEmptyState);
  const clampedIdx = listOpen ? Math.min(activeIdx, items.length - 1) : -1;

  useLayoutEffect(() => {
    const listbox = listboxRef.current;
    const option = activeOptionRef.current;
    if (!listOpen || !listbox || !option) return;

    // Scroll only the listbox: scrollIntoView can also move the outer page.
    const viewportTop = listbox.getBoundingClientRect().top + listbox.clientTop;
    const viewportBottom = viewportTop + listbox.clientHeight;
    const rect = option.getBoundingClientRect();
    const delta = rect.top < viewportTop
      ? rect.top - viewportTop
      : Math.max(0, rect.bottom - viewportBottom);
    if (delta && typeof listbox.scrollTo === 'function') {
      listbox.scrollTo({ top: listbox.scrollTop + delta, behavior: 'instant' });
    }
  }, [listOpen, clampedIdx, items]);

  const onKeyDown = (e) => {
    if (!popoverOpen && (e.key === 'ArrowDown' || e.key === 'ArrowUp')) {
      if (items.length === 0 && !hasEmptyState) return;
      setOpen(true);
      setActiveIdx(0);
      onOpen?.();
      e.preventDefault();
      return;
    }
    if (!popoverOpen) return;
    if (e.key === 'Escape') {
      close();
      e.preventDefault();
      return;
    }
    if (e.key === 'ArrowDown') {
      if (items.length > 0) setActiveIdx(i => Math.min(items.length - 1, i + 1));
      e.preventDefault();
      return;
    }
    if (e.key === 'ArrowUp') {
      if (items.length > 0) setActiveIdx(i => Math.max(0, i - 1));
      e.preventDefault();
      return;
    }
    if (e.key === 'Enter') {
      if (listOpen && items[clampedIdx]) {
        onSelect(items[clampedIdx]);
        close();
        e.preventDefault();
      } else if (hasEmptyState) {
        // Keep Enter from submitting the form while an empty search popover is open.
        e.preventDefault();
      }
    }
  };

  const onContainerBlur = (e) => {
    if (open && !e.currentTarget.contains(e.relatedTarget)) close();
  };

  return {
    wrapRef,
    listboxRef,
    activeOptionRef,
    activeIdx: clampedIdx,
    setActiveIdx,
    listOpen,
    popoverOpen,
    close,
    onKeyDown,
    onContainerBlur,
  };
}

const fetchJiraInstances = () => getJiraInstances({ silent: true })
  .then(data => (data?.instances ? Object.values(data.instances) : []));

/** Flatten the app record's stored `jira` object into flat form fields. */
const toForm = (jira) => ({
  enabled: jira?.enabled || false,
  instanceId: jira?.instanceId || '',
  projectKey: jira?.projectKey || '',
  boardId: jira?.boardId || '',
  issueType: jira?.issueType || 'Task',
  labels: (jira?.labels || []).join(', '),
  assignee: jira?.assignee || '',
  epicKey: jira?.epicKey || '',
  createPR: jira?.createPR !== false
});

/**
 * The app's JIRA integration config — instance/project/board pickers, issue
 * defaults, and the epic combobox.
 *
 * Lives on the app detail page's JIRA tab (alongside the sprint Kanban board)
 * rather than inside the Edit App drawer: JIRA config is only meaningful next to
 * the board it drives, and the pickers are wide enough that a 720px drawer made
 * them cramped. Saves ONLY the `jira` slice through `PUT /api/apps/:id` (a
 * shallow merge server-side), so it can't clobber fields the drawer owns.
 */
export default function JiraConfigPanel({ app, onSaved }) {
  const [form, setForm] = useState(() => toForm(app.jira));
  // `saved`: the stored settings the form was filled from. `app`: the read of the app they were last compared with.
  // Only a later read can say that the settings changed elsewhere (a peer sync, another browser tab).
  const [base, setBase] = useState({ saved: form, app });
  const [saving, setSaving] = useState(false);
  const enabledRef = useRef(null);
  const appRef = useRef(app);
  appRef.current = app;
  const dirty = changedFormKeys(base.saved, form).length > 0;
  const guard = useUnsavedChangesGuard(dirty);
  const changedElsewhere = !saving && app !== base.app && changedFormKeys(base.saved, toForm(app.jira)).length > 0;
  // Unsaved text stays until the user decides, unless the stored settings already say the same (a save whose answer was lost).
  const undecided = changedElsewhere && dirty && changedFormKeys(toForm(app.jira), form).length > 0;
  const loadStored = useCallback(() => {
    const saved = toForm(app.jira);
    setForm(saved);
    setBase({ saved, app });
  }, [app]);
  // A form without unsaved text follows the stored settings.
  useEffect(() => {
    if (changedElsewhere && !undecided) loadStored();
  }, [changedElsewhere, undecided, loadStored]);
  const [error, setError] = useState(null);
  const { items: instances, state: instancesState, error: instancesError, retry: retryInstances } = useListResource(fetchJiraInstances);
  // Every read below asks JIRA itself, so while the switch is off there is no instance to ask.
  const instanceId = form.enabled ? form.instanceId : '';
  // Keyed reads: a failed one renders an error row + Retry, never "no projects" /
  // "no boards" / "no active sprint". Items are ignored while the key is unset.
  const fetchProjects = useCallback(
    () => getJiraProjects(instanceId, { silent: true }),
    [instanceId]
  );
  const { items: projectItems, state: projectsState, error: projectsError, retry: retryProjects } =
    useListResource(fetchProjects, { enabled: !!instanceId });
  const projects = instanceId ? projectItems : EMPTY;
  const loadingProjects = !!instanceId && projectsState === 'loading';
  const [projectSearch, setProjectSearch] = useState('');
  const [projectDropdownOpen, setProjectDropdownOpen] = useState(false);
  const fetchBoards = useCallback(
    () => getJiraBoards(instanceId, form.projectKey, { silent: true }),
    [instanceId, form.projectKey]
  );
  const boardsEnabled = !!instanceId && !!form.projectKey;
  const { items: boardItems, state: boardsState, error: boardsError, retry: retryBoards } =
    useListResource(fetchBoards, { enabled: boardsEnabled });
  const boards = boardsEnabled ? boardItems : EMPTY;
  const loadingBoards = boardsEnabled && boardsState === 'loading';
  const fetchSprints = useCallback(
    () => getJiraBoardSprints(instanceId, form.boardId, { silent: true }),
    [instanceId, form.boardId]
  );
  const sprintsEnabled = !!instanceId && !!form.boardId;
  const { items: sprintItems, state: sprintsState, error: sprintsError, retry: retrySprints } =
    useListResource(fetchSprints, { enabled: sprintsEnabled });
  const boardSprints = sprintsEnabled ? sprintItems : EMPTY;
  const [epicResults, setEpicResults] = useState([]);
  const [epicDropdownOpen, setEpicDropdownOpen] = useState(false);
  const [epicValidation, setEpicValidation] = useState({ state: 'idle' });
  // null = no failed search; a failed search is not "no matching epics".
  const [epicSearchError, setEpicSearchError] = useState(null);
  const [epicSearchAttempt, setEpicSearchAttempt] = useState(0);

  // Validate the configured epic key still resolves as an Epic on this instance.
  useEffect(() => {
    const key = form.epicKey.trim();
    if (!instanceId || !EPIC_KEY_RE.test(key)) {
      setEpicValidation({ state: 'idle' });
      return;
    }
    let cancelled = false;
    setEpicValidation({ state: 'checking' });
    const t = setTimeout(() => {
      getJiraIssue(instanceId, key, { silent: true })
        .then(issue => {
          if (cancelled) return;
          const isEpic = (issue.issueType || '').toLowerCase() === 'epic';
          setEpicValidation({ state: isEpic ? 'ok' : 'wrongtype', issue });
        })
        .catch(err => {
          if (cancelled) return;
          // Only a missing issue means the key does not exist; a missing instance (also a 404) or any other failure says why the check failed.
          const instanceGone = /^JIRA instance .+ not found$/.test(err.message || '');
          setEpicValidation(err.status === 404 && !instanceGone ? { state: 'stale' } : { state: 'error', message: err.message });
        });
    }, 400);
    return () => { cancelled = true; clearTimeout(t); };
  }, [instanceId, form.epicKey]);

  // When the epic field holds free text (not a key), search epics by name to pick one.
  useEffect(() => {
    const q = form.epicKey.trim();
    setEpicSearchError(null);
    if (!instanceId || !form.projectKey || q.length < 2 || EPIC_KEY_RE.test(q)) {
      setEpicResults([]);
      return;
    }
    let cancelled = false;
    const t = setTimeout(() => {
      searchJiraEpics(instanceId, form.projectKey, q, { silent: true })
        .then(results => { if (!cancelled) setEpicResults(results || []); })
        .catch(err => {
          if (cancelled) return;
          setEpicResults([]);
          setEpicSearchError(err);
        });
    }, 300);
    return () => { cancelled = true; clearTimeout(t); };
  }, [instanceId, form.projectKey, form.epicKey, epicSearchAttempt]);

  // Project-key combobox options: filter by the search box, sort by key, cap at
  // 100. Derived once so the predicate isn't duplicated between the option list
  // and the "no matching projects" empty-state check below. Memoized on its real
  // inputs: a JIRA instance with hundreds of projects otherwise re-ran an
  // Intl-backed `localeCompare` sort on every keystroke in the Labels, Assignee,
  // Issue Type, and Epic fields, which all share this component's form state.
  const filteredProjects = useMemo(() => projects
    .filter(proj => {
      if (!projectSearch) return true;
      const q = projectSearch.toLowerCase();
      return proj.key.toLowerCase().includes(q) || proj.name.toLowerCase().includes(q);
    })
    .sort((a, b) => a.key.localeCompare(b.key))
    .slice(0, 100), [projects, projectSearch]);

  const selectedProjectName = useMemo(
    () => projects.find(p => p.key === form.projectKey)?.name || '',
    [projects, form.projectKey]
  );

  // A saved boardId that isn't among the project's detected boards is stale
  // (e.g. carried over from a Server instance after a Cloud migration).
  const boardIsStale = !!form.boardId && boards.length > 0
    && !boards.some(b => String(b.id) === String(form.boardId));
  const activeSprint = boardSprints[0] || null;

  // Changing the instance or project invalidates the selected board, so clear it
  // in one place — every discrete instance/project change goes through these so no
  // call site forgets the reset. Deliberately interaction-driven, NOT a projectKey
  // effect: an effect would fire on mount with the saved projectKey and wipe the
  // saved boardId before the boards fetch resolves, defeating stale-board detection.
  // Picking an instance also defaults an empty assignee to that instance's own
  // account. Only then: refilling whenever the field is empty would make "unassigned"
  // impossible to keep.
  const changeInstance = (instanceId) =>
    setForm(prev => ({
      ...prev, instanceId, projectKey: '', boardId: '',
      assignee: prev.assignee || instances.find(i => i.id === instanceId)?.email || '',
    }));
  const selectProject = useCallback(
    (projectKey) => setForm(prev => ({ ...prev, projectKey, boardId: '' })),
    []
  );
  const clearProjectSearch = useCallback(() => setProjectSearch(''), []);

  const projectCombo = useCombobox({
    items: filteredProjects,
    open: projectDropdownOpen,
    setOpen: setProjectDropdownOpen,
    onSelect: (proj) => selectProject(proj.key),
    onOpen: clearProjectSearch,
    onClose: clearProjectSearch,
    hasEmptyState: true,
  });
  const activeProjectOptionId = projectCombo.listOpen && filteredProjects[projectCombo.activeIdx]
    ? projectOptionId(filteredProjects[projectCombo.activeIdx].key)
    : undefined;

  const epicCombo = useCombobox({
    items: epicResults,
    open: epicDropdownOpen,
    setOpen: setEpicDropdownOpen,
    onSelect: (ep) => setForm(prev => ({ ...prev, epicKey: ep.key })),
    hasEmptyState: false,
  });
  const activeEpicOptionId = epicCombo.listOpen && epicResults[epicCombo.activeIdx]
    ? epicOptionId(epicResults[epicCombo.activeIdx].key)
    : undefined;

  const handleSubmit = async (e) => {
    e.preventDefault();
    setError(null);
    setSaving(true);
    // The server replaces the whole object, so an integration that is off still sends its settings: they are there when it is turned on again.
    const jira = {
      enabled: form.enabled,
      instanceId: form.instanceId || undefined,
      projectKey: form.projectKey || undefined,
      boardId: form.boardId || undefined,
      issueType: form.issueType || 'Task',
      labels: form.labels ? form.labels.split(',').map(s => s.trim()).filter(Boolean) : [],
      assignee: form.assignee || undefined,
      epicKey: form.epicKey.trim() || undefined,
      createPR: form.createPR
    };
    // Custom error UI below, so silence the helper's toast (one layer wins).
    const updated = await updateApp(app.id, { jira }, { silent: true }).catch(err => {
      setError(err.message);
      return null;
    });
    setSaving(false);
    if (!updated) return;
    const saved = toForm(updated.jira);
    setBase({ saved, app: appRef.current });
    // Text typed while the save was running stays, as an unsaved edit.
    setForm(current => (current === form ? saved : current));
    toast.success('JIRA configuration saved');
    onSaved?.(updated);
  };

  return (
    <form onSubmit={handleSubmit} aria-describedby={error ? 'app-jira-form-error' : undefined} className="space-y-3 max-w-3xl">
      <UnsavedChangesConfirm guard={guard} question="Discard your unsaved JIRA settings?" label="Discard unsaved JIRA settings" onDiscard={guard.proceed} />
      <FormAlert id="app-jira-form-error" className="p-3 bg-port-error/20 border border-port-error rounded-lg text-port-error text-sm">
        {error}
      </FormAlert>

      {undecided && (
        <Banner tone="warning" size="md">
          <span className="flex flex-wrap items-center gap-2">
            <span className="grow basis-64">These settings changed elsewhere while you were editing. Saving replaces them with yours.</span>
            <button
              type="button"
              // The banner goes away with its button, so focus moves to the first setting below it.
              onClick={() => { loadStored(); enabledRef.current.focus(); }}
              className="port-btn port-btn-secondary"
            >
              Load the newer settings
            </button>
          </span>
        </Banner>
      )}

      <label className="flex items-center gap-2 cursor-pointer">
        <input
          ref={enabledRef}
          type="checkbox"
          checked={form.enabled}
          onChange={e => setForm({ ...form, enabled: e.target.checked })}
          className="rounded border-port-border bg-port-bg text-port-accent focus:ring-port-accent"
        />
        <span className="text-sm text-white">Enable JIRA Integration</span>
      </label>

      {form.enabled && (
        instancesState === 'loading' ? (
          <p className="text-sm text-gray-500">Loading JIRA instances…</p>
        ) : instancesState === 'error' ? (
          <ListLoadError what="JIRA instances" error={instancesError} onRetry={retryInstances} />
        ) : instances.length === 0 ? (
          <Banner tone="warning" size="md">
            No JIRA instances configured. <Link to="/devtools/jira" className="underline hover:text-white">Configure JIRA</Link> first.
          </Banner>
        ) : (
          <>
            <div>
              <label htmlFor="app-jira-instance" className="block text-sm text-gray-400 mb-1">JIRA Instance</label>
              <select
                id="app-jira-instance"
                value={form.instanceId}
                onChange={e => changeInstance(e.target.value)}
                className={INPUT_CLASS}
              >
                <option value="">Select instance...</option>
                {instances.map(inst => (
                  <option key={inst.id} value={inst.id}>{inst.name} ({inst.baseUrl})</option>
                ))}
              </select>
            </div>

            <div>
              <label htmlFor="app-jira-project" className="block text-sm text-gray-400 mb-1">Project Key</label>
              {loadingProjects ? (
                <div className="text-xs text-gray-500">Loading projects...</div>
              ) : projects.length > 0 ? (
                <div
                  ref={projectCombo.wrapRef}
                  className="relative"
                  onBlur={projectCombo.onContainerBlur}
                >
                  <div className="relative">
                    <input
                      id="app-jira-project"
                      type="text"
                      role="combobox"
                      aria-autocomplete="list"
                      aria-expanded={projectCombo.popoverOpen}
                      aria-controls={projectCombo.listOpen ? PROJECT_LISTBOX_ID : undefined}
                      aria-activedescendant={activeProjectOptionId}
                      autoComplete="off"
                      value={projectDropdownOpen ? projectSearch : (
                        form.projectKey ? `${form.projectKey} - ${selectedProjectName}` : ''
                      )}
                      onChange={e => {
                        setProjectSearch(e.target.value);
                        if (!projectDropdownOpen) setProjectDropdownOpen(true);
                      }}
                      onFocus={() => {
                        setProjectDropdownOpen(true);
                        setProjectSearch('');
                      }}
                      onClick={() => {
                        if (!projectDropdownOpen) {
                          setProjectDropdownOpen(true);
                          setProjectSearch('');
                        }
                      }}
                      onKeyDown={projectCombo.onKeyDown}
                      className={`${INPUT_CLASS}${form.projectKey && !projectDropdownOpen ? ' pr-9' : ''}`}
                      placeholder="Search projects..."
                    />
                    {form.projectKey && !projectDropdownOpen && (
                      <button
                        type="button"
                        onClick={() => selectProject('')}
                        aria-label="Clear JIRA project"
                        className="port-hit-target-24 absolute right-1.5 top-1/2 -translate-y-1/2 flex items-center justify-center p-1 pointer-coarse:min-h-11 pointer-coarse:min-w-11 text-gray-500 hover:text-white rounded"
                      >
                        <X size={14} aria-hidden="true" />
                      </button>
                    )}
                  </div>
                  {projectCombo.listOpen && (
                    <div
                      ref={projectCombo.listboxRef}
                      id={PROJECT_LISTBOX_ID}
                      role="listbox"
                      // Chrome can otherwise make the scroll container a sequential tab stop.
                      tabIndex={-1}
                      aria-label="JIRA project options"
                      // Keep focus on the input so clicking an option doesn't blur-close first.
                      onMouseDown={e => e.preventDefault()}
                      className="absolute z-50 w-full mt-1 bg-port-bg border border-port-border rounded-lg max-h-48 overflow-auto shadow-lg"
                    >
                      {filteredProjects.map((proj, i) => (
                        <button
                          key={proj.key}
                          id={projectOptionId(proj.key)}
                          ref={i === projectCombo.activeIdx ? projectCombo.activeOptionRef : null}
                          type="button"
                          role="option"
                          aria-selected={i === projectCombo.activeIdx}
                          tabIndex={-1}
                          onMouseDown={e => e.preventDefault()}
                          onClick={() => {
                            selectProject(proj.key);
                            projectCombo.close();
                          }}
                          onMouseEnter={() => projectCombo.setActiveIdx(i)}
                          className={`w-full text-left px-3 py-2 text-sm ${
                            i === projectCombo.activeIdx
                              ? `bg-port-accent/20 ${form.projectKey === proj.key ? 'text-port-accent' : 'text-port-text'}`
                              : form.projectKey === proj.key
                                ? 'bg-port-accent/10 text-port-accent hover:bg-port-accent/20'
                                : 'text-white hover:bg-port-accent/20'
                          }`}
                        >
                          <span className="font-mono">{proj.key}</span>
                          <span className="text-gray-400 ml-2">{proj.name}</span>
                        </button>
                      ))}
                    </div>
                  )}
                  {projectDropdownOpen && filteredProjects.length === 0 && (
                    <div
                      role="status"
                      aria-live="polite"
                      onMouseDown={e => e.preventDefault()}
                      className="absolute z-50 w-full mt-1 bg-port-bg border border-port-border rounded-lg px-3 py-2 text-sm text-gray-500 shadow-lg"
                    >
                      No matching projects
                    </div>
                  )}
                </div>
              ) : (
                <>
                  {projectsState === 'error' && (
                    <ListLoadError what="JIRA projects" error={projectsError} onRetry={retryProjects} className="mb-2" />
                  )}
                  <input
                    id="app-jira-project"
                    type="text"
                    value={form.projectKey}
                    onChange={e => setForm({ ...form, projectKey: e.target.value })}
                    className={INPUT_CLASS}
                    placeholder="e.g. PROJ"
                  />
                </>
              )}
            </div>

            <div>
              <label htmlFor="app-jira-board" className="block text-sm text-gray-400 mb-1">Board</label>
              {!form.projectKey ? (
                <div className="text-xs text-gray-500">Select a project to detect its boards.</div>
              ) : loadingBoards ? (
                <div className="text-xs text-gray-500">Detecting boards…</div>
              ) : boards.length > 0 ? (
                <>
                  <select
                    id="app-jira-board"
                    value={form.boardId}
                    onChange={e => setForm({ ...form, boardId: e.target.value })}
                    className={INPUT_CLASS}
                  >
                    <option value="">Select board...</option>
                    {boards.map(b => (
                      <option key={b.id} value={String(b.id)}>{b.id} — {b.name} ({b.type})</option>
                    ))}
                    {boardIsStale && (
                      <option value={form.boardId}>{form.boardId} — (not in this project)</option>
                    )}
                  </select>
                  {boardIsStale ? (
                    <p className="text-xs text-port-warning mt-1">⚠ Saved board {form.boardId} isn&apos;t among this project&apos;s boards — pick a current one.</p>
                  ) : form.boardId && (
                    sprintsState === 'error' ? (
                      <ListLoadError what="the board's sprints" error={sprintsError} onRetry={retrySprints} className="mt-1" />
                    ) : sprintsState === 'ready' && (
                      <p className="text-xs text-gray-500 mt-1">
                        {activeSprint ? `Active sprint: ${activeSprint.name}` : 'No active sprint on this board.'}
                      </p>
                    )
                  )}
                </>
              ) : (
                <>
                  {boardsState === 'error' && (
                    <ListLoadError what="JIRA boards" error={boardsError} onRetry={retryBoards} className="mb-2" />
                  )}
                  <input
                    id="app-jira-board"
                    type="text"
                    value={form.boardId}
                    onChange={e => setForm({ ...form, boardId: e.target.value })}
                    className={INPUT_CLASS}
                    placeholder="e.g. 1294 (from JIRA board URL rapidView param)"
                  />
                  {boardsState === 'ready' && <p className="text-xs text-gray-500 mt-1">Couldn&apos;t auto-detect boards — enter the id manually (board URL <span className="font-mono">rapidView</span> param).</p>}
                </>
              )}
            </div>

            <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
              <div>
                <label htmlFor="app-jira-issue-type" className="block text-sm text-gray-400 mb-1">Issue Type</label>
                <input
                  id="app-jira-issue-type"
                  type="text"
                  value={form.issueType}
                  onChange={e => setForm({ ...form, issueType: e.target.value })}
                  className={INPUT_CLASS}
                  placeholder="Task"
                />
              </div>
              <div>
                <label htmlFor="app-jira-assignee" className="block text-sm text-gray-400 mb-1">Assignee</label>
                <input
                  id="app-jira-assignee"
                  type="text"
                  value={form.assignee}
                  onChange={e => setForm({ ...form, assignee: e.target.value })}
                  className={INPUT_CLASS}
                  placeholder="Optional"
                />
              </div>
            </div>

            <div>
              <label htmlFor="app-jira-labels" className="block text-sm text-gray-400 mb-1">Labels (comma-separated)</label>
              <input
                id="app-jira-labels"
                type="text"
                value={form.labels}
                onChange={e => setForm({ ...form, labels: e.target.value })}
                className={INPUT_CLASS}
                placeholder="e.g. cos-auto, feature"
              />
            </div>

            <div>
              <label htmlFor="app-jira-epic" className="block text-sm text-gray-400 mb-1">Epic Key</label>
              <div
                ref={epicCombo.wrapRef}
                className="relative"
                onBlur={epicCombo.onContainerBlur}
              >
                <input
                  id="app-jira-epic"
                  type="text"
                  role="combobox"
                  aria-autocomplete="list"
                  aria-expanded={epicCombo.listOpen}
                  aria-controls={epicCombo.listOpen ? EPIC_LISTBOX_ID : undefined}
                  aria-activedescendant={activeEpicOptionId}
                  autoComplete="off"
                  value={form.epicKey}
                  onChange={e => {
                    const epicKey = e.target.value;
                    setForm(prev => ({ ...prev, epicKey }));
                    if (!epicDropdownOpen) setEpicDropdownOpen(true);
                  }}
                  onFocus={() => setEpicDropdownOpen(true)}
                  onClick={() => {
                    if (!epicDropdownOpen) setEpicDropdownOpen(true);
                  }}
                  onKeyDown={epicCombo.onKeyDown}
                  className={INPUT_CLASS}
                  placeholder="e.g. PROJ-100, or type a name to search"
                />
                {epicSearchError && (
                  <ListLoadError
                    what="epic search results"
                    error={epicSearchError}
                    onRetry={() => setEpicSearchAttempt(n => n + 1)}
                    className="mt-1"
                  />
                )}
                {epicCombo.listOpen && (
                  <div
                    ref={epicCombo.listboxRef}
                    id={EPIC_LISTBOX_ID}
                    role="listbox"
                    tabIndex={-1}
                    aria-label="JIRA epic options"
                    onMouseDown={e => e.preventDefault()}
                    className="absolute z-50 w-full mt-1 bg-port-bg border border-port-border rounded-lg max-h-48 overflow-auto shadow-lg"
                  >
                    {epicResults.map((ep, i) => (
                      <button
                        key={ep.key}
                        id={epicOptionId(ep.key)}
                        ref={i === epicCombo.activeIdx ? epicCombo.activeOptionRef : null}
                        type="button"
                        role="option"
                        aria-selected={i === epicCombo.activeIdx}
                        tabIndex={-1}
                        onMouseDown={e => e.preventDefault()}
                        onClick={() => {
                          setForm(prev => ({ ...prev, epicKey: ep.key }));
                          epicCombo.close();
                        }}
                        onMouseEnter={() => epicCombo.setActiveIdx(i)}
                        className={`w-full text-left px-3 py-2 text-sm text-port-text ${
                          i === epicCombo.activeIdx ? 'bg-port-accent/20' : 'hover:bg-port-accent/20'
                        }`}
                      >
                        <span className="font-mono">{ep.key}</span>
                        <span className="text-gray-400 ml-2">{ep.summary}</span>
                      </button>
                    ))}
                  </div>
                )}
              </div>
              {epicValidation.state !== 'idle' && (
                <p
                  role="status"
                  aria-live="polite"
                  className={`text-xs mt-1 ${
                    epicValidation.state === 'ok' ? 'text-port-success'
                      : epicValidation.state === 'checking' ? 'text-gray-500'
                        : 'text-port-warning'
                  }`}
                >
                  {epicValidation.state === 'checking' && 'Checking epic…'}
                  {epicValidation.state === 'ok' && `✓ ${epicValidation.issue.key} · ${epicValidation.issue.summary}`}
                  {epicValidation.state === 'wrongtype' && `⚠ ${epicValidation.issue.key} is a ${epicValidation.issue.issueType}, not an Epic`}
                  {epicValidation.state === 'stale' && `⚠ ${form.epicKey} doesn't resolve on this instance`}
                  {epicValidation.state === 'error' && `⚠ Could not check ${form.epicKey}: ${epicValidation.message}`}
                </p>
              )}
            </div>

            <label className="flex items-center gap-2 cursor-pointer">
              <input
                type="checkbox"
                checked={form.createPR}
                onChange={e => setForm({ ...form, createPR: e.target.checked })}
                className="rounded border-port-border bg-port-bg text-port-accent focus:ring-port-accent"
              />
              <span className="text-sm text-white">Create Pull Request on completion</span>
            </label>
          </>
        )
      )}

      <button
        type="submit"
        disabled={saving}
        className="port-btn port-btn-tint px-4 py-2 rounded-lg text-sm flex items-center gap-2 disabled:opacity-50"
      >
        {saving ? <Loader2 size={14} className="animate-spin" /> : <Save size={14} />}
        {saving ? 'Saving…' : 'Save JIRA Settings'}
      </button>
    </form>
  );
}
