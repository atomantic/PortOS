/**
 * The suggested edits of one Video Timeline project: reads the drafts, and asks for, previews, applies and dismisses them one action at a time.
 *
 * Only `accept` changes the timeline, through the page's own write queue. `state` says what runs and how the last action
 * ended; a failure keeps the server's words and its `code`.
 */
import { useEffect, useRef, useState } from 'react';
import { useSocketResource } from '../../hooks/useSocketResource.js';
import { plural } from '../../lib/formatters';
import {
  acceptTimelineProposal, createTimelineProposal, dismissTimelineProposal, listTimelineProposals, previewTimelineProposal,
} from '../../services/apiTimelineProposals.js';

// A change of the cut makes its drafts stale, which the server works out on each read.
const EVENTS = ['video-timeline-proposals:changed', 'video-timeline:changed'];
const IDLE = { action: null, status: '', problem: null };

export function useTimelineProposals(projectId, { enabled, save }) {
  const { data, loading, error, refetch, updateData } = useSocketResource(
    ({ signal }) => listTimelineProposals(projectId, { signal, silent: true }),
    { events: EVENTS, resourceKey: projectId, matchesEvent: ({ id }) => id === projectId, enabled },
  );
  const drafts = (data?.proposals ?? []).filter(({ status }) => status === 'draft');
  const [selectedId, setSelectedId] = useState(null);
  const [prompt, setPrompt] = useState(null);
  const [state, setState] = useState(IDLE);
  const running = useRef(null);
  // The last message goes with the panel. One that ends after it closed waits for the next open.
  useEffect(() => { if (!enabled && !running.current) setState(IDLE); }, [enabled]);

  // `work` resolves to the status line. Resolves true when it finished, so the caller can go on.
  const run = async (action, work) => {
    if (running.current) return false;
    const controller = new AbortController();
    running.current = controller;
    setState({ ...IDLE, action });
    const end = await work(controller.signal).then(
      (status) => ({ status }),
      (err) => (controller.signal.aborted
        ? { status: 'Canceled. The timeline was not changed.' }
        : { problem: { message: err.message, code: err.code } }),
    );
    running.current = null;
    setState({ ...IDLE, ...end });
    return !end.problem && !controller.signal.aborted;
  };

  const requestBody = async (direction, selectedIndex) => {
    const expectedUpdatedAt = await save.savedRevision();
    if (expectedUpdatedAt === null) throw new Error('Your timeline changes could not be saved. Close this panel and save them first.');
    return { direction: direction.trim(), expectedUpdatedAt, ...(selectedIndex >= 0 ? { selectedIndex } : {}) };
  };

  return {
    drafts, loading, error, refetch, state, prompt,
    selected: drafts.find(({ id }) => id === selectedId) ?? drafts[0] ?? null,
    select: setSelectedId,
    cancel: () => running.current?.abort(),
    preview: (direction, selectedIndex) => run('preview', async (signal) => {
      const body = await requestBody(direction, selectedIndex);
      const sent = await previewTimelineProposal(projectId, body, { signal, silent: true });
      setPrompt({ ...sent, ...body, selectedIndex });
      return 'This is the exact prompt. Nothing was sent.';
    }),
    ask: (direction, selectedIndex, { providerId, model, effort }) => run('ask', async (signal) => {
      const body = await requestBody(direction, selectedIndex);
      const proposal = await createTimelineProposal(projectId, {
        ...body, providerId, ...(model ? { model } : {}), ...(effort ? { effort } : {}),
      }, { signal, silent: true });
      updateData((previous) => ({ proposals: [proposal, ...(previous?.proposals ?? []).filter(({ id }) => id !== proposal.id)] }));
      setSelectedId(proposal.id);
      setPrompt(null);
      return `${plural(proposal.operations.length, 'edit')} suggested. The timeline was not changed.`;
    }),
    accept: (proposal) => run('accept', async () => {
      const applied = await save.applySuggestedEdits(async (expectedUpdatedAt) => (
        (await acceptTimelineProposal(projectId, proposal.id, expectedUpdatedAt, { silent: true })).project
      )).catch((err) => {
        refetch();
        throw err;
      });
      if (!applied) throw new Error('This timeline has a change that is not saved yet, so the suggested edits were not applied.');
      return ''; // the page says so, with its Undo
    }),
    dismiss: (proposal) => run('dismiss', async () => {
      await dismissTimelineProposal(projectId, proposal.id, { silent: true });
      updateData((previous) => ({ proposals: (previous?.proposals ?? []).filter(({ id }) => id !== proposal.id) }));
      return 'Suggested edits dismissed. The timeline was not changed.';
    }),
    reload: () => run('reload', async () => {
      await save.loadSavedVersion();
      return 'The saved cut is loaded. You can ask again.';
    }),
  };
}
