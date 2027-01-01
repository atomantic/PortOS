import { useState } from 'react';
import { describe, expect, it, vi, beforeEach, afterEach } from 'vitest';
import { act, fireEvent, render, screen } from '@testing-library/react';
import { createMemoryRouter, MemoryRouter, Route, RouterProvider, Routes } from '../lib/router/index.js';
import { createDockPane, createDockSplit } from '../lib/dockLayout.js';
import { openGroupedTab } from '../test/groupedTabs.js';

vi.mock('../services/apiAppShell.js', async (importOriginal) => ({
  ...(await importOriginal()),
  getInstanceFeatures: vi.fn().mockResolvedValue({ features: [] }),
}));

vi.mock('../services/apiApps.js', async (importOriginal) => ({
  ...(await importOriginal()),
  getApp: vi.fn().mockResolvedValue({
    id: 'app-1',
    name: 'Example App',
    type: 'static',
    repoPath: '/mock/example-app',
    pm2ProcessNames: [],
    processes: [],
  }),
  getAppViteHostStatus: vi.fn().mockResolvedValue(null),
}));

vi.mock('../services/apiCommands.js', async (importOriginal) => ({
  ...(await importOriginal()),
  getProcessesList: vi.fn().mockResolvedValue([]),
}));

vi.mock('../services/apiFableLoom.js', () => ({
  feedbackLoomSeriesPlan: vi.fn(),
  generateLoomSeriesPlan: vi.fn(),
  reviewLoomSeriesPlan: vi.fn(),
  reviewLoomTeleplay: vi.fn(),
  updateLoom: vi.fn(),
  validateLoomSeriesOutlines: vi.fn(),
}));

vi.mock('../services/apiDefaultModel.js', async (importOriginal) => ({
  ...(await importOriginal()),
  getActiveProvider: vi.fn().mockResolvedValue({ id: 'writer', name: 'Writer' }),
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

let crashAppOverview = true;
vi.mock('../components/apps/tabs/OverviewTab', () => ({
  default: () => {
    if (crashAppOverview) throw new Error('App overview crashed');
    return <div data-testid="app-overview-ok">App overview healthy</div>;
  },
}));
vi.mock('../components/apps/tabs/DocumentsTab', () => ({
  default: () => <div data-testid="app-documents-ok">App documents healthy</div>,
}));

let crashLoomEditorial = true;
vi.mock('../components/fableloom/LoomEditorialAutomation', () => ({
  default: () => {
    if (crashLoomEditorial) throw new Error('Loom editorial crashed');
    return <div data-testid="loom-editorial-ok">Loom editorial healthy</div>;
  },
}));

const DigitalTwin = (await import('./DigitalTwin')).default;
const MeatSpace = (await import('./MeatSpace')).default;
const Models = (await import('./Models')).default;
const Messages = (await import('./Messages')).default;
const AppDetailView = (await import('../components/apps/AppDetailView')).default;
const DockWorkspace = (await import('../components/ui/dock/DockWorkspace.jsx')).default;
const LoomSeriesPlan = (await import('../components/fableloom/LoomSeriesPlan')).default;
const Drawer = (await import('../components/Drawer')).default;

describe('multi-tab hub error isolation', () => {
  let consoleErrorSpy;

  beforeEach(() => {
    vi.clearAllMocks();
    crashDigitalTwinOverview = true;
    crashMeatSpaceOverview = true;
    crashModelsLlm = true;
    crashAppOverview = true;
    crashLoomEditorial = true;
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

    fireEvent.change(screen.getByRole('combobox', { name: 'Models sections' }), { target: { value: 'status' } });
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

  it('isolates AppDetailView route crashes via TabbedSectionOutlet while keeping header actions and sibling tabs interactive', async () => {
    render(
      <MemoryRouter initialEntries={['/apps/app-1']}>
        <Routes>
          <Route path="/apps/:appId" element={<AppDetailView />} />
          <Route path="/apps/:appId/:tab" element={<AppDetailView />} />
        </Routes>
      </MemoryRouter>,
    );

    const alert = await screen.findByRole('alert');
    expect(alert).toHaveAttribute('data-error-variant', 'panel');
    expect(alert).toHaveTextContent('App overview crashed');
    expect(screen.getByRole('heading', { name: 'Example App' })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: /edit/i })).toBeInTheDocument();

    crashAppOverview = false;
    fireEvent.click(screen.getByRole('button', { name: /retry/i }));
    expect(await screen.findByTestId('app-overview-ok')).toBeInTheDocument();
    expect(screen.queryByRole('alert')).not.toBeInTheDocument();

    crashAppOverview = true;
    fireEvent.change(screen.getByRole('combobox', { name: 'App sections' }), { target: { value: 'documents' } });
    expect(await screen.findByTestId('app-documents-ok')).toBeInTheDocument();
    expect(screen.queryByRole('alert')).not.toBeInTheDocument();
  });

  it('isolates DockWorkspace pane crashes via TabPanel without breaking sibling panes or tab switching', () => {
    let crashStage = true;
    function StagePanel() {
      if (crashStage) throw new Error('Dock stage crashed');
      return <div data-testid="dock-stage-ok">Stage healthy</div>;
    }
    function CounterPanel() {
      const [count, setCount] = useState(0);
      return <button type="button" onClick={() => setCount((c) => c + 1)}>Shots count: {count}</button>;
    }
    function DockHarness() {
      const [layout, setLayout] = useState(() => createDockSplit('root', 'row', [
        createDockPane('left', ['shots']),
        createDockPane('main', ['stage', 'script'], 'stage'),
      ], [0.4, 0.6]));
      const panels = [
        { id: 'shots', title: 'Shots', content: <CounterPanel /> },
        { id: 'stage', title: 'Stage', content: <StagePanel /> },
        { id: 'script', title: 'Script', content: <div data-testid="dock-script-ok">Script healthy</div> },
      ];
      return <DockWorkspace layout={layout} onLayoutChange={setLayout} panels={panels} ariaLabel="Studio" />;
    }

    render(<DockHarness />);

    const alert = screen.getByRole('alert');
    expect(alert).toHaveAttribute('data-error-variant', 'panel');
    expect(alert).toHaveTextContent('Dock stage crashed');

    // Sibling pane remains mounted and interactive while the crashed pane shows its inline fallback.
    fireEvent.click(screen.getByRole('button', { name: 'Shots count: 0' }));
    expect(screen.getByRole('button', { name: 'Shots count: 1' })).toBeInTheDocument();

    // Switching tabs in the affected pane displays the healthy sibling tab.
    fireEvent.click(screen.getByRole('tab', { name: 'Script' }));
    expect(screen.getByTestId('dock-script-ok')).toBeVisible();

    // Switching back and retrying recovers the crashed pane in place.
    fireEvent.click(screen.getByRole('tab', { name: 'Stage' }));
    crashStage = false;
    fireEvent.click(screen.getByRole('button', { name: /retry/i }));
    expect(screen.getByTestId('dock-stage-ok')).toBeVisible();
    expect(screen.queryByRole('alert')).not.toBeInTheDocument();
  });

  it('isolates LoomSeriesPlan section crashes via TabPanel while keeping Save and sibling sections usable', () => {
    const loom = {
      id: 'loom-1',
      name: 'Example Loom',
      episodes: [{ id: 'ep-1', number: 1, title: 'Pilot' }],
      seriesPlan: { storyArc: 'An arc.', plotPoints: [], sideQuests: [] },
    };
    const router = createMemoryRouter([
      { path: '/', element: <LoomSeriesPlan loom={loom} onLoomUpdate={vi.fn()} /> },
    ], { initialEntries: ['/'] });

    render(<RouterProvider router={router} />);

    fireEvent.click(screen.getByRole('tab', { name: 'AI editor' }));
    const alert = screen.getByRole('alert');
    expect(alert).toHaveAttribute('data-error-variant', 'panel');
    expect(alert).toHaveTextContent('Loom editorial crashed');
    expect(screen.getByRole('button', { name: /save plan/i })).toBeInTheDocument();

    // Switching to a healthy section clears the error boundary via resetKey.
    fireEvent.click(screen.getByRole('tab', { name: 'Story arc' }));
    expect(screen.getByRole('textbox', { name: /story arc/i })).toBeVisible();
    expect(screen.queryByRole('alert')).not.toBeInTheDocument();

    // Returning to the failing section and retrying recovers inline.
    fireEvent.click(screen.getByRole('tab', { name: 'AI editor' }));
    expect(screen.getByRole('alert')).toHaveTextContent('Loom editorial crashed');
    crashLoomEditorial = false;
    fireEvent.click(screen.getByRole('button', { name: /retry/i }));
    expect(screen.getByTestId('loom-editorial-ok')).toBeVisible();
    expect(screen.queryByRole('alert')).not.toBeInTheDocument();
  });

  it('isolates tabbed Drawer body crashes via TabPanel while preserving header, close button, and tab strip', () => {
    let crashGeneral = true;
    const onClose = vi.fn();
    function CrashingGeneral() {
      if (crashGeneral) throw new Error('Drawer tab crashed');
      return <div data-testid="drawer-general-ok">General settings healthy</div>;
    }
    function TabbedDrawerHarness() {
      const [tab, setTab] = useState('general');
      return (
        <Drawer
          open
          onClose={onClose}
          title="Connection Settings"
          tabs={[
            { id: 'general', label: 'General' },
            { id: 'tls', label: 'TLS' },
          ]}
          activeTab={tab}
          onTabChange={setTab}
        >
          {tab === 'general' ? <CrashingGeneral /> : <div data-testid="drawer-tls-ok">TLS settings healthy</div>}
        </Drawer>
      );
    }

    render(<TabbedDrawerHarness />);

    const alert = screen.getByRole('alert');
    expect(alert).toHaveAttribute('data-error-variant', 'panel');
    expect(alert).toHaveTextContent('Drawer tab crashed');
    expect(screen.getByRole('heading', { name: 'Connection Settings' })).toBeInTheDocument();

    // Switching drawer tabs clears the boundary and shows the healthy tab.
    fireEvent.click(screen.getByRole('tab', { name: 'TLS' }));
    expect(screen.getByTestId('drawer-tls-ok')).toBeInTheDocument();
    expect(screen.queryByRole('alert')).not.toBeInTheDocument();

    // Returning to the crashing tab and clicking Retry recovers in place.
    fireEvent.click(screen.getByRole('tab', { name: 'General' }));
    expect(screen.getByRole('alert')).toHaveTextContent('Drawer tab crashed');
    crashGeneral = false;
    fireEvent.click(screen.getByRole('button', { name: /retry/i }));
    expect(screen.getByTestId('drawer-general-ok')).toBeInTheDocument();
    expect(screen.queryByRole('alert')).not.toBeInTheDocument();

    // Header close button remains interactive.
    fireEvent.click(screen.getByRole('button', { name: 'Close Connection Settings' }));
    expect(onClose).toHaveBeenCalledTimes(1);
  });
});
