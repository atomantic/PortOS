import { describe, it, expect } from 'vitest';
import { render, screen } from '@testing-library/react';
import DataTable, { DataTableHead, DataTableHeaderCell } from './DataTable';

describe('DataTable', () => {
  it('renders an sr-only caption by default and exposes the accessible table name', () => {
    render(
      <DataTable caption="Monthly usage" className="w-full text-sm">
        <DataTableHead className="bg-port-card">
          <tr>
            <DataTableHeaderCell className="p-2">Month</DataTableHeaderCell>
            <DataTableHeaderCell className="p-2">Total</DataTableHeaderCell>
          </tr>
        </DataTableHead>
        <tbody>
          <tr>
            <DataTableHeaderCell scope="row" className="p-2">January</DataTableHeaderCell>
            <td className="p-2">42</td>
          </tr>
        </tbody>
      </DataTable>,
    );

    const table = screen.getByRole('table', { name: 'Monthly usage' });
    expect(table).toBeInTheDocument();
    expect(table.className).toBe('w-full text-sm');

    const caption = table.querySelector('caption');
    expect(caption).not.toBeNull();
    expect(caption.textContent).toBe('Monthly usage');
    expect(caption.className).toBe('sr-only');

    expect(screen.getByRole('columnheader', { name: 'Month' })).toHaveAttribute('scope', 'col');
    expect(screen.getByRole('columnheader', { name: 'Total' })).toHaveAttribute('scope', 'col');
    expect(screen.getByRole('rowheader', { name: 'January' })).toHaveAttribute('scope', 'row');
  });

  it('renders a visible caption when visibleCaption is true', () => {
    const { container } = render(
      <DataTable caption="Benchmark runs" visibleCaption captionClassName="font-semibold">
        <tbody>
          <tr><td>Row</td></tr>
        </tbody>
      </DataTable>,
    );

    const caption = container.querySelector('caption');
    expect(caption).not.toBeNull();
    expect(caption.className).not.toContain('sr-only');
    expect(caption.className).toContain('font-semibold');
  });

  it('supports ariaLabel without rendering a caption element', () => {
    render(
      <DataTable ariaLabel="Side-by-side results">
        <tbody>
          <tr><td>Row</td></tr>
        </tbody>
      </DataTable>,
    );

    const table = screen.getByRole('table', { name: 'Side-by-side results' });
    expect(table.querySelector('caption')).toBeNull();
    expect(table).toHaveAttribute('aria-label', 'Side-by-side results');
  });

  it('supports ariaLabelledBy pointing to an existing heading', () => {
    render(
      <div>
        <h2 id="runs-heading">PortOS run history</h2>
        <DataTable ariaLabelledBy="runs-heading">
          <tbody>
            <tr><td>Row</td></tr>
          </tbody>
        </DataTable>
      </div>,
    );

    const table = screen.getByRole('table', { name: 'PortOS run history' });
    expect(table).toHaveAttribute('aria-labelledby', 'runs-heading');
    expect(table.querySelector('caption')).toBeNull();
  });

  it('throws in non-production when no accessible name prop is provided', () => {
    expect(() => render(
      <DataTable>
        <tbody>
          <tr><td>Unnamed</td></tr>
        </tbody>
      </DataTable>,
    )).toThrow(/caption, ariaLabel, or ariaLabelledBy/i);

    expect(() => render(
      <DataTable caption="   ">
        <tbody>
          <tr><td>Blank</td></tr>
        </tbody>
      </DataTable>,
    )).toThrow(/caption, ariaLabel, or ariaLabelledBy/i);
  });

  it('falls back to scope="col" on DataTableHeaderCell for unrecognized scopes', () => {
    render(
      <DataTable ariaLabel="Test scopes">
        <DataTableHead>
          <tr>
            <DataTableHeaderCell scope="bogus">Fallback</DataTableHeaderCell>
            <DataTableHeaderCell scope="colgroup">Group</DataTableHeaderCell>
          </tr>
        </DataTableHead>
      </DataTable>,
    );

    expect(screen.getByText('Fallback').closest('th')).toHaveAttribute('scope', 'col');
    expect(screen.getByText('Group').closest('th')).toHaveAttribute('scope', 'colgroup');
  });
});
