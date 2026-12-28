import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, screen, waitFor, act } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { createMemoryRouter, MemoryRouter, RouterProvider, useLocation } from '../../lib/router/index.js';
import { findEnabledByLabelText } from '../../test/enabledBarrier.js';

vi.mock('../../services/apiSystem.js', () => ({
  getAiAssignments: vi.fn(),
  updateAiAssignment: vi.fn(),
}));
vi.mock('../../services/apiLocalLlm', () => ({ getVisionModels: vi.fn(), getToolUseModels: vi.fn() }));
vi.mock('../ui/Toast');

import toast from '../ui/Toast';
import AiAssignmentsTab from './AiAssignmentsTab.jsx';
import { getAiAssignments, updateAiAssignment } from '../../services/apiSystem.js';
import { getVisionModels, getToolUseModels } from '../../services/apiLocalLlm';
import { __resetToolUseModelIdsCache } from '../../hooks/useToolUseModelIds.js';

// Mirrors the `getAiAssignments` payload: `needsTools` marks the agent-harness
// rows, `modelFilter: 'vision'` the direct vision call. `gemma2:9b` matches no
// tool-use family; `qwen3.6:35b` does.
const PROVIDERS = [
  {
    id: 'ollama',
    name: 'Ollama',
    type: 'api',
    enabled: true,
    defaultModel: 'gemma2:9b',
    models: ['gemma2:9b', 'qwen3.6:35b'],
    ollamaBacked: true,
  },
  { id: 'openai', name: 'OpenAI', type: 'api', enabled: true, defaultModel: 'gpt-4o', models: ['gpt-4o'], ollamaBacked: false },
];

const entry = (over) => ({
  area: 'Creative Director',
  label: 'Production planning model',
  source: 'settings.creativeDirector.plan',
  scope: 'global',
  assignmentType: 'Creative workflows',
  editable: true,
  providerEditable: true,
  modelEditable: true,
  providerTypes: ['api'],
  providerOptions: null,
  modelOptions: null,
  modelFilter: null,
  needsTools: false,
  link: null,
  notes: '',
  providerId: '',
  model: '',
  effort: '',
  effortEditable: false,
  ...over,
});

const payload = (assignments) => ({ providers: PROVIDERS, activeProvider: 'openai', assignments });

const renderTab = () => render(<MemoryRouter><AiAssignmentsTab /></MemoryRouter>);

// Clean rows render a one-line summary; activate it to mount the row's selects.
const openRow = async (label) => {
  await userEvent.click(await screen.findByRole('button', { name: (name) => name.includes(` — edit ${label} (`) }));
};

const WARNING = /recognized tool-calling model/i;

beforeEach(() => {
  vi.clearAllMocks();
  __resetToolUseModelIdsCache();
  getVisionModels.mockResolvedValue({ models: [] });
  // Nothing authoritative by default, so the id regex alone decides.
  getToolUseModels.mockResolvedValue({ models: [] });
});

describe('AiAssignmentsTab tool-use warning', () => {
  it('warns on an agent row pinned to a local model with no known tool use', async () => {
    // The gap this closes: the Creative Director drawer warned about this exact
    // pin while its own "Also editable from AI Assignments" link led to a table
    // that let the user set it with no annotation at all.
    getAiAssignments.mockResolvedValue(payload([
      entry({ id: 'settings.creativeDirector.plan', needsTools: true, providerId: 'ollama', model: 'gemma2:9b' }),
    ]));
    renderTab();
    expect(await screen.findByText(WARNING)).toBeInTheDocument();
  });

  it('leaves a non-agent row unflagged on the same model', async () => {
    // Scene evaluation is a direct vision call — a non-tool model is expected
    // there, so `needsTools` (not the model id) has to gate the warning.
    getAiAssignments.mockResolvedValue(payload([
      entry({ id: 'settings.creativeDirector.evaluation', label: 'Scene evaluation vision model', modelFilter: 'vision', providerId: 'ollama', model: 'gemma2:9b' }),
    ]));
    renderTab();
    await openRow('Scene evaluation vision model');
    await waitFor(() => expect(screen.getByLabelText('Model for Scene evaluation vision model')).toBeTruthy());
    expect(screen.queryByText(WARNING)).not.toBeInTheDocument();
  });

  it('does not warn when the agent row is pinned to a tool-capable model', async () => {
    getAiAssignments.mockResolvedValue(payload([
      entry({ id: 'settings.creativeDirector.plan', needsTools: true, providerId: 'ollama', model: 'qwen3.6:35b' }),
    ]));
    renderTab();
    await waitFor(() => expect(getToolUseModels).toHaveBeenCalled());
    await openRow('Production planning model');
    await waitFor(() => expect(screen.getByLabelText('Model for Production planning model')).toBeTruthy());
    expect(screen.queryByText(WARNING)).not.toBeInTheDocument();
  });

  it('warns on a blank model pin, which runs the provider default', async () => {
    // "Default / auto" is not a no-op: the run resolves ollama's own
    // `gemma2:9b`, so the row looks unset while being just as wedged.
    getAiAssignments.mockResolvedValue(payload([
      entry({ id: 'settings.creativeDirector.plan', needsTools: true, providerId: 'ollama', model: '' }),
    ]));
    renderTab();
    expect(await screen.findByText(WARNING)).toBeInTheDocument();
    expect(screen.getByText(/this provider’s default/)).toBeInTheDocument();
  });

  it('clears the warning for a model the backend reports as tool-capable', async () => {
    getToolUseModels.mockResolvedValue({ models: [{ providerId: 'ollama', id: 'gemma2:9b', toolUse: true }] });
    getAiAssignments.mockResolvedValue(payload([
      entry({ id: 'settings.creativeDirector.plan', needsTools: true, providerId: 'ollama', model: 'gemma2:9b' }),
    ]));
    renderTab();
    await waitFor(() => expect(getToolUseModels).toHaveBeenCalled());
    await openRow('Production planning model');
    await waitFor(() => expect(screen.getByLabelText('Model for Production planning model')).toBeTruthy());
    expect(screen.queryByText(WARNING)).not.toBeInTheDocument();
  });

  it('annotates each model option of an agent row with its tool-use marker', async () => {
    getAiAssignments.mockResolvedValue(payload([
      entry({ id: 'settings.creativeDirector.plan', needsTools: true, providerId: 'ollama', model: 'qwen3.6:35b' }),
    ]));
    renderTab();
    await openRow('Production planning model');
    const select = await screen.findByLabelText('Model for Production planning model');
    await waitFor(() => expect(select.textContent).toMatch(/🔧 tool use/));
    expect(select.textContent).toMatch(/⚠ no known tool use/);
  });

  it('does not annotate a non-agent row', async () => {
    getAiAssignments.mockResolvedValue(payload([
      entry({ id: 'settings.messages.triage', area: 'Messages', label: 'Triage assistant', providerId: 'ollama', model: 'gemma2:9b' }),
    ]));
    renderTab();
    await openRow('Triage assistant');
    const select = await screen.findByLabelText('Model for Triage assistant');
    await waitFor(() => expect(getToolUseModels).toHaveBeenCalled());
    expect(select.textContent).not.toMatch(/tool use/);
  });

  it('flags an ollama-backed wrapper CLI whose id and name say nothing about ollama', async () => {
    // Only the server-resolved `ollamaBacked` flag identifies this provider —
    // the curated payload carries no envVars/endpoint for the client to sniff,
    // and this wrapper class is exactly the one the incident ran on.
    getAiAssignments.mockResolvedValue({
      providers: [{ id: 'local-agent', name: 'Local Agent', type: 'tui', enabled: true, defaultModel: 'gemma2:9b', models: ['gemma2:9b'], ollamaBacked: true }],
      activeProvider: 'local-agent',
      assignments: [entry({ id: 'settings.creativeDirector.plan', needsTools: true, providerTypes: ['cli', 'tui'], providerId: 'local-agent', model: 'gemma2:9b' })],
    });
    renderTab();
    expect(await screen.findByText(WARNING)).toBeInTheDocument();
  });
});

describe('AiAssignmentsTab provider chips', () => {
  // TabPills renders the count in its own span right after the label, and a zero
  // count renders no span at all (leaving a bare 'Ollama'). Whether the two join
  // with a space depends on what the test DOM reports for the span's `display`:
  // dom-accessibility-api inserts one for anything it does not see as inline, so
  // happy-dom — which serves no UA defaults and reports `''` — gives 'Ollama 1'
  // where jsdom's `'inline'` gave 'Ollama1' (#6144). A real browser blockifies the
  // flex item and also spaces it, so match on the name with whitespace collapsed
  // rather than pinning one engine's join.
  const squash = (text) => text.replace(/\s+/g, '');
  const chipName = (label, count = '') => (name) => squash(name) === squash(`${label}${count}`);
  const chip = (label, count = '') => screen.getByRole('button', { name: chipName(label, count) });

  // Rendered per test rather than in a beforeEach: the mount's async load has to
  // settle inside the test body, or the suite's act(...) guard fails it.
  const renderRows = () => {
    getAiAssignments.mockResolvedValue(payload([
      entry({ id: 'a', label: 'Alpha row', providerId: 'ollama', model: 'gemma2:9b' }),
      entry({ id: 'b', label: 'Bravo row', providerId: 'openai', model: 'gpt-4o' }),
      entry({ id: 'c', label: 'Charlie row', providerId: '', model: '' }),
    ]));
    renderTab();
  };

  it('filters the table to one provider when its chip is clicked, and clears on a second click', async () => {
    renderRows();
    const ollama = await screen.findByRole('button', { name: chipName('Ollama', 1) });

    await userEvent.click(ollama);
    expect(ollama).toHaveAttribute('aria-pressed', 'true');
    expect(screen.getByText('Alpha row')).toBeInTheDocument();
    expect(screen.queryByText('Bravo row')).not.toBeInTheDocument();
    expect(screen.queryByText('Charlie row')).not.toBeInTheDocument();

    await userEvent.click(ollama);
    expect(ollama).toHaveAttribute('aria-pressed', 'false');
    expect(screen.getByText('Bravo row')).toBeInTheDocument();
  });

  it('gives rows with no provider their own chip', async () => {
    renderRows();
    await userEvent.click(await screen.findByRole('button', { name: chipName('Default / unset', 1) }));
    expect(screen.getByText('Charlie row')).toBeInTheDocument();
    expect(screen.queryByText('Alpha row')).not.toBeInTheDocument();
  });

  it('clears the filter from the All chip', async () => {
    renderRows();
    await userEvent.click(await screen.findByRole('button', { name: chipName('Ollama', 1) }));
    await userEvent.click(chip('All', 3));
    expect(screen.getByText('Bravo row')).toBeInTheDocument();
    expect(screen.getByText('Charlie row')).toBeInTheDocument();
  });

  it('recounts chips against the other filters and keeps the selected chip clickable at zero', async () => {
    // The chip counts have to describe the rows the search left behind, or the
    // numbers stop matching the table; and a selection the search zeroes out
    // must stay on screen or there is no way to undo it.
    renderRows();
    await userEvent.click(await screen.findByRole('button', { name: chipName('Ollama', 1) }));
    await userEvent.type(screen.getByLabelText('Search assignments'), 'Bravo');

    expect(chip('OpenAI', 1)).toBeInTheDocument();
    await userEvent.click(chip('Ollama'));
    expect(screen.getByText('Bravo row')).toBeInTheDocument();
  });
});

describe('AiAssignmentsTab assignment management', () => {
  it('opens an assignment from a prefilled search link', async () => {
    getAiAssignments.mockResolvedValue(payload([
      entry({ id: 'settings.defaultModel', label: 'Catalog digest model', area: 'Memory & Catalog' }),
      entry({ id: 'settings.embeddings', label: 'Vector embeddings', area: 'Memory & Catalog' }),
    ]));
    render(<MemoryRouter initialEntries={['/settings/ai-assignments?q=Catalog+digest+model']}>
      <AiAssignmentsTab />
    </MemoryRouter>);
    await openRow('Catalog digest model');
    expect(await screen.findByLabelText('Provider for Catalog digest model')).toHaveFocus();
    expect(screen.queryByText('Vector embeddings')).not.toBeInTheDocument();
  });

  it('filters persisted assignments by assignment type', async () => {
    getAiAssignments.mockResolvedValue(payload([
      entry({ id: 'creative', label: 'Creative row', assignmentType: 'Creative workflows' }),
      entry({ id: 'scheduled', label: 'Scheduled row', area: 'Chief of Staff', assignmentType: 'Scheduled tasks' }),
    ]));
    renderTab();

    await userEvent.selectOptions(await screen.findByLabelText('Filter by assignment type'), 'Scheduled tasks');
    expect(screen.getByText('Scheduled row')).toBeInTheDocument();
    expect(screen.queryByText('Creative row')).not.toBeInTheDocument();
  });

  it('replaces an exact model mapping within the same provider', async () => {
    const before = entry({ id: 'creative', label: 'Creative row', providerId: 'ollama', model: 'gemma2:9b' });
    const after = { ...before, model: 'qwen3.6:35b' };
    getAiAssignments.mockResolvedValue(payload([before]));
    updateAiAssignment.mockResolvedValue(payload([after]));
    renderTab();

    await userEvent.selectOptions(await screen.findByLabelText('Replace from provider'), 'ollama');
    await userEvent.selectOptions(screen.getByLabelText('Replace from model'), 'gemma2:9b');
    await userEvent.selectOptions(screen.getByLabelText('Replace with provider'), 'ollama');
    await userEvent.selectOptions(screen.getByLabelText('Replace with model'), 'qwen3.6:35b');
    await userEvent.click(screen.getByRole('button', { name: 'Replace all matches' }));
    expect(screen.getByRole('group', { name: /Replace 1 matching assignment across this install with Ollama/ })).toBeInTheDocument();
    expect(updateAiAssignment).not.toHaveBeenCalled();
    await userEvent.click(screen.getByRole('button', { name: 'Cancel' }));
    expect(updateAiAssignment).not.toHaveBeenCalled();
    await userEvent.click(screen.getByRole('button', { name: 'Replace all matches' }));
    await userEvent.click(screen.getByRole('button', { name: 'Confirm replace' }));

    await waitFor(() => expect(updateAiAssignment).toHaveBeenCalledWith(
      'creative',
      { providerId: 'ollama', model: 'qwen3.6:35b' },
      { silent: true },
    ));
  });

  it.each([0, 1])('reports %i of 2 replacements when writes fail', async (savedCount) => {
    const assignments = [
      entry({ id: 'creative', providerId: 'ollama' }),
      entry({ id: 'brain', area: 'Brain', providerId: 'ollama' }),
    ];
    getAiAssignments.mockResolvedValue(payload(assignments));
    updateAiAssignment.mockRejectedValue(new Error('Write failed'));
    if (savedCount) {
      updateAiAssignment.mockResolvedValueOnce(payload([{ ...assignments[0], providerId: 'openai' }, assignments[1]]));
    }
    renderTab();

    await userEvent.selectOptions(await screen.findByLabelText('Replace from provider'), 'ollama');
    await userEvent.selectOptions(screen.getByLabelText('Replace with provider'), 'openai');
    await userEvent.click(screen.getByRole('button', { name: 'Replace all matches' }));
    expect(screen.getByRole('group', { name: /Replace 2 matching assignments across this install with OpenAI/ })).toBeInTheDocument();
    await userEvent.click(screen.getByRole('button', { name: 'Confirm replace' }));

    await waitFor(() => expect(toast.error).toHaveBeenCalledExactlyOnceWith(
      `Replaced ${savedCount} of 2 assignments. ${2 - savedCount} failed: Write failed`,
    ));
    expect(updateAiAssignment).toHaveBeenCalledTimes(2);
    expect(toast.success).not.toHaveBeenCalled();
  });

  it('saves reasoning effort on scheduled assignments that support it', async () => {
    const providers = [
      ...PROVIDERS,
      { id: 'claude-code', name: 'Claude Code', type: 'cli', enabled: true, defaultModel: 'opus', models: ['opus'], ollamaBacked: false },
    ];
    const before = entry({
      id: 'cos.job.audit',
      area: 'Chief of Staff',
      assignmentType: 'Scheduled tasks',
      label: 'Scheduled job: Audit',
      providerId: 'claude-code',
      model: 'opus',
      providerTypes: ['cli', 'tui'],
      needsTools: true,
      effortEditable: true,
    });
    const after = { ...before, effort: 'xhigh' };
    getAiAssignments.mockResolvedValue({ providers, activeProvider: 'claude-code', assignments: [before] });
    updateAiAssignment.mockResolvedValue({ providers, activeProvider: 'claude-code', assignments: [after] });
    renderTab();

    await openRow('Scheduled job: Audit');
    await userEvent.selectOptions(await screen.findByLabelText('Effort for Scheduled job: Audit'), 'xhigh');
    await userEvent.click(screen.getByRole('button', { name: 'Save' }));

    await waitFor(() => expect(updateAiAssignment).toHaveBeenCalledWith(
      'cos.job.audit',
      { providerId: 'claude-code', model: 'opus', effort: 'xhigh' },
      { silent: true },
    ));
  });

  it('uses the active provider for an inherited scheduled effort pin', async () => {
    const providers = [
      ...PROVIDERS,
      { id: 'claude-code', name: 'Claude Code', type: 'cli', enabled: true, defaultModel: 'opus', models: ['opus'], ollamaBacked: false },
    ];
    getAiAssignments.mockResolvedValue({
      providers,
      activeProvider: 'claude-code',
      assignments: [entry({
        id: 'cos.job.audit',
        area: 'Chief of Staff',
        assignmentType: 'Scheduled tasks',
        label: 'Scheduled job: Audit',
        providerId: '',
        model: '',
        effort: 'high',
        providerTypes: ['cli', 'tui'],
        needsTools: true,
        effortEditable: true,
      })],
    });
    renderTab();

    await openRow('Scheduled job: Audit');
    expect(await screen.findByLabelText('Effort for Scheduled job: Audit')).toHaveValue('high');
  });

  // The row's provider picker went through the shared ProviderModelSelector in
  // #7585; the seeding rule it triggers is the caller's, so it needs its own
  // assertion rather than riding on the bulk-replace path above.
  it('seeds the new provider default into the row when its provider changes', async () => {
    getAiAssignments.mockResolvedValue(payload([entry({ id: 'settings.creativeDirector.plan', providerId: 'openai', model: 'gpt-4o' })]));
    renderTab();

    await openRow('Production planning model');
    await userEvent.selectOptions(
      await screen.findByLabelText('Provider for Production planning model'),
      'ollama',
    );

    expect(screen.getByLabelText('Model for Production planning model')).toHaveValue('gemma2:9b');
  });

  it('seeds the first vision-capable model, not the text-only provider default', async () => {
    getAiAssignments.mockResolvedValue(payload([entry({
      id: 'settings.creativeDirector.evaluation',
      label: 'Scene evaluation vision model',
      modelFilter: 'vision',
    })]));
    getVisionModels.mockResolvedValue({ models: [{ providerId: 'ollama', backend: 'ollama', id: 'qwen3.6:35b', vision: true }] });
    renderTab();

    // The picker is held until the capability scan settles — seeding from a
    // stale answer is what would leave a text-only default on a vision row.
    await openRow('Scene evaluation vision model');
    const picker = await findEnabledByLabelText('Provider for Scene evaluation vision model');
    await userEvent.selectOptions(picker, 'ollama');

    expect(screen.getByLabelText('Model for Scene evaluation vision model')).toHaveValue('qwen3.6:35b');
  });

  // `sourceProviders` synthesizes an `{ id, name }` stand-in for an assigned
  // provider the install no longer carries. The shared selector groups its
  // options by harness, and a record with no type resolves to none — it has to
  // land in the catch-all group rather than vanish, or a rotted pin becomes
  // unreachable from the one control that could retarget it.
  it('still offers an assigned provider the install no longer carries', async () => {
    getAiAssignments.mockResolvedValue(payload([entry({ id: 'settings.creativeDirector.plan', providerId: 'retired-provider', model: 'old-model' })]));
    renderTab();

    const from = await screen.findByLabelText('Replace from provider');
    expect([...from.querySelectorAll('option')].map((o) => o.value)).toContain('retired-provider');
  });

  it('seeds a compatible model when bulk-replacing a vision assignment with the target default', async () => {
    const providers = [
      ...PROVIDERS,
      { id: 'lmstudio', name: 'LM Studio', type: 'api', enabled: true, defaultModel: 'text-model', models: ['text-model', 'qwen2.5-vl'], ollamaBacked: false },
    ];
    const before = entry({
      id: 'settings.creativeDirector.evaluation',
      label: 'Scene evaluation vision model',
      providerId: 'openai',
      model: 'gpt-4o',
      modelFilter: 'vision',
    });
    const after = { ...before, providerId: 'lmstudio', model: 'qwen2.5-vl' };
    getVisionModels.mockResolvedValue({ models: [{ providerId: 'lmstudio', id: 'qwen2.5-vl' }] });
    getAiAssignments.mockResolvedValue({ providers, activeProvider: 'openai', assignments: [before] });
    updateAiAssignment.mockResolvedValue({ providers, activeProvider: 'openai', assignments: [after] });
    renderTab();

    await userEvent.selectOptions(await screen.findByLabelText('Replace from provider'), 'openai');
    await userEvent.selectOptions(screen.getByLabelText('Replace with provider'), 'lmstudio');
    await userEvent.click(screen.getByRole('button', { name: 'Replace all matches' }));
    await userEvent.click(screen.getByRole('button', { name: 'Confirm replace' }));

    await waitFor(() => expect(updateAiAssignment).toHaveBeenCalledWith(
      'settings.creativeDirector.evaluation',
      { providerId: 'lmstudio', model: 'qwen2.5-vl' },
      { silent: true },
    ));
  });
});

describe('AiAssignmentsTab unusable providers', () => {
  const MISSING = /This provider no longer exists/;
  const OFF = /This provider is switched off/;
  const providers = [...PROVIDERS, { id: 'off', name: 'Old Provider', type: 'api', enabled: false, models: [] }];
  const renderRows = (assignments, url = '/') => {
    getAiAssignments.mockResolvedValue({ providers, activeProvider: 'openai', assignments });
    render(<MemoryRouter initialEntries={[url]}><AiAssignmentsTab /></MemoryRouter>);
  };
  const rowOf = (label) => screen.getByText(label).closest('[data-assignment-row]');

  it('warns on unknown and switched-off providers without opening the row, and filters to them', async () => {
    renderRows([
      entry({ id: 'a', label: 'Gone task', providerId: 'retired', missingProviderUsesDefault: true }),
      entry({ id: 'b', label: 'Off row', providerId: 'off' }),
      entry({ id: 'c', label: 'Fine row', providerId: 'openai' }),
      entry({ id: 'd', label: 'Unset row' }),
      entry({ id: 'e', label: 'Composite row', providerId: 'claude.cli@anthropic' }),
      entry({ id: 'f', label: 'Gone feature', providerId: 'retired' }),
    ]);
    const chip = await screen.findByRole('button', { name: /Needs attention\s*3/ });

    expect(rowOf('Gone task').textContent).toMatch(MISSING);
    expect(rowOf('Gone task').textContent).toMatch(/Runs use the system default instead/);
    expect(rowOf('Gone feature').textContent).toMatch(MISSING);
    expect(rowOf('Gone feature').textContent).not.toMatch(/system default/);
    expect(rowOf('Off row').textContent).toMatch(OFF);
    expect(screen.getByRole('link', { name: 'Manage providers' })).toHaveAttribute('href', '/ai/presets');
    for (const label of ['Fine row', 'Unset row', 'Composite row']) {
      expect(rowOf(label).textContent).not.toMatch(MISSING);
      expect(rowOf(label).textContent).not.toMatch(OFF);
    }

    await userEvent.click(chip);
    expect(screen.queryByText('Fine row')).not.toBeInTheDocument();
    expect(screen.queryByText('Unset row')).not.toBeInTheDocument();
    expect(screen.queryByText('Composite row')).not.toBeInTheDocument();
    for (const label of ['Gone task', 'Off row', 'Gone feature']) expect(screen.getByText(label)).toBeInTheDocument();

    await openRow('Off row');
    expect(rowOf('Off row').textContent).toMatch(OFF);
  });

  it('drops the chip and ignores a stale attention link when nothing is affected', async () => {
    renderRows([entry({ id: 'c', label: 'Fine row', providerId: 'openai' })], '/?provider=__attention__');
    expect(await screen.findByText('Fine row')).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /Needs attention/ })).not.toBeInTheDocument();
  });

  it('treats a built-in Disabled sentinel as a choice, and still flags real providers', async () => {
    // Embeddings `none` is a built-in option, not a deleted provider record.
    // A switched-off provider that is also listed there must still warn.
    const embeddingOptions = [
      { id: 'none', name: 'Disabled' },
      { id: 'ollama', name: 'Ollama' },
      { id: 'lmstudio', name: 'LM Studio' },
    ];
    getAiAssignments.mockResolvedValue({
      providers: [...providers, { id: 'lmstudio', name: 'LM Studio', type: 'api', enabled: false, models: [] }],
      activeProvider: 'openai',
      assignments: [
        entry({
          id: 'settings.embeddings',
          label: 'Vector embeddings',
          providerId: 'none',
          providerOptions: embeddingOptions,
          providerTypes: [],
        }),
        entry({
          id: 'settings.embeddings.off',
          label: 'Switched-off embeddings',
          providerId: 'lmstudio',
          providerOptions: embeddingOptions,
          providerTypes: [],
        }),
        entry({ id: 'gone', label: 'Gone task', providerId: 'retired' }),
      ],
    });
    render(<MemoryRouter><AiAssignmentsTab /></MemoryRouter>);

    const closed = await screen.findByRole('button', { name: 'Disabled — edit Vector embeddings (Creative Director)' });
    expect(closed).toHaveTextContent('Disabled');
    expect(closed).not.toHaveTextContent(/\bnone\b/);
    expect(rowOf('Vector embeddings').textContent).not.toMatch(MISSING);
    expect(rowOf('Switched-off embeddings').textContent).toMatch(OFF);
    expect(rowOf('Gone task').textContent).toMatch(MISSING);
    expect(screen.getByRole('button', { name: /Needs attention\s*2/ })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: /^Disabled\s*1$/ })).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /^none\b/ })).not.toBeInTheDocument();

    await openRow('Vector embeddings');
    expect(rowOf('Vector embeddings').textContent).not.toMatch(MISSING);
    expect(screen.getByLabelText('Provider for Vector embeddings')).toHaveValue('none');
    expect(screen.getByRole('option', { name: 'Disabled' })).toBeInTheDocument();

    await userEvent.click(screen.getByRole('button', { name: /Needs attention\s*2/ }));
    expect(screen.queryByText('Vector embeddings')).not.toBeInTheDocument();
    expect(screen.getByText('Switched-off embeddings')).toBeInTheDocument();
    expect(screen.getByText('Gone task')).toBeInTheDocument();
  });
});

describe('AiAssignmentsTab deferred row editors', () => {
  const rows = [
    entry({ id: 'a', label: 'Alpha row', providerId: 'ollama', model: 'gemma2:9b' }),
    entry({ id: 'b', label: 'Bravo row', providerId: 'openai', model: 'gpt-4o' }),
  ];

  it('mounts no per-row selects until a row is activated, then closes it again', async () => {
    getAiAssignments.mockResolvedValue(payload(rows));
    renderTab();
    await screen.findByRole('button', { name: 'Ollama — edit Alpha row (Creative Director)' });
    expect(screen.queryByLabelText('Provider for Alpha row')).not.toBeInTheDocument();
    expect(screen.queryByLabelText('Model for Bravo row')).not.toBeInTheDocument();
    expect(screen.getByText('gemma2:9b')).toBeInTheDocument();

    await openRow('Alpha row');
    expect(screen.getByLabelText('Provider for Alpha row')).toHaveFocus();
    expect(screen.queryByLabelText('Provider for Bravo row')).not.toBeInTheDocument();

    await userEvent.click(screen.getByRole('button', { name: 'Close' }));
    expect(screen.queryByLabelText('Provider for Alpha row')).not.toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Ollama — edit Alpha row (Creative Director)' })).toHaveFocus();
  });

  it('keeps dirty or saving rows open on Escape and restores focus after saving', async () => {
    const user = userEvent.setup();
    const pending = Promise.withResolvers();
    getAiAssignments.mockResolvedValue(payload(rows));
    updateAiAssignment.mockReturnValueOnce(pending.promise);
    renderTab();
    await openRow('Alpha row');
    const provider = screen.getByLabelText('Provider for Alpha row');
    await user.selectOptions(provider, 'openai');
    await user.keyboard('{Escape}');
    expect(provider).toHaveValue('openai');
    expect(provider).toHaveFocus();

    await openRow('Bravo row');
    expect(provider).toHaveValue('openai');
    expect(screen.getByLabelText('Provider for Bravo row')).toBeInTheDocument();
    expect(screen.getAllByRole('button', { name: 'Close' })[0]).toBeDisabled();

    await user.click(screen.getAllByRole('button', { name: 'Save' })[0]);
    // Restore the original provider while the request is pending to exercise the saving guard on a clean draft.
    await user.selectOptions(provider, 'ollama');
    await user.keyboard('{Escape}');
    expect(provider).toHaveFocus();
    expect(screen.getByRole('button', { name: 'Saving' })).toBeDisabled();

    pending.resolve(payload([{ ...rows[0], providerId: 'openai', model: 'gpt-4o' }, rows[1]]));
    const summary = await screen.findByRole('button', { name: 'OpenAI — edit Alpha row (Creative Director)' });
    expect(summary).toHaveFocus();
    expect(screen.queryByLabelText('Provider for Alpha row')).not.toBeInTheDocument();
    expect(screen.getByLabelText('Provider for Bravo row')).toBeInTheDocument();
  });
});

describe('AiAssignmentsTab responsive layout', () => {
  const stubViewport = (wide) => vi.stubGlobal('matchMedia', vi.fn(() => ({
    matches: wide,
    addEventListener: vi.fn(),
    removeEventListener: vi.fn(),
  })));
  afterEach(() => vi.unstubAllGlobals());

  const row = entry({
    id: 'settings.creativeDirector.plan',
    providerId: 'ollama',
    model: 'gemma2:9b',
    link: '/creative-director',
  });

  it('below lg renders stacked cards with no table, and a card save persists like the table', async () => {
    // Regression: the 1213px table forced ~3.5 screens of sideways scroll with
    // the assignment name off-screen from its selects.
    stubViewport(false);
    getAiAssignments.mockResolvedValue(payload([row]));
    updateAiAssignment.mockResolvedValue(payload([{ ...row, providerId: 'openai', model: 'gpt-4o' }]));
    renderTab();

    await openRow('Production planning model');
    const provider = await screen.findByLabelText('Provider for Production planning model');
    expect(screen.queryByRole('table')).not.toBeInTheDocument();
    expect(screen.getAllByLabelText('Model for Production planning model')).toHaveLength(1);
    expect(screen.getByRole('link', { name: 'Open Production planning model (Creative Director)' }).className).toMatch(/min-h-\[44px\]/);

    await userEvent.selectOptions(provider, 'openai');
    await userEvent.click(screen.getByRole('button', { name: /^Save$/ }));
    await waitFor(() => expect(updateAiAssignment).toHaveBeenCalledWith(
      'settings.creativeDirector.plan',
      { providerId: 'openai', model: 'gpt-4o', effort: null },
      { silent: true },
    ));
    expect(await screen.findByRole('button', { name: 'OpenAI — edit Production planning model (Creative Director)' })).toHaveFocus();
  });

  it('at lg and up keeps the table with one set of labelled controls', async () => {
    stubViewport(true);
    getAiAssignments.mockResolvedValue(payload([row]));
    renderTab();

    await openRow('Production planning model');
    await screen.findByLabelText('Provider for Production planning model');
    expect(screen.getByRole('table')).toBeInTheDocument();
    expect(screen.getAllByLabelText('Model for Production planning model')).toHaveLength(1);
  });

  it.each([false, true])('names row controls and restores focus on Escape (wide: %s)', async (wide) => {
    const user = userEvent.setup();
    stubViewport(wide);
    getAiAssignments.mockResolvedValue(payload([
      { ...row, providerId: '' },
      { ...row, id: 'settings.brain.plan', area: 'Brain', link: '/brain' },
    ]));
    renderTab();

    const summary = await screen.findByRole('button', { name: 'Default — edit Production planning model (Creative Director)' });
    expect(summary).toHaveTextContent('Default');
    expect(screen.getByRole('button', { name: 'Ollama — edit Production planning model (Brain)' })).toHaveTextContent('Ollama');
    expect(screen.getByRole('link', { name: 'Open Production planning model (Creative Director)' })).toHaveAttribute('href', '/creative-director');
    expect(screen.getByRole('link', { name: 'Open Production planning model (Brain)' })).toHaveAttribute('href', '/brain');

    summary.focus();
    await user.keyboard('{Enter}');
    const provider = screen.getByLabelText('Provider for Production planning model');
    expect(provider).toHaveFocus();
    await user.keyboard('{Shift>}{Escape}{/Shift}');
    expect(provider).toHaveFocus();
    provider.addEventListener('keydown', (event) => event.preventDefault(), { once: true });
    await user.keyboard('{Escape}');
    expect(provider).toHaveFocus();

    await user.keyboard('{Escape}');
    expect(provider).not.toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Default — edit Production planning model (Creative Director)' })).toHaveFocus();
  });
});

describe('AiAssignmentsTab card field names', () => {
  afterEach(() => vi.unstubAllGlobals());

  it('names read-only provider and model values by their caption below lg', async () => {
    // Regression: aria-hidden captions left a read-only value announced bare.
    vi.stubGlobal('matchMedia', vi.fn(() => ({ matches: false, addEventListener: vi.fn(), removeEventListener: vi.fn() })));
    getAiAssignments.mockResolvedValue(payload([
      entry({ id: 'settings.fixed', label: 'Fixed route', providerEditable: false, modelEditable: false, providerId: 'ollama', model: 'gemma2:9b' }),
    ]));
    renderTab();
    expect(await screen.findByRole('group', { name: 'Provider' })).toHaveTextContent('Ollama');
    expect(screen.getByRole('group', { name: 'Model' })).toHaveTextContent('gemma2:9b');
  });
});

it.each([false, true])('retries an unread assignment list (has assignments: %s)', async (hasAssignments) => {
  const assignments = hasAssignments ? [entry({ id: 'settings.example' })] : [];
  getAiAssignments.mockRejectedValueOnce(new Error('Offline')).mockResolvedValueOnce(payload(assignments));
  renderTab();

  expect(await screen.findByRole('alert')).toHaveTextContent('Could not load AI assignments');
  expect(screen.queryByText(/No assignments match/)).not.toBeInTheDocument();
  await userEvent.setup().click(screen.getByRole('button', { name: 'Retry' }));
  expect(await screen.findByText(hasAssignments ? 'Production planning model' : /No assignments match/)).toBeInTheDocument();
  expect(screen.queryByRole('alert')).not.toBeInTheDocument();
});

describe('AiAssignmentsTab unsaved edits and URL filters', () => {
  const ROWS = [
    entry({ id: 'a', label: 'Alpha row', area: 'Brain', assignmentType: 'Scheduled tasks', providerId: 'ollama', model: 'gemma2:9b' }),
    entry({ id: 'b', label: 'Bravo row', area: 'Memory', assignmentType: 'Creative workflows', providerId: 'openai', model: 'gpt-4o' }),
  ];

  const LocationProbe = () => <output data-testid="search">{useLocation().search}</output>;

  const renderAt = (url) => render(<MemoryRouter initialEntries={[url]}><AiAssignmentsTab /><LocationProbe /></MemoryRouter>);

  it('writes search, area, type and provider filters to the URL', async () => {
    getAiAssignments.mockResolvedValue(payload(ROWS));
    renderAt('/settings/ai-assignments');

    await userEvent.type(await screen.findByLabelText('Search assignments'), 'row');
    await userEvent.selectOptions(screen.getByLabelText('Filter by area'), 'Brain');
    await userEvent.selectOptions(screen.getByLabelText('Filter by assignment type'), 'Scheduled tasks');
    await userEvent.click(screen.getByRole('button', { name: /^Ollama\s*1$/ }));

    const params = new URLSearchParams(screen.getByTestId('search').textContent);
    expect(Object.fromEntries(params)).toEqual({ q: 'row', area: 'Brain', type: 'Scheduled tasks', provider: 'ollama' });
  });

  it('restores every filter from the URL on load', async () => {
    getAiAssignments.mockResolvedValue(payload(ROWS));
    renderAt('/settings/ai-assignments?area=Memory&type=Creative+workflows&provider=openai&q=bravo');

    expect(await screen.findByText('Bravo row')).toBeInTheDocument();
    expect(screen.queryByText('Alpha row')).not.toBeInTheDocument();
    expect(screen.getByLabelText('Filter by area')).toHaveValue('Memory');
    expect(screen.getByLabelText('Filter by assignment type')).toHaveValue('Creative workflows');
    expect(screen.getByLabelText('Search assignments')).toHaveValue('bravo');
  });

  it('ignores an area from a stale link that no longer exists', async () => {
    getAiAssignments.mockResolvedValue(payload(ROWS));
    renderAt('/settings/ai-assignments?area=Retired');
    expect(await screen.findByText('Alpha row')).toBeInTheDocument();
    expect(screen.getByLabelText('Filter by area')).toHaveValue('all');
  });

  it('parks navigation while a row has an unsaved draft, and discards on confirm', async () => {
    getAiAssignments.mockResolvedValue(payload(ROWS));
    const router = createMemoryRouter([
      { path: '/settings/ai-assignments', element: <AiAssignmentsTab /> },
      { path: '/elsewhere', element: <div>Elsewhere</div> },
    ], { initialEntries: ['/settings/ai-assignments'] });
    render(<RouterProvider router={router} />);

    await openRow('Alpha row');
    await userEvent.selectOptions(await screen.findByLabelText('Model for Alpha row'), 'qwen3.6:35b');
    // Filtering is a same-path query change and never trips the guard.
    await userEvent.type(screen.getByLabelText('Search assignments'), 'a');
    expect(screen.queryByText(/Discard your unsaved AI assignment edits/)).not.toBeInTheDocument();

    await act(async () => { await router.navigate('/elsewhere'); });
    expect(screen.getByText('Discard your unsaved AI assignment edits and leave?')).toBeInTheDocument();
    expect(screen.queryByText('Elsewhere')).not.toBeInTheDocument();

    await userEvent.click(screen.getByRole('button', { name: 'Discard' }));
    await screen.findByText('Elsewhere');
  });

  it('lets navigation through when no draft differs from the saved row', async () => {
    getAiAssignments.mockResolvedValue(payload(ROWS));
    const router = createMemoryRouter([
      { path: '/settings/ai-assignments', element: <AiAssignmentsTab /> },
      { path: '/elsewhere', element: <div>Elsewhere</div> },
    ], { initialEntries: ['/settings/ai-assignments'] });
    render(<RouterProvider router={router} />);
    await screen.findByText('Alpha row');
    await act(async () => { await router.navigate('/elsewhere'); });
    await screen.findByText('Elsewhere');
  });
});
