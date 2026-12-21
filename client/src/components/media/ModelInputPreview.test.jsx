import { render, screen } from '@testing-library/react';
import { describe, expect, it } from 'vitest';
import ModelInputPreview from './ModelInputPreview';

describe('ModelInputPreview reference findings', () => {
  it('names the missing slot and the ordered inputs, keeping the typed prompt', () => {
    const preview = { preview: { sentPrompt: 'Turn to @Image8', promptAdditions: [], inputFindings: [{
      token: '@Image8', inputs: [{ name: '@Image1', role: 'reference', label: 'wheel.png' }, { name: '@Image2', role: 'reference', label: 'pier.png' }],
    }] } };
    render(<ModelInputPreview preview={preview} prompt="Turn to @Image8" />);
    expect(screen.getByRole('alert').textContent).toContain('@Image8 names an image this request does not send.');
    expect(screen.getByText('@Image2 · reference · pier.png')).toBeTruthy();
  });
});
