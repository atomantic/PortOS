import { describe, it, expect, vi } from 'vitest';
import { render, screen, fireEvent, within } from '@testing-library/react';
import Drawer from './Drawer';
import Modal from './ui/Modal';
import TabPills from './ui/TabPills';

const TABS = [
  { id: 'general', label: 'General' },
  { id: 'ports', label: 'Ports & TLS' },
  { id: 'jira', label: 'JIRA' },
];

describe('Drawer', () => {
  it('renders nothing when closed', () => {
    const { container } = render(<Drawer open={false} onClose={() => {}} title="X">body</Drawer>);
    expect(container).toBeEmptyDOMElement();
  });

  it('renders title, children and an accessible dialog when open', () => {
    render(<Drawer open onClose={() => {}} title="Edit App"><p>form body</p></Drawer>);
    const dialog = screen.getByRole('dialog');
    expect(dialog).toHaveAttribute('aria-modal', 'true');
    expect(dialog).toHaveAttribute('aria-label', 'Edit App');
    expect(screen.getByText('form body')).toBeInTheDocument();
  });

  it('renders an optional subtitle as a second header line', () => {
    render(<Drawer open onClose={() => {}} title="Sync Details" subtitle="My Collection">b</Drawer>);
    // subtitle is a header concern (not smuggled into the scrollable body)
    expect(screen.getByText('My Collection')).toBeInTheDocument();
    // aria-label still reflects only the title, not the subtitle
    expect(screen.getByRole('dialog')).toHaveAttribute('aria-label', 'Sync Details');
  });

  it('omits the subtitle line when none is provided', () => {
    render(<Drawer open onClose={() => {}} title="X">b</Drawer>);
    // header holds only the title (an <h2>), no stray <p>
    expect(screen.getByRole('heading', { name: 'X' })).toBeInTheDocument();
  });

  describe('size variants (back-compat)', () => {
    it('defaults to the original sm (~520px) width', () => {
      render(<Drawer open onClose={() => {}} title="X">b</Drawer>);
      expect(screen.getByRole('dialog').className).toContain('sm:w-[520px]');
    });

    it('applies wider brackets for lg/xl', () => {
      const { rerender } = render(<Drawer open onClose={() => {}} title="X" size="lg">b</Drawer>);
      expect(screen.getByRole('dialog').className).toContain('lg:w-[880px]');
      rerender(<Drawer open onClose={() => {}} title="X" size="xl">b</Drawer>);
      expect(screen.getByRole('dialog').className).toContain('xl:w-[1100px]');
    });

    it('honors an explicit widthClass escape hatch over size', () => {
      render(<Drawer open onClose={() => {}} title="X" size="lg" widthClass="sm:w-[640px]">b</Drawer>);
      const cls = screen.getByRole('dialog').className;
      expect(cls).toContain('sm:w-[640px]');
      expect(cls).not.toContain('lg:w-[880px]');
    });
  });

  describe('close behavior', () => {
    it('closes on backdrop click and Esc by default', () => {
      const onClose = vi.fn();
      render(<Drawer open onClose={onClose} title="X">b</Drawer>);
      fireEvent.click(screen.getByRole('dialog').previousElementSibling);
      fireEvent.keyDown(window, { key: 'Escape' });
      expect(onClose).toHaveBeenCalledTimes(2);
    });

    it('opts out of Esc and backdrop dismissal for long-lived forms', () => {
      const onClose = vi.fn();
      render(<Drawer open onClose={onClose} title="X" closeOnEsc={false} closeOnBackdrop={false}>b</Drawer>);
      fireEvent.click(screen.getByRole('dialog').previousElementSibling);
      fireEvent.keyDown(window, { key: 'Escape' });
      expect(onClose).not.toHaveBeenCalled();
    });

    it('leaves the drawer open when an inner widget consumed Escape via preventDefault()', () => {
      // EntityCombobox / native <select> close their own popover on Esc and
      // call preventDefault(); the drawer (and the form it holds) must survive.
      const onClose = vi.fn();
      render(
        <Drawer open onClose={onClose} title="X">
          <input aria-label="popover" onKeyDown={(e) => { if (e.key === 'Escape') e.preventDefault(); }} />
          <input aria-label="plain" />
        </Drawer>
      );
      fireEvent.keyDown(screen.getByLabelText('popover'), { key: 'Escape' });
      expect(onClose).not.toHaveBeenCalled();
      // A plain Escape from a field that doesn't own the key still closes.
      fireEvent.keyDown(screen.getByLabelText('plain'), { key: 'Escape' });
      expect(onClose).toHaveBeenCalledTimes(1);
    });

    it('shares the Esc stack with Modal so nested surfaces close innermost-first', () => {
      const closeDrawer = vi.fn();
      const closeModal = vi.fn();
      // The confirm modal opens from inside the already-open drawer, as a
      // user action would — it lands on top of the stack.
      const tree = (modalOpen) => (
        <Drawer open onClose={closeDrawer} title="X">
          <Modal open={modalOpen} onClose={closeModal} ariaLabel="confirm"><p>sure?</p></Modal>
        </Drawer>
      );
      const { rerender } = render(tree(false));
      rerender(tree(true));
      fireEvent.keyDown(window, { key: 'Escape' });
      expect(closeModal).toHaveBeenCalledTimes(1);
      expect(closeDrawer).not.toHaveBeenCalled();

      rerender(tree(false));
      fireEvent.keyDown(window, { key: 'Escape' });
      expect(closeDrawer).toHaveBeenCalledTimes(1);
      expect(closeModal).toHaveBeenCalledTimes(1);
    });

    it('absorbs Escape at a closeOnEsc=false drawer instead of dismissing the layer beneath', () => {
      const closeDrawer = vi.fn();
      const closeModal = vi.fn();
      render(
        <>
          <Modal open onClose={closeModal} ariaLabel="base"><p>base</p></Modal>
          <Drawer open onClose={closeDrawer} title="X" closeOnEsc={false}>b</Drawer>
        </>
      );
      fireEvent.keyDown(window, { key: 'Escape' });
      expect(closeDrawer).not.toHaveBeenCalled();
      expect(closeModal).not.toHaveBeenCalled();
    });

    it('fires onClose from the header close button', () => {
      const onClose = vi.fn();
      render(<Drawer open onClose={onClose} title="X">b</Drawer>);
      fireEvent.click(screen.getByRole('button', { name: 'Close X' }));
      expect(onClose).toHaveBeenCalledTimes(1);
    });
  });

  describe('Tab focus trap', () => {
    it('recaptures Shift+Tab when removing a focused drawer control', () => {
      const drawer = (showControl) => (
        <Drawer open onClose={() => {}} title="Settings">
          {showControl && <button>Temporary</button>}
          <button>Save</button>
        </Drawer>
      );
      const { rerender } = render(drawer(true));
      screen.getByRole('button', { name: 'Temporary' }).focus();
      rerender(drawer(false));
      expect(document.activeElement).toBe(document.body);

      expect(fireEvent.keyDown(document.body, { key: 'Tab', shiftKey: true })).toBe(false);
      expect(document.activeElement).toBe(screen.getByRole('button', { name: 'Save' }));
    });

    it.each([false, true])('gives Tab to the nested portaled Modal (initially open: %s)', (initiallyOpen) => {
      const tree = (modalOpen) => (
        <Drawer open onClose={() => {}} title="Settings">
          <button>Outer save</button>
          <Modal open={modalOpen} usePortal ariaLabel="Confirm">
            <button>Confirm cancel</button>
            <button>Confirm save</button>
          </Modal>
        </Drawer>
      );
      const { rerender } = render(tree(initiallyOpen));
      if (!initiallyOpen) rerender(tree(true));
      const first = screen.getByRole('button', { name: 'Confirm cancel' });
      const last = screen.getByRole('button', { name: 'Confirm save' });
      expect(document.activeElement).toBe(first);
      first.blur();

      expect(fireEvent.keyDown(document.body, { key: 'Tab', shiftKey: true })).toBe(false);
      expect(document.activeElement).toBe(last);
      expect(fireEvent.keyDown(last, { key: 'Tab' })).toBe(false);
      expect(document.activeElement).toBe(first);

      rerender(tree(false));
      document.activeElement.blur();
      expect(fireEvent.keyDown(document.body, { key: 'Tab', shiftKey: true })).toBe(false);
      expect(document.activeElement).toBe(screen.getByRole('button', { name: 'Outer save' }));
    });
  });

  describe('tabbed layout', () => {
    it('renders no tablist when tabs are omitted', () => {
      render(<Drawer open onClose={() => {}} title="X">b</Drawer>);
      expect(screen.queryByRole('tablist')).not.toBeInTheDocument();
      expect(screen.getByText('b').closest('[role="tabpanel"]')).toBeNull();
    });

    it('renders a tablist and a labelled tabpanel when tabs are provided (uncontrolled)', () => {
      render(<Drawer open onClose={() => {}} title="Edit App" tabs={TABS}><div>panel body</div></Drawer>);
      expect(screen.getByRole('tablist')).toBeInTheDocument();
      const panel = screen.getByRole('tabpanel', { name: 'General' });
      expect(within(panel).getByText('panel body')).toBeInTheDocument();
      expect(screen.getByRole('tab', { name: 'General', selected: true })).toHaveAttribute('aria-controls', panel.id);
    });

    it('keeps overlapping page and drawer tabs and mobile selects uniquely associated', () => {
      const { container } = render(
        <>
          <TabPills tabs={TABS} activeTab="general" onChange={() => {}} controlsIdPrefix="page-panel" />
          <div id="page-panel-general" role="tabpanel" aria-labelledby="page-panel-tab-general">page body</div>
          <Drawer open onClose={() => {}} title="Settings" tabs={TABS}>drawer body</Drawer>
        </>,
      );

      // The modal makes the background inert, but its IDs are still in the document.
      const dialog = screen.getByRole('dialog');
      const ids = Array.from(document.body.querySelectorAll('[id]'), (node) => node.id);
      expect(new Set(ids).size).toBe(ids.length);
      const drawerTab = within(dialog).getByRole('tab', { name: 'General' });
      const drawerPanel = within(dialog).getByRole('tabpanel', { name: 'General' });
      expect(drawerTab).toHaveAttribute('aria-controls', drawerPanel.id);
      const pageTab = container.querySelector('[role="tab"][aria-selected="true"]');
      expect(pageTab).toHaveAttribute('aria-controls', 'page-panel-general');
    });

    it('gives each open drawer its own uniquely associated tabs and panels', () => {
      render(
        <>
          <Drawer open onClose={() => {}} title="First" tabs={TABS}>first body</Drawer>
          <Drawer open onClose={() => {}} title="Second" tabs={TABS}>second body</Drawer>
        </>,
      );
      const [first, second] = screen.getAllByRole('tab', { name: 'General', hidden: true });
      expect(first.id).not.toBe(second.id);
      expect(first.getAttribute('aria-controls')).not.toBe(second.getAttribute('aria-controls'));
      expect(screen.queryByRole('combobox', { hidden: true })).toBeNull();
    });

    it('switches tabs internally when uncontrolled', () => {
      render(<Drawer open onClose={() => {}} title="X" tabs={TABS}>body</Drawer>);
      fireEvent.click(screen.getByRole('tab', { name: 'JIRA' }));
      expect(screen.getByRole('tabpanel', { name: 'JIRA' })).toBeInTheDocument();
    });

    it('renders visible labeled tabs for tabbed drawers without a mobile <select> fallback', () => {
      render(<Drawer open onClose={() => {}} title="X" tabs={TABS} activeTab="ports" onTabChange={() => {}}>body</Drawer>);
      expect(screen.queryByRole('combobox')).toBeNull();
      const portsTab = screen.getByRole('tab', { name: 'Ports & TLS', selected: true });
      expect(within(portsTab).getByText('Ports & TLS')).not.toHaveClass('max-sm:sr-only');
      expect(within(screen.getByRole('tab', { name: 'General' })).getByText('General')).not.toHaveClass('max-sm:sr-only');
    });

    it('is controllable via activeTab + onTabChange', () => {
      const onTabChange = vi.fn();
      const { rerender } = render(
        <Drawer open onClose={() => {}} title="X" tabs={TABS} activeTab="ports" onTabChange={onTabChange}>body</Drawer>
      );
      expect(screen.getByRole('tabpanel', { name: 'Ports & TLS' })).toBeInTheDocument();
      fireEvent.click(screen.getByRole('tab', { name: 'JIRA' }));
      expect(onTabChange).toHaveBeenCalledWith('jira');
      // controlled: nothing changes until the parent updates activeTab
      expect(screen.getByRole('tabpanel', { name: 'Ports & TLS' })).toBeInTheDocument();
      rerender(<Drawer open onClose={() => {}} title="X" tabs={TABS} activeTab="jira" onTabChange={onTabChange}>body</Drawer>);
      expect(screen.getByRole('tabpanel', { name: 'JIRA' })).toBeInTheDocument();
    });

    it('applies bodyClassName to the scroll region for multi-column layouts', () => {
      render(<Drawer open onClose={() => {}} title="X" tabs={TABS} bodyClassName="lg:grid lg:grid-cols-2">body</Drawer>);
      expect(screen.getByRole('tabpanel').className).toContain('lg:grid-cols-2');
    });
  });

  describe('portaled overlay', () => {
    // A `backdrop-filter` ancestor becomes the containing block for
    // position:fixed descendants. On the "glass" themes index.css gives every
    // bordered/rounded `.bg-port-card` a backdrop-filter, so an inline drawer
    // nested under such a card was sized to the card, not the viewport.
    const renderInGlassCard = (props = {}) => render(
      <div style={{ backdropFilter: 'blur(22px)' }} data-testid="glass-card">
        <Drawer open onClose={() => {}} title="Edit App" {...props}><p>form body</p></Drawer>
      </div>
    );

    it('portals both the backdrop and the panel out of a backdrop-filter ancestor', () => {
      const { container } = renderInGlassCard();

      const glassCard = screen.getByTestId('glass-card');
      const dialog = screen.getByRole('dialog');
      const backdrop = screen.getByRole('dialog').previousElementSibling;

      expect(glassCard.contains(dialog)).toBe(false);
      // The backdrop is the trapped element the bug is named for — it must
      // escape too, or it renders as a card-sized scrim instead of covering
      // the viewport. Assert it EXISTS first: `Node.contains(null)` is `false`,
      // so the escape assertion below would pass vacuously if the backdrop were
      // dropped altogether.
      expect(backdrop).not.toBeNull();
      expect(glassCard.contains(backdrop)).toBe(false);
      expect(container.querySelector('[role="dialog"]')).toBeNull();
      expect(container.querySelector('[aria-hidden="true"]')).toBeNull();
      // The glass card keeps only its own (empty) subtree.
      expect(glassCard).toBeEmptyDOMElement();
    });

    it('keeps backdrop + Esc dismissal working through the portal', () => {
      const onClose = vi.fn();
      render(
        <div style={{ backdropFilter: 'blur(22px)' }}>
          <Drawer open onClose={onClose} title="X">b</Drawer>
        </div>
      );
      fireEvent.click(screen.getByRole('dialog').previousElementSibling);
      fireEvent.keyDown(window, { key: 'Escape' });
      expect(onClose).toHaveBeenCalledTimes(2);
    });

    it('portals straight into <body> with no wrapper element', () => {
      renderInGlassCard();
      // One fixed layer under <body> holds backdrop and panel, like Modal.
      const layer = screen.getByRole('dialog').parentElement;
      expect(layer.parentElement).toBe(document.body);
      const backdrop = screen.getByRole('dialog').previousElementSibling;
      expect(backdrop.parentElement).toBe(layer);
      expect(backdrop).toHaveAttribute('aria-hidden', 'true');
      expect(backdrop).not.toHaveAttribute('inert');
    });
  });

  describe('nesting and async tabs (#23830)', () => {
    it('paints a nested drawer layer in one z-50 container and contains clicks', () => {
      const parentClick = vi.fn();
      const onClose = vi.fn();
      render(
        // biome-ignore lint/a11y/useKeyWithClickEvents: probe for portal click leakage
        <div onClick={parentClick}>
          <Drawer open onClose={onClose} title="Inner" closeOnBackdrop={false}>b</Drawer>
        </div>
      );
      const dialog = screen.getByRole('dialog');
      expect(dialog.parentElement.className).toContain('z-50');
      fireEvent.click(dialog.previousElementSibling);
      fireEvent.click(dialog);
      expect(parentClick).not.toHaveBeenCalled();
      expect(onClose).not.toHaveBeenCalled();
    });

    it('selects the first tab when tabs arrive after mount', () => {
      const { rerender } = render(<Drawer open onClose={() => {}} title="X" tabs={null}>b</Drawer>);
      rerender(<Drawer open onClose={() => {}} title="X" tabs={TABS}>b</Drawer>);
      const panel = screen.getByRole('tabpanel');
      expect(panel.id).not.toContain('undefined');
      expect(panel.getAttribute('aria-labelledby')).not.toContain('undefined');
    });
  });
});

describe('Drawer close button name', () => {
  it('names the close button after a string title when closeLabel is not passed', () => {
    render(<Drawer open onClose={() => {}} title="Sync Details">b</Drawer>);
    expect(screen.getByRole('button', { name: 'Close Sync Details' })).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Close settings' })).toBeNull();
  });

  it('keeps an explicit closeLabel', () => {
    render(<Drawer open onClose={() => {}} title="Sync Details" closeLabel="Close sync details">b</Drawer>);
    expect(screen.getByRole('button', { name: 'Close sync details' })).toBeInTheDocument();
  });

  it('falls back to a bare Close when the title is not a string', () => {
    render(<Drawer open onClose={() => {}} title={<span>Shot <em>editor</em></span>}>b</Drawer>);
    expect(screen.getByRole('button', { name: 'Close' })).toBeInTheDocument();
  });
});
