import { useState } from 'react';
import { describe, expect, it, vi } from 'vitest';
import { render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';

vi.mock('../../../services/browserLlm', () => ({ nanoAvailability: () => new Promise(() => {}) }));

import VoiceFastPathSection from './VoiceFastPathSection';

describe('VoiceFastPathSection number fields', () => {
  // Catches the clamp rewriting a half-typed value: 3 cleared to "10" used to save 128.
  it('keeps exactly the typed Top-K, and restores it when left blank', async () => {
    const saved = vi.fn();
    function Harness() {
      const [browser, setBrowser] = useState({ topK: 3, temperature: 0.7 });
      return <VoiceFastPathSection fastPathCfg={{ enabled: true, browser }} sttEngine="web-speech" patch={(path, value) => {
        saved(path, value);
        setBrowser((current) => ({ ...current, [path.split('.').at(-1)]: value }));
      }} />;
    }
    const user = userEvent.setup();
    render(<Harness />);
    const topK = screen.getByLabelText('Top-K');
    await user.clear(topK);
    await user.type(topK, '10');
    expect(topK).toHaveValue(10);
    expect(saved).toHaveBeenLastCalledWith('llm.fastPath.browser.topK', 10);
    await user.clear(topK);
    await user.tab();
    expect(topK).toHaveValue(10);
  });
});
