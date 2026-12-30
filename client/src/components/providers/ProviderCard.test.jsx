import { describe, it, expect, vi } from 'vitest';
import { act, fireEvent, render, screen, within } from '@testing-library/react';
import { MemoryRouter } from '../../lib/router/index.js';
import ProviderCard from './ProviderCard';
import { PROVIDER_CARD_STATE } from '../../lib/providers/providerReadiness';

const wrapper = (overrides = {}) => ({
  id: 'opencode-openrouter-tui',
  name: 'OpenCode OpenRouter TUI',
  type: 'tui',
  command: 'opencode',
  endpoint: 'https://openrouter.ai/api/v1',
  models: ['openrouter/auto', 'stealth/ox-alpha'],
  defaultModel: 'stealth/ox-alpha',
  enabled: true,
  ...overrides,
});

const renderCard = (provider, daemonReadiness = null, props = {}) => render(
  <MemoryRouter>
    <ProviderCard
      provider={provider}
      daemonReadiness={daemonReadiness}
      // `providerCardState` returns `missing` on every path, so the fixture
      // carries it too — the card reads it without a defensive guard.
      cardState={{ state: PROVIDER_CARD_STATE.READY, missing: [] }}
      runtime={null}
      status={null}
      isDefault={false}
      providersById={{}}
      runnerAllowedCommands={[]}
      testResult={null}
      {...props}
    />
  </MemoryRouter>
);

describe('runtime identity on ProviderCard', () => {
  it('only shows the canonical Splash model on the preset card', () => {
    const alias = 'unsloth/Inkling-2-Mini-GGUF:UD-Q4_K_M';
    renderCard(wrapper({ id: 'splash', name: 'Splash', type: 'api', endpoint: 'http://127.0.0.1:8001/v1',
      splashBacked: true, models: ['inkling2-mini', alias], defaultModel: 'inkling2-mini' }));
    expect(screen.getByText('Models: inkling2-mini')).toBeVisible();
    expect(screen.queryByText(new RegExp(alias))).not.toBeInTheDocument();
  });

  it.each([
    ['SPLASH', { splashBacked: true }, 'Splash runtime for Inkling 2 Mini.'],
    ['MKSERVE', { id: 'mkserve', type: 'api' }, 'mkserve runtime for Inkling 2 Mini.'],
    ['SLOTSTREAM', { id: 'slotstream', type: 'api' }, 'Slotstream runtime for SSD-streamed mixture-of-experts models on Apple Silicon.'],
  ])('shows the %s badge and description', (badge, provider, description) => {
    renderCard(wrapper(provider));

    expect(screen.getByText(badge)).toBeInTheDocument();
    expect(screen.getByText(description)).toBeInTheDocument();
  });
});

describe('ProviderCard context window', () => {
  it('keeps disabled providers readable without dimming the whole card', () => {
    renderCard(wrapper({ enabled: false }), null, {
      cardState: { state: PROVIDER_CARD_STATE.DISABLED, missing: [] },
    });
    const card = screen.getByText('DISABLED').closest('[data-provider-id]');
    expect(card.className).toContain('bg-port-bg/40');
    expect(card.className).not.toMatch(/opacity-/);
  });

  it('labels the blanket 128K as an assumption, not a measured window', () => {
    // Printing it bare made a 1M-context model look like PortOS had capped it,
    // with nothing on screen to say the number was a guess or how to fix it.
    renderCard(wrapper({ canRefreshModels: true }));
    expect(screen.getByText('128K ctx')).toBeTruthy();
    expect(screen.getByText(/assumed — Refresh Models to read the real one/)).toBeTruthy();
  });

  it('points a provider with no model-list capability at the editor instead', () => {
    // `assumed` is reached by every process provider with an unrecognized
    // model, but the Refresh Models button is gated on canRefreshModels —
    // advising a button that is not on the card is worse than saying nothing.
    renderCard(wrapper());
    expect(screen.getByText(/assumed — set a context window when editing this provider/)).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'Refresh Models' })).toBeNull();
  });

  it('prints the catalog window plainly once model refresh has recorded it', () => {
    renderCard(wrapper({ modelContextWindows: { 'stealth/ox-alpha': 1_000_000 } }));
    expect(screen.getByText('1M ctx')).toBeTruthy();
    expect(screen.queryByText(/assumed/)).toBeNull();
  });

  it('marks a hand-entered window as an override', () => {
    renderCard(wrapper({ contextWindow: 250_000 }));
    expect(screen.getByText('250K ctx')).toBeTruthy();
    expect(screen.getByText('override')).toBeTruthy();
    expect(screen.queryByText(/assumed/)).toBeNull();
  });

  // #7447: the meter must show the number the DISPATCH GATE would enforce. A
  // card reading 128K beside an endpoint serving 32K promised a budget no run
  // could ever spend — the chunker built the oversized prompt and the gate
  // refused it.
  it('shows the window the daemon is serving right now, over a stale catalog entry', () => {
    renderCard(
      wrapper({ modelContextWindows: { 'stealth/ox-alpha': 128_000 } }),
      { contextWindows: { 'stealth/ox-alpha': 32_768 } },
    );
    expect(screen.getByText('32K ctx')).toBeTruthy();
    expect(screen.queryByText('128K ctx')).toBeNull();
    expect(screen.queryByText(/assumed/)).toBeNull();
  });

  it('still lets a hand-entered window beat the live observation', () => {
    renderCard(
      wrapper({ contextWindow: 250_000 }),
      { contextWindows: { 'stealth/ox-alpha': 32_768 } },
    );
    expect(screen.getByText('250K ctx')).toBeTruthy();
    expect(screen.getByText('override')).toBeTruthy();
  });

  it('renders exactly as before when the daemon reported no window', () => {
    // Down, silent, or not daemon-backed at all — unknown stays unknown.
    renderCard(wrapper({ canRefreshModels: true }), { contextWindows: null });
    expect(screen.getByText('128K ctx')).toBeTruthy();
    expect(screen.getByText(/assumed — Refresh Models to read the real one/)).toBeTruthy();
  });
});

describe('ProviderCard fleet identity', () => {
  it('decorates a private remote runtime and assigns lifecycle to that host', () => {
    renderCard(wrapper({
      name: 'Fleet GPU',
      endpoint: 'http://gpu-host.example.ts.net:18020/v1',
      vllmBacked: true,
    }));

    expect(screen.getByText('FLEET HOST')).toBeInTheDocument();
    expect(screen.getByText(/Fleet vLLM runtime/)).toBeInTheDocument();
    expect(screen.getByText(/Runs on/)).toHaveTextContent('gpu-host.example.ts.net');
    expect(screen.queryByText(/Local vLLM container/)).not.toBeInTheDocument();
  });

  it('does not decorate a public hosted API as a fleet host', () => {
    renderCard(wrapper({ endpoint: 'https://api.example.com/v1' }));
    expect(screen.queryByText('FLEET HOST')).not.toBeInTheDocument();
  });
});

describe('ProviderCard ChatGPT subscription', () => {
  it('shows a safe sign-in action without rendering account identity or credentials', () => {
    render(
      <MemoryRouter>
        <ProviderCard
          provider={{ id: 'codex', name: 'Codex', type: 'cli', command: 'codex', models: [], enabled: true }}
          cardState={{ state: PROVIDER_CARD_STATE.BLOCKED, missing: [{ code: 'codexAccount', label: 'No ChatGPT account is signed in' }] }}
          runtime={null}
          status={null}
          isDefault={false}
          providersById={{}}
          runnerAllowedCommands={[]}
          testResult={null}
          codex={{ account: {
            status: 'signed-out',
            account: { accountId: 'private-account', email: 'private@example.test' },
            rateLimits: null,
          } }}
        />
      </MemoryRouter>
    );

    expect(screen.getByRole('button', { name: 'Sign in with ChatGPT' })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Use device code' })).toBeInTheDocument();
    expect(screen.queryByText('private-account')).toBeNull();
    expect(screen.queryByText('private@example.test')).toBeNull();
  });

  it('does not render a non-HTTPS sign-in link', () => {
    render(
      <MemoryRouter>
        <ProviderCard
          provider={{ id: 'codex', name: 'Codex', type: 'cli', command: 'codex', models: [], enabled: true }}
          cardState={{ state: PROVIDER_CARD_STATE.BLOCKED, missing: [{ code: 'codexAccount', label: 'No ChatGPT account is signed in' }] }}
          runtime={null}
          status={null}
          isDefault={false}
          providersById={{}}
          runnerAllowedCommands={[]}
          testResult={null}
          codex={{ account: { status: 'login-pending', login: { authUrl: 'javascript:alert(1)' } } }}
        />
      </MemoryRouter>
    );

    expect(screen.queryByRole('link', { name: 'Open ChatGPT sign-in' })).toBeNull();
  });

  it('badges quota-exhausted card as benched usage-limit with fallback routing explanation', () => {
    render(
      <MemoryRouter>
        <ProviderCard
          provider={{ id: 'codex', name: 'Codex', type: 'cli', command: 'codex', models: [], enabled: true }}
          cardState={{ state: PROVIDER_CARD_STATE.BENCHED, missing: [] }}
          runtime={null}
          status={null}
          isDefault={false}
          providersById={{}}
          runnerAllowedCommands={[]}
          testResult={null}
          codex={{ account: {
            status: 'quota-exhausted',
            account: { planType: 'pro' },
            rateLimits: { primary: { usedPercent: 100 } },
          } }}
        />
      </MemoryRouter>
    );

    expect(screen.getByText('BENCHED · usage-limit')).toBeInTheDocument();
    expect(screen.getByTitle('ChatGPT usage limit reached — calls route to the fallback.')).toBeInTheDocument();
  });
});

describe('ProviderCard model refresh', () => {
  it.each([
    ['MTPLX', { mtplxBacked: true }, 'mtplx'],
    ['Splash', { splashBacked: true }, 'splash'],
    ['mkserve', { mkserveBacked: true }, 'mkserve'],
    ['Slotstream', { id: 'slotstream', type: 'api' }, 'slotstream'],
    ['llama.cpp', { llamaBacked: true }, 'llama'],
  ])('links a refresh notice to the %s runtime when it has no explicit link', (label, runtime, route) => {
    renderCard(wrapper({ ...runtime, canRefreshModels: true }), null, {
      refreshNotice: { message: 'Start this runtime before refreshing.' },
    });

    expect(screen.getByRole('alert')).toHaveTextContent('Start this runtime');
    expect(screen.getByRole('link', { name: `Open the ${label} card` }))
      .toHaveAttribute('href', `/models/llms-runtimes/${route}`);
  });

  it('displays the notice without a link when the provider has no managed runtime', () => {
    renderCard(wrapper({ canRefreshModels: true }), null, {
      refreshNotice: { message: 'This runtime is managed elsewhere.', manageUrl: '//example.com/unsafe' },
    });

    expect(screen.getByRole('alert')).toHaveTextContent('This runtime is managed elsewhere.');
    expect(within(screen.getByRole('alert')).queryByRole('link')).toBeNull();
  });

  it('renders the Refresh Models button for a Codex provider with model-list capability', () => {
    renderCard({
      id: 'codex',
      name: 'Codex CLI',
      type: 'cli',
      command: 'codex',
      models: ['gpt-6-astra'],
      canRefreshModels: true,
      enabled: true,
    });
    fireEvent.click(screen.getByRole('button', { name: 'More actions for Codex CLI' }));
    expect(screen.getByRole('menuitem', { name: 'Refresh Models' })).toBeInTheDocument();
  });
});


/**
 * The NVIDIA NIM key link. What this uniquely catches: the card says the
 * provider needs an API key but never says WHERE to get one.
 */
describe('ProviderCard gateway key link', () => {
  const nim = {
    id: 'nvidia-nim',
    name: 'NVIDIA NIM',
    type: 'api',
    endpoint: 'https://integrate.api.nvidia.com/v1',
    models: ['google/gemma-4-31b-it'],
    enabled: true,
  };

  it('links a keyless NVIDIA NIM card to build.nvidia.com', () => {
    renderCard(nim);
    const link = screen.getByRole('link', { name: 'Get a NVIDIA NIM key' });
    expect(link).toHaveAttribute('href', 'https://build.nvidia.com');
  });

  it('shows no key link for an API provider with no vendor key page', () => {
    renderCard({ ...nim, id: 'some-api', name: 'Some API' });
    expect(screen.queryByRole('link', { name: /Get a .* key/ })).toBeNull();
  });

  it('shows no key link once the NVIDIA NIM key is set', () => {
    renderCard({ ...nim, hasApiKey: true });
    expect(screen.queryByRole('link', { name: /Get a .* key/ })).toBeNull();
  });
});
/**
 * The routing-override badge (#6304). What this uniquely catches: the card
 * silently presenting ChatGPT account quota for work that account never served,
 * and the inverse leak — the machine-local base URL reaching a card that has no
 * advisory to render.
 */
describe('ProviderCard codex routing override', () => {
  const codex = (overrides = {}) => ({
    id: 'codex',
    name: 'Codex CLI',
    type: 'cli',
    command: 'codex',
    models: ['gpt-5.6-terra'],
    enabled: true,
    ...overrides,
  });
  const advisory = {
    code: 'codexRoutingOverridden',
    label: 'Codex model routing is overridden by your own ~/.codex/config.toml',
    keys: ['openai_base_url'],
    baseUrl: 'http://127.0.0.1:9999/v1',
  };

  it('names the overridden route and caveats the subscription quota', () => {
    renderCard(codex({ prerequisiteAdvisories: [advisory] }));
    expect(screen.getByText(/Model routing is overridden by your Codex config/)).toBeTruthy();
    expect(screen.getByText('http://127.0.0.1:9999/v1')).toBeTruthy();
    expect(screen.getByText(/may not be counted here/)).toBeTruthy();
  });

  it('renders nothing — and no base URL — when the server published no advisory', () => {
    renderCard(codex({ prerequisiteAdvisories: [] }));
    expect(screen.queryByText(/Model routing is overridden/)).toBeNull();
    expect(screen.queryByText(/127\.0\.0\.1/)).toBeNull();
    expect(screen.queryByText(/may not be counted here/)).toBeNull();
  });
});

describe('ProviderCard delete confirmation', () => {
  const renderDeletable = (provider, props = {}) => {
    const onDelete = vi.fn();
    renderCard(provider, null, { onDelete, ...props });
    return onDelete;
  };

  const openMoreActions = (name = 'OpenCode OpenRouter TUI') => {
    fireEvent.click(screen.getByRole('button', { name: `More actions for ${name}` }));
  };

  it('asks before deleting instead of firing on the first click', () => {
    // Delete sits in the overflow menu and the record is not recoverable — a
    // misclick there used to destroy the provider outright.
    const onDelete = renderDeletable(wrapper());
    openMoreActions();
    fireEvent.click(screen.getByRole('menuitem', { name: 'Delete' }));
    expect(onDelete).not.toHaveBeenCalled();
    expect(screen.getByText(/Delete OpenCode OpenRouter TUI\?/)).toBeTruthy();
  });

  it('deletes once the confirm button is pressed', () => {
    const onDelete = renderDeletable(wrapper());
    openMoreActions();
    fireEvent.click(screen.getByRole('menuitem', { name: 'Delete' }));
    fireEvent.click(screen.getByRole('button', { name: 'Delete provider' }));
    expect(onDelete).toHaveBeenCalledWith('opencode-openrouter-tui');
  });

  it('cancels back to the card without deleting', () => {
    const onDelete = renderDeletable(wrapper());
    openMoreActions();
    fireEvent.click(screen.getByRole('menuitem', { name: 'Delete' }));
    fireEvent.click(screen.getByRole('button', { name: 'Cancel' }));
    expect(onDelete).not.toHaveBeenCalled();
    expect(screen.queryByText(/Delete OpenCode OpenRouter TUI\?/)).toBeNull();
    openMoreActions();
    expect(screen.getByRole('menuitem', { name: 'Delete' })).toBeTruthy();
  });

  it('dismisses the question with Escape and returns focus to the actions menu', async () => {
    const onDelete = renderDeletable(wrapper());
    openMoreActions();
    fireEvent.click(screen.getByRole('menuitem', { name: 'Delete' }));
    const row = screen.getByRole('group', { name: 'Confirm deleting OpenCode OpenRouter TUI' });
    expect(document.activeElement).toBe(row);
    fireEvent.keyDown(row, { key: 'Escape' });
    await act(async () => {});
    expect(screen.queryByRole('group', { name: 'Confirm deleting OpenCode OpenRouter TUI' })).not.toBeInTheDocument();
    expect(document.activeElement).toBe(screen.getByRole('button', { name: 'More actions for OpenCode OpenRouter TUI' }));
    expect(onDelete).not.toHaveBeenCalled();
  });

  it('warns that a unified card takes both modes with it', () => {
    // The server deletes the whole mode group, so a question naming only the
    // mode whose button was clicked would understate what is about to happen.
    const cli = wrapper({ id: 'opencode-cli', name: 'OpenCode CLI', type: 'cli' });
    const tui = wrapper({ id: 'opencode-tui', name: 'OpenCode TUI' });
    renderDeletable(
      { ...cli, executionModes: [{ id: 'opencode-cli' }, { id: 'opencode-tui' }] },
      { providersById: { 'opencode-cli': cli, 'opencode-tui': tui } },
    );
    openMoreActions('OpenCode');
    fireEvent.click(screen.getByRole('menuitem', { name: 'Delete' }));
    expect(screen.getByText(/Both its CLI and TUI modes are removed/)).toBeTruthy();
  });

  const cliMode = wrapper({ id: 'opencode-cli', name: 'OpenCode CLI', type: 'cli' });
  const tuiMode = wrapper({ id: 'opencode-tui', name: 'OpenCode TUI' });
  const pair = { ...cliMode, executionModes: [{ id: 'opencode-cli' }, { id: 'opencode-tui' }] };
  const pairProps = { providersById: { 'opencode-cli': cliMode, 'opencode-tui': tuiMode } };

  it.each([
    ['the default card', wrapper(), 'OpenCode OpenRouter TUI', { isDefault: true }, true],
    ['another card', wrapper(), 'OpenCode OpenRouter TUI', {}, false],
    ['a pair whose CLI mode is the default', pair, 'OpenCode', { ...pairProps, activeProviderId: 'opencode-cli' }, true],
    ['a pair whose TUI mode is the default', pair, 'OpenCode', { ...pairProps, activeProviderId: 'opencode-tui' }, true],
  ])('names the loss of the default when deleting %s only if it holds it', (_label, provider, name, props, warns) => {
    renderDeletable(provider, props);
    openMoreActions(name);
    fireEvent.click(screen.getByRole('menuitem', { name: 'Delete' }));
    expect(Boolean(screen.queryByText(/This is your default provider\. Features without their own provider stop until you set another default\./))).toBe(warns);
  });
});

describe('ProviderCard "Add interactive mode"', () => {
  const cliRecord = (overrides = {}) => wrapper({
    id: 'opencode-cli', name: 'OpenCode CLI', type: 'cli', canAddTuiMode: true, ...overrides,
  });

  it('offers the action on an unpaired CLI record and hands the whole provider to the page', () => {
    // The record already carries the command, endpoint, credentials and env the
    // sibling needs — the click is the whole interaction, not a pre-filled form.
    const onAddTuiMode = vi.fn();
    const provider = cliRecord();
    renderCard(provider, null, { onAddTuiMode });
    fireEvent.click(screen.getByRole('button', { name: /Add interactive mode/ }));
    expect(onAddTuiMode).toHaveBeenCalledWith(provider);
  });

  it('offers nothing on an already-unified card, whatever the server flagged', () => {
    // Flagged `true` on purpose: the card's own `!unified` guard is what this
    // pins, so a stale list still refuses rather than offering a second TUI
    // mode beside the one already on the card. (Which RECORDS qualify — a TUI
    // record, an api record, a CLI-only harness — is the server's rule, pinned
    // where it lives in routes/providers.tuiLaunch.test.js; the card reads only
    // the flag and never looks at `type`.)
    const cli = cliRecord();
    const tui = wrapper({ id: 'opencode-tui', name: 'OpenCode TUI' });
    renderCard(
      { ...cli, executionModes: [{ id: 'opencode-cli' }, { id: 'opencode-tui' }] },
      null,
      { providersById: { 'opencode-cli': cli, 'opencode-tui': tui } },
    );
    expect(screen.queryByRole('button', { name: /Add interactive mode/ })).toBeNull();
  });

  it('offers nothing when the server did not flag the record', () => {
    renderCard(cliRecord({ canAddTuiMode: false }));
    expect(screen.queryByRole('button', { name: /Add interactive mode/ })).toBeNull();
  });

  it('shows the in-flight state rather than letting a second click mint twice', () => {
    const onAddTuiMode = vi.fn();
    renderCard(cliRecord(), null, { onAddTuiMode, addingTuiMode: true });
    const button = screen.getByRole('button', { name: /Adding/ });
    expect(button.disabled).toBe(true);
    fireEvent.click(button);
    expect(onAddTuiMode).not.toHaveBeenCalled();
  });
});

describe('ProviderCard default highlight', () => {
  it('highlights the default card with accent background, ring, and DEFAULT badge', () => {
    const { container } = renderCard(wrapper(), null, { isDefault: true });
    const cardEl = container.firstChild;
    expect(cardEl.className).toContain('bg-port-accent/10');
    expect(cardEl.className).not.toContain('bg-port-card');
    expect(cardEl.className).toContain('ring-1 ring-port-accent/60');
    expect(screen.getByText('DEFAULT')).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Set Default OpenCode OpenRouter TUI' })).toBeNull();
  });

  it('renders standard card background when not default', () => {
    const { container } = renderCard(wrapper(), null, { isDefault: false });
    const cardEl = container.firstChild;
    expect(cardEl.className).toContain('bg-port-card');
    expect(cardEl.className).not.toContain('bg-port-accent/10');
    expect(cardEl.className).not.toContain('ring-port-accent');
    expect(screen.queryByText('DEFAULT')).toBeNull();
    expect(screen.getByRole('button', { name: 'Set Default OpenCode OpenRouter TUI' })).toBeInTheDocument();
  });
});

describe('ProviderCard envVars rendering', () => {
  it('renders provider envVars using ProviderEnvVars component with collapse capability', () => {
    const longVal = 'x'.repeat(120);
    renderCard(wrapper({
      envVars: {
        OPENCODE_CONFIG_CONTENT: longVal,
        SECRET_KEY: 'secret123',
      },
      secretEnvVars: ['SECRET_KEY'],
    }));

    expect(screen.getByText('Env:')).toBeInTheDocument();
    expect(screen.getByText('SECRET_KEY=***')).toBeInTheDocument();
    const expandBtn = screen.getByRole('button', { name: /expand opencode_config_content value/i });
    expect(expandBtn).toBeInTheDocument();

    fireEvent.click(expandBtn);
    expect(screen.getByRole('button', { name: /collapse opencode_config_content value/i })).toBeInTheDocument();
  });
});


describe('ProviderCard shared CLI/TUI config', () => {
  const unifiedCard = (props = {}) => {
    const cli = wrapper({ id: 'opencode-cli', name: 'OpenCode CLI', type: 'cli' });
    const tui = wrapper({ id: 'opencode-tui', name: 'OpenCode TUI' });
    renderCard(
      { ...cli, executionModes: [{ id: 'opencode-cli' }, { id: 'opencode-tui' }] },
      null,
      { providersById: { 'opencode-cli': cli, 'opencode-tui': tui }, ...props },
    );
  };

  it('shows the shared-config explanation once, as a pill tooltip rather than body text', () => {
    unifiedCard();
    const pill = screen.getByText('Shared CLI/TUI config');
    expect(pill).toHaveAttribute('title', expect.stringContaining('share one provider configuration'));
    expect(screen.queryByText(/share one provider configuration/)).toBeNull();
  });

  it('keeps a benched mode notice with its retry action on a unified card', () => {
    const onRecover = vi.fn();
    unifiedCard({
      statuses: { 'opencode-tui': { available: false, reason: 'missing binary', message: 'TUI binary not found' } },
      onRecover,
    });
    expect(screen.getByText(/TUI benched: TUI binary not found/)).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'Retry TUI OpenCode TUI' }));
    expect(onRecover).toHaveBeenCalledWith('opencode-tui');
  });

  it('shows no shared-config pill on a single-mode card', () => {
    renderCard(wrapper({ id: 'solo-tui', name: 'Solo TUI' }));
    expect(screen.queryByText('Shared CLI/TUI config')).toBeNull();
  });
});

describe('ProviderCard labelled repeated controls (#27881)', () => {
  it('labels every model tier and names the card on its Test button', () => {
    renderCard(wrapper({
      lightModel: 'light-model',
      mediumModel: 'medium-model',
      heavyModel: 'heavy-model',
      ultraModel: 'ultra-model',
    }));

    expect(screen.getByText('Light: light-model')).toBeInTheDocument();
    expect(screen.getByText('Medium: medium-model')).toBeInTheDocument();
    expect(screen.getByText('Heavy: heavy-model')).toBeInTheDocument();
    expect(screen.getByText('Ultra: ultra-model')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Test OpenCode OpenRouter TUI' })).toBeInTheDocument();
  });
});
