import { beforeEach, describe, expect, it, vi } from 'vitest';
import { render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter } from '../../lib/router/index.js';

vi.mock('../../services/socket', async () => {
  const { EventEmitter } = await import('node:events');
  return { default: new EventEmitter() };
});
vi.mock('../../services/apiDigitalTwin.js', () => ({
  getDigitalTwinTests: vi.fn().mockResolvedValue([]),
  getDigitalTwinTestHistory: vi.fn().mockResolvedValue([]),
  getDigitalTwinPersonas: vi.fn().mockResolvedValue([]),
  getModelPersonalityHistory: vi.fn().mockResolvedValue([]),
  getModelPersonalitySettings: vi.fn().mockResolvedValue({ historyCap: 100, defaultIncludeAlignment: true }),
}));
vi.mock('../../services/apiProviders.js', () => ({ getProviders: vi.fn(), getProviderCatalog: vi.fn() }));
vi.mock('../ui/Toast');
vi.mock('./tabs/ValuesAlignmentPanel', () => ({ default: () => null }));
vi.mock('./tabs/AdversarialBoundaryPanel', () => ({ default: () => null }));
vi.mock('./tabs/MultiTurnPanel', () => ({ default: () => null }));

import { getProviderCatalog, getProviders } from '../../services/apiProviders.js';
import { pressControl } from '../../test/pressControl.js';
import TestTab from './tabs/TestTab.jsx';
import PersonalityTab from './tabs/PersonalityTab.jsx';
import TwinModelList from './TwinModelList.jsx';

const GATEWAY = { id: 'gateway', name: 'Gateway', type: 'api', enabled: true, models: Array.from({ length: 500 }, (_, i) => `m${i}`), defaultModel: 'm0' };
const TERMINAL = { id: 'terminal', name: 'Terminal', type: 'cli', enabled: true, models: [], defaultModel: null };

beforeEach(() => {
  getProviders.mockResolvedValue({ providers: [GATEWAY, TERMINAL] });
});

describe.each([['Test', TestTab], ['Personality', PersonalityTab]])('the model choice in %s (#26681)', (_name, Tab) => {
  const open = async () => {
    const user = userEvent.setup();
    render(<MemoryRouter><Tab onRefresh={() => {}} /></MemoryRouter>);
    const card = (await screen.findByRole('heading', { name: 'Select Providers & Models' })).parentElement;
    const tabStops = () => card.querySelectorAll('button, select, input, a[href], [tabindex="0"]').length;
    return { user, tabStops };
  };
  const button = (name) => screen.getByRole('button', { name });

  it('keeps the Tab stops few for a provider of 500 models, plus one for each chosen model', async () => {
    const { user, tabStops } = await open();
    const empty = tabStops();
    expect(empty).toBeLessThanOrEqual(5);
    await pressControl(user, button('Add model'));
    expect(tabStops()).toBe(empty + 1);
  });

  it('adds and removes by keyboard, never a pair twice, and keeps focus on a control', async () => {
    const { user } = await open();
    await pressControl(user, button('Add model'));
    expect(button('Add model')).toHaveFocus();
    await user.keyboard('{Enter}');
    await user.selectOptions(screen.getByRole('combobox', { name: 'Model' }), 'm7');
    await pressControl(user, button('Add model'));
    await user.selectOptions(screen.getByRole('combobox', { name: 'AI provider' }), 'terminal');
    await pressControl(user, button('Add model'));
    const names = () => within(screen.getByRole('list', { name: 'Chosen models' })).getAllByRole('button').map((remove) => remove.getAttribute('aria-label'));
    expect(names()).toEqual(['Remove m0, Gateway', 'Remove m7, Gateway', 'Remove provider default, Terminal']);

    await pressControl(user, button('Remove m7, Gateway'));
    expect(button('Remove provider default, Terminal')).toHaveFocus();
    await user.keyboard('{Enter}');
    expect(button('Remove m0, Gateway')).toHaveFocus();
    await user.keyboard('{Enter}');
    expect(button('Add model')).toHaveFocus();
  });
});

it('names a custom combination as the picker does', async () => {
  getProviderCatalog.mockResolvedValue({ harnesses: [{ id: 'opencode' }], services: [{ slug: 'example', label: 'Example Service' }] });
  render(<TwinModelList providers={[GATEWAY]} value={[{ providerId: 'opencode.cli@example', model: 'm1' }]} onChange={() => {}} />);
  await waitFor(() => expect(screen.getByRole('button', { name: /^Remove m1, .*Example Service/ })).toBeInTheDocument());
});
