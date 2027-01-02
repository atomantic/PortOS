import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { MemoryRouter } from '../../lib/router/index.js';
import { previewStoryboardPanelNode } from '../../services/apiStoryboards.js';
import PanelMakeTab from './PanelMakeTab';

vi.mock('../../services/apiStoryboards.js', () => ({
  getStoryboardPanelMake: vi.fn(async () => ({ linkedRefs: [] })),
  previewStoryboardPanelNode: vi.fn(),
  listStoryboardRecipes: vi.fn(async () => []),
}));
vi.mock('../../services/socket', () => ({ default: { on: vi.fn(), off: vi.fn() } }));

const ran = (state) => ({ takeIds: [], completedJobIds: [], failedJobIds: [], jobIds: [], promptAdditions: [], sentRefs: [], skippedRefs: [], ...state });
const tab = ({ action, updatedAt, state = null, recipe = null }) => {
  const panel = {
    id: 'panel-1', action, castIds: [], environmentIds: [], objectIds: [], takes: [], selectedTakeId: null,
    make: state ? { nodes: { 'node-image': ran(state) } } : null,
  };
  return (
    <MemoryRouter>
      <PanelMakeTab board={{ id: 'sb-1', artStyle: 'pencil', recipe, updatedAt }} found={{ panel, beat: { id: 'beat-1', panels: [panel] } }} sketchNonce={() => 0} handlers={{}} />
    </MemoryRouter>
  );
};
const section = (name) => within(screen.getByRole('region', { name }));
const openFull = (name) => fireEvent.click(section(name).getByRole('button', { name: 'Show full prompt' }));

beforeEach(() => { previewStoryboardPanelNode.mockReset(); });

describe('image node prompts on the Prompts tab', () => {
  // Uniquely catches the last run's prompt hiding the one the next press of Draw sends.
  it('shows the next prompt and the last one after a run, each under its label', async () => {
    previewStoryboardPanelNode.mockResolvedValue({ sentPrompt: 'Draw: Doors', promptAdditions: [{ id: 'style', label: 'Style', text: 'Pencil' }], sentRefs: [], skippedRefs: [] });
    const view = render(tab({ action: 'Doors', updatedAt: '1' }));
    await waitFor(() => expect(section('Next').getByRole('button', { name: 'Show full prompt' })).toBeInTheDocument());
    expect(previewStoryboardPanelNode).toHaveBeenLastCalledWith('sb-1', 'panel-1', 'node-image', { silent: true });
    expect(screen.queryByRole('region', { name: 'Last sent' })).toBeNull();

    previewStoryboardPanelNode.mockResolvedValue({
      sentPrompt: 'Draw: Hallway', promptAdditions: [{ id: 'style', label: 'Style', text: 'Pencil' }],
      sentRefs: [{ image: 'coat.png', label: 'Her coat' }], skippedRefs: [],
    });
    view.rerender(tab({ action: 'Hallway', updatedAt: '2', state: {
      status: 'done', sentPrompt: 'Draw: Doors', promptAdditions: [{ id: 'style', label: 'Style', text: 'Pencil' }],
      sentRefs: [{ image: 'a.png', label: 'Ana' }, { image: 'b.png', label: 'Ben' }, { image: 'c.png', label: 'Gym' }],
      skippedRefs: [{ image: 'd.png', label: 'Dee', reason: 'limit' }, { image: 'gone.png', label: '', reason: 'missing' }],
    } }));
    await waitFor(() => expect(section('Next').getByRole('img', { name: 'Her coat' })).toBeInTheDocument());
    openFull('Next');
    openFull('Last sent');
    expect(section('Next').getByText('Draw: Hallway')).toBeInTheDocument();
    expect(section('Last sent').getByText('Draw: Doors')).toBeInTheDocument();

    // The last run names what it left out, and why.
    expect(section('Last sent').getByText('Not sent: this model takes at most 3')).toBeInTheDocument();
    expect(within(section('Last sent').getByRole('list', { name: 'Last sent: references not sent' })).getByRole('img', { name: 'Dee' })).toBeInTheDocument();
    expect(section('Last sent').getByText('Not sent, the file is missing: gone.png')).toBeInTheDocument();
  });

  it('says why the next run would be refused, and keeps the last prompt readable', async () => {
    previewStoryboardPanelNode.mockRejectedValue(new Error('Google Imagegen is disabled'));
    render(tab({ action: 'Doors', updatedAt: '1', state: { status: 'done', sentPrompt: 'Draw: Doors', skippedRefs: [{ image: 'd.png', label: 'Dee', reason: 'limit' }] } }));
    expect(await screen.findByText('Google Imagegen is disabled')).toBeInTheDocument();
    expect(section('Last sent').getByText('Not sent: this model takes no input picture')).toBeInTheDocument();
    openFull('Last sent');
    expect(section('Last sent').getByText('Draw: Doors')).toBeInTheDocument();
  });

  it('asks for no preview while the shot is empty', () => {
    render(tab({ action: '', updatedAt: '1' }));
    expect(screen.getByText('No prompt yet: run the node that feeds it.')).toBeInTheDocument();
    expect(screen.queryByRole('region', { name: 'Next' })).toBeNull();
    expect(previewStoryboardPanelNode).not.toHaveBeenCalled();
  });
});
