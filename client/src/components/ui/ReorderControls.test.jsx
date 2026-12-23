import { describe, it, expect, vi } from 'vitest';
import { fireEvent, render, screen } from '@testing-library/react';
import { useState } from 'react';
import ReorderControls, { ReorderLiveRegion, useReorderFeedback } from './ReorderControls.jsx';

describe('ReorderControls', () => {
  it('renders menu variant with within-container reorder and cross-container destinations', () => {
    const onMoveUp = vi.fn();
    const onMoveDown = vi.fn();
    const onMoveToB = vi.fn();

    render(
      <ReorderControls
        itemLabel="PROJ-1"
        canMoveUp={false}
        canMoveDown
        onMoveUp={onMoveUp}
        onMoveDown={onMoveDown}
        destinationsLabel="Move to column"
        destinations={[
          { id: 'col-b', label: 'In Progress', onSelect: onMoveToB },
        ]}
      />
    );

    const trigger = screen.getByRole('button', { name: 'Move PROJ-1' });
    expect(trigger.className).toContain('min-h-[44px]');
    expect(trigger.className).toContain('min-w-[44px]');

    fireEvent.click(trigger);

    const moveUp = screen.getByRole('menuitem', { name: 'Move up' });
    const moveDown = screen.getByRole('menuitem', { name: 'Move down' });
    const moveToB = screen.getByRole('menuitem', { name: 'In Progress' });

    expect(moveUp).toBeDisabled();
    expect(moveDown).not.toBeDisabled();
    expect(moveToB).not.toBeDisabled();

    fireEvent.click(moveDown);
    expect(onMoveDown).toHaveBeenCalledTimes(1);

    fireEvent.click(trigger);
    fireEvent.click(screen.getByRole('menuitem', { name: 'In Progress' }));
    expect(onMoveToB).toHaveBeenCalledTimes(1);
  });

  it('uses horizontal labels when orientation is horizontal', () => {
    const onMoveUp = vi.fn();
    const onMoveDown = vi.fn();

    render(
      <ReorderControls
        itemLabel="Clip 2"
        orientation="horizontal"
        canMoveUp
        canMoveDown
        onMoveUp={onMoveUp}
        onMoveDown={onMoveDown}
      />
    );

    fireEvent.click(screen.getByRole('button', { name: 'Move Clip 2' }));
    expect(screen.getByRole('menuitem', { name: 'Move left' })).toBeTruthy();
    expect(screen.getByRole('menuitem', { name: 'Move right' })).toBeTruthy();
  });

  it('renders direct button variant, disables at boundaries, and restores focus with announcement', () => {
    function DemoList() {
      const [items, setItems] = useState(['Alpha', 'Beta']);
      const { announcement, registerControl, announceMove } = useReorderFeedback();
      const move = (from, to) => {
        const next = [...items];
        const [moved] = next.splice(from, 1);
        next.splice(to, 0, moved);
        setItems(next);
        announceMove(`Moved ${moved} to position ${to + 1} of ${next.length}.`, moved);
      };
      return (
        <div>
          {items.map((item, idx) => (
            <div key={item}>
              <span>{item}</span>
              <ReorderControls
                variant="buttons"
                itemLabel={item}
                canMoveUp={idx > 0}
                canMoveDown={idx < items.length - 1}
                onMoveUp={() => move(idx, idx - 1)}
                onMoveDown={() => move(idx, idx + 1)}
                controlRef={registerControl(item)}
              />
            </div>
          ))}
          <ReorderLiveRegion announcement={announcement} />
        </div>
      );
    }

    render(<DemoList />);
    expect(screen.getByRole('button', { name: 'Move up Alpha' })).toBeDisabled();
    expect(screen.getByRole('button', { name: 'Move down Beta' })).toBeDisabled();

    const moveBetaUp = screen.getByRole('button', { name: 'Move up Beta' });
    expect(moveBetaUp.className).toContain('min-h-[44px]');
    expect(moveBetaUp.className).toContain('min-w-[44px]');
    fireEvent.click(moveBetaUp);

    // Beta is now first, so Move up Beta is disabled and focus falls back to Move down Beta.
    expect(screen.getByRole('button', { name: 'Move up Beta' })).toBeDisabled();
    expect(document.activeElement).toBe(screen.getByRole('button', { name: 'Move down Beta' }));
    expect(screen.getByRole('status')).toHaveTextContent('Moved Beta to position 1 of 2.');
  });
});
