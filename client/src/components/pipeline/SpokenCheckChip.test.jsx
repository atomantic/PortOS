import { describe, it, expect, vi } from 'vitest';
import { render, screen, fireEvent } from '@testing-library/react';
import SpokenCheckChip, { countLinesNeedingListen } from './SpokenCheckChip';

describe('SpokenCheckChip', () => {
  it('renders nothing without a verification', () => {
    const { container } = render(<SpokenCheckChip verification={null} />);
    expect(container).toBeEmptyDOMElement();
  });

  it('shows matched and unverified states', () => {
    const { rerender } = render(<SpokenCheckChip verification={{ status: 'matched' }} />);
    expect(screen.getByText(/matched/)).toBeInTheDocument();
    rerender(<SpokenCheckChip verification={{ status: 'unverified' }} />);
    expect(screen.getByText(/unverified/)).toBeInTheDocument();
  });

  it('shows what was heard on a mismatch and wires Re-render and Accept as spoken', () => {
    const onRerender = vi.fn();
    const onAccept = vi.fn();
    render(<SpokenCheckChip verification={{ status: 'mismatch', heard: 'Ay-Ai rules' }} onRerender={onRerender} onAccept={onAccept} />);
    expect(screen.getByText(/Ay-Ai rules/)).toBeInTheDocument();
    fireEvent.click(screen.getByText('Re-render'));
    fireEvent.click(screen.getByText('Accept as spoken'));
    expect(onRerender).toHaveBeenCalledTimes(1);
    expect(onAccept).toHaveBeenCalledTimes(1);
  });

  it.each([['text', 'the old words'], ['voice', 'another voice']])('replaces "matched" when the %s changed since recording', (outdated, what) => {
    const onRerender = vi.fn();
    render(<SpokenCheckChip verification={{ status: 'matched' }} outdated={outdated} onRerender={onRerender} />);
    expect(screen.getByText(new RegExp(`Recording is from ${what}`))).toBeInTheDocument();
    expect(screen.queryByText(/matched/)).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Re-render' }));
    expect(onRerender).toHaveBeenCalledTimes(1);
  });

  it('counts mismatches and out-of-date recordings once each', () => {
    expect(countLinesNeedingListen([
      { verification: { status: 'mismatch' }, outdated: true }, { verification: { status: 'matched' }, outdated: true }, { verification: { status: 'matched' } }, {}, null,
    ])).toBe(2);
  });
});
