import { useState } from 'react';
import { beforeAll, beforeEach, describe, it, expect, vi } from 'vitest';
import { render, screen, fireEvent, within, act } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter } from '../lib/router/index.js';
import { loadNavItemIcons } from '../lib/navItemIcons.js';
import { useEscLayer } from '../hooks/useEscLayer.js';
import SidebarFlyout from './SidebarFlyout.jsx';
import SidebarNav from './SidebarNav.jsx';

const featureMock = vi.hoisted(() => ({
  isFeatureEnabled: vi.fn(() => true),
  isDomainEnabled: vi.fn(() => true),
  features: undefined,
}));

vi.stubGlobal('__APP_VERSION__', '0.0.0-test');
vi.mock('./NotificationBell.jsx', () => ({ NotificationBell: () => null }));
// The default model widget reads the active provider; its own test owns that.
vi.mock('./models/DefaultModelWidget', () => ({ default: ({ variant }) => <span data-testid={`default-model-${variant || 'chip'}`} /> }));
vi.mock('./voice/VoiceToggleButton', () => ({ default: () => null }));
vi.mock('../hooks/useInstanceFeatures.js', () => ({
  useInstanceFeatures: () => ({
    isFeatureEnabled: featureMock.isFeatureEnabled,
    isDomainEnabled: featureMock.isDomainEnabled,
    features: featureMock.features,
  }),
}));
vi.mock('../hooks/useSidebarApps.js', () => ({ useSidebarApps: () => [] }));
vi.mock('./useSidebarSeries.js', () => ({ useSidebarSeries: () => [] }));
vi.mock('./useSidebarUniverses.js', () => ({ useSidebarUniverses: () => [] }));
vi.mock('./useSidebarMusicVideos.js', () => ({ useSidebarMusicVideos: () => [] }));

beforeAll(() => loadNavItemIcons());

beforeEach(() => {
  featureMock.isFeatureEnabled.mockImplementation(() => true);
  featureMock.isDomainEnabled.mockImplementation(() => true);
  featureMock.features = undefined;
});

const renderRail = (path = '/') => render(
  <MemoryRouter initialEntries={[path]}>
    <SidebarNav collapsed setCollapsed={() => {}} mobileOpen={false} closeMobileNav={() => {}} desktopNav />
  </MemoryRouter>,
);

const renderNav = (initialPath = '/') => render(
  <MemoryRouter initialEntries={[initialPath]}>
    <SidebarNav collapsed={false} setCollapsed={() => {}} mobileOpen={false} closeMobileNav={() => {}} desktopNav />
  </MemoryRouter>,
);

function TogglableNav() {
  const [collapsed, setCollapsed] = useState(false);
  return <SidebarNav collapsed={collapsed} setCollapsed={setCollapsed} mobileOpen={false} closeMobileNav={() => {}} desktopNav />;
}

const renderMobileDrawer = () => render(
  <MemoryRouter initialEntries={['/']}>
    <SidebarNav collapsed setCollapsed={() => {}} mobileOpen closeMobileNav={() => {}} desktopNav={false} />
  </MemoryRouter>,
);

describe('SidebarNav accessibility', () => {
  it('names the primary navigation landmark', () => {
    renderNav();
    expect(screen.getByRole('navigation', { name: 'Primary navigation' })).toBeTruthy();
  });

  it('names the sidebar landmark on desktop and the dialog on mobile', () => {
    const { unmount } = renderNav();
    expect(screen.getByRole('complementary', { name: 'App sidebar' })).toBeTruthy();
    unmount();
    renderMobileDrawer();
    expect(screen.getByRole('dialog', { name: 'Navigation menu' })).toBeTruthy();
  });

  it('shows Pinned and Recent sections in the mobile drawer when the desktop sidebar is collapsed', () => {
    window.localStorage.setItem('portos-nav-pinned', JSON.stringify(['/brain/inbox']));
    window.localStorage.setItem('portos-nav-recent', JSON.stringify(['/calendar/agenda', '/']));

    renderMobileDrawer();

    const nav = screen.getByRole('navigation', { name: 'Primary navigation' });
    expect(within(nav).getByTestId('pinned-section')).toBeTruthy();
    expect(within(nav).getByTestId('recent-section')).toBeTruthy();
    expect(within(nav).getByRole('link', { name: /Inbox/ })).toBeTruthy();
    expect(within(nav).getByRole('link', { name: /Agenda/ })).toBeTruthy();
  });

  it('collapses and then expands with Space pressed twice on the sidebar button (#25938)', async () => {
    const user = userEvent.setup();
    render(<MemoryRouter><TogglableNav /></MemoryRouter>);
    screen.getByRole('button', { name: 'Collapse sidebar' }).focus();
    await user.keyboard(' ');
    expect(screen.getByRole('button', { name: 'Expand sidebar' })).toHaveFocus();
    await user.keyboard(' ');
    expect(screen.getByRole('button', { name: 'Collapse sidebar' })).toHaveFocus();
  });

  it('reflects section expansion in aria-expanded on the chevron toggles', () => {
    renderNav();
    const nav = screen.getByRole('navigation', { name: 'Primary navigation' });
    const toggles = within(nav).getAllByRole('button', { name: /^(Expand|Collapse) / });
    expect(toggles.length).toBeGreaterThan(0);
    const toggle = toggles.find((b) => b.getAttribute('aria-label').startsWith('Expand'));
    const label = toggle.getAttribute('aria-label').replace(/^Expand /, '');
    expect(toggle).toHaveAttribute('aria-expanded', 'false');
    fireEvent.click(toggle);
    const opened = within(nav).getByRole('button', { name: `Collapse ${label}` });
    expect(opened).toHaveAttribute('aria-expanded', 'true');
    fireEvent.click(opened);
    expect(within(nav).getByRole('button', { name: `Expand ${label}` })).toHaveAttribute('aria-expanded', 'false');
  });

  it('exposes sibling classifiers and highlights the active classifier across task routes and clicks', () => {
    renderNav('/models/decision-classifiers/jev/setup');
    const nav = within(screen.getByRole('navigation', { name: 'Primary navigation' }));
    expect(nav.getByRole('button', { name: 'Collapse Decision Classifiers' })).toHaveAttribute('aria-expanded', 'true');
    const jev = nav.getByRole('link', { name: 'Local Classifier', exact: true });
    const laya = nav.getByRole('link', { name: 'Fast Local Model', exact: true });
    const head = nav.getByRole('link', { name: 'Embedding head', exact: true });
    expect(jev).toHaveAttribute('aria-current', 'page');
    expect(laya).toHaveAttribute('href', '/models/decision-classifiers/laya-mlx');
    expect(head).toHaveAttribute('href', '/models/decision-classifiers/embedding-head');
    fireEvent.click(laya);
    expect(laya).toHaveAttribute('aria-current', 'page');
    expect(jev).not.toHaveAttribute('aria-current');
    fireEvent.click(head);
    expect(head).toHaveAttribute('aria-current', 'page');
    expect(laya).not.toHaveAttribute('aria-current');
  });

  it.each([
    ['/models/llms/abuse', 'Abuse Guard'],
    ['/models/decision-classifiers/jev/setup', 'Local Classifier'],
    ['/devtools/history/operator-ledger', 'Operator Ledger'],
    ['/media/video', 'Generate Video'],
    ['/media/an-example-record', 'Media Gen'],
    ['/casting/an-example-record', 'Catalog'],
    ['/models/comparison/coding', 'Comparison'],
    ['/models/status', 'Status'],
  ])('marks one row for %s, even with the page or its parent pinned or visited before', (path, name) => {
    window.localStorage.setItem('portos-nav-pinned', JSON.stringify(['/devtools/history', '/models/llms', '/models/status']));
    window.localStorage.setItem('portos-nav-recent', JSON.stringify(['/models/comparison']));
    renderNav(path);
    const nav = screen.getByRole('navigation', { name: 'Primary navigation' });
    const current = nav.querySelectorAll('[aria-current]');
    expect(current).toHaveLength(1);
    expect(current[0]).toHaveTextContent(name);
    expect(current[0]).toHaveAttribute('aria-current', 'page');
  });

  it('marks the parent row while its list is closed, and the section for a page without a row', () => {
    const { unmount } = renderNav('/devtools/history/operator-ledger');
    fireEvent.click(screen.getByRole('button', { name: 'Collapse History' }));
    expect(screen.getByRole('link', { name: 'History', exact: true })).toHaveAttribute('aria-current', 'page');
    unmount();
    renderNav('/ai/fleet');
    expect(screen.getByRole('link', { name: 'Settings', exact: true })).toHaveAttribute('aria-current', 'true');
  });

  it.each(['Models', 'Settings'])('labels %s subgroups without headings ahead of the page h1', (section) => {
    const { unmount } = renderNav();
    fireEvent.click(screen.getByRole('button', { name: `Expand ${section}` }));
    const expanded = screen.getAllByRole('group');
    expect(expanded.length).toBeGreaterThan(1);
    expanded.forEach((group) => {
      expect(group).toHaveAccessibleName();
      expect(within(group).getAllByRole('link').length).toBeGreaterThan(0);
    });
    expect(screen.queryByRole('heading')).toBeNull();
    const names = expanded.map(group => document.getElementById(group.getAttribute('aria-labelledby')).textContent);
    unmount();

    renderRail();
    act(() => screen.getByRole('link', { name: section, exact: true }).focus());
    const flyout = screen.getByRole('navigation', { name: `${section} pages` });
    names.forEach((name) => {
      const list = within(flyout).getByRole('list', { name });
      expect(within(list).getAllByRole('link').length).toBeGreaterThan(0);
    });
    expect(screen.queryByRole('heading')).toBeNull();
  });

  it('offers Chief of Staff pages from the collapsed rail flyout', () => {
    renderRail('/cos/schedule/timeline');
    act(() => screen.getByRole('link', { name: 'Chief of Staff' }).focus());

    const flyout = within(screen.getByRole('navigation', { name: 'Chief of Staff pages' }));
    expect(flyout.getByRole('link', { name: 'Schedule Timeline' })).toHaveAttribute('aria-current', 'page');
    expect(flyout.getByRole('link', { name: 'Schedule', exact: true })).not.toHaveAttribute('aria-current');
    expect(flyout.getByRole('link', { name: 'System Tasks' })).toHaveAttribute('href', '/cos/jobs');
    fireEvent.click(flyout.getByRole('button', { name: 'Pin System Tasks' }));
    expect(flyout.getByRole('button', { name: 'Unpin System Tasks' })).toBeInTheDocument();
    fireEvent.click(flyout.getByRole('button', { name: 'Unpin System Tasks' }));
  });

  it('keeps Messages sub-pages available in the Comms flyout', () => {
    renderRail('/messages/drafts');
    act(() => screen.getByRole('link', { name: 'Comms', exact: true }).focus());

    const flyout = within(screen.getByRole('navigation', { name: 'Comms pages' }));
    const workspace = flyout.getByRole('link', { name: 'Messages' });
    expect(workspace).toHaveAttribute('href', '/messages/inbox');
    expect(workspace).not.toHaveAttribute('aria-current');
    expect(flyout.getByRole('link', { name: 'Drafts' })).toHaveAttribute('aria-current', 'page');
    expect(flyout.getByRole('link', { name: 'Contacts' })).toHaveAttribute('href', '/messages/contacts');
  });

  describe('collapsed rail flyout keyboard access', () => {
    const findSectionTrigger = () => {
      const nav = screen.getByRole('navigation', { name: 'Primary navigation' });
      const trigger = within(nav).getAllByRole('link', { expanded: false }).find(link => !link.hasAttribute('aria-controls'));
      expect(trigger).toBeTruthy();
      return trigger;
    };

    it('names collapsed rail controls explicitly with aria-label', () => {
      renderRail();
      const trigger = findSectionTrigger();
      expect(trigger.getAttribute('aria-label')).toBe(trigger.getAttribute('title'));
      const nav = screen.getByRole('navigation', { name: 'Primary navigation' });
      const dashboard = within(nav).getByRole('link', { name: 'Dashboard' });
      expect(dashboard).toHaveAttribute('aria-label', 'Dashboard');
    });

    it('moves focus into the flyout on ArrowRight', () => {
      renderRail();
      const trigger = findSectionTrigger();
      const label = trigger.getAttribute('aria-label');
      act(() => trigger.focus());
      fireEvent.keyDown(trigger, { key: 'ArrowRight' });
      const flyout = screen.getByRole('navigation', { name: `${label} pages` });
      const links = within(flyout).getAllByRole('link');
      expect(links.length).toBeGreaterThan(0);
      expect(document.activeElement).toBe(links[0]);
      expect(trigger.getAttribute('aria-controls')).toBe(flyout.id);
      expect(flyout.id).toBeTruthy();
    });

    it('also opens on ArrowDown', () => {
      renderRail();
      const trigger = findSectionTrigger();
      act(() => trigger.focus());
      fireEvent.keyDown(trigger, { key: 'ArrowDown' });
      const flyout = screen.getByRole('navigation', { name: `${trigger.getAttribute('aria-label')} pages` });
      expect(document.activeElement).toBe(within(flyout).getAllByRole('link')[0]);
    });

    it('closes on Escape from the trigger', () => {
      renderRail();
      const trigger = findSectionTrigger();
      const label = trigger.getAttribute('aria-label');
      act(() => trigger.focus());
      expect(screen.getByRole('navigation', { name: `${label} pages` })).toBeTruthy();
      fireEvent.keyDown(trigger, { key: 'Escape' });
      expect(screen.queryByRole('navigation', { name: `${label} pages` })).toBeNull();
      expect(document.activeElement).toBe(trigger);
    });

    it.each(['Escape', 'ArrowLeft'])('%s inside the flyout closes it and restores trigger focus', (key) => {
      vi.useFakeTimers();
      try {
        renderRail();
        const trigger = findSectionTrigger();
        const label = trigger.getAttribute('aria-label');
        act(() => trigger.focus());
        fireEvent.keyDown(trigger, { key: 'ArrowRight' });
        const flyout = screen.getByRole('navigation', { name: `${label} pages` });
        fireEvent.keyDown(within(flyout).getAllByRole('link')[0], { key });
        act(() => { vi.advanceTimersByTime(500); });
        expect(screen.queryByRole('navigation', { name: `${label} pages` })).toBeNull();
        expect(document.activeElement).toBe(trigger);
      } finally {
        vi.useRealTimers();
      }
    });

    it('restores focus and preserves native Tab movement at both flyout boundaries', () => {
      renderRail();
      const nav = screen.getByRole('navigation', { name: 'Primary navigation' });
      const trigger = findSectionTrigger();
      const label = trigger.getAttribute('aria-label');
      act(() => trigger.focus());
      fireEvent.keyDown(trigger, { key: 'ArrowRight' });
      const flyout = screen.getByRole('navigation', { name: `${label} pages` });
      const links = within(flyout).getAllByRole('link');
      const firstTab = fireEvent.keyDown(links[0], { key: 'Tab', shiftKey: true });
      expect(firstTab).toBe(false);
      expect(document.activeElement).toBe(trigger);
      expect(screen.queryByRole('navigation', { name: `${label} pages` })).toBeNull();

      act(() => trigger.focus());
      fireEvent.keyDown(trigger, { key: 'ArrowRight' });
      const reopened = screen.getByRole('navigation', { name: `${label} pages` });
      const lastLink = within(reopened).getAllByRole('link').at(-1);
      const lastPin = within(reopened).getAllByRole('button', { name: /^(Pin|Unpin) / }).at(-1);

      // Tab from the final link keeps the flyout open so focus can reach its pin button.
      const linkTab = fireEvent.keyDown(lastLink, { key: 'Tab' });
      expect(linkTab).toBe(true);
      expect(screen.getByRole('navigation', { name: `${label} pages` })).toBeInTheDocument();

      // Tab from the trailing pin button restores trigger focus and lets native Tab continue.
      const lastTab = fireEvent.keyDown(lastPin, { key: 'Tab' });
      expect(lastTab).toBe(true);
      expect(document.activeElement).toBe(trigger);
      expect(screen.queryByRole('navigation', { name: `${label} pages` })).toBeNull();
      expect(nav).toBeInTheDocument();
    });

    it('reaches the final grandchild pin button before closing on Tab', () => {
      const onDismiss = vi.fn();
      const DummyIcon = () => null;
      const item = {
        label: 'Workspaces',
        children: [
          {
            to: '/workspaces/alpha',
            label: 'Alpha',
            icon: DummyIcon,
            grandChildren: [
              { to: '/workspaces/alpha/sub', label: 'Alpha Sub' },
            ],
          },
        ],
      };

      render(
        <MemoryRouter initialEntries={['/']}>
          <SidebarFlyout
            item={item}
            anchor={{ top: 0, left: 64 }}
            close={() => {}}
            id="grandchild-flyout"
            focusToken={1}
            onDismiss={onDismiss}
            scheduleCloseFlyout={() => {}}
            cancelCloseFlyout={() => {}}
            isActive={() => false}
            renderPin={({ label }) => <button type="button" aria-label={`Pin ${label}`} />}
          />
        </MemoryRouter>,
      );

      const flyout = screen.getByRole('navigation', { name: 'Workspaces pages' });
      const lastLink = within(flyout).getByRole('link', { name: 'Alpha Sub' });
      const lastPin = within(flyout).getByRole('button', { name: 'Pin Alpha Sub' });

      // Tab on the final grandchild link leaves the flyout open for its pin button.
      fireEvent.keyDown(lastLink, { key: 'Tab' });
      expect(onDismiss).not.toHaveBeenCalled();

      // Tab on the final grandchild pin button dismisses the flyout and restores trigger focus.
      const exitTab = fireEvent.keyDown(lastPin, { key: 'Tab' });
      expect(exitTab).toBe(true);
      expect(onDismiss).toHaveBeenCalledWith({ restoreFocus: true });
    });

    it('closes on Tab from a trailing external link that has no pin button', () => {
      const onDismiss = vi.fn();
      const DummyIcon = () => null;
      const item = {
        label: 'Tools',
        children: [
          { to: '/tools/local', label: 'Local Tool', icon: DummyIcon },
          { href: 'https://example.test/ext', label: 'External Tool', icon: DummyIcon, external: true },
        ],
      };

      render(
        <MemoryRouter initialEntries={['/']}>
          <SidebarFlyout
            item={item}
            anchor={{ top: 0, left: 64 }}
            close={() => {}}
            id="external-flyout"
            focusToken={1}
            onDismiss={onDismiss}
            scheduleCloseFlyout={() => {}}
            cancelCloseFlyout={() => {}}
            isActive={() => false}
            renderPin={({ label }) => <button type="button" aria-label={`Pin ${label}`} />}
          />
        </MemoryRouter>,
      );

      const flyout = screen.getByRole('navigation', { name: 'Tools pages' });
      const externalLink = within(flyout).getByRole('link', { name: 'External Tool' });
      const exitTab = fireEvent.keyDown(externalLink, { key: 'Tab' });
      expect(exitTab).toBe(true);
      expect(onDismiss).toHaveBeenCalledWith({ restoreFocus: true });
    });

    it('dismisses a hover-opened flyout on Escape without stealing focus', () => {
      render(
        <MemoryRouter initialEntries={['/']}>
          <SidebarNav collapsed setCollapsed={() => {}} mobileOpen={false} closeMobileNav={() => {}} desktopNav />
          <button type="button">Outside action</button>
        </MemoryRouter>,
      );

      const outsideButton = screen.getByRole('button', { name: 'Outside action' });
      act(() => outsideButton.focus());
      expect(document.activeElement).toBe(outsideButton);

      const trigger = findSectionTrigger();
      const label = trigger.getAttribute('aria-label');
      fireEvent.mouseEnter(trigger.parentElement);
      expect(screen.getByRole('navigation', { name: `${label} pages` })).toBeInTheDocument();
      expect(document.activeElement).toBe(outsideButton);

      fireEvent.keyDown(outsideButton, { key: 'Escape' });
      expect(screen.queryByRole('navigation', { name: `${label} pages` })).toBeNull();
      expect(document.activeElement).toBe(outsideButton);
    });

    it('closes a topmost overlay before dismissing an open flyout on Escape', () => {
      function Harness() {
        const [overlayOpen, setOverlayOpen] = useState(false);
        useEscLayer(overlayOpen, () => setOverlayOpen(false));
        return (
          <MemoryRouter initialEntries={['/']}>
            <SidebarNav collapsed setCollapsed={() => {}} mobileOpen={false} closeMobileNav={() => {}} desktopNav />
            <button type="button" onClick={() => setOverlayOpen(true)}>Open overlay</button>
            {overlayOpen && <div role="dialog" aria-label="Test overlay">Overlay</div>}
          </MemoryRouter>
        );
      }

      render(<Harness />);
      const trigger = findSectionTrigger();
      const label = trigger.getAttribute('aria-label');

      fireEvent.mouseEnter(trigger.parentElement);
      expect(screen.getByRole('navigation', { name: `${label} pages` })).toBeInTheDocument();

      fireEvent.click(screen.getByRole('button', { name: 'Open overlay' }));
      expect(screen.getByRole('dialog', { name: 'Test overlay' })).toBeInTheDocument();

      // First Escape closes only the topmost overlay.
      fireEvent.keyDown(document.body, { key: 'Escape' });
      expect(screen.queryByRole('dialog', { name: 'Test overlay' })).toBeNull();
      expect(screen.getByRole('navigation', { name: `${label} pages` })).toBeInTheDocument();

      // Second Escape closes the flyout underneath.
      fireEvent.keyDown(document.body, { key: 'Escape' });
      expect(screen.queryByRole('navigation', { name: `${label} pages` })).toBeNull();
    });
  });

  describe('domain gating, subgroups, and collapsible nested lists', () => {
    it('groups Create into Production, Writing, and Media and keeps nested lists collapsed until expanded or active', () => {
      renderNav('/');
      fireEvent.click(screen.getByRole('button', { name: 'Expand Create' }));

      const nav = screen.getByRole('navigation', { name: 'Primary navigation' });
      expect(within(nav).getByRole('group', { name: 'Production' })).toBeInTheDocument();
      expect(within(nav).getByRole('group', { name: 'Writing' })).toBeInTheDocument();
      expect(within(nav).getByRole('group', { name: 'Media' })).toBeInTheDocument();

      // Nested third-level lists start collapsed.
      expect(within(nav).getByRole('button', { name: 'Expand Media Gen' })).toHaveAttribute('aria-expanded', 'false');
      expect(within(nav).getByRole('button', { name: 'Expand Writers Room' })).toHaveAttribute('aria-expanded', 'false');
      expect(within(nav).getByRole('button', { name: 'Expand Catalog' })).toHaveAttribute('aria-expanded', 'false');
      expect(within(nav).queryByRole('link', { name: 'Generate Video' })).not.toBeInTheDocument();

      // Expanding a nested row reveals its children.
      fireEvent.click(within(nav).getByRole('button', { name: 'Expand Media Gen' }));
      expect(within(nav).getByRole('button', { name: 'Collapse Media Gen' })).toHaveAttribute('aria-expanded', 'true');
      expect(within(nav).getByRole('link', { name: 'Generate Video' })).toBeInTheDocument();
    });

    it('auto-expands a third-level nested list when its route is active', () => {
      renderNav('/media/video');
      const nav = screen.getByRole('navigation', { name: 'Primary navigation' });
      expect(within(nav).getByRole('button', { name: 'Collapse Media Gen' })).toHaveAttribute('aria-expanded', 'true');
      expect(within(nav).getByRole('link', { name: 'Generate Video' })).toHaveAttribute('aria-current', 'page');
      // Sibling nested lists remain collapsed.
      expect(within(nav).getByRole('button', { name: 'Expand Writers Room' })).toHaveAttribute('aria-expanded', 'false');
    });

    it('groups Dev Tools into Developer and Utilities with the five consumer utilities under Utilities', () => {
      renderNav('/');
      fireEvent.click(screen.getByRole('button', { name: 'Expand Dev Tools' }));

      const nav = screen.getByRole('navigation', { name: 'Primary navigation' });
      const developerGroup = within(nav).getByRole('group', { name: 'Developer' });
      const utilitiesGroup = within(nav).getByRole('group', { name: 'Utilities' });

      expect(within(developerGroup).getByRole('link', { name: 'Processes' })).toBeInTheDocument();
      expect(within(developerGroup).getByRole('link', { name: 'History' })).toBeInTheDocument();
      expect(within(developerGroup).getByRole('button', { name: 'Expand History' })).toHaveAttribute('aria-expanded', 'false');

      for (const label of ['Ambient', 'Security Camera', 'Uploads', 'Image Cleaner', 'Video Downloader']) {
        expect(within(utilitiesGroup).getByRole('link', { name: label })).toBeInTheDocument();
      }
    });

    it('shows Manage domains with hidden count and omits the More divider when nav domains are hidden while functional features stay on', () => {
      const visibleDomains = new Set(['create', 'models']);
      // Functional features (including post and health) stay enabled.
      featureMock.isFeatureEnabled.mockImplementation(() => true);
      featureMock.isDomainEnabled.mockImplementation((id) => !id || visibleDomains.has(id));
      featureMock.features = [
        { id: 'post', enabled: true },
        { id: 'health', enabled: true },
      ];

      renderNav('/');
      const nav = screen.getByRole('navigation', { name: 'Primary navigation' });

      const manageLink = within(nav).getByRole('link', { name: /Manage domains/ });
      expect(manageLink).toHaveAttribute('href', '/settings/features');
      expect(manageLink).toHaveTextContent('8 hidden');

      // Core + active mission sections remain visible; hidden domains (including Health & Brain Training) and More divider are hidden.
      expect(within(nav).getByRole('link', { name: 'Dashboard' })).toBeInTheDocument();
      expect(within(nav).getByRole('link', { name: 'Create' })).toBeInTheDocument();
      expect(within(nav).getByRole('link', { name: 'Models' })).toBeInTheDocument();
      expect(within(nav).queryByRole('link', { name: 'Brain' })).not.toBeInTheDocument();
      expect(within(nav).queryByRole('link', { name: 'Dev Tools' })).not.toBeInTheDocument();
      expect(within(nav).queryByRole('link', { name: 'Health' })).not.toBeInTheDocument();
      expect(within(nav).queryByRole('link', { name: 'Brain Training' })).not.toBeInTheDocument();
      expect(within(nav).queryByText('More')).not.toBeInTheDocument();
    });

    it('renders concise hub rows under Identity and nests secondary Digital Twin tabs under Digital Twin', () => {
      renderNav('/');
      fireEvent.click(screen.getByRole('button', { name: 'Expand Identity' }));

      const nav = screen.getByRole('navigation', { name: 'Primary navigation' });
      for (const hub of ['Ask Yourself', 'Character', 'Digital Twin', 'Insights', 'Privacy']) {
        expect(within(nav).getByRole('link', { name: hub })).toBeInTheDocument();
      }
      // Secondary Digital Twin tabs stay collapsed under the Digital Twin hub until expanded.
      expect(within(nav).getByRole('button', { name: 'Expand Digital Twin' })).toHaveAttribute('aria-expanded', 'false');
      expect(within(nav).queryByRole('link', { name: 'Communication Style' })).not.toBeInTheDocument();
      expect(within(nav).queryByRole('link', { name: 'Export & Archive' })).not.toBeInTheDocument();

      fireEvent.click(within(nav).getByRole('button', { name: 'Expand Digital Twin' }));
      expect(within(nav).getByRole('link', { name: 'Communication Style' })).toHaveAttribute('href', '/digital-twin/voice');
      expect(within(nav).getByRole('link', { name: 'Export & Archive' })).toHaveAttribute('href', '/digital-twin/export');
    });
  });
});
