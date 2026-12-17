import { vi } from 'vitest';
import { act, fireEvent, screen } from '@testing-library/react';

/**
 * Open a closed section (a `<details>` whose body renders on first open) by its summary text,
 * and let the native toggle event render the body. A section already open is left alone.
 */
export async function openDisclosure(title) {
  const summaries = screen.getAllByText(title, { selector: 'summary, summary *' }).map((node) => node.closest('summary'));
  for (const summary of new Set(summaries)) {
    if (summary.parentElement.open) continue;
    await act(async () => {
      fireEvent.click(summary);
      if (vi.isFakeTimers()) await vi.advanceTimersByTimeAsync(1);
      else await new Promise((resolve) => setTimeout(resolve, 0));
    });
  }
}
