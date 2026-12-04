import { describe, expect, it } from 'vitest';
import { render, screen } from '@testing-library/react';
import { MemoryRouter } from '../../lib/router/index.js';

const { default: SubscriptionSavingsCard } = await import('./SubscriptionSavingsCard');

const savings = {
  range: { start: '2026-02-01', end: '2026-02-07', days: 7 },
  configured: true,
  unmatchedApiCost: 12.5,
  families: [
    {
      family: 'claude', label: 'Claude Code', enabled: true, monthlyCost: 200, configured: true,
      periodCost: 46.0, apiCost: 812.44, savings: 766.44, multiplier: 17.7
    },
    {
      family: 'codex', label: 'Codex', enabled: true, monthlyCost: 0, configured: false,
      periodCost: 0, apiCost: 40, savings: 0, multiplier: null
    }
  ],
  totals: { monthlyCost: 200, periodCost: 46.0, apiCost: 812.44, savings: 766.44, savingsPercent: 94, multiplier: 17.7 }
};

const renderCard = (props) => render(<MemoryRouter><SubscriptionSavingsCard {...props} /></MemoryRouter>);

describe('SubscriptionSavingsCard', () => {
  it('renders nothing until the server sends a savings block', () => {
    const { container } = renderCard({ savings: null });
    expect(container).toBeEmptyDOMElement();
  });

  it('shows the total saved and each plan row', () => {
    renderCard({ savings });
    expect(screen.getAllByText('$766.44').length).toBeGreaterThan(0);
    expect(screen.getAllByText('Claude Code').length).toBeGreaterThan(0);
    expect(screen.getAllByText('not priced').length).toBeGreaterThan(0);
    const columnHeaders = screen.getAllByRole('columnheader');
    expect(columnHeaders).toHaveLength(5);
    for (const header of columnHeaders) expect(header).toHaveAttribute('scope', 'col');
  });

  // Plan prices are edited on the Subscriptions page; this report only reads them.
  it('is read-only: shows recorded prices with no inputs or save action', () => {
    renderCard({ savings });
    expect(screen.queryByRole('textbox')).toBeNull();
    expect(screen.queryByRole('spinbutton')).toBeNull();
    expect(screen.queryByRole('button', { name: /Save costs/ })).toBeNull();
    expect(screen.getAllByText('$200/mo').length).toBeGreaterThan(0);
  });

  it('links to the Subscriptions page to manage plans', () => {
    renderCard({ savings });
    expect(screen.getByRole('link', { name: 'Manage plans' })).toHaveAttribute('href', '/models/subscriptions');
  });

  // An estimated plan usually UNDERSTATES its API cost, so a low number must
  // not read as a plan that was not worth its price.
  it('badges a plan whose API cost is not fully measured', () => {
    const rows = savings.families.map((f) => (f.family === 'codex' ? { ...f, source: 'estimate' } : { ...f, source: 'measured' }));
    renderCard({ savings: { ...savings, families: rows } });
    expect(screen.getAllByText('estimated').length).toBeGreaterThan(0);
    expect(screen.queryByText('partly estimated')).toBeNull();
  });

  // The mobile layout used to omit the totals entirely, so a phone user could
  // price their plans and never see what they saved.
  it('renders the totals in both the mobile and desktop layouts', () => {
    renderCard({ savings });
    expect(screen.getAllByText('Total')).toHaveLength(2);
    expect(screen.getAllByText('$200/mo')).toHaveLength(4);
  });

  it('reports API cost no subscription covers', () => {
    renderCard({ savings });
    expect(screen.getByText(/of estimated API cost came from/)).toBeInTheDocument();
  });

  it('shows a disabled plan with its recorded price', () => {
    const withDisabled = {
      ...savings,
      families: [{ ...savings.families[0], family: 'grok', label: 'Grok', enabled: false }]
    };
    renderCard({ savings: withDisabled });
    expect(screen.getAllByText('Grok').length).toBeGreaterThan(0);
    expect(screen.getAllByText('disabled').length).toBeGreaterThan(0);
  });
});
