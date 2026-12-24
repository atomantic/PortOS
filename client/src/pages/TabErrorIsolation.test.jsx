import { describe, expect, it, vi, beforeEach, afterEach } from 'vitest';
import { act, fireEvent, render, screen } from '@testing-library/react';
import { MemoryRouter, Route, Routes } from '../lib/router/index.js';
import { openGroupedTab } from '../test/groupedTabs.js';

vi.mock('../services/apiAppShell.js', async (importOriginal) => ({
  ...(await importOriginal()),
  getInstanceFeatures: vi.fn().mockResolvedValue({ features: [] }),
}));

vi.mock('../services/apiDigitalTwin.js', async (importOriginal) => ({
  ...(await importOriginal()),
  getDigitalTwinStatus: vi.fn().mockResolvedValue({ healthScore: 88, enabledDocuments: 3, documentCount: 4 }),
  getDigitalTwinSettings: vi.fn().mockResolvedValue({}),
}));

vi.mock('../services/apiMessages.js', async (importOriginal) => ({
  ...(await importOriginal()),
  getMessageAccounts: vi.fn().mockResolvedValue([]),
}));

vi.mock('../services/socket.js', () => ({
  default: { connected: false, on: vi.fn(), off: vi.fn(), emit: vi.fn() },
}));

vi.mock('../components/MortalLoomBanner', () => ({
  default: () => null,
}));

let crashDigitalTwinOverview = true;
vi.mock('../components/digital-twin/tabs/OverviewTab', () => ({
  default: () => {
    if (crashDigitalTwinOverview) throw new Error('DigitalTwin overview crashed');
    return <div data-testid="dt-overview-ok">DigitalTwin overview healthy</div>;
  },
}));
vi.mock('../components/digital-twin/tabs/DocumentsTab', () => ({
  default: () => <div data-testid="dt-documents-ok">DigitalTwin documents healthy</div>,
}));

let crashMeatSpaceOverview = true;
vi.mock('../components/meatspace/tabs/OverviewTab', () => ({
  default: () => {
    if (crashMeatSpaceOverview) throw new Error('MeatSpace overview crashed');
    return <div data-testid="ms-overview-ok">MeatSpace overview healthy</div>;
  },
}));
vi.mock('../components/meatspace/tabs/AgeTab', () => ({
  default: () => <div data-testid="ms-age-ok">MeatSpace age healthy</div>,
}));

let crashModelsLlm = true;
vi.mock('../components/settings/LocalLlmTab', () => ({
  LocalLlmTab: () => {
    if (crashModelsLlm) throw new Error('Models LLM crashed');
    return <div data-testid="models-llm-ok">Models LLM healthy</div>;
  },
}));
vi.mock('../components/models/ModelStatusTab', () => ({
  default: () => <div data-testid="models-status-ok">Models status healthy</div>,
}));

vi.mock('../components/messages/InboxTab', () => ({
  default: () => {
    throw new Error('Messages inbox crashed');
  },
}));

const DigitalTwin = (await import('./DigitalTwin')).default;
const MeatSpace = (await import('./MeatSpace')).default;
const Models = (await import('./Models')).default;
const Messages = (await import('./Messages')).default;

describe('multi-tab hub error isolation', () => {
  let consoleErrorSpy;

  beforeEach(() => {
    vi.clearAllMocks();
    crashDigitalTwinOverview = true;
    crashMeatSpaceOverview = true;
    crashModelsLlm = true;
    consoleErrorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
  });

  afterEach(() => {
    consoleErrorSpy.mockRestore();
  });

  it('isolates DigitalTwin tab crashes via PageLayout, recovers on Retry, and resets on tab switch', async () => {
    render(
      <MemoryRouter initialEntries={['/digital-twin/overview']}>
        <Routes>
          <Route path="/digital-twin/:tab" element={<DigitalTwin />} />
        </Routes>
      </MemoryRouter>,
    );

    const alert = await screen.findByRole('alert');
    expect(alert).toHaveAttribute('data-error-variant', 'panel');
    expect(alert).toHaveTextContent('DigitalTwin overview crashed');
    expect(screen.getByRole('heading', { name: 'Digital Twin' })).toBeInTheDocument();

    crashDigitalTwinOverview = false;
    fireEvent.click(screen.getByRole('button', { name: /retry/i }));
    expect(await screen.findByTestId('dt-overview-ok')).toBeInTheDocument();
    expect(screen.queryByRole('alert')).not.toBeInTheDocument();

    crashDigitalTwinOverview = true;
    fireEvent.click(openGroupedTab(screen.getByRole('navigation', { name: 'Digital Twin sections' }), 'Documents'));
    expect(await screen.findByTestId('dt-documents-ok')).toBeInTheDocument();
  });

  it('isolates MeatSpace tab crashes via TabbedSectionOutlet, recovers on Retry, and resets on tab switch', async () => {
    render(
      <MemoryRouter initialEntries={['/meatspace/overview']}>
        <Routes>
          <Route path="/meatspace/:tab" element={<MeatSpace />} />
        </Routes>
      </MemoryRouter>,
    );

    const alert = await screen.findByRole('alert');
    expect(alert).toHaveAttribute('data-error-variant', 'panel');
    expect(alert).toHaveTextContent('MeatSpace overview crashed');
    expect(screen.getByRole('heading', { name: /Health/i })).toBeInTheDocument();

    crashMeatSpaceOverview = false;
    fireEvent.click(screen.getByRole('button', { name: /retry/i }));
    expect(await screen.findByTestId('ms-overview-ok')).toBeInTheDocument();

    fireEvent.click(screen.getByRole('link', { name: 'Age' }));
    expect(await screen.findByTestId('ms-age-ok')).toBeInTheDocument();
  });

  it('isolates Models tab crashes via TabbedSectionOutlet, recovers on Retry, and resets on tab switch', async () => {
    render(
      <MemoryRouter initialEntries={['/models/llms']}>
        <Routes>
          <Route path="/models/:tab" element={<Models />} />
        </Routes>
      </MemoryRouter>,
    );

    const alert = await screen.findByRole('alert');
    expect(alert).toHaveAttribute('data-error-variant', 'panel');
    expect(alert).toHaveTextContent('Models LLM crashed');
    expect(screen.getByRole('heading', { level: 1 })).toBeInTheDocument();

    crashModelsLlm = false;
    fireEvent.click(screen.getByRole('button', { name: /retry/i }));
    expect(await screen.findByTestId('models-llm-ok')).toBeInTheDocument();

    fireEvent.click(screen.getByRole('tab', { name: 'Status' }));
    expect(await screen.findByTestId('models-status-ok')).toBeInTheDocument();
  });

  it('renders a single localized error boundary on Messages without double-wrapping', async () => {
    render(
      <MemoryRouter initialEntries={['/messages/inbox']}>
        <Routes>
          <Route path="/messages/:tab" element={<Messages />} />
        </Routes>
      </MemoryRouter>,
    );
    await act(async () => {});

    const alerts = await screen.findAllByRole('alert');
    expect(alerts).toHaveLength(1);
    expect(alerts[0]).toHaveTextContent('Inbox hit an error');
    expect(alerts[0]).toHaveTextContent('Messages inbox crashed');
  });
});
