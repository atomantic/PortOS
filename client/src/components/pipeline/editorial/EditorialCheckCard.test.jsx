import { describe, it, expect, vi } from 'vitest';
import { render, screen, fireEvent } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import EditorialCheckCard from './EditorialCheckCard';

const check = {
  id: 'naming.dissimilar-names',
  label: 'Character name dissimilarity',
  description: 'Flags confusable names.',
  scope: 'series',
  kind: 'deterministic',
  severityDefault: 'low',
  enabled: true,
  config: { minSharedSignals: 2 },
  configFields: [
    { key: 'minSharedSignals', label: 'Minimum shared signals to flag', type: 'number', min: 1, max: 5, step: 1 },
  ],
};

const openDetails = () => fireEvent.click(screen.getByRole('button', { name: /details for/i }));

describe('EditorialCheckCard', () => {
  it('opens with the keyboard and returns focus to the disclosure on Escape', async () => {
    const user = userEvent.setup();
    const onToggle = vi.fn();
    render(<EditorialCheckCard check={check} onToggle={onToggle} onConfigSave={vi.fn()} onSeveritySave={vi.fn()} />);
    const details = screen.getByRole('button', { name: `Details for ${check.label}` });
    expect(details).toHaveAccessibleDescription(/rule.*low/i);
    expect(screen.queryByText(check.description)).toBeNull();
    expect(screen.queryByRole('combobox')).toBeNull();
    details.focus();
    await user.keyboard('{Enter}');
    expect(screen.getByText(check.description)).toBeVisible();
    screen.getByRole('combobox').focus();
    await user.keyboard('{Escape}');
    expect(details).toHaveFocus();
    expect(details).toHaveAttribute('aria-expanded', 'false');
    expect(onToggle).not.toHaveBeenCalled();
  });

  it('toggles enable through onToggle with the negated value', () => {
    const onToggle = vi.fn();
    render(<EditorialCheckCard check={check} onToggle={onToggle} onConfigSave={vi.fn()} />);
    fireEvent.click(screen.getByRole('switch', { name: /disable character name/i }));
    expect(onToggle).toHaveBeenCalledWith('naming.dissimilar-names', false);
  });

  it('scopes its DOM ids by idScope so a fanned dual-scope check stays unique (#1628)', () => {
    const onSeveritySave = vi.fn();
    const { container } = render(
      <EditorialCheckCard check={check} idScope="issue" onToggle={vi.fn()} onConfigSave={vi.fn()} onSeveritySave={onSeveritySave} />,
    );
    openDetails();
    // The severity control's id folds in the section scope; the label still pairs.
    const select = screen.getByRole('combobox', { name: /severity for/i });
    expect(select.id).toBe('sev-issue-naming.dissimilar-names');
    expect(container.querySelector('label[for="sev-issue-naming.dissimilar-names"]')).not.toBeNull();
    // The config input id is scoped too.
    expect(screen.getByLabelText(/^Minimum shared signals to flag for /).id)
      .toBe('cfg-issue-naming.dissimilar-names-minSharedSignals');
    // The API callback still uses the bare check id, not the scoped DOM id.
    fireEvent.change(select, { target: { value: 'high' } });
    expect(onSeveritySave).toHaveBeenCalledWith('naming.dissimilar-names', 'high');
  });

  it('commits a clamped config value on blur, merged onto the existing config', () => {
    const onConfigSave = vi.fn();
    render(<EditorialCheckCard check={check} onToggle={vi.fn()} onConfigSave={onConfigSave} />);
    openDetails();
    const input = screen.getByLabelText(/^Minimum shared signals to flag for /);
    fireEvent.change(input, { target: { value: '9' } }); // above max 5
    fireEvent.blur(input);
    expect(onConfigSave).toHaveBeenCalledWith('naming.dissimilar-names', { minSharedSignals: 5 });
  });

  it('keeps the value being typed when the saved one changes, and otherwise shows the saved one', () => {
    const card = (minSharedSignals) => <EditorialCheckCard check={{ ...check, config: { minSharedSignals } }} onToggle={vi.fn()} onConfigSave={vi.fn()} />;
    const { rerender } = render(card(2));
    openDetails();
    const input = screen.getByLabelText(/^Minimum shared signals to flag for /);
    rerender(card(3));
    expect(input.value).toBe('3');
    fireEvent.change(input, { target: { value: '9' } });
    rerender(card(4));
    expect(input.value).toBe('9');
    fireEvent.blur(input); // clamped to 5 and shown until the save lands
    expect(input.value).toBe('5');
    rerender(card(5));
    rerender(card(1));
    expect(input.value).toBe('1');
  });

  it('does not save when the committed value is unchanged', () => {
    const onConfigSave = vi.fn();
    render(<EditorialCheckCard check={check} onToggle={vi.fn()} onConfigSave={onConfigSave} />);
    openDetails();
    const input = screen.getByLabelText(/^Minimum shared signals to flag for /);
    fireEvent.blur(input); // still 2
    expect(onConfigSave).not.toHaveBeenCalled();
  });

  describe('per-check severity override (#1596)', () => {
    it('does not render the severity selector when onSeveritySave is absent', () => {
      render(<EditorialCheckCard check={check} onToggle={vi.fn()} onConfigSave={vi.fn()} />);
      openDetails();
      expect(screen.queryByRole('combobox', { name: /severity for/i })).toBeNull();
    });

    it('defaults the selector to "Default" and commits a chosen level via onSeveritySave', () => {
      const onSeveritySave = vi.fn();
      render(<EditorialCheckCard check={check} onToggle={vi.fn()} onConfigSave={vi.fn()} onSeveritySave={onSeveritySave} />);
      openDetails();
      const select = screen.getByRole('combobox', { name: /severity for/i });
      expect(select.value).toBe(''); // no stored override → "Default"
      fireEvent.change(select, { target: { value: 'high' } });
      expect(onSeveritySave).toHaveBeenCalledWith('naming.dissimilar-names', 'high');
    });

    it('seeds from a stored override and clears it (null) when "Default" is chosen', () => {
      const onSeveritySave = vi.fn();
      const overridden = { ...check, severity: 'high', severityOverride: 'high' };
      render(<EditorialCheckCard check={overridden} onToggle={vi.fn()} onConfigSave={vi.fn()} onSeveritySave={onSeveritySave} />);
      openDetails();
      const select = screen.getByRole('combobox', { name: /severity for/i });
      expect(select.value).toBe('high'); // seeded from the override
      fireEvent.change(select, { target: { value: '' } });
      expect(onSeveritySave).toHaveBeenCalledWith('naming.dissimilar-names', null);
    });
  });

  describe('per-series override (#1591)', () => {
    it('hides the override panel when no series is selected', () => {
      render(<EditorialCheckCard check={check} onToggle={vi.fn()} onConfigSave={vi.fn()} onSeriesConfigSave={vi.fn()} />);
      openDetails();
      expect(screen.queryByRole('button', { name: /override for this series/i })).toBeNull();
    });

    it('commits a per-series override, falling back to the global value, via onSeriesConfigSave', () => {
      const onSeriesConfigSave = vi.fn();
      render(
        <EditorialCheckCard
          check={check}
          seriesId="ser-1"
          seriesConfig={null}
          onToggle={vi.fn()}
          onConfigSave={vi.fn()}
          onSeriesConfigSave={onSeriesConfigSave}
        />,
      );
      openDetails();
      fireEvent.click(screen.getByRole('button', { name: /override for this series/i }));
      const input = screen.getByLabelText(/Minimum shared signals to flag .*this series/);
      expect(input.value).toBe('2'); // seeded from the global config
      fireEvent.change(input, { target: { value: '4' } });
      fireEvent.blur(input);
      expect(onSeriesConfigSave).toHaveBeenCalledWith('naming.dissimilar-names', { minSharedSignals: 4 });
    });

    it('reverts the draft to the persisted value when seriesResetNonce bumps (failed save)', () => {
      const { rerender } = render(
        <EditorialCheckCard
          check={check}
          seriesId="ser-1"
          seriesConfig={null}
          seriesResetNonce={0}
          onToggle={vi.fn()}
          onConfigSave={vi.fn()}
          onSeriesConfigSave={vi.fn()}
        />,
      );
      openDetails();
      fireEvent.click(screen.getByRole('button', { name: /override for this series/i }));
      const input = screen.getByLabelText(/Minimum shared signals to flag .*this series/);
      fireEvent.change(input, { target: { value: '4' } }); // typed, not yet persisted
      expect(input.value).toBe('4');
      // A failed save bumps the nonce; the draft must revert to the persisted (global) value.
      rerender(
        <EditorialCheckCard
          check={check}
          seriesId="ser-1"
          seriesConfig={null}
          seriesResetNonce={1}
          onToggle={vi.fn()}
          onConfigSave={vi.fn()}
          onSeriesConfigSave={vi.fn()}
        />,
      );
      expect(screen.getByLabelText(/Minimum shared signals to flag .*this series/).value).toBe('2');
    });

    it('sends ONLY the changed field as a partial (so the page can compose multi-field edits)', () => {
      const twoFieldCheck = {
        ...check,
        config: { minSharedSignals: 2, maxFindings: 10 },
        configFields: [
          { key: 'minSharedSignals', label: 'Minimum shared signals to flag', type: 'number', min: 1, max: 5, step: 1 },
          { key: 'maxFindings', label: 'Max findings', type: 'number', min: 1, max: 50, step: 1 },
        ],
      };
      const onSeriesConfigSave = vi.fn();
      render(
        <EditorialCheckCard
          check={twoFieldCheck}
          seriesId="ser-1"
          seriesConfig={{ maxFindings: 20 }} // an existing override on the OTHER field
          onToggle={vi.fn()}
          onConfigSave={vi.fn()}
          onSeriesConfigSave={onSeriesConfigSave}
        />,
      );
      openDetails();
      fireEvent.click(screen.getByRole('button', { name: /override for this series/i }));
      const input = screen.getByLabelText(/Minimum shared signals to flag .*this series/);
      fireEvent.change(input, { target: { value: '4' } });
      fireEvent.blur(input);
      // The card sends ONLY the edited key — NOT a full snapshot that would carry a
      // stale maxFindings and clobber the other field's pending/persisted value.
      expect(onSeriesConfigSave).toHaveBeenCalledWith('naming.dissimilar-names', { minSharedSignals: 4 });
    });

    it('shows an active badge and clears the override via Reset to global', () => {
      const onSeriesConfigSave = vi.fn();
      render(
        <EditorialCheckCard
          check={check}
          seriesId="ser-1"
          seriesConfig={{ minSharedSignals: 4 }}
          onToggle={vi.fn()}
          onConfigSave={vi.fn()}
          onSeriesConfigSave={onSeriesConfigSave}
        />,
      );
      openDetails();
      const overrideBtn = screen.getByRole('button', { name: /override for this series/i });
      expect(overrideBtn.textContent).toMatch(/active/i);
      fireEvent.click(overrideBtn);
      fireEvent.click(screen.getByRole('button', { name: /reset to global/i }));
      expect(onSeriesConfigSave).toHaveBeenCalledWith('naming.dissimilar-names', null);
    });
  });

  describe('per-check maturity / quality strip (#1629)', () => {
    it('hides the strip when no series is selected (findings are per-series)', () => {
      render(<EditorialCheckCard check={check} onToggle={vi.fn()} onConfigSave={vi.fn()} stats={{ total: 10, dismissed: 5, falsePositive: 5 }} />);
      openDetails();
      expect(screen.queryByText(/finding/i)).toBeNull();
      expect(screen.queryByText(/untested|reliable|noisy|unproven/i)).toBeNull();
    });

    it('shows "untested" with a series but no findings for this check', () => {
      render(<EditorialCheckCard check={check} onToggle={vi.fn()} onConfigSave={vi.fn()} seriesId="ser-1" stats={null} />);
      openDetails();
      expect(screen.getByText(/untested/i)).toBeInTheDocument();
      expect(screen.getByText(/no findings yet for this series/i)).toBeInTheDocument();
    });

    it('surfaces findings count, dismissal rate, and FP rate with a noisy badge', () => {
      render(
        <EditorialCheckCard
          check={check}
          onToggle={vi.fn()}
          onConfigSave={vi.fn()}
          seriesId="ser-1"
          stats={{ total: 10, dismissed: 6, falsePositive: 5 }}
        />,
      );
      openDetails();
      expect(screen.getByText(/noisy/i)).toBeInTheDocument();
      expect(screen.getByText(/10 findings/i)).toBeInTheDocument();
      expect(screen.getByText(/60% dismissed/i)).toBeInTheDocument();
      expect(screen.getByText(/50% FP/i)).toBeInTheDocument();
    });

    it('shows a loading placeholder (not stale counts) while findings are pending', () => {
      // `stats` still holds the previous series' findings during the fetch; the
      // strip must not render those counts/badge — it shows a placeholder instead.
      render(
        <EditorialCheckCard
          check={check}
          onToggle={vi.fn()}
          onConfigSave={vi.fn()}
          seriesId="ser-2"
          statsPending
          stats={{ total: 10, dismissed: 6, falsePositive: 5 }}
        />,
      );
      openDetails();
      expect(screen.getByText(/loading findings/i)).toBeInTheDocument();
      expect(screen.queryByText(/noisy/i)).toBeNull();
      expect(screen.queryByText(/10 findings/i)).toBeNull();
    });
  });

  describe('custom check deletion confirmation', () => {
    const customCheck = { ...check, isCustom: true };

    it('uses ConfirmButtonPair, restores focus to Delete on Escape, and invokes onDelete on confirm', () => {
      const onDelete = vi.fn();
      render(
        <EditorialCheckCard
          check={customCheck}
          onToggle={vi.fn()}
          onConfigSave={vi.fn()}
          onEdit={vi.fn()}
          onDelete={onDelete}
        />,
      );

      openDetails();
      fireEvent.click(screen.getByRole('button', { name: /delete/i }));
      const group = screen.getByRole('group', { name: `Confirm delete ${customCheck.label}` });
      expect(group).toBeInTheDocument();
      expect(screen.getByText('Delete this check?')).toBeInTheDocument();

      group.focus();
      fireEvent.keyDown(group, { key: 'Escape' });
      expect(screen.queryByRole('group', { name: `Confirm delete ${customCheck.label}` })).toBeNull();
      expect(screen.getByRole('button', { name: /delete/i })).toHaveFocus();

      fireEvent.click(screen.getByRole('button', { name: /delete/i }));
      fireEvent.click(screen.getByRole('button', { name: `Delete ${customCheck.label}` }));
      expect(onDelete).toHaveBeenCalledWith(customCheck.id);
    });
  });
});
