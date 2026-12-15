import { agent, copyToClipboard, installTestHooks } from './AgentCard.testFixtures.jsx';
import { describe, expect, it, vi } from 'vitest';
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter } from '../../../lib/router/index.js';
import { typeSettled } from '../../../test/settledInput';
import { submitCosAgentFeedback, sendCosAgentBtw, getCosAgentPrompt, addCosTask } from '../../../services/apiAgents.js';
import AgentCard from './AgentCard';

installTestHooks();

describe('AgentCard relaunch handoff', () => {
  // What Relaunch leaves behind. The pause/requeue path reuses the completion
  // shape, so the retired record carries `success: false` with the swap summary
  // in `error` — which the card used to paint red as a failed run, for something
  // the user did deliberately when a provider hit its usage limit.
  const handoffAgent = {
    ...agent,
    result: {
      success: false,
      duration: 3600000,
      resumed: true,
      resumedTaskId: 'task-example',
      error: 'Relaunched by user on codex / gpt-5',
    },
  };

  it('presents a relaunched run as a handoff rather than a failure', () => {
    render(
      <MemoryRouter>
        <AgentCard agent={handoffAgent} completed />
      </MemoryRouter>
    );

    const summary = screen.getByText('Relaunched by user on codex / gpt-5');
    expect(summary).toBeInTheDocument();
    // The color is the message here: red says the run broke.
    expect(summary.closest('div').className).toContain('text-port-accent');
    expect(summary.closest('div').className).not.toContain('text-port-error');
  });

  it('names what the user changed, not where the task went', () => {
    // `result.error` on these records is the RESUME summary ("task … requeued on
    // <branch>"), which answers a question nobody asked while looking at the run
    // they just relaunched. The pause reason is the one that says "on codex".
    render(
      <MemoryRouter>
        <AgentCard
          agent={{
            ...handoffAgent,
            metadata: { ...handoffAgent.metadata, pauseReason: 'Relaunched by user on codex / gpt-5' },
            result: { ...handoffAgent.result, error: 'Resumed agent agent-example — task task-example requeued on cos/task-example/agent-example' },
          }}
          completed
        />
      </MemoryRouter>
    );

    expect(screen.getByText('Relaunched by user on codex / gpt-5')).toBeInTheDocument();
  });

  it('does not ask for a rating on a run that never reached a result', () => {
    render(
      <MemoryRouter>
        <AgentCard agent={handoffAgent} completed />
      </MemoryRouter>
    );

    expect(screen.queryByText('Was this helpful?')).not.toBeInTheDocument();
  });

  it('still shows a genuine failure in red, with its rating buttons', () => {
    // The bypass probe: a card that softened EVERY unsuccessful run would pass
    // both assertions above while hiding real failures.
    const failed = { ...agent, result: { success: false, duration: 3600000, error: 'exit code 1' } };

    render(
      <MemoryRouter>
        <AgentCard agent={failed} completed />
      </MemoryRouter>
    );

    expect(screen.getByText('exit code 1').closest('div').className).toContain('text-port-error');
    expect(screen.getByText('Was this helpful?')).toBeInTheDocument();
  });

  it('links a continuation back to the run it took over', () => {
    // The other half of the pair. Without it the two cards read as one run that
    // mysteriously stopped and a second that appeared from nowhere.
    const continuation = {
      ...agent,
      id: 'agent-continuation',
      metadata: { ...agent.metadata, resumedFromAgentId: 'agent-example' },
    };

    render(
      <MemoryRouter>
        <AgentCard agent={continuation} completed />
      </MemoryRouter>
    );

    const link = screen.getByTitle('Continues agent agent-example');
    expect(link).toHaveAttribute('href', '/cos/agents/agent-example');
  });
});

describe('AgentCard feedback', () => {
  it('hides the rating UI for a completed scheduled/autopilot agent (taskType internal)', () => {
    const internalAgent = {
      ...agent,
      metadata: { ...agent.metadata, taskType: 'internal' },
    };

    render(
      <MemoryRouter>
        <AgentCard agent={internalAgent} completed />
      </MemoryRouter>
    );

    expect(screen.queryByText('Was this helpful?')).not.toBeInTheDocument();
  });

  it('uses the archived scheduled type for a running agent ETA', () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-07-13T10:00:00.000Z'));
    const runningAgent = {
      ...agent,
      status: 'running',
      startedAt: '2026-07-13T09:59:00.000Z',
      completedAt: null,
      metadata: {
        taskDescription: 'Fix the security configuration',
        taskType: 'internal',
        taskAnalysisType: 'security',
      },
    };
    const durations = {
      'self-improve:security': { avgDurationMs: 600000, p80DurationMs: 600000, completed: 5 },
      _overall: { avgDurationMs: 1000, p80DurationMs: 1000, completed: 20 },
    };

    render(
      <MemoryRouter>
        <AgentCard agent={runningAgent} durations={durations} />
      </MemoryRouter>
    );

    expect(screen.getByText('10% complete')).toBeInTheDocument();
  });

  it('returns the updated agent to its parent after a successful rating', async () => {
    const user = userEvent.setup();
    const updatedAgent = {
      ...agent,
      feedback: { rating: 'positive', submittedAt: '2026-07-13T12:00:00.000Z' },
    };
    const onFeedbackChange = vi.fn();
    submitCosAgentFeedback.mockResolvedValue({ success: true, agent: updatedAgent });

    render(
      <MemoryRouter>
        <AgentCard agent={agent} completed onFeedbackChange={onFeedbackChange} />
      </MemoryRouter>
    );

    await user.click(screen.getByRole('button', { name: `Mark as helpful: ${agent.id}` }));

    expect(submitCosAgentFeedback).toHaveBeenCalledWith(
      agent.id,
      { rating: 'positive', comment: undefined },
      { silent: true }
    );
    await waitFor(() => expect(onFeedbackChange).toHaveBeenCalledWith(updatedAgent, agent));
  });

  it('records a negative rating with the detail needed to improve future work', async () => {
    const user = userEvent.setup();
    const updatedAgent = {
      ...agent,
      feedback: {
        rating: 'negative',
        comment: 'The implementation did not include tests.',
        submittedAt: '2026-07-13T12:00:00.000Z'
      }
    };
    submitCosAgentFeedback.mockResolvedValue({ success: true, agent: updatedAgent });

    render(
      <MemoryRouter>
        <AgentCard agent={agent} completed />
      </MemoryRouter>
    );

    await user.click(screen.getByRole('button', { name: `Add feedback comment: ${agent.id}` }));
    await typeSettled(user, screen.getByPlaceholderText('What made this work well or poorly?'), updatedAgent.feedback.comment);
    await user.click(screen.getByRole('button', { name: 'Needs work' }));

    expect(submitCosAgentFeedback).toHaveBeenCalledWith(
      agent.id,
      { rating: 'negative', comment: updatedAgent.feedback.comment },
      { silent: true }
    );
  });

  it('lets a quick rating receive a follow-up detail', async () => {
    const user = userEvent.setup();
    const ratedAgent = {
      ...agent,
      feedback: { rating: 'positive', submittedAt: '2026-07-13T12:00:00.000Z' }
    };
    const detailedAgent = {
      ...ratedAgent,
      feedback: { ...ratedAgent.feedback, comment: 'The focused test coverage was useful.' }
    };
    submitCosAgentFeedback.mockResolvedValue({ success: true, agent: detailedAgent });

    render(
      <MemoryRouter>
        <AgentCard agent={ratedAgent} completed />
      </MemoryRouter>
    );

    await user.click(screen.getByRole('button', { name: `Add feedback detail: ${agent.id}` }));
    await typeSettled(user, screen.getByPlaceholderText('What made this work well or poorly?'), detailedAgent.feedback.comment);
    await user.click(screen.getByRole('button', { name: 'Save detail' }));

    expect(submitCosAgentFeedback).toHaveBeenCalledWith(
      agent.id,
      { rating: 'positive', comment: detailedAgent.feedback.comment },
      { silent: true }
    );
  });
});

describe('AgentCard finish action', () => {
  it('sends the finish-and-sentinel message from an active Claude TUI card', async () => {
    const user = userEvent.setup();
    const runningAgent = {
      ...agent,
      status: 'running',
      completedAt: null,
      metadata: { ...agent.metadata, executionMode: 'tui', tuiKind: 'claude' },
    };
    sendCosAgentBtw.mockResolvedValue({ success: true });

    render(
      <MemoryRouter>
        <AgentCard agent={runningAgent} />
      </MemoryRouter>
    );

    await user.click(screen.getByRole('button', { name: 'Finish work and write sentinel' }));

    expect(sendCosAgentBtw).toHaveBeenCalledWith(
      runningAgent.id,
      'Finish work and write sentinel.',
      { silent: true }
    );
  });

  it('shows the BTW and finish controls for a durable-runner Claude TUI card', async () => {
    const user = userEvent.setup();
    const runningAgent = {
      ...agent,
      status: 'running',
      completedAt: null,
      metadata: { ...agent.metadata, executionMode: 'runner-tui', tuiKind: 'claude', tuiSessionId: 'sess-runner-1' },
    };
    sendCosAgentBtw.mockResolvedValue({ success: true });

    render(
      <MemoryRouter>
        <AgentCard agent={runningAgent} />
      </MemoryRouter>
    );

    expect(screen.getByRole('textbox', { name: 'Additional context for the agent' })).toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: 'Finish work and write sentinel' }));

    expect(sendCosAgentBtw).toHaveBeenCalledWith(
      runningAgent.id,
      'Finish work and write sentinel.',
      { silent: true }
    );
  });

  it('ignores held and composing Enter and shares one send lock between BTW and Finish', async () => {
    const send = Promise.withResolvers();
    sendCosAgentBtw.mockReturnValueOnce(send.promise);
    const runningAgent = {
      ...agent,
      status: 'running',
      completedAt: null,
      metadata: { ...agent.metadata, executionMode: 'tui', tuiKind: 'claude' },
    };
    render(<MemoryRouter><AgentCard agent={runningAgent} /></MemoryRouter>);

    const input = screen.getByRole('textbox', { name: 'Additional context for the agent' });
    const btw = screen.getByRole('button', { name: 'BTW' });
    const finish = screen.getByRole('button', { name: 'Finish work and write sentinel' });
    fireEvent.change(input, { target: { value: 'Additional context' } });
    for (const key of [{ repeat: true }, { isComposing: true }, { keyCode: 229 }]) {
      fireEvent.keyDown(input, { key: 'Enter', ...key });
      expect(fireEvent.keyDown(finish, { key: 'Enter', ...key })).toBe(false);
    }
    expect(sendCosAgentBtw).not.toHaveBeenCalled();

    act(() => {
      fireEvent.keyDown(input, { key: 'Enter' });
      fireEvent.click(btw);
      fireEvent.click(finish);
    });
    expect(btw).toBeDisabled();
    expect(finish).toBeDisabled();
    expect(sendCosAgentBtw).toHaveBeenCalledExactlyOnceWith(runningAgent.id, 'Additional context', { silent: true });
    await act(async () => send.resolve({ success: true }));
    expect(finish).toBeEnabled();
    expect(input).toHaveValue('');
  });

  it('does not show the finish action for inactive cards', () => {
    render(
      <MemoryRouter>
        <AgentCard agent={agent} completed />
      </MemoryRouter>
    );

    expect(screen.queryByRole('button', { name: 'Finish work and write sentinel' })).not.toBeInTheDocument();
  });
});

describe('AgentCard agent ID', () => {
  it.each([
    ['active', { ...agent, status: 'running', completedAt: null }],
    ['historical', agent],
  ])('copies the full ID from the %s card', async (_label, cardAgent) => {
    const user = userEvent.setup();

    render(
      <MemoryRouter>
        <AgentCard agent={cardAgent} completed={cardAgent.status === 'completed'} />
      </MemoryRouter>
    );

    const copy = screen.getByRole('button', { name: `Copy agent ID ${cardAgent.id}` });
    expect(screen.getByRole('group', { name: `Agent ${cardAgent.id}` })).toContainElement(copy);
    await user.click(copy);

    expect(copyToClipboard).toHaveBeenCalledWith(cardAgent.id, 'Agent ID copied to clipboard');
  });
});

// #5994: the goal-fidelity verdict — whether the run built what the task asked
// for, which no quality reviewer can answer because none of them see the request.
describe('AgentCard goal fidelity', () => {
  const withReview = (goalFidelity) => ({ ...agent, result: { ...agent.result, goalFidelity } });

  it('shows an unsuccessful review attempt and links to reviewer settings', () => {
    render(<MemoryRouter><AgentCard agent={withReview({
      notJudged: true, reason: 'reviewer-timeout', checkedAt: '2026-01-01T00:00:00Z',
    })} completed /></MemoryRouter>);
    expect(screen.getByText('Goal fidelity: not judged (reviewer timed out)')).toBeInTheDocument();
    expect(screen.getByRole('link', { name: 'Code Reviewers' })).toHaveAttribute('href', '/models/code-reviewers');
    expect(screen.queryByRole('button', { name: 'Investigate findings' })).not.toBeInTheDocument();
  });

  it('names a reply cut at the output limit apart from a generic reviewer failure', () => {
    render(<MemoryRouter><AgentCard agent={withReview({
      notJudged: true, reason: 'reviewer-output-limit', checkedAt: '2026-01-01T00:00:00Z',
    })} completed /></MemoryRouter>);
    expect(screen.getByText("Goal fidelity: not judged (the reviewer's reply was cut at the output limit)")).toBeInTheDocument();
  });

  // A merge-shaped objective is settled by forge state, not by a model reading a
  // diff — so the card must not leave a reader assuming a local model said so.
  it('names the forge as the source of a verdict no model produced', () => {
    render(<MemoryRouter><AgentCard agent={withReview({
      verdict: 'ship', source: 'forge-outcome', evidence: 'The forge reports #7653 MERGED', missing: [], unrequested: [],
    })} completed /></MemoryRouter>);
    expect(screen.getByText(/forge-verified/)).toBeInTheDocument();
    expect(screen.getByText('Goal fidelity:', { exact: false })).toHaveTextContent('Delivers the objective');
    expect(screen.queryByRole('button', { name: 'Investigate findings' })).not.toBeInTheDocument();
  });

  it('queues an isolated investigation with the original prompt and app, then links to the task', async () => {
    const originalPrompt = Promise.withResolvers();
    getCosAgentPrompt.mockReturnValueOnce(originalPrompt.promise);
    addCosTask.mockResolvedValue({ id: 'task-investigation', approvalRequired: false });
    render(<MemoryRouter><AgentCard agent={{ ...withReview({ verdict: 'rethink', missing: ['Example gap'] }),
      metadata: { ...agent.metadata, taskApp: 'example-app' } }} completed /></MemoryRouter>);
    const investigate = screen.getByRole('button', { name: 'Investigate findings' });
    act(() => {
      fireEvent.click(investigate);
      fireEvent.click(investigate);
    });
    expect(investigate).toBeDisabled();
    expect(getCosAgentPrompt).toHaveBeenCalledTimes(1);
    await act(async () => originalPrompt.resolve({ prompt: 'Resolve issue #123 acceptance criteria' }));
    await waitFor(() => expect(addCosTask).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
      app: 'example-app', type: 'user', isInvestigation: true,
      prompt: expect.stringContaining('Resolve issue #123 acceptance criteria'),
    }), { silent: true }));
    expect(addCosTask.mock.calls[0][0].prompt).toContain('Example gap');
    expect(await screen.findByRole('link', { name: 'View queued investigation' })).toHaveAttribute('href', '/cos/tasks?task=task-investigation&source=user');
    expect(screen.queryByRole('button', { name: 'Investigate findings' })).not.toBeInTheDocument();
  });

  it('keeps prompt retrieval failures visible and permits retry without queuing incomplete context', async () => {
    getCosAgentPrompt.mockRejectedValue(new Error('Prompt unavailable'));
    render(<MemoryRouter><AgentCard agent={withReview({ verdict: 'fix-first' })} completed /></MemoryRouter>);
    await userEvent.click(screen.getByRole('button', { name: 'Investigate findings' }));
    expect(await screen.findByRole('alert')).toHaveTextContent('Prompt unavailable');
    expect(addCosTask).not.toHaveBeenCalled();
    expect(screen.getByRole('button', { name: 'Investigate findings' })).toBeEnabled();
  });

  it('does not dispatch remote findings into the local repository', () => {
    render(<MemoryRouter><AgentCard agent={withReview({ verdict: 'rethink' })} completed remote /></MemoryRouter>);
    expect(screen.queryByRole('button', { name: 'Investigate findings' })).not.toBeInTheDocument();
  });

  it('names the missing and unrequested work behind a rethink verdict', () => {
    render(
      <MemoryRouter>
        <AgentCard agent={withReview({
          verdict: 'rethink',
          missing: ['the retry backoff'],
          unrequested: ['an unrelated logging refactor'],
          evidence: 'no tests were run',
          model: 'example-model',
        })} completed />
      </MemoryRouter>
    );

    expect(screen.getByText(/Does not deliver the objective/)).toBeInTheDocument();
    expect(screen.getByText('the retry backoff')).toBeInTheDocument();
    expect(screen.getByText('an unrelated logging refactor')).toBeInTheDocument();
    expect(screen.getByText('no tests were run')).toBeInTheDocument();
  });

  it('shows an overturned verdict with its context gap and hides the investigation action', () => {
    render(
      <MemoryRouter>
        <AgentCard agent={withReview({
          verdict: 'rethink',
          missing: ['the retry backoff'],
          overturned: {
            gap: 'work-outside-diff',
            calibrationTaskId: 'calib-1',
            at: '2026-09-19T10:00:00.000Z',
          },
        })} completed />
      </MemoryRouter>
    );

    expect(screen.getByText('Goal fidelity:', { exact: false })).toHaveTextContent('Overturned');
    expect(screen.getByText(/context gap: work-outside-diff/)).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Investigate findings' })).not.toBeInTheDocument();
  });

  // #7690: the automatic follow-up — the finding's durable half. What it did
  // belongs beside the verdict, or a filed issue is unreachable from the card
  // that reported the problem.
  it('links the issue the follow-up filed and the task it queued', () => {
    render(
      <MemoryRouter>
        <AgentCard agent={withReview({
          verdict: 'rethink',
          followUp: { issue: { number: 42, url: 'https://example.com/issues/42', duplicate: false }, taskId: 'cos-9' },
        })} completed />
      </MemoryRouter>
    );
    expect(screen.getByRole('link', { name: 'Filed as #42' })).toHaveAttribute('href', 'https://example.com/issues/42');
    expect(screen.getByRole('link', { name: 'View the queued follow-up task' }))
      .toHaveAttribute('href', '/cos/tasks?task=cos-9&source=internal');
  });

  it.each(['javascript:placeholder', 'data:,placeholder'])('renders the issue label without a link for %s', (url) => {
    render(
      <MemoryRouter>
        <AgentCard agent={withReview({
          verdict: 'rethink',
          followUp: { issue: { number: 42, url } },
        })} completed />
      </MemoryRouter>
    );
    expect(screen.getByText('Filed as #42').closest('a')).toBeNull();
  });

  it('says an existing issue already tracks the finding rather than implying it filed one', () => {
    render(
      <MemoryRouter>
        <AgentCard agent={withReview({
          verdict: 'rethink',
          followUp: { issue: { number: 5, url: 'https://example.com/issues/5', duplicate: true } },
        })} completed />
      </MemoryRouter>
    );
    expect(screen.getByRole('link', { name: 'Already tracked as #5' })).toBeInTheDocument();
  });

  // Silence here would read as the follow-up having found nothing to do, on a
  // card whose whole point is that something does need doing.
  it('names why an arm could not run', () => {
    render(
      <MemoryRouter>
        <AgentCard agent={withReview({
          verdict: 'rethink',
          followUp: { issueError: 'could not read the github issue list', taskError: 'the follow-up task could not be queued' },
        })} completed />
      </MemoryRouter>
    );
    expect(screen.getByText(/could not read the github issue list/)).toBeInTheDocument();
    expect(screen.getByText(/could not be queued/)).toBeInTheDocument();
  });

// "Queued" is wrong for a task the loop policy held for the user: nothing
  // will pick it up until they approve it, and the card is where they find out.
  it('names a held follow-up task as awaiting approval, not queued', () => {
    render(
      <MemoryRouter>
        <AgentCard agent={withReview({
          verdict: 'rethink',
          followUp: { taskId: 'cos-9', taskApprovalRequired: true },
        })} completed />
      </MemoryRouter>
    );
    expect(screen.getByRole('link', { name: 'Follow-up task awaiting your approval' })).toBeInTheDocument();
    // Still no manual button: the answer is to approve the task that exists,
    // not to queue an unheld duplicate beside it.
    expect(screen.queryByRole('button', { name: 'Investigate findings' })).not.toBeInTheDocument();
  });

  it('names a folded duplicate task as folded, not freshly queued', () => {
    render(
      <MemoryRouter>
        <AgentCard agent={withReview({
          verdict: 'rethink',
          followUp: { taskId: 'cos-9', taskDuplicate: true },
        })} completed />
      </MemoryRouter>
    );
    expect(screen.getByRole('link', { name: 'Folded into the follow-up task already open' })).toBeInTheDocument();
  });

  // Offering the manual button after the automation already queued a task would
  // put two agents on one finding.
  it('withdraws the manual button once the follow-up queued a task, and keeps it otherwise', () => {
    const { unmount } = render(
      <MemoryRouter>
        <AgentCard agent={withReview({ verdict: 'rethink', followUp: { taskId: 'cos-9' } })} completed />
      </MemoryRouter>
    );
    expect(screen.queryByRole('button', { name: 'Investigate findings' })).not.toBeInTheDocument();
    unmount();

    render(
      <MemoryRouter>
        <AgentCard agent={withReview({ verdict: 'rethink', followUp: { issue: { number: 42, url: 'u' } } })} completed />
      </MemoryRouter>
    );
    expect(screen.getByRole('button', { name: 'Investigate findings' })).toBeInTheDocument();
  });

  it('shows a clean ship verdict, and renders nothing at all for a run the gate never judged', () => {
    const { unmount } = render(
      <MemoryRouter>
        <AgentCard agent={withReview({ verdict: 'ship', missing: [], unrequested: [], evidence: '' })} completed />
      </MemoryRouter>
    );
    expect(screen.getByText(/Delivers the objective/)).toBeInTheDocument();
    unmount();

    render(
      <MemoryRouter>
        <AgentCard agent={agent} completed />
      </MemoryRouter>
    );
    expect(screen.queryByText(/Goal fidelity/)).not.toBeInTheDocument();
  });
});
