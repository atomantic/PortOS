import { useState } from 'react';
import { beforeEach, expect, it, vi } from 'vitest';
import { fireEvent, render, screen } from '@testing-library/react';
import MindWorkspaceDrawers from './MindWorkspaceDrawers.jsx';

// The context panel stands in with an uncontrolled draft input, so it loses the draft only when unmounted.
vi.mock('../PersistentMindContextPanel', () => ({
  default: ({ onOpenTools }) => (
    <div>
      <input aria-label="Maintainer draft" />
      <button type="button" onClick={onOpenTools}>Review tools</button>
    </div>
  ),
}));
vi.mock('../PersistentMindToolsPanel', () => ({ default: () => <p>Tools panel</p> }));
vi.mock('../../../services/apiAgents.js', () => ({ getPersistentMindContext: vi.fn(() => new Promise(() => {})) }));
vi.mock('../../../services/socket', () => ({ default: { on: vi.fn(), off: vi.fn(), emit: vi.fn() } }));

const renderDrawers = () => {
  const Harness = () => {
    const [activePanel, setActivePanel] = useState('context');
    return (
      <MindWorkspaceDrawers
        activePanel={activePanel}
        openPanel={setActivePanel}
        closePanel={() => setActivePanel(null)}
        visitedPanels={new Set(['context'])}
        setMindParam={() => {}}
        updateCapabilities={() => {}}
      />
    );
  };
  return render(<Harness />);
};

beforeEach(() => {
  vi.clearAllMocks();
});

it('keeps the maintainer draft when the drawer moves to another panel and back', async () => {
  renderDrawers();
  fireEvent.change(await screen.findByRole('textbox', { name: 'Maintainer draft' }), { target: { value: 'unsaved edit' } });
  fireEvent.click(await screen.findByRole('button', { name: 'Review tools' }));
  expect(await screen.findByText('Tools panel')).toBeInTheDocument();
  fireEvent.click(screen.getByRole('tab', { name: 'Context' }));
  expect(screen.getByRole('textbox', { name: 'Maintainer draft' })).toHaveValue('unsaved edit');
});
