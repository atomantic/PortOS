import { describe, it, expect, vi, afterEach } from 'vitest';
import { render, screen, fireEvent, cleanup, waitFor } from '@testing-library/react';
import { MemoryRouter, Link } from '../../../../lib/router/index.js';

// Stub the three config sections + the identity header so the test pins the
// tabbed *layout* TaskConfigDrawer owns (which section shows on which tab, tab
// visibility, deep-link default) without pulling in each section's provider/API
// wiring. Each stub echoes a prop so we can assert the drawer still forwards the
// live config/props through unchanged.
vi.mock('./TaskHeader', () => ({
  default: ({ taskType }) => <div data-testid="task-header">{taskType}</div>,
}));
vi.mock('./PipelineStageConfig', () => ({
  default: ({ taskType }) => <div data-testid="stage-config">stages:{taskType}</div>,
}));
vi.mock('./GlobalConfigControls', () => ({
  default: ({ taskType, onDirtyChange, setUpdating }) => (
    <div data-testid="global-config">
      global:{taskType}
      <button type="button" onClick={() => onDirtyChange(true)}>make dirty</button>
      <button type="button" onClick={() => setUpdating(true)}>start save</button>
    </div>
  ),
}));
vi.mock('./PerAppOverrideList', () => ({
  default: ({ taskType }) => <div data-testid="override-list">overrides:{taskType}</div>,
}));

vi.mock('./MusicVideoAutopilotSettings', () => ({
  default: ({ taskType, onDirtyChange }) => (
    <div data-testid="video-settings">
      video:{taskType}
      <button type="button" onClick={() => onDirtyChange(true)}>make dirty</button>
    </div>
  ),
}));

import TaskConfigDrawer from './TaskConfigDrawer';

const STAGED_CONFIG = {
  type: 'interval',
  taskMetadata: { pipeline: { stages: [{ name: 'Implement' }, { name: 'Review' }] } },
};
const APPS = [{ id: 'app-1', name: 'One' }, { id: 'app-2', name: 'Two', archived: true }];

function renderDrawer(props = {}, initialEntries = ['/']) {
  return render(
    <MemoryRouter initialEntries={initialEntries}>
      <TaskConfigDrawer
        open
        taskType="do:next"
        config={STAGED_CONFIG}
        apps={APPS}
        providers={[]}
        onClose={() => {}}
        onUpdate={() => {}}
        onTrigger={() => {}}
        onReset={() => {}}
        onUpdateOverride={() => {}}
        onBulkToggleOverride={() => {}}
        {...props}
      />
      <Link to="/elsewhere">go elsewhere</Link>
    </MemoryRouter>
  );
}

afterEach(() => {
  cleanup();
  vi.clearAllMocks();
});

describe('TaskConfigDrawer tabbed layout', () => {
  it('renders the taskType as the drawer title and keeps the header on every tab', async () => {
    renderDrawer();
    expect(screen.getByRole('dialog', { name: 'do:next' })).toBeInTheDocument();
    expect(screen.getByTestId('task-header')).toHaveTextContent('do:next');
  });

  it('shows all three section tabs with stage/app counts when both are present', () => {
    renderDrawer();
    expect(screen.queryByRole('combobox')).not.toBeInTheDocument();
    expect(screen.getByRole('tab', { name: /Stage config/ })).toBeInTheDocument();
    expect(screen.getByRole('tab', { name: /Global defaults/ })).toBeInTheDocument();
    expect(screen.getByRole('tab', { name: /Per-app options/ })).toBeInTheDocument();
    // Counts surface: 2 stages, 1 active (non-archived) app.
    expect(screen.getByRole('tab', { name: /Stage config/ })).toHaveTextContent('2');
    expect(screen.getByRole('tab', { name: /Per-app options/ })).toHaveTextContent('1');
  });

  it('opens the read-only setup guide and hands off to the existing stage editor', () => {
    const onUpdate = vi.fn();
    const onTrigger = vi.fn();
    renderDrawer({ onUpdate, onTrigger });
    expect(screen.getByRole('tab', { name: 'Setup guide' })).toHaveAttribute('aria-selected', 'true');
    expect(screen.getByText(/doesn’t enable, schedule, or run/)).toBeInTheDocument();
    expect(screen.queryByTestId('stage-config')).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Review settings' }));
    expect(screen.getByTestId('stage-config')).toBeInTheDocument();
    expect(onUpdate).not.toHaveBeenCalled();
    expect(onTrigger).not.toHaveBeenCalled();
    expect(screen.queryByTestId('global-config')).not.toBeInTheDocument();
    expect(screen.queryByTestId('override-list')).not.toBeInTheDocument();
  });

  it('switches to Global defaults and Per-app options on tab click', () => {
    renderDrawer();
    fireEvent.click(screen.getByRole('tab', { name: /Global defaults/ }));
    expect(screen.getByTestId('global-config')).toHaveTextContent('global:do:next');
    expect(screen.queryByTestId('stage-config')).not.toBeInTheDocument();

    fireEvent.click(screen.getByRole('tab', { name: /Per-app options/ }));
    expect(screen.getByTestId('override-list')).toHaveTextContent('overrides:do:next');
    expect(screen.queryByTestId('global-config')).not.toBeInTheDocument();
  });

  it('honors a deep-linked active tab from the taskTab URL param', () => {
    renderDrawer({}, ['/?taskTab=overrides']);
    expect(screen.getByTestId('override-list')).toBeInTheDocument();
    expect(screen.queryByTestId('stage-config')).not.toBeInTheDocument();
  });

  it('degrades a stale/invalid taskTab param to the default tab', () => {
    renderDrawer({}, ['/?taskTab=bogus']);
    expect(screen.getByRole('tab', { name: 'Setup guide' })).toHaveAttribute('aria-selected', 'true');
  });

  it('routes non-pipeline tasks to the global schedule controls', () => {
    renderDrawer({ config: { type: 'interval' } });
    expect(screen.queryByRole('tab', { name: /Stage config/ })).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Open schedule controls' }));
    expect(screen.getByTestId('global-config')).toBeInTheDocument();
  });

  it('offers no Per-app options for a task that never runs for an app', () => {
    renderDrawer({ taskType: 'universe-bible-images', config: { type: 'cron', programmatic: true } }, ['/?taskTab=overrides']);
    expect(screen.queryByRole('tab', { name: /Per-app options/ })).not.toBeInTheDocument();
    expect(screen.queryByTestId('override-list')).not.toBeInTheDocument();
  });

  it('hides the Per-app options tab when there are no active apps', () => {
    renderDrawer({ apps: [{ id: 'a', name: 'A', archived: true }] });
    expect(screen.queryByRole('tab', { name: /Per-app options/ })).not.toBeInTheDocument();
  });

  it('shows the Video settings tab only for the music-video-autopilot task', () => {
    renderDrawer({ taskType: 'music-video-autopilot', config: { type: 'on-demand' } });
    fireEvent.click(screen.getByRole('button', { name: 'Review settings' }));
    expect(screen.getByTestId('video-settings')).toBeInTheDocument();
    cleanup();
    renderDrawer();
    expect(screen.queryByRole('tab', { name: /Video settings/ })).not.toBeInTheDocument();
  });

  it('shows an instance-only handler’s pinned model without sending scope review to managed apps', () => {
    renderDrawer({
      taskType: 'universe-bible-describe',
      config: { type: 'on-demand', programmatic: true, model: 'demo-model', enabledAppCount: 2, totalAppCount: 3 },
    });
    expect(screen.getByText(/doesn’t take a managed app target/)).toBeInTheDocument();
    expect(screen.getByText(/Global model: demo-model/)).toBeInTheDocument();
    expect(screen.queryByText(/2 of 3 apps/)).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Review scope' }));
    expect(screen.getByTestId('global-config')).toBeInTheDocument();
    expect(screen.queryByTestId('override-list')).not.toBeInTheDocument();
  });

  it('renders nothing when config is not yet loaded', () => {
    const { container } = renderDrawer({ config: null });
    expect(container.querySelector('[role="dialog"]')).toBeNull();
  });

  describe('unsaved edit guard', () => {
    const openDirtyGlobal = (props = {}) => {
      renderDrawer(props, ['/?taskTab=global']);
      fireEvent.click(screen.getByRole('button', { name: 'make dirty' }));
    };
    const backdrop = () => screen.getByRole('dialog').previousElementSibling;

    it('closes immediately when nothing is unsaved', () => {
      const onClose = vi.fn();
      renderDrawer({ onClose }, ['/?taskTab=global']);
      fireEvent.click(backdrop());
      expect(onClose).toHaveBeenCalledTimes(1);
    });

    it.each([
      ['backdrop click', () => fireEvent.click(backdrop())],
      ['Esc', () => fireEvent.keyDown(document, { key: 'Escape' })],
    ])('asks before closing on %s with unsaved edits, and Keep editing stays open', (_name, dismiss) => {
      const onClose = vi.fn();
      openDirtyGlobal({ onClose });
      dismiss();
      expect(onClose).not.toHaveBeenCalled();
      expect(screen.getByText('Discard unsaved task changes?')).toBeInTheDocument();
      fireEvent.click(screen.getByRole('button', { name: 'Keep editing' }));
      expect(screen.queryByText('Discard unsaved task changes?')).not.toBeInTheDocument();
      expect(screen.getByTestId('global-config')).toBeInTheDocument();
      expect(onClose).not.toHaveBeenCalled();
    });

    it('closes only after Discard is confirmed', () => {
      const onClose = vi.fn();
      openDirtyGlobal({ onClose });
      fireEvent.click(backdrop());
      fireEvent.click(screen.getByRole('button', { name: 'Discard' }));
      expect(onClose).toHaveBeenCalledTimes(1);
    });

    it('asks before switching tabs with unsaved edits and switches on Discard', () => {
      openDirtyGlobal();
      fireEvent.click(screen.getByRole('tab', { name: /Per-app options/ }));
      expect(screen.getByText('Discard unsaved task changes?')).toBeInTheDocument();
      expect(screen.getByTestId('global-config')).toBeInTheDocument();
      fireEvent.click(screen.getByRole('button', { name: 'Keep editing' }));
      expect(screen.getByTestId('global-config')).toBeInTheDocument();
      fireEvent.click(screen.getByRole('tab', { name: /Per-app options/ }));
      fireEvent.click(screen.getByRole('button', { name: 'Discard' }));
      expect(screen.getByTestId('override-list')).toBeInTheDocument();
      expect(screen.queryByText('Discard unsaved task changes?')).not.toBeInTheDocument();
    });

    it('does not prompt on a later tab switch after a discard cleared the draft', () => {
      openDirtyGlobal();
      fireEvent.click(screen.getByRole('tab', { name: /Per-app options/ }));
      fireEvent.click(screen.getByRole('button', { name: 'Discard' }));
      fireEvent.click(screen.getByRole('tab', { name: /Global defaults/ }));
      fireEvent.click(screen.getByRole('tab', { name: /Per-app options/ }));
      expect(screen.queryByText('Discard unsaved task changes?')).not.toBeInTheDocument();
      expect(screen.getByTestId('override-list')).toBeInTheDocument();
    });

    it('guards unsaved Video settings edits on tab switch', () => {
      renderDrawer({ taskType: 'music-video-autopilot', config: { type: 'on-demand' } }, ['/?taskTab=video']);
      fireEvent.click(screen.getByRole('button', { name: 'make dirty' }));
      fireEvent.click(screen.getByRole('tab', { name: /Global defaults/ }));
      expect(screen.getByText('Discard unsaved task changes?')).toBeInTheDocument();
      expect(screen.getByTestId('video-settings')).toBeInTheDocument();
    });

    it('parks route navigation until the unsaved edits are discarded', async () => {
      openDirtyGlobal();
      fireEvent.click(screen.getByText('go elsewhere'));
      expect(await screen.findByText('Discard unsaved task changes and leave?')).toBeInTheDocument();
      fireEvent.click(screen.getByRole('button', { name: 'Discard' }));
      await waitFor(() => expect(screen.queryByText('Discard unsaved task changes and leave?')).not.toBeInTheDocument());
    });

    it('blocks backdrop clicks while a save is in flight', () => {
      const onClose = vi.fn();
      renderDrawer({ onClose }, ['/?taskTab=global']);
      fireEvent.click(screen.getByRole('button', { name: 'start save' }));
      fireEvent.click(backdrop());
      expect(onClose).not.toHaveBeenCalled();
      expect(screen.queryByText('Discard unsaved task changes?')).not.toBeInTheDocument();
    });
  });
});
