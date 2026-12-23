import { describe, it, expect, afterEach } from 'vitest';
import { useRef } from 'react';
import { createPortal } from 'react-dom';
import { act, render, screen, fireEvent, cleanup, waitFor, within } from '@testing-library/react';

import useFocusTrap, { useFocusTrapPortalRef } from './useFocusTrap.js';
import { noPointerFocusSurfaceProps, passPointerFocusProps } from '../lib/a11yKeyboard.js';
import Modal from '../components/ui/Modal.jsx';
import OverflowMenu from '../components/ui/OverflowMenu.jsx';
import toast, { Toaster } from '../components/ui/Toast.jsx';

afterEach(cleanup);

function Dialog({ active }) {
  const ref = useRef(null);
  useFocusTrap(active, ref);
  return (
    <div ref={ref} data-testid="dialog">
      <button>first</button>
      <button>middle</button>
      <button>last</button>
    </div>
  );
}

// A dialog whose keyboard belongs to its CONTENT, not to its first button — so
// it aims initial focus at a non-tabbable header (RapidReaderModal's shape).
function HeaderFocusDialog() {
  const ref = useRef(null);
  const headerRef = useRef(null);
  useFocusTrap(true, ref, { initialFocusRef: headerRef });
  return (
    <div ref={ref} data-testid="dialog">
      <div ref={headerRef} tabIndex={-1} data-testid="header">
        <button>first</button>
      </div>
      <button>middle</button>
      <button>last</button>
    </div>
  );
}

// Initial focus aimed at an ordinary TABBABLE input (a capture box) followed by
// a button — the CmdK capture shape.
function InputFocusDialog() {
  const ref = useRef(null);
  const inputRef = useRef(null);
  useFocusTrap(true, ref, { initialFocusRef: inputRef });
  return (
    <div ref={ref} data-testid="dialog">
      <input ref={inputRef} aria-label="thought" />
      <button>capture</button>
    </div>
  );
}

function NegativeTabIndexDialog() {
  const ref = useRef(null);
  useFocusTrap(true, ref);
  return (
    <div ref={ref} data-testid="dialog">
      <button>first</button>
      <button tabIndex={-1}>virtual option</button>
      <button>last</button>
    </div>
  );
}

function Harness({ active }) {
  return (
    <>
      <button data-testid="opener">opener</button>
      {active && <Dialog active={active} />}
    </>
  );
}

describe('useFocusTrap', () => {
  it('isolates the app and late body siblings while keeping toast announcements available', async () => {
    const { container, rerender } = render(<button>Open dialog</button>);
    container.id = 'root';
    const opener = screen.getByRole('button', { name: 'Open dialog' });
    opener.focus();
    const view = open => (
      <>
        <button>Open dialog</button>
        {createPortal(<Toaster />, document.body)}
        <Modal open={open} ariaLabel="Single dialog"><button>Dismiss dialog</button></Modal>
      </>
    );
    rerender(view(true));
    expect(container).toHaveAttribute('inert');
    expect(container).toHaveAttribute('aria-hidden', 'true');
    expect(screen.getByRole('dialog', { name: 'Single dialog' })).toContainElement(document.activeElement);
    act(() => toast('Dialog notification', { id: 'focus-trap-test' }));
    try {
      expect(await screen.findByRole('status')).toHaveTextContent('Dialog notification');
      const lateSibling = render(<button>Late background</button>).container;
      await waitFor(() => expect(lateSibling).toHaveAttribute('inert'));
      expect(lateSibling).toHaveAttribute('aria-hidden', 'true');

      rerender(view(false));
      expect(container).not.toHaveAttribute('inert');
      expect(container).not.toHaveAttribute('aria-hidden');
      expect(lateSibling).not.toHaveAttribute('inert');
      expect(lateSibling).not.toHaveAttribute('aria-hidden');
      expect(document.activeElement).toBe(opener);
    } finally {
      act(() => toast.dismiss('focus-trap-test'));
    }
  });

  it.each([false, true])('restores the parent of a nested portaled modal (initially open: %s)', initiallyOpen => {
    const view = innerOpen => (
      <Modal open ariaLabel="Outer dialog">
        <button>Open inner</button>
        <Modal open={innerOpen} ariaLabel="Inner dialog"><button>Inner action</button></Modal>
      </Modal>
    );
    const { container, rerender } = render(view(initiallyOpen));
    const outer = screen.getByText('Open inner').closest('[role="dialog"]');
    if (!initiallyOpen) rerender(view(true));

    expect(outer.parentElement).toHaveAttribute('inert');
    expect(outer.parentElement).toHaveAttribute('aria-hidden', 'true');
    expect(screen.getByRole('dialog', { name: 'Inner dialog' })).toContainElement(document.activeElement);

    rerender(view(false));
    expect(outer.parentElement).not.toHaveAttribute('inert');
    expect(outer.parentElement).not.toHaveAttribute('aria-hidden');
    expect(container).toHaveAttribute('inert');
    expect(document.activeElement).toBe(within(outer).getByRole('button', { name: 'Open inner' }));
  });

  it('preserves existing attributes when a lower stacked modal closes first', () => {
    const background = render(<p>Background</p>).container;
    background.setAttribute('inert', 'existing');
    background.setAttribute('aria-hidden', 'false');
    const view = (lower, upper) => (
      <>
        <Modal open={lower} ariaLabel="Lower dialog"><button>Lower action</button></Modal>
        <Modal open={upper} ariaLabel="Upper dialog"><button>Upper action</button></Modal>
      </>
    );
    const { rerender } = render(view(true, false));
    const lowerPortal = screen.getByRole('dialog', { name: 'Lower dialog' }).parentElement;
    rerender(view(true, true));
    expect(lowerPortal).toHaveAttribute('inert');
    expect(lowerPortal).toHaveAttribute('aria-hidden', 'true');
    expect(background).toHaveAttribute('aria-hidden', 'true');

    rerender(view(false, true));
    expect(lowerPortal).not.toHaveAttribute('inert');
    expect(lowerPortal).not.toHaveAttribute('aria-hidden');
    expect(background).toHaveAttribute('aria-hidden', 'true');
    expect(screen.getByRole('dialog', { name: 'Upper dialog' })).toContainElement(document.activeElement);

    rerender(view(false, false));
    expect(background).toHaveAttribute('inert', 'existing');
    expect(background).toHaveAttribute('aria-hidden', 'false');
  });

  it('keeps a portaled menu available only while its owning modal is on top', () => {
    const view = upper => (
      <>
        <Modal open ariaLabel="Menu dialog">
          <OverflowMenu label="Actions" items={[{ id: 'action', label: 'Do action' }]} />
        </Modal>
        <Modal open={upper} ariaLabel="Upper dialog"><button>Upper action</button></Modal>
      </>
    );
    const { rerender } = render(view(false));
    fireEvent.click(screen.getByRole('button', { name: 'Actions' }));
    const menu = screen.getByRole('menu', { name: 'Actions' });
    expect(menu.parentElement).toBe(document.body);
    expect(menu).not.toHaveAttribute('inert');

    rerender(view(true));
    expect(menu).toHaveAttribute('inert');
    expect(menu).toHaveAttribute('aria-hidden', 'true');
    rerender(view(false));
    expect(screen.getByRole('menu', { name: 'Actions' })).toBe(menu);
    expect(menu).not.toHaveAttribute('inert');
  });

  it('moves focus to the first focusable element on activation', () => {
    render(<Dialog active />);
    expect(document.activeElement).toBe(screen.getByText('first'));
  });

  it('honors a Tab handled by a focused child before the document trap', () => {
    function DialogWithOwnedKey() {
      const ref = useRef(null);
      useFocusTrap(true, ref);
      return (
        <div ref={ref}>
          <button>First</button>
          <button onKeyDown={event => event.preventDefault()}>Owns Tab</button>
        </div>
      );
    }
    render(<DialogWithOwnedKey />);
    const child = screen.getByRole('button', { name: 'Owns Tab' });
    child.focus();

    expect(fireEvent.keyDown(child, { key: 'Tab' })).toBe(false);
    expect(document.activeElement).toBe(child);
  });

  it('isolates background siblings by default without passing isolateBackground', () => {
    const { rerender } = render(
      <>
        <button data-testid="bg-btn">Background action</button>
        <Dialog active={false} />
      </>,
    );
    const bg = screen.getByTestId('bg-btn');
    bg.focus();
    expect(bg).not.toHaveAttribute('inert');
    expect(bg).not.toHaveAttribute('aria-hidden');

    rerender(
      <>
        <button data-testid="bg-btn">Background action</button>
        <Dialog active />
      </>,
    );
    expect(bg).toHaveAttribute('inert');
    expect(bg).toHaveAttribute('aria-hidden', 'true');
    expect(document.activeElement).toBe(screen.getByText('first'));

    rerender(
      <>
        <button data-testid="bg-btn">Background action</button>
        <Dialog active={false} />
      </>,
    );
    expect(bg).not.toHaveAttribute('inert');
    expect(bg).not.toHaveAttribute('aria-hidden');
    expect(document.activeElement).toBe(bg);
  });

  it('isolates ancestor siblings up to document.body for in-tree overlays while preserving Toaster and anchored backdrops', async () => {
    function InTreeOverlay({ open, upperOpen = false }) {
      const panelRef = useRef(null);
      const backdropRef = useFocusTrapPortalRef(panelRef);
      useFocusTrap(open, panelRef);
      return (
        <div id="root-shell">
          <header data-testid="app-header"><button>Header</button></header>
          <div data-testid="workspace">
            <aside data-testid="sidebar"><button>Nav</button></aside>
            <div data-testid="stage">
              <div data-testid="canvas" aria-hidden="false"><button>Canvas</button></div>
              {open && (
                <>
                  <div ref={backdropRef} data-testid="scrim" aria-hidden="true" />
                  <section ref={panelRef} role="dialog" aria-modal="true" aria-label="In-tree panel">
                    <button>Panel action</button>
                  </section>
                </>
              )}
            </div>
          </div>
          {createPortal(<Toaster />, document.body)}
          <Modal open={upperOpen} ariaLabel="Upper modal"><button>Upper action</button></Modal>
        </div>
      );
    }

    const bodySibling = render(<div data-testid="body-sibling">Body sibling</div>).container;
    const { container, rerender } = render(<InTreeOverlay open={false} />);
    const header = screen.getByTestId('app-header');
    const sidebar = screen.getByTestId('sidebar');
    const canvas = screen.getByTestId('canvas');
    canvas.setAttribute('inert', 'keep-inert');
    expect(canvas).toHaveAttribute('inert', 'keep-inert');
    expect(canvas).toHaveAttribute('aria-hidden', 'false');

    rerender(<InTreeOverlay open />);
    expect(header).toHaveAttribute('inert');
    expect(header).toHaveAttribute('aria-hidden', 'true');
    expect(sidebar).toHaveAttribute('inert');
    expect(sidebar).toHaveAttribute('aria-hidden', 'true');
    expect(canvas).toHaveAttribute('inert');
    expect(canvas).toHaveAttribute('aria-hidden', 'true');
    expect(bodySibling).toHaveAttribute('inert');
    expect(bodySibling).toHaveAttribute('aria-hidden', 'true');
    expect(screen.getByTestId('scrim')).not.toHaveAttribute('inert');
    expect(screen.getByRole('dialog', { name: 'In-tree panel' })).toContainElement(document.activeElement);

    act(() => toast('In-tree toast', { id: 'in-tree-toast' }));
    try {
      expect(await screen.findByRole('status')).toHaveTextContent('In-tree toast');

      // A portaled modal on top isolates the entire #root container and unwinds cleanly.
      rerender(<InTreeOverlay open upperOpen />);
      expect(container).toHaveAttribute('inert');
      expect(container).toHaveAttribute('aria-hidden', 'true');
      expect(screen.getByRole('dialog', { name: 'Upper modal' })).toContainElement(document.activeElement);

      rerender(<InTreeOverlay open upperOpen={false} />);
      expect(container).not.toHaveAttribute('inert');
      expect(container).not.toHaveAttribute('aria-hidden');
      expect(header).toHaveAttribute('inert');
      expect(sidebar).toHaveAttribute('inert');
      expect(screen.getByTestId('scrim')).not.toHaveAttribute('inert');

      // Closing the in-tree overlay restores pre-existing attributes exactly.
      rerender(<InTreeOverlay open={false} upperOpen={false} />);
      expect(header).not.toHaveAttribute('inert');
      expect(header).not.toHaveAttribute('aria-hidden');
      expect(sidebar).not.toHaveAttribute('inert');
      expect(sidebar).not.toHaveAttribute('aria-hidden');
      expect(bodySibling).not.toHaveAttribute('inert');
      expect(bodySibling).not.toHaveAttribute('aria-hidden');
      expect(canvas).toHaveAttribute('inert', 'keep-inert');
      expect(canvas).toHaveAttribute('aria-hidden', 'false');
    } finally {
      act(() => toast.dismiss('in-tree-toast'));
    }
  });

  it('skips background isolation when isolateBackground is explicitly false', () => {
    function NonModalPopover() {
      const ref = useRef(null);
      useFocusTrap(true, ref, { isolateBackground: false });
      return (
        <div ref={ref} role="dialog" aria-label="Non-modal">
          <button>Popover button</button>
        </div>
      );
    }
    render(
      <>
        <button data-testid="bg">Still interactive</button>
        <NonModalPopover />
      </>,
    );
    const bg = screen.getByTestId('bg');
    expect(bg).not.toHaveAttribute('inert');
    expect(bg).not.toHaveAttribute('aria-hidden');
    expect(document.activeElement).toBe(screen.getByRole('button', { name: 'Popover button' }));
  });

  it.each(['menu', 'tooltip'])('yields to a portaled %s outside the trapped container', role => {
    function DialogWithPortaledLayer() {
      const ref = useRef(null);
      const layerRef = useFocusTrapPortalRef(ref);
      useFocusTrap(true, ref);
      return (
        <>
          <div ref={ref} data-testid="dialog">
            <button>first</button>
            <button>last</button>
          </div>
          {createPortal(<div ref={layerRef} role={role} tabIndex={-1} />, document.body)}
        </>
      );
    }
    render(<DialogWithPortaledLayer />);
    const layer = screen.getByRole(role);
    layer.focus();

    expect(fireEvent.keyDown(layer, { key: 'Tab' })).toBe(true);
    expect(document.activeElement).toBe(layer);
  });

  describe('with an initialFocusRef aimed outside the tab order', () => {
    it('honours the requested target instead of the first focusable', () => {
      render(<HeaderFocusDialog />);
      expect(document.activeElement).toBe(screen.getByTestId('header'));
    });

    // The target is tabIndex=-1, so it is not IN the focusable list — without
    // steering, Shift+Tab from it fell through to the browser and walked
    // straight out of the modal (WCAG 2.1.2).
    it('keeps Shift+Tab inside the dialog, wrapping to the last control', () => {
      render(<HeaderFocusDialog />);
      fireEvent.keyDown(screen.getByTestId('dialog'), { key: 'Tab', shiftKey: true });
      expect(document.activeElement).toBe(screen.getByText('last'));
    });

    it('sends a forward Tab to the first control', () => {
      render(<HeaderFocusDialog />);
      fireEvent.keyDown(screen.getByTestId('dialog'), { key: 'Tab' });
      expect(document.activeElement).toBe(screen.getByText('first'));
    });
  });

  describe('with an initialFocusRef aimed at a tabbable input', () => {
    it('lets forward Tab reach the next control', () => {
      render(<InputFocusDialog />);
      expect(document.activeElement).toBe(screen.getByLabelText('thought'));
      const dialog = screen.getByTestId('dialog');
      expect(fireEvent.keyDown(dialog, { key: 'Tab' })).toBe(true); // not prevented → browser advances
      screen.getByText('capture').focus();
      fireEvent.keyDown(dialog, { key: 'Tab' });
      expect(document.activeElement).toBe(screen.getByLabelText('thought'));
    });

    it('wraps Shift+Tab from the first control to the last', () => {
      render(<InputFocusDialog />);
      fireEvent.keyDown(screen.getByTestId('dialog'), { key: 'Tab', shiftKey: true });
      expect(document.activeElement).toBe(screen.getByText('capture'));
    });
  });

  // A surface that owns a key refuses pointer focus for its buttons, so a HUD
  // button that opens a dialog never becomes document.activeElement. Restoring
  // to <body> on close would strand the keyboard user (WCAG 2.4.3).
  it('restores focus to a clicked opener whose pointer focus was suppressed', () => {
    function PointerHarness({ active }) {
      return (
        <div {...noPointerFocusSurfaceProps}>
          <button data-testid="opener">opener</button>
          {active && <Dialog active={active} />}
        </div>
      );
    }
    const { rerender } = render(<PointerHarness active={false} />);
    const opener = screen.getByTestId('opener');

    // The surface cancels the mousedown, so the opener never takes focus.
    fireEvent.mouseDown(opener);
    expect(document.activeElement).not.toBe(opener);

    rerender(<PointerHarness active />);
    expect(document.activeElement).toBe(screen.getByText('first'));

    rerender(<PointerHarness active={false} />);
    expect(document.activeElement).toBe(opener);
  });

  it('gives the keys back to a workspace after its opener was clicked, and to the opener after a key press', () => {
    function Workspace({ active }) {
      return (
        <div {...passPointerFocusProps}>
          <button data-testid="opener">opener</button>
          {active && <Dialog active={active} />}
        </div>
      );
    }
    const { rerender } = render(<Workspace active={false} />);
    const opener = screen.getByTestId('opener');
    const openAndClose = () => {
      rerender(<Workspace active />);
      expect(document.activeElement).toBe(screen.getByText('first'));
      rerender(<Workspace active={false} />);
    };
    fireEvent.mouseDown(opener);
    openAndClose();
    expect(document.activeElement).toBe(document.body);

    opener.focus();
    openAndClose();
    expect(document.activeElement).toBe(opener);
  });

  it('wraps focus from the last element to the first on Tab', () => {
    render(<Dialog active />);
    const last = screen.getByText('last');
    last.focus();
    fireEvent.keyDown(screen.getByTestId('dialog'), { key: 'Tab' });
    expect(document.activeElement).toBe(screen.getByText('first'));
  });

  it('wraps focus from the first element to the last on Shift+Tab', () => {
    render(<Dialog active />);
    const first = screen.getByText('first');
    first.focus();
    fireEvent.keyDown(screen.getByTestId('dialog'), { key: 'Tab', shiftKey: true });
    expect(document.activeElement).toBe(screen.getByText('last'));
  });

  it('excludes tabindex=-1 controls when finding Tab wrap boundaries', () => {
    render(<NegativeTabIndexDialog />);
    screen.getByText('first').focus();
    fireEvent.keyDown(screen.getByTestId('dialog'), { key: 'Tab', shiftKey: true });
    expect(document.activeElement).toBe(screen.getByText('last'));
  });

  it('restores focus to the previously-focused element on deactivation', () => {
    const opener = document.createElement('button');
    document.body.appendChild(opener);
    opener.focus();
    expect(document.activeElement).toBe(opener);

    const { rerender } = render(<Harness active />);
    // Focus moved into the dialog.
    expect(document.activeElement).toBe(screen.getByText('first'));

    rerender(<Harness active={false} />);
    // Focus returns to the opener.
    expect(document.activeElement).toBe(opener);
    opener.remove();
  });

  it('respects a child autoFocus instead of moving to the first focusable', () => {
    function AutoFocusDialog({ active }) {
      const ref = useRef(null);
      useFocusTrap(active, ref);
      return (
        <div ref={ref} data-testid="dialog">
          <button>close</button>
          <input data-testid="field" autoFocus />
        </div>
      );
    }
    render(<AutoFocusDialog active />);
    // React applies the input's autoFocus during commit; the trap must not
    // yank focus to the leading close button.
    expect(document.activeElement).toBe(screen.getByTestId('field'));
  });

  it('restores focus to the opener even when a child auto-focuses', () => {
    function AutoFocusDialog() {
      const ref = useRef(null);
      useFocusTrap(true, ref);
      return (
        <div ref={ref}>
          <input data-testid="field" autoFocus />
        </div>
      );
    }
    function AutoHarness({ active }) {
      return (
        <>
          <button data-testid="opener">opener</button>
          {active && <AutoFocusDialog />}
        </>
      );
    }
    const { rerender } = render(<AutoHarness active={false} />);
    screen.getByTestId('opener').focus();
    expect(document.activeElement).toBe(screen.getByTestId('opener'));

    rerender(<AutoHarness active />);
    expect(document.activeElement).toBe(screen.getByTestId('field'));

    rerender(<AutoHarness active={false} />);
    // The pre-open element was captured at render time (before the child's
    // autoFocus fired), so focus returns to the opener, not the input.
    expect(document.activeElement).toBe(screen.getByTestId('opener'));
  });

  it('focuses the container itself when there is nothing focusable inside', () => {
    function Empty() {
      const ref = useRef(null);
      useFocusTrap(true, ref);
      return <div ref={ref} data-testid="empty">no controls</div>;
    }
    render(<Empty />);
    const container = screen.getByTestId('empty');
    expect(container).toHaveAttribute('tabindex', '-1');
    expect(document.activeElement).toBe(container);
  });

  it('skips controls inside inert subtrees when wrapping Tab', () => {
    function InertDialog() {
      const ref = useRef(null);
      useFocusTrap(true, ref);
      return (
        <div ref={ref}>
          <div inert>
            <button>inert-first</button>
          </div>
          <button>real-first</button>
          <button>real-last</button>
          <div inert>
            <button>inert-last</button>
          </div>
        </div>
      );
    }
    render(<InertDialog />);
    expect(document.activeElement).toBe(screen.getByText('real-first'));
    screen.getByText('real-last').focus();
    fireEvent.keyDown(document, { key: 'Tab' });
    expect(document.activeElement).toBe(screen.getByText('real-first'));
    fireEvent.keyDown(document, { key: 'Tab', shiftKey: true });
    expect(document.activeElement).toBe(screen.getByText('real-last'));
  });

  describe('named radio groups', () => {
    function RadioDialog({ checked }) {
      const ref = useRef(null);
      useFocusTrap(true, ref);
      return (
        <form ref={ref}>
          <input type="radio" name="g" aria-label="r1" defaultChecked={checked === 1} />
          <input type="radio" name="g" aria-label="r2" defaultChecked={checked === 2} />
          <input type="radio" name="g" aria-label="r3" defaultChecked={checked === 3} />
          <button>after</button>
        </form>
      );
    }

    it('treats the checked middle radio as the group boundary for Shift+Tab and initial focus', () => {
      render(<RadioDialog checked={2} />);
      const r2 = screen.getByLabelText('r2');
      expect(document.activeElement).toBe(r2);
      fireEvent.keyDown(document, { key: 'Tab', shiftKey: true });
      expect(document.activeElement).toBe(screen.getByText('after'));
      fireEvent.keyDown(document, { key: 'Tab' });
      expect(document.activeElement).toBe(r2);
    });

    it('keeps every radio when none is checked', () => {
      render(<RadioDialog checked={0} />);
      expect(document.activeElement).toBe(screen.getByLabelText('r1'));
      fireEvent.keyDown(document, { key: 'Tab', shiftKey: true });
      expect(document.activeElement).toBe(screen.getByText('after'));
    });
  });
});
