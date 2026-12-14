import { useState } from 'react';
import { fireEvent, render, screen, within } from '@testing-library/react';
import { expect, it, vi } from 'vitest';
import DevArtifactDrawer from './DevArtifactDrawer';

vi.mock('./DevArtifactPreview', () => ({ default: () => null }));

it('marks the version shown in the drawer as current in the version history', () => {
  const artifact = {
    id: 'artifact',
    title: 'Treatment',
    kind: 'treatment',
    version: 2,
    versions: [
      { version: 1, source: 'upload', createdAt: '2026-01-01' },
      { version: 2, source: 'upload', createdAt: '2026-01-02' },
    ],
  };
  function Drawer() {
    const [version, setVersion] = useState(null);
    return <DevArtifactDrawer open project={{ id: 'project' }} artifact={artifact} version={version} onVersionChange={setVersion} />;
  }
  render(<Drawer />);
  fireEvent.click(screen.getByText('Version history · 2'));
  const history = within(screen.getByRole('group', { name: 'Version history' }));
  const older = history.getByRole('button', { name: /^v1 /, current: false });
  const latest = history.getByRole('button', { name: /^v2 /, current: true });
  expect(older).toHaveAttribute('type', 'button');
  expect(latest).toHaveAttribute('type', 'button');

  fireEvent.click(older);
  expect(history.getByRole('button', { name: /^v1 /, current: true })).toBe(older);
  expect(history.getByRole('button', { name: /^v2 /, current: false })).toBe(latest);
  expect(screen.getByRole('combobox', { name: 'Version' })).toHaveValue('1');
});
