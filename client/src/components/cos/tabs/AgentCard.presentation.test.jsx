import { agent, installTestHooks } from './AgentCard.testFixtures.jsx';
import historicalReleaseMetadata from '../../../../test/fixtures/historicalReleaseMetadata.json';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { cleanup, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter } from '../../../lib/router/index.js';
import { getCosAgent, hydrateCosAgentDescription } from '../../../services/apiAgents.js';
import AgentCard from './AgentCard';

installTestHooks();

describe('AgentCard responsive header', () => {
  it('keeps active, confirmation, and resume controls at the 44px minimum', async () => {
    const runningAgent = { ...agent, status: 'running', completedAt: null };
    const user = userEvent.setup();
    render(
      <MemoryRouter>
        <AgentCard agent={runningAgent} liveOutput={[{ line: 'working' }]} onRelaunch={vi.fn()} onPause={vi.fn()} onKill={vi.fn()} />
        <AgentCard agent={{ ...agent, id: 'paused-agent', status: 'paused' }} paused onResume={vi.fn()} />
      </MemoryRouter>
    );

    for (const button of [
      screen.getAllByRole('button', { name: 'Show' })[0],
      screen.getByRole('button', { name: `Relaunch this agent's task on a different provider or model: ${runningAgent.id}` }),
      screen.getByRole('button', { name: `Pause agent and preserve worktree: ${runningAgent.id}` }),
      screen.getByRole('button', { name: `Force kill agent (SIGKILL): ${runningAgent.id}` }),
      screen.getByRole('button', { name: "Resume this agent's task on its preserved worktree: paused-agent" }),
    ]) {
      expect(button).toHaveClass('min-h-[44px]', 'min-w-[44px]');
      expect(button.className).not.toMatch(/sm:min-[hw]-0/);
    }

    await user.click(screen.getByRole('button', { name: `Force kill agent (SIGKILL): ${runningAgent.id}` }));
    for (const button of [screen.getByRole('button', { name: 'Kill' }), screen.getByRole('button', { name: 'Cancel' })]) {
      expect(button).toHaveClass('min-h-[44px]', 'min-w-[44px]');
    }
  });

  it('reserves readable identity width and lets actions wrap on narrow cards', () => {
    const onDelete = vi.fn();
    const onResume = vi.fn();

    render(
      <MemoryRouter>
        <AgentCard agent={agent} completed onDelete={onDelete} onResume={onResume} />
      </MemoryRouter>
    );

    const actions = screen.getByRole('button', { name: 'Show' }).parentElement;
    const identity = actions.previousElementSibling;

    expect(identity).toHaveClass('basis-64');
    expect(screen.getByText(agent.id)).toHaveClass('min-w-0');
    expect(actions).toHaveClass('flex-wrap', 'max-w-full', 'ml-0', 'sm:ml-auto');
  });

  it('shows the effort used alongside the model on active and completed cards', () => {
    for (const cardAgent of [
      { ...agent, status: 'running', completedAt: null },
      agent,
    ]) {
      render(
        <MemoryRouter>
          <AgentCard
            agent={{
              ...cardAgent,
              metadata: { ...cardAgent.metadata, model: 'example-model', effort: 'low' },
            }}
            completed={cardAgent.status === 'completed'}
          />
        </MemoryRouter>
      );
      expect(screen.getByText('Effort: low')).toBeInTheDocument();
      cleanup();
    }
  });

  it.each([
    ['active', { ...agent, status: 'running', completedAt: null }],
    ['completed', agent],
  ])('shows requested fast as a compact attribute on the %s card', (_label, cardAgent) => {
    render(
      <MemoryRouter>
        <AgentCard
          agent={{ ...cardAgent, metadata: { ...cardAgent.metadata, model: 'example-model', executionOptions: {
            requested: { serviceTier: 'fast' }, effective: {}, provenance: { serviceTier: 'provider' },
          } } }}
          completed={cardAgent.status === 'completed'}
        />
      </MemoryRouter>
    );

    const tag = screen.getByText('fast').parentElement;
    expect(tag.parentElement).toContainElement(screen.getByText('example-model'));
    expect(tag).toHaveAttribute('title', expect.stringContaining('requested fast; effective unconfirmed'));
    expect(tag).toHaveTextContent('Source: provider');
    expect(screen.queryByLabelText('Execution options used')).not.toBeInTheDocument();
  });

  it('reports confirmed speed without mistaking it for the requested speed', () => {
    render(<MemoryRouter><AgentCard agent={{ ...agent, metadata: { ...agent.metadata, executionOptions: {
      requested: { serviceTier: 'fast' }, effective: { serviceTier: 'standard' },
    } } }} completed /></MemoryRouter>);

    expect(screen.getByText('fast').parentElement).toHaveAttribute('title', expect.stringContaining('requested fast; effective standard'));
  });

  it.each([
    ['standard requested', { requested: { serviceTier: 'standard' } }],
    ['only effective fast', { effective: { serviceTier: 'fast' } }],
    ['no options', undefined],
  ])('does not show the fast tag for %s', (_label, executionOptions) => {
    render(<MemoryRouter><AgentCard agent={{ ...agent, metadata: { ...agent.metadata, executionOptions } }} completed /></MemoryRouter>);
    expect(screen.queryByText('fast')).not.toBeInTheDocument();
    expect(screen.queryByLabelText('Execution options used')).not.toBeInTheDocument();
  });

  it.each([
    [['provider:example-gpu'], undefined, 'example-gpu', 'example-gpu'],
    [['provider:example-gpu', 'codex'], [{ id: 'example-gpu', name: 'Example GPU' }], 'Example GPU, codex', 'Example GPU → codex'],
  ])('shows configured reviewers %j on the review badge', (configReviewers, providers, text, sequence) => {
    render(
      <MemoryRouter>
        <AgentCard
          agent={{ ...agent, metadata: { ...agent.metadata, configReviewLoop: true, configReviewers } }}
          providers={providers}
          completed
        />
      </MemoryRouter>
    );

    expect(screen.getByText(`Review: ${text}`)).toHaveAttribute('title', expect.stringContaining(`(reviewers: ${sequence})`));
  });

  it('shows provider route provenance on active and completed cards', () => {
    const routeMetadata = {
      providerId: 'claude-ollama',
      providerName: 'Claude Ollama',
      providerType: 'cli',
      providerMethod: 'cli',
      providerCommand: 'claude',
      harnessId: 'claude',
      serviceId: 'ollama',
      servicePlan: 'local',
      providerCredentialBootstrapId: 'example-auth',
      executionMode: 'runner',
      useRunner: true,
      modelTier: 'heavy',
      leanMode: true,
      providerHasCredentialBootstrap: true,
    };

    for (const [cardAgent, isCompleted] of [
      [{ ...agent, status: 'running', completedAt: null, metadata: { ...agent.metadata, ...routeMetadata } }, false],
      [{ ...agent, metadata: { ...agent.metadata, ...routeMetadata } }, true],
    ]) {
      render(
        <MemoryRouter>
          <AgentCard agent={cardAgent} completed={isCompleted} />
        </MemoryRouter>
      );

      expect(screen.getByText('Provider: Claude Ollama')).toBeInTheDocument();
      expect(screen.getByText('Harness: Claude Code')).toBeInTheDocument();
      expect(screen.getByText('Service: ollama')).toBeInTheDocument();
      expect(screen.getByText('Plan: local')).toBeInTheDocument();
      expect(screen.getByText('Route: cli')).toBeInTheDocument();
      expect(screen.getByText('Command: claude')).toBeInTheDocument();
      expect(screen.getByText('Execution: runner')).toBeInTheDocument();
      expect(screen.getByText('Dispatch: Runner')).toBeInTheDocument();
      expect(screen.getByText('Tier: heavy')).toBeInTheDocument();
      expect(screen.getByText('Prompt: lean')).toBeInTheDocument();
      expect(screen.getByText('Auth: example-auth')).toBeInTheDocument();
      cleanup();
    }
  });

  it('renders a stored run that still carries the retired downgrade flag as an ordinary tier badge', () => {
    render(
      <MemoryRouter>
        <AgentCard
          agent={{
            ...agent,
            metadata: {
              ...agent.metadata,
              modelTier: 'medium',
              model: 'claude-sonnet-5',
              modelReason: 'learning-suggested',
              modelDowngradedFromDefault: true,
              modelConfiguredDefault: 'claude-opus-5-5',
            },
          }}
          completed
        />
      </MemoryRouter>
    );
    const badge = screen.getByText('Tier: medium');
    expect(badge).toBeInTheDocument();
    expect(badge.getAttribute('title')).toBe('Model selection: learning-suggested');
  });

  it('derives a known harness for legacy provider metadata', () => {
    render(
      <MemoryRouter>
        <AgentCard
          agent={{
            ...agent,
            metadata: {
              ...agent.metadata,
              providerId: 'claude-ollama',
              providerType: 'cli',
              providerCommand: 'claude',
            },
          }}
          completed
        />
      </MemoryRouter>
    );

    expect(screen.getByText('Harness: Claude Code')).toBeInTheDocument();
  });
});

describe('AgentCard transcript truncation (#3498)', () => {
  it('says the transcript was clipped when the server returns a capped tail', async () => {
    const user = userEvent.setup();
    getCosAgent.mockResolvedValue({
      ...agent,
      output: [{ line: 'last line', timestamp: agent.completedAt }],
      outputTruncated: true,
      outputTotalBytes: 12 * 1024 * 1024,
    });

    render(
      <MemoryRouter>
        <AgentCard agent={agent} completed />
      </MemoryRouter>
    );

    await user.click(screen.getByRole('button', { name: 'Show' }));

    await user.click(screen.getByRole('button', { name: 'Show full transcript' }));
    expect(await screen.findByText(/Showing the last 1 line —/)).toBeInTheDocument();
    expect(screen.getByText(/12 MB/)).toBeInTheDocument();
  });

  it('still reports the clip when the tail window yielded no renderable lines', async () => {
    const user = userEvent.setup();
    getCosAgent.mockResolvedValue({
      ...agent,
      output: [],
      outputTruncated: true,
      outputTotalBytes: 8 * 1024 * 1024,
    });

    render(
      <MemoryRouter>
        <AgentCard agent={agent} completed />
      </MemoryRouter>
    );

    await user.click(screen.getByRole('button', { name: 'Show' }));

    await user.click(screen.getByRole('button', { name: 'Show full transcript' }));
    // "No output captured" would call a multi-MB log empty.
    expect(await screen.findByText(/no readable lines/)).toBeInTheDocument();
    expect(screen.queryByText('No output captured')).not.toBeInTheDocument();
  });

  it('stays quiet when the whole transcript fit under the cap', async () => {
    const user = userEvent.setup();
    getCosAgent.mockResolvedValue({
      ...agent,
      output: [{ line: 'only line', timestamp: agent.completedAt }],
      outputTruncated: false,
      outputTotalBytes: 10,
    });

    render(
      <MemoryRouter>
        <AgentCard agent={agent} completed />
      </MemoryRouter>
    );

    await user.click(screen.getByRole('button', { name: 'Show' }));

    await waitFor(() => expect(getCosAgent).toHaveBeenCalledWith(agent.id, { silent: true }));
    expect(screen.queryByText(/Showing the last/)).not.toBeInTheDocument();
  });
});

describe('AgentCard kill confirmation (#4034)', () => {
  it('requires confirmation before calling onKill', async () => {
    const user = userEvent.setup();
    const onKill = vi.fn().mockResolvedValue(true);
    const runningAgent = {
      ...agent,
      status: 'running',
      completedAt: null,
    };

    render(
      <MemoryRouter>
        <AgentCard agent={runningAgent} onKill={onKill} />
      </MemoryRouter>
    );

    // Clicking Kill should show confirmation prompt and NOT call onKill immediately
    await user.click(screen.getByRole('button', { name: `Force kill agent (SIGKILL): ${runningAgent.id}` }));
    expect(onKill).not.toHaveBeenCalled();
    expect(screen.getByText('Kill?')).toBeInTheDocument();

    // Clicking Cancel disarms confirmation state
    await user.click(screen.getByRole('button', { name: 'Cancel' }));
    expect(onKill).not.toHaveBeenCalled();
    expect(screen.queryByText('Kill?')).not.toBeInTheDocument();

    // Re-arm and click Confirm
    await user.click(screen.getByRole('button', { name: `Force kill agent (SIGKILL): ${runningAgent.id}` }));
    await user.click(screen.getByRole('button', { name: 'Kill' }));
    expect(onKill).toHaveBeenCalledWith(runningAgent.id);
  });
});

describe('AgentCard task description (#4170)', () => {
  // jsdom reports 0 for both scrollHeight and clientHeight, so nothing measures
  // as overflowing unless we force it.
  const forceOverflow = () =>
    vi.spyOn(HTMLElement.prototype, 'scrollHeight', 'get').mockReturnValue(500);

  afterEach(() => vi.restoreAllMocks());

  it('caps a long description behind an accessible Show more toggle', async () => {
    const user = userEvent.setup();
    forceOverflow();

    render(
      <MemoryRouter>
        <AgentCard agent={agent} completed />
      </MemoryRouter>
    );

    const box = document.getElementById(`agent-desc-${agent.id}`);
    expect(box).toHaveClass('overflow-hidden');

    // The bespoke implementation this replaced carried no aria wiring at all.
    const toggle = screen.getByRole('button', { name: /Show more/ });
    expect(toggle).toHaveAttribute('aria-controls', `agent-desc-${agent.id}`);
    expect(toggle).toHaveAttribute('aria-expanded', 'false');

    await user.click(toggle);
    expect(box).not.toHaveClass('overflow-hidden');
    expect(screen.getByRole('button', { name: /Show less/ })).toHaveAttribute('aria-expanded', 'true');
  });

  it('offers no toggle for a description that fits', () => {
    // The replaced implementation gated on `text.length > 200`, so a 201-char
    // description that fit in the cap still rendered a no-op "Show more".
    render(
      <MemoryRouter>
        <AgentCard agent={{ ...agent, metadata: { ...agent.metadata, taskDescription: 'x'.repeat(300) } }} completed />
      </MemoryRouter>
    );

    expect(screen.queryByRole('button', { name: /Show more/ })).not.toBeInTheDocument();
  });
});

describe('AgentCard missing shell explanation', () => {
  const running = (metadata) => ({
    ...agent,
    status: 'running',
    completedAt: null,
    metadata: { ...agent.metadata, ...metadata },
  });

  const renderCard = (a) => render(
    <MemoryRouter>
      <AgentCard agent={a} />
    </MemoryRouter>
  );

  it('says why a public-review stage has no shell instead of leaving the card silent', () => {
    // A tool-free stage — or an actions stage on a provider with no attachable
    // sandbox recipe — runs headless even on a TUI provider, so the "Open
    // Shell" link never appears. Silence made a slow run look wedged with
    // nowhere to look.
    renderCard(running({ publicReviewPosture: 'sandboxed-actions', executionMode: 'direct' }));

    expect(screen.queryByText('Open Shell')).not.toBeInTheDocument();
    expect(screen.getByText('No shell')).toBeInTheDocument();
    expect(screen.getByTitle(/this public-review stage runs headless/)).toBeInTheDocument();
    expect(screen.getByText('Execution: Headless · sandboxed review')).toBeInTheDocument();
  });

  it('distinguishes the selected TUI preset from actual tool-free execution', () => {
    renderCard(running({
      providerName: 'Claude Code · Splash (local) TUI',
      providerMethod: 'tui',
      executionMode: 'direct',
      publicReviewPosture: 'no-tool',
      useRunner: false,
    }));

    expect(screen.getByText('Preset route: tui')).toBeInTheDocument();
    expect(screen.getByText('Execution: Headless · no tools')).toBeInTheDocument();
    expect(screen.getByTitle(/this public-review stage runs headless with tools disabled/)).toBeInTheDocument();
    expect(screen.queryByText('Open Shell')).not.toBeInTheDocument();
  });

  it('keeps the shell link on an attachable sandboxed-actions run', () => {
    // Stage 3 on a TUI provider whose vendor declares an attachable recipe DOES
    // get a PTY (#6062) — the chip above must not fire on it, or the card would
    // claim there is no shell while linking to one.
    renderCard(running({
      publicReviewPosture: 'sandboxed-actions',
      executionMode: 'tui',
      tuiSessionId: 'sess-6062',
    }));

    expect(screen.queryByText('No shell')).not.toBeInTheDocument();
  });

  it('stays silent on an attachable public-review run that has not registered its session yet', () => {
    // The startup window an attachable Stage 3 now passes through: `executionMode`
    // is already 'tui' but `tuiSessionId` has not landed. Gating on the session id
    // alone made the card assert the stage runs headless for those seconds, then
    // swap the claim for an "Open Shell" link — a false diagnostic, and a worse
    // one if the PTY is merely slow to attach.
    renderCard(running({
      publicReviewPosture: 'sandboxed-actions',
      executionMode: 'tui',
      phase: 'initializing',
    }));

    expect(screen.queryByText('No shell')).not.toBeInTheDocument();
  });

  it('stays silent on a TUI run that has not registered its session yet', () => {
    // `executionMode` is stamped at registration but `tuiSessionId` only lands
    // once the PTY attaches, so every healthy TUI spawn passes through this
    // state — a chip here would put the "looks wedged" noise straight back.
    renderCard(running({ executionMode: 'tui', phase: 'initializing' }));

    expect(screen.queryByText('No shell')).not.toBeInTheDocument();
  });

  it('adds no chip to an ordinary headless CLI agent — none was ever expected', () => {
    renderCard(running({ executionMode: 'direct' }));

    expect(screen.queryByText('No shell')).not.toBeInTheDocument();
  });

  it('links to the live shell, with no explanation chip, once a session exists', () => {
    renderCard(running({ executionMode: 'tui', tuiSessionId: 'agent-abcdef123' }));

    expect(screen.getByText('abcdef')).toBeInTheDocument();
    expect(screen.getByText('Open Shell')).toBeInTheDocument();
    expect(screen.queryByText('No shell')).not.toBeInTheDocument();
  });

  // #6117: a ~100K-token public-review envelope aimed at a model server on this
  // box spends minutes in prefill before the child emits its first line. The
  // card showed a running agent with no output and no reason for it.
  it('explains a long silent prefill and names the raised run estimate', () => {
    renderCard(running({
      executionMode: 'direct',
      localPromptBudget: {
        endpoint: 'localhost:18020',
        promptTokens: 100_000,
        prefillMs: 9 * 60_000,
        baseDurationMs: 13 * 60_000,
        expectedDurationMs: 22 * 60_000,
        longPrefill: true,
      },
    }));

    expect(screen.getByText(/Long prefill/)).toBeInTheDocument();
    expect(screen.getByTitle(/100,000 tokens/)).toBeInTheDocument();
    expect(screen.getByTitle(/duration estimate was raised/)).toBeInTheDocument();
  });

  it('stays silent when the prefill is short or the run is not on a local endpoint', () => {
    // An absent budget is "no estimate" (a cloud run, or a record written before
    // the stamp existed) — never "instant". Neither may render the chip.
    renderCard(running({
      executionMode: 'direct',
      localPromptBudget: { endpoint: 'localhost:11434', promptTokens: 2_000, prefillMs: 16_667, longPrefill: false },
    }));
    expect(screen.queryByText(/Long prefill/)).not.toBeInTheDocument();

    cleanup();
    renderCard(running({ executionMode: 'direct' }));
    expect(screen.queryByText(/Long prefill/)).not.toBeInTheDocument();
  });
});

// A claim run works in a `claim/<item>` worktree that the claim command creates
// itself; CoS keeps useWorktree/openPR off only so it does not nest a second
// worktree around it. Reading that false/false as "coding on main" made every
// issue claim from the app Issues page badge itself `main` while it was in fact
// on an isolated branch.
describe('AgentCard branch posture badges', () => {
  const renderWithMetadata = (metadata) => render(
    <MemoryRouter>
      <AgentCard agent={{ ...agent, metadata: { ...agent.metadata, ...metadata } }} completed />
    </MemoryRouter>
  );

  // The load-bearing case for already-archived runs: every claim agent spawned
  // before the server projection was corrected has BOTH flags frozen true in its
  // metadata, so the card has to settle the contradiction on read or those cards
  // wear two conflicting branch badges at once.
  it('suppresses the main badge on a claim run whose stored metadata still says it', () => {
    renderWithMetadata({ configClaimFlow: true, configUseWorktree: false, configCodingOnMain: true });

    expect(screen.getByText('Claim WT')).toBeInTheDocument();
    expect(screen.queryByText('main')).not.toBeInTheDocument();
  });

  // Same stale-record problem, other non-committing posture: a read-only run is
  // denied a worktree on purpose and commits nothing, so the warning is false.
  it('badges a read-only run as read-only rather than as coding on main', () => {
    renderWithMetadata({ configReadOnly: true, configUseWorktree: false, configCodingOnMain: true });

    expect(screen.getByText('Read-only')).toBeInTheDocument();
    expect(screen.queryByText('main')).not.toBeInTheDocument();
  });

  // The control. Without it every assertion above is satisfied by deleting the
  // main badge outright.
  it('still badges a genuine commit-to-main run as main', () => {
    renderWithMetadata({ configClaimFlow: false, configUseWorktree: false, configCodingOnMain: true });

    expect(screen.getByText('main')).toBeInTheDocument();
    expect(screen.queryByText('Claim WT')).not.toBeInTheDocument();
    expect(screen.queryByText('Read-only')).not.toBeInTheDocument();
  });
});

// The listing bounds `metadata.taskDescription` — see server/lib/cos/cosAgentListProjection.js.
// The card must still be able to show the whole thing, without every row paying
// for it on load.
describe('AgentCard truncated task description', () => {
  const longAgent = {
    ...agent,
    metadata: {
      ...agent.metadata,
      taskDescription: 'The preview the listing carried',
      taskDescriptionTruncated: true,
      taskDescriptionLength: 54000,
    },
  };

  it('renders the preview without fetching, then hydrates the rest on expand', async () => {
    const user = userEvent.setup();
    hydrateCosAgentDescription.mockResolvedValue({
      ...longAgent,
      metadata: { ...longAgent.metadata, taskDescription: 'The preview the listing carried, and the rest of it', taskDescriptionTruncated: false },
    });

    render(<MemoryRouter><AgentCard agent={longAgent} liveOutputs={{}} /></MemoryRouter>);

    expect(screen.getByText('The preview the listing carried')).toBeInTheDocument();
    expect(hydrateCosAgentDescription).not.toHaveBeenCalled();

    await user.click(screen.getAllByRole('button', { name: /Show more/ })[0]);

    await waitFor(() => {
      expect(screen.getByText('The preview the listing carried, and the rest of it')).toBeInTheDocument();
    });
    expect(hydrateCosAgentDescription).toHaveBeenCalledTimes(1);
  });

  // The control: an untruncated description must never cost a round trip, which
  // is the whole point of the flag.
  it('never fetches for a description the listing carried whole', async () => {
    const user = userEvent.setup();
    const whole = { ...agent, metadata: { ...agent.metadata, taskDescription: 'Example task '.repeat(40) } };

    render(<MemoryRouter><AgentCard agent={whole} liveOutputs={{}} /></MemoryRouter>);

    const toggle = screen.queryAllByRole('button', { name: /Show more/ })[0];
    if (toggle) await user.click(toggle);

    expect(hydrateCosAgentDescription).not.toHaveBeenCalled();
  });
});

it('keeps the current cleanup verdict primary and labels stale report and warnings as historical', async () => {
  const current = { ...agent, result: { success: true, warnings: ['Cleanup queued: old-internal-code'] },
    metadata: { ...agent.metadata, taskSummary: 'Cleanup is queued with the checkout preserved.',
      cleanupOutcome: { status: 'already-absent', reason: 'already-absent-merged', committedIntegrationVerified: true } } };
  getCosAgent.mockResolvedValue({ ...current, output: [] });
  render(<MemoryRouter><AgentCard agent={current} completed /></MemoryRouter>);
  expect(screen.getByText('Code merged.')).toBeInTheDocument();
  expect(screen.getByText('Local worktree already removed; merged delivery confirmed.')).toBeInTheDocument();
  expect(screen.getByText('Cleanup queued: old-internal-code').closest('details')).not.toHaveAttribute('open');
  expect(screen.queryByText('Cleanup is queued with the checkout preserved.')).not.toBeInTheDocument();
  await userEvent.click(screen.getByRole('button', { name: 'Show', exact: true }));
  expect(await screen.findByText('Earlier agent report — current delivery and cleanup status shown above')).toBeInTheDocument();
  expect(screen.getByText('Cleanup is queued with the checkout preserved.')).toBeInTheDocument();
});

it('shows a merged pull request and an unfinished worktree cleanup on a completed agent card', () => {
  const url = 'https://github.com/example/repo/pull/42';
  const current = { ...agent, result: { success: true, taskOutcome: { status: 'completed', reason: 'Delivered.' } }, metadata: {
    ...agent.metadata, mergedPullRequests: [{ branch: 'claim/issue-7', url }],
    completionCleanup: { status: 'pending', stages: { worktree: { status: 'held' } } } } };
  render(<MemoryRouter><AgentCard agent={current} completed /></MemoryRouter>);
  expect(screen.getByRole('link', { name: '#42' })).toHaveAttribute('href', url);
  expect(screen.getByText('Local worktree cleanup is pending.')).toBeInTheDocument();
});

it('renders a historical release from its recorded execution outcome', () => {
  render(<MemoryRouter><AgentCard agent={{ ...agent, metadata: { ...agent.metadata, ...historicalReleaseMetadata } }} /></MemoryRouter>);
  expect(screen.getByText('Execution completed')).toBeInTheDocument();
  expect(screen.queryByRole('link', { name: 'v1.2.3' })).toBeNull();
});

// The record GET /api/cos/agents gives a device without host control: no task text, summary or failure text.
it.each([
  ['running', null],
  ['completed', { success: false, duration: 5000 }],
])('renders a %s agent from the short record another device gets', (status, result) => {
  const short = {
    id: 'agent-short', taskId: 'task-short', status, startedAt: agent.startedAt,
    ...(result && { completedAt: agent.completedAt }), metadata: { taskType: 'user' }, result,
  };
  render(<MemoryRouter><AgentCard agent={short} completed={Boolean(result)} /></MemoryRouter>);
  expect(screen.getByText('task-short')).toBeInTheDocument();
});

describe('AgentCard Blender check', () => {
  it('says when this run could not start Blender, and nothing when it could', () => {
    const summary = 'Blender 5.2.3 works on this computer but crashed at startup in the sandbox.';
    const card = (status) => <MemoryRouter><AgentCard agent={{ ...agent, metadata: { ...agent.metadata, blenderReadiness: { status, summary } } }} completed /></MemoryRouter>;
    const view = render(card('incompatible'));
    expect(screen.getByText(summary)).toBeInTheDocument();
    view.rerender(card('ready'));
    expect(screen.queryByText(summary)).toBeNull();
  });
});
