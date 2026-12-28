import { describe, it, expect, vi } from 'vitest';
import { render, screen, fireEvent } from '@testing-library/react';
import {
  LoraCardGrid,
  LoraLoadMoreButton,
  LoraSearchBar,
  LoraSuggestionCardShell,
  QuickInstallButton,
} from './LoraDiscoverPrimitives';

describe('LoraSearchBar', () => {
  it('renders beforeInput, input, afterInput, and toggles Clear via showClear', () => {
    const onQueryChange = vi.fn();
    const onSubmit = vi.fn((e) => e.preventDefault());
    const onClear = vi.fn();

    const { rerender } = render(
      <LoraSearchBar
        query="anime"
        onQueryChange={onQueryChange}
        onSubmit={onSubmit}
        onClear={onClear}
        showClear={false}
        loading={false}
        placeholder="Search LoRAs…"
        ariaLabel="Search LoRAs"
        beforeInput={<div data-testid="before-slot">Family pills</div>}
        afterInput={<input aria-label="Author filter" />}
      />,
    );

    expect(screen.getByTestId('before-slot')).toBeInTheDocument();
    expect(screen.getByLabelText('Author filter')).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Clear' })).not.toBeInTheDocument();

    const input = screen.getByLabelText('Search LoRAs');
    expect(input).toHaveValue('anime');
    fireEvent.change(input, { target: { value: 'retro' } });
    expect(onQueryChange).toHaveBeenCalledWith('retro');

    fireEvent.submit(input.closest('form'));
    expect(onSubmit).toHaveBeenCalledTimes(1);

    rerender(
      <LoraSearchBar
        query="retro"
        onQueryChange={onQueryChange}
        onSubmit={onSubmit}
        onClear={onClear}
        showClear={true}
        loading={true}
        placeholder="Search LoRAs…"
        ariaLabel="Search LoRAs"
        clearTitle="Reset search"
      />,
    );

    expect(screen.getByRole('button', { name: 'Searching…' })).toBeDisabled();
    const clearBtn = screen.getByRole('button', { name: 'Clear' });
    expect(clearBtn).toHaveAttribute('title', 'Reset search');
    fireEvent.click(clearBtn);
    expect(onClear).toHaveBeenCalledTimes(1);
  });
});

describe('LoraCardGrid', () => {
  it('renders children in a 4-column responsive grid', () => {
    const { container } = render(
      <LoraCardGrid>
        <div>Card 1</div>
        <div>Card 2</div>
      </LoraCardGrid>,
    );

    expect(screen.getByText('Card 1')).toBeInTheDocument();
    expect(screen.getByText('Card 2')).toBeInTheDocument();
    expect(container.firstChild).toHaveClass('grid', 'xl:grid-cols-4');
  });
});

describe('LoraLoadMoreButton', () => {
  it('invokes onClick when idle and disables with spinner text while loading', () => {
    const onClick = vi.fn();
    const { rerender } = render(<LoraLoadMoreButton onClick={onClick} loading={false} />);

    const btn = screen.getByRole('button', { name: /Load more/ });
    expect(btn).toBeEnabled();
    fireEvent.click(btn);
    expect(onClick).toHaveBeenCalledTimes(1);

    rerender(<LoraLoadMoreButton onClick={onClick} loading={true} />);
    const loadingBtn = screen.getByRole('button');
    expect(loadingBtn).toBeDisabled();
    expect(loadingBtn).toHaveTextContent('Loading…');
  });
});

describe('QuickInstallButton', () => {
  it('renders Quick install, custom installing label, disabled busy state, and Installed state', () => {
    const onClick = vi.fn();
    const { rerender, container } = render(
      <QuickInstallButton installed={false} installing={false} onClick={onClick} className="mt-auto" />,
    );

    expect(container.firstChild).toHaveClass('mt-auto');
    const installBtn = screen.getByRole('button', { name: 'Quick install' });
    fireEvent.click(installBtn);
    expect(onClick).toHaveBeenCalledTimes(1);

    rerender(
      <QuickInstallButton installed={false} installing={true} installingLabel="Installing 42%" onClick={onClick} />,
    );
    expect(screen.getByRole('button', { name: 'Installing 42%' })).toBeDisabled();

    rerender(
      <QuickInstallButton installed={false} installing={false} disabled={true} onClick={onClick} />,
    );
    expect(screen.getByRole('button', { name: 'Quick install' })).toBeDisabled();

    rerender(<QuickInstallButton installed={true} installing={false} onClick={onClick} />);
    expect(screen.getByRole('button', { name: /Installed/ })).toBeDisabled();
  });
});

describe('LoraSuggestionCardShell', () => {
  it('renders all explicit slots and external footer link', () => {
    render(
      <LoraSuggestionCardShell
        preview={<img src="https://example.com/p.png" alt="Preview" />}
        title="Neon Synth LoRA"
        badge={<span>curated</span>}
        body={<p>Great for neon lighting</p>}
        metadata={<div className="mt-auto">by creator</div>}
        installAction={<button type="button">Quick install</button>}
        footerLink={{ href: 'https://civitai.com/models/1', label: 'View on Civitai', title: 'Open on Civitai' }}
      />,
    );

    expect(screen.getByAltText('Preview')).toHaveAttribute('src', 'https://example.com/p.png');
    expect(screen.getByRole('heading', { name: 'Neon Synth LoRA' })).toBeInTheDocument();
    expect(screen.getByText('curated')).toBeInTheDocument();
    expect(screen.getByText('Great for neon lighting')).toBeInTheDocument();
    expect(screen.getByText('by creator')).toHaveClass('mt-auto');
    expect(screen.getByRole('button', { name: 'Quick install' })).toBeInTheDocument();

    const link = screen.getByRole('link', { name: /View on Civitai/ });
    expect(link).toHaveAttribute('href', 'https://civitai.com/models/1');
    expect(link).toHaveAttribute('target', '_blank');
    expect(link).toHaveAttribute('rel', 'noopener noreferrer');
    expect(link).toHaveAttribute('title', 'Open on Civitai');
  });

  it('renders the default fallback preview and omits footer link when absent', () => {
    const { container } = render(
      <LoraSuggestionCardShell
        title="Fallback Card"
        installAction={<button type="button">Quick install</button>}
      />,
    );

    expect(screen.getByRole('heading', { name: 'Fallback Card' })).toBeInTheDocument();
    expect(container.querySelector('img')).toBeNull();
    expect(container.querySelector('svg')).not.toBeNull();
    expect(screen.queryByRole('link')).not.toBeInTheDocument();
  });
});
