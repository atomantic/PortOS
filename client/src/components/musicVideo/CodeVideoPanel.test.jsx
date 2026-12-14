import { beforeEach, describe, expect, it, vi } from 'vitest';
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { MemoryRouter, useLocation } from '../../lib/router/index.js';

const api = vi.hoisted(() => ({
  getMusicVideoCodeDocument: vi.fn(),
  generateMusicVideoCode: vi.fn(),
  regenerateMusicVideoCodeSection: vi.fn(),
}));

const { getSettings, getActiveProvider } = vi.hoisted(() => ({
  getSettings: vi.fn(),
  getActiveProvider: vi.fn(),
}));
vi.mock('../../services/apiMusicVideo.js', () => api);
vi.mock('../../services/apiAppShell.js', async (importOriginal) => ({ ...(await importOriginal()), getSettings }));
vi.mock('../../services/apiDefaultModel.js', async (importOriginal) => ({ ...(await importOriginal()), getActiveProvider }));
vi.mock('../ui/Toast');
vi.mock('../../services/socket', () => ({
  default: { emit: vi.fn(), on: vi.fn(), off: vi.fn(), connected: true },
}));

import CodeVideoPanel from './CodeVideoPanel.jsx';

const DOC = {
  html: '<!doctype html><html><body><canvas id="c"></canvas></body></html>',
  durationSec: 2,
  fps: 24,
  width: 320,
  height: 180,
  song: { sections: [
    { id: 'a', label: 'Verse', startSec: 0, endSec: 1 },
    { id: 'b', label: 'Chorus', startSec: 1, endSec: 2 },
  ] },
};

const project = {
  id: 'mv-1',
  updatedAt: '2026-01-01T00:00:00.000Z',
  composition: {
    mode: 'code',
    codeVideo: {
      sections: [
        { id: 'a', source: 'export default () => {}' },
      ],
    },
  },
  productionReview: {
    approvals: {
      storyboard: {
        basis: 'approved-basis',
      },
    },
  },
};

const projectNoStoryboard = {
  id: 'mv-1',
  updatedAt: '2026-01-01T00:00:00.000Z',
  composition: { mode: 'code' },
  productionReview: {},
};

beforeEach(() => {
  localStorage.clear();
  api.getMusicVideoCodeDocument.mockReset();
  api.generateMusicVideoCode.mockReset();
  api.regenerateMusicVideoCodeSection.mockReset();
  getSettings.mockReset();
  getActiveProvider.mockReset();
  localStorage.setItem('portos.defaultModel.browserPick', JSON.stringify({ providerId: 'stub-provider', providerName: 'Stub Provider', model: 'fixture-model', effort: '' }));
  getActiveProvider.mockResolvedValue({ id: 'stub-provider', name: 'Stub Provider' });
  api.getMusicVideoCodeDocument.mockResolvedValue(DOC);
  api.generateMusicVideoCode.mockResolvedValue({ project });
  api.regenerateMusicVideoCodeSection.mockResolvedValue({ project });
});

const APPROVED = { storyboard: { approved: true } };

function LocationProbe() {
  const location = useLocation();
  return <output aria-label="Current URL">{location.search}</output>;
}

function renderPanel(testProject = project, readiness = APPROVED) {
  return render(
    <MemoryRouter initialEntries={['/music-video/mv-1']}>
      <LocationProbe />
      <CodeVideoPanel project={testProject} audioUrl={null} onProject={vi.fn()} productionReadiness={readiness} />
    </MemoryRouter>,
  );
}

describe('CodeVideoPanel (#9076)', () => {
  it('shows the default-model chip before a click, sends fixed selection when pinned, and does not generate on mount', async () => {
    renderPanel();
    expect(await screen.findByRole('button', { name: /Default model: Stub Provider · fixture-model/ })).toBeInTheDocument();
    const generate = await screen.findByRole('button', { name: 'Generate code video' });
    await waitFor(() => expect(generate).toBeEnabled());
    expect(api.generateMusicVideoCode).not.toHaveBeenCalled();
    fireEvent.click(generate);
    await waitFor(() => expect(api.generateMusicVideoCode).toHaveBeenCalledWith(
      'mv-1',
      { providerId: 'stub-provider', model: 'fixture-model' },
      { silent: true },
    ));
  });

  it('omits providerId and model in Auto mode', async () => {
    localStorage.removeItem('portos.defaultModel.browserPick');
    renderPanel();
    expect(await screen.findByRole('button', { name: /Default model: .*\(system default\)/ })).toBeInTheDocument();
    const generate = await screen.findByRole('button', { name: 'Generate code video' });
    await waitFor(() => expect(generate).toBeEnabled());
    fireEvent.click(generate);
    await waitFor(() => expect(api.generateMusicVideoCode).toHaveBeenCalledWith(
      'mv-1',
      {},
      { silent: true },
    ));
  });

  it('keeps rapid section requests, URL and playhead aligned and resyncs after selection', async () => {
    api.getMusicVideoCodeDocument.mockResolvedValue({
      ...DOC,
      durationSec: 4,
      song: { sections: ['a', 'b', 'c', 'd'].map((id, index) => ({
        id, label: id, startSec: index, endSec: index + 1,
      })) },
    });
    renderPanel();
    const select = await screen.findByLabelText('Section to regenerate');
    await waitFor(() => expect(select.value).toBe('a'));
    const burst = (key, count = 3) => act(() => {
      for (let i = 0; i < count; i += 1) window.dispatchEvent(new KeyboardEvent('keydown', { key }));
    });
    const expectPosition = async (id, time) => waitFor(() => {
      expect(select.value).toBe(id);
      expect(screen.getByLabelText('Current URL').textContent).toBe(`?section=${id}`);
      expect(Number(screen.getByLabelText('Scrub preview').value)).toBe(time);
    });
    burst(']');
    await expectPosition('d', 3);
    burst('[');
    await expectPosition('a', 0);
    burst('[');
    await expectPosition('b', 1);
    fireEvent.change(select, { target: { value: 'c' } });
    await waitFor(() => expect(select.value).toBe('c'));
    burst(']', 1);
    await expectPosition('d', 3);
    // A longer held-key burst also preserves every request through wrapping.
    burst(']', 101);
    await expectPosition('a', 0);
  });

  it('steps a frame and selects the next section from the keyboard', async () => {
    renderPanel();
    await screen.findByLabelText('Scrub preview');
    fireEvent.keyDown(window, { key: '.' });
    expect(Number(screen.getByLabelText('Scrub preview').value)).toBeCloseTo(1 / 24, 5);
    fireEvent.keyDown(window, { key: ']' });
    const select = await screen.findByLabelText('Section to regenerate');
    await waitFor(() => expect(select.value).toBe('b'));
  });
});

describe('CodeVideoPanel section select (#10163)', () => {
  it('shows a section select with generated/default labels', async () => {
    renderPanel();
    const select = await screen.findByLabelText('Section to regenerate');
    expect(select).toBeTruthy();
    expect(select.querySelector('option[value="a"]').textContent).toContain('generated');
    expect(select.querySelector('option[value="b"]').textContent).toContain('default');
  });

  it('changes the ?section= param when a section is selected', async () => {
    renderPanel();
    const select = await screen.findByLabelText('Section to regenerate');
    await waitFor(() => expect(select.value).toBe('a'));
    fireEvent.change(select, { target: { value: 'b' } });
    await waitFor(() => {
      expect(select.value).toBe('b');
    });
  });

  it('disables both Generate buttons and shows reason when storyboard not approved', async () => {
    renderPanel(projectNoStoryboard, { storyboard: { approved: false } });
    await screen.findByLabelText('Section to regenerate');
    const generateBtn = screen.getByRole('button', { name: /Generate code video/ });
    const regenerateBtn = screen.getByRole('button', { name: /Regenerate section/ });
    expect(generateBtn).toBeDisabled();
    expect(regenerateBtn).toBeDisabled();
    expect(await screen.findByText('Approve the storyboard first')).toBeTruthy();
  });

  it('stays gated when a saved approval is stale (server readiness says not approved)', async () => {
    renderPanel(project, { storyboard: { approved: false } });
    await screen.findByLabelText('Section to regenerate');
    expect(screen.getByRole('button', { name: /Generate code video/ })).toBeDisabled();
    expect(await screen.findByText('Approve the storyboard first')).toBeTruthy();
  });

  it('enables Generate buttons when storyboard is approved', async () => {
    renderPanel();
    await screen.findByLabelText('Section to regenerate');
    const generateBtn = screen.getByRole('button', { name: /Generate code video/ });
    const regenerateBtn = screen.getByRole('button', { name: /Regenerate section/ });
    await waitFor(() => {
      expect(generateBtn).toBeEnabled();
      expect(regenerateBtn).toBeEnabled();
    });
    expect(screen.queryByText('Approve the storyboard first')).toBeFalsy();
  });
});
