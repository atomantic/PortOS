import { describe, it, expect } from 'vitest';
import { render, screen } from '@testing-library/react';

import TabSkeleton, {
  CardGridSkeleton,
  SplitPaneSkeleton,
  StackedCardsSkeleton,
} from './TabSkeleton';

const status = () => screen.getByRole('status');
const pulses = (container) => container.querySelectorAll('.animate-pulse');

describe('StackedCardsSkeleton', () => {
  it('announces itself as a busy status region with a specific label and reduced-motion guard', () => {
    const { container } = render(<StackedCardsSkeleton label="Loading goals" cards={2} />);
    expect(status()).toHaveAttribute('aria-busy', 'true');
    expect(status()).toHaveAttribute('aria-label', 'Loading goals');
    const blocks = pulses(container);
    expect(blocks.length).toBeGreaterThan(0);
    blocks.forEach((el) => {
      expect(el.className).toContain('motion-reduce:animate-none');
    });
  });

  it('renders a tab header placeholder when showHeader is enabled', () => {
    const withoutHeader = render(<StackedCardsSkeleton label="Loading cards" cards={2} />);
    const countWithout = pulses(withoutHeader.container).length;
    withoutHeader.unmount();

    const withHeader = render(<StackedCardsSkeleton label="Loading cards" cards={2} showHeader />);
    expect(status()).toHaveAttribute('aria-label', 'Loading cards');
    expect(pulses(withHeader.container).length).toBeGreaterThan(countWithout);
  });

  it('passes caller className to the root region', () => {
    render(<StackedCardsSkeleton label="Loading tools" cards={2} className="max-w-5xl mx-auto" />);
    expect(status().className).toContain('max-w-5xl');
  });
});

describe('CardGridSkeleton', () => {
  it('renders a responsive card grid with the caller label', () => {
    const { container } = render(
      <CardGridSkeleton label="Loading loops" cards={3} gridColsClass="lg:grid-cols-2 xl:grid-cols-3" />
    );
    expect(status()).toHaveAttribute('aria-busy', 'true');
    expect(status()).toHaveAttribute('aria-label', 'Loading loops');
    expect(container.innerHTML).toContain('lg:grid-cols-2 xl:grid-cols-3');
    expect(container.querySelectorAll('.rounded-lg.border.border-port-border.bg-port-card')).toHaveLength(3);
  });

  it('supports optional hero and stat summary rows above the grid', () => {
    const { container } = render(
      <CardGridSkeleton
        label="Loading health overview"
        hero
        stats={3}
        cards={4}
        gridColsClass="grid-cols-2 md:grid-cols-4"
      />
    );
    expect(status()).toHaveAttribute('aria-label', 'Loading health overview');
    // 2 hero cards + 3 stat tiles + 4 grid cards = 9 bordered card boxes
    expect(container.querySelectorAll('.rounded-lg.border.border-port-border.bg-port-card')).toHaveLength(9);
    pulses(container).forEach((el) => {
      expect(el.className).toContain('motion-reduce:animate-none');
    });
  });
});

describe('SplitPaneSkeleton', () => {
  it('renders a two-pane list and detail skeleton with reduced-motion support', () => {
    const { container } = render(
      <SplitPaneSkeleton label="Loading documents" sidebarRows={4} className="h-full" />
    );
    expect(status()).toHaveAttribute('aria-busy', 'true');
    expect(status()).toHaveAttribute('aria-label', 'Loading documents');
    expect(status().className).toContain('h-full');
    expect(container.innerHTML).toContain('lg:w-72');
    expect(container.innerHTML).toContain('lg:flex-row');
    pulses(container).forEach((el) => {
      expect(el.className).toContain('motion-reduce:animate-none');
    });
  });
});

describe('TabSkeleton dispatcher', () => {
  it.each([
    ['stack', 'Loading stacked tab'],
    ['grid', 'Loading grid tab'],
    ['split', 'Loading split tab'],
  ])('dispatches variant=%s with a labelled busy region', (variant, label) => {
    render(<TabSkeleton variant={variant} label={label} />);
    expect(status()).toHaveAttribute('aria-busy', 'true');
    expect(status()).toHaveAttribute('aria-label', label);
  });
});
