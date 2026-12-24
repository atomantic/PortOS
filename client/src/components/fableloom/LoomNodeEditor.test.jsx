import { useState } from 'react';
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { act, render, screen, waitFor } from '@testing-library/react';
import { MemoryRouter } from '../../lib/router/index.js';
import userEvent from '@testing-library/user-event';
import { findEnabledByRole } from '../../test/enabledBarrier.js';

vi.mock('../../services/apiFableLoom.js', () => ({
  addLoomTransition: vi.fn(),
  branchLoomNode: vi.fn(),
  deleteLoomNode: vi.fn(),
  deleteLoomTransition: vi.fn(),
  updateLoomNode: vi.fn(),
  updateLoomTransition: vi.fn(),
}));

const pickerMocks = vi.hoisted(() => ({
  item: { id: 'upload-example', filename: 'upload-example.mp4' },
  props: vi.fn(),
}));
vi.mock('../videoGen/GalleryVideoPicker', () => ({
  default: (props) => {
    pickerMocks.props(props);
    return props.open ? (
      <button type="button" onClick={() => props.onSelect(pickerMocks.item)}>
        Pick gallery video
      </button>
    ) : null;
  },
}));

import {
  addLoomTransition,
  branchLoomNode,
  deleteLoomNode,
  deleteLoomTransition,
  updateLoomNode,
  updateLoomTransition,
} from '../../services/apiFableLoom.js';
import LoomNodeEditor from './LoomNodeEditor';

const loom = { id: 'loom-1', name: 'Example Story', format: 'teleplay', styleNotes: '' };
const scene = 'EXT. ANCIENT GATE - NIGHT\n\nThe gate groans open.';

// One scene with a single existing path, plus a second scene to point at.
const makeNodes = (transitions) => ([
  {
    id: 'n1', title: 'The Gate', prose: scene, image: 'scene.png',
    imagePrompt: 'an ancient gate', videoPrompt: 'The gate opens in one continuous shot.',
    cameraMovement: 'slow-dolly-in', transitions,
    playbackMode: 'decision',
  },
  { id: 'n2', title: 'Inside', prose: 'Torchlight.', transitions: [] },
]);

const existingPath = { id: 'tr-1', targetNodeId: 'n2', intent: 'enter', triggers: ['go in'], description: '' };

const renderEditor = (transitions = [existingPath]) => {
  const nodes = makeNodes(transitions);
  const episode = { id: 'ep-1', startNodeId: 'n1', nodes };
  const onLoomUpdate = vi.fn();
  const onGenerateImage = vi.fn().mockResolvedValue({ jobId: 'image-1' });
  const onGenerateVideo = vi.fn().mockResolvedValue({ jobId: 'video-1' });
  const onAutomateFalVideo = vi.fn();
  render(
    <MemoryRouter>
      <LoomNodeEditor
        loom={loom}
        episode={episode}
        node={nodes[0]}
        universe={{
          id: 'universe-1',
          characters: [{ id: 'char-1', name: 'Aria', wardrobes: [{ id: 'coat', name: 'Travel coat' }] }],
          places: [{ id: 'place-1', name: 'Atrium' }],
          objects: [{ id: 'object-1', name: 'Compass' }],
        }}
        onLoomUpdate={onLoomUpdate}
        onClearSelection={() => {}}
        onGenerateImage={onGenerateImage}
        onGenerateVideo={onGenerateVideo}
        onAutomateFalVideo={onAutomateFalVideo}
      />
    </MemoryRouter>,
  );
  return { onLoomUpdate, onGenerateImage, onGenerateVideo, onAutomateFalVideo };
};

const loomWith = (...nodes) => ({ ...loom, episodes: [{ id: 'ep-1', nodes }] });

// Folds loom updates back into props the way the story page does.
function LiveEditor({ nodes }) {
  const [current, setCurrent] = useState(nodes);
  return (
    <LoomNodeEditor
      loom={loom}
      episode={{ id: 'ep-1', nodes: current }}
      node={current[0]}
      onLoomUpdate={(next) => { if (next?.episodes) setCurrent(next.episodes[0].nodes); }}
      onClearSelection={() => {}}
    />
  );
}

const editorFor = (node) => (
  <LoomNodeEditor
    loom={loom}
    episode={{ id: 'ep-1', nodes: [node, makeNodes([])[1]] }}
    node={node}
    onLoomUpdate={vi.fn()}
    onClearSelection={() => {}}
  />
);

const renderHelperEditor = () => {
  const nodes = makeNodes([existingPath]);
  nodes[0].audienceConnection = 'connected';
  const helperLoom = {
    ...loom,
    participationMode: 'helper',
    audienceCommunicationMedium: 'a field radio',
  };
  render(
    <LoomNodeEditor
      loom={helperLoom}
      episode={{ id: 'ep-1', startNodeId: 'n1', nodes }}
      node={nodes[0]}
      onLoomUpdate={vi.fn()}
      onClearSelection={() => {}}
    />,
  );
};

const renderCanonicalEditor = (presence = 'onscreen', character = {}, { loomFields = {}, nodeFields = {} } = {}) => {
  const nodes = makeNodes([]);
  Object.assign(nodes[0], nodeFields);
  nodes[0].protagonistPresence = presence;
  nodes[0].visualCanon = {
    mode: 'locked',
    characterAppearances: presence === 'offscreen' ? [{ characterId: 'char-1', wardrobeId: 'coat' }] : [],
    placeId: null,
    objectIds: [],
    continuitySourceNodeId: null,
    shotNotes: '',
    storyboardImageApproved: false,
  };
  const canonicalLoom = {
    ...loom,
    protagonistCharacterId: 'char-1',
    protagonistWardrobeId: 'coat',
    protagonistWardrobeLocked: true,
    ...loomFields,
  };
  render(
    <MemoryRouter>
      <LoomNodeEditor
        loom={canonicalLoom}
        episode={{ id: 'ep-1', startNodeId: 'n1', nodes }}
        node={nodes[0]}
        universe={{
          id: 'universe-1',
          characters: [{ id: 'char-1', name: 'Aria', wardrobes: [{ id: 'coat', name: 'Travel coat' }], ...character }],
          places: [],
          objects: [],
        }}
        onLoomUpdate={vi.fn()}
        onClearSelection={() => {}}
        onGenerateImage={vi.fn()}
        onGenerateVideo={vi.fn()}
      />
    </MemoryRouter>,
  );
};

beforeEach(() => {
  vi.clearAllMocks();
  pickerMocks.item = { id: 'upload-example', filename: 'upload-example.mp4' };
});

describe('LoomNodeEditor paths', () => {
  it('requires confirmation before deleting a scene', async () => {
    const user = userEvent.setup();
    const onClearSelection = vi.fn();
    const nodes = makeNodes([]);
    deleteLoomNode.mockResolvedValue({ id: 'loom-1' });
    render(
      <LoomNodeEditor
        loom={loom}
        episode={{ id: 'ep-1', startNodeId: 'n1', nodes }}
        node={nodes[0]}
        onLoomUpdate={vi.fn()}
        onClearSelection={onClearSelection}
      />,
    );

    const trash = screen.getByRole('button', { name: 'Delete scene' });
    expect(trash).toHaveClass('min-h-[44px]', 'min-w-[44px]');
    await user.click(trash);

    expect(deleteLoomNode).not.toHaveBeenCalled();
    expect(screen.getByRole('group')).toHaveTextContent('Delete scene?');

    await user.click(screen.getByRole('button', { name: 'Delete' }));

    await waitFor(() => expect(deleteLoomNode).toHaveBeenCalledWith('loom-1', 'ep-1', 'n1'));
    expect(onClearSelection).toHaveBeenCalledTimes(1);
  });

  it('creates a path server-side first, so the new row already carries its id', async () => {
    const user = userEvent.setup();
    const minted = { id: 'tr-9', targetNodeId: 'n2', intent: '', triggers: [], description: '' };
    addLoomTransition.mockResolvedValue({ loom: { id: 'loom-1' }, transition: minted });
    const { onLoomUpdate } = renderEditor([]);

    await user.click(screen.getByRole('button', { name: '+ Add path' }));

    await waitFor(() => expect(addLoomTransition).toHaveBeenCalledTimes(1));
    expect(addLoomTransition).toHaveBeenCalledWith(
      'loom-1', 'ep-1', 'n1', { targetNodeId: 'n2', intent: '' }, { silent: true },
    );
    expect(onLoomUpdate).toHaveBeenCalledWith({ id: 'loom-1' });
    await waitFor(() => expect(screen.getByText('Viewer paths (1)')).toBeInTheDocument());
    // The whole-array node PATCH is not how a path is added any more.
    expect(updateLoomNode).not.toHaveBeenCalled();
  });

  it('saves one edited row by id rather than replaying the array', async () => {
    const user = userEvent.setup();
    updateLoomTransition.mockResolvedValue({ id: 'loom-1' });
    renderEditor();

    const intent = screen.getByLabelText('Intent');
    await user.clear(intent);
    await user.type(intent, 'slip past');
    await user.tab();

    await waitFor(() => expect(updateLoomTransition).toHaveBeenCalledTimes(1));
    expect(updateLoomTransition).toHaveBeenCalledWith('loom-1', 'ep-1', 'n1', 'tr-1', {
      targetNodeId: 'n2', intent: 'slip past', triggers: ['go in'], description: '',
    }, { silent: true });
    expect(updateLoomNode).not.toHaveBeenCalled();
  });

  it('skips the round-trip when a blurred row still matches the record', async () => {
    const user = userEvent.setup();
    renderEditor();

    await user.click(screen.getByLabelText('Intent'));
    await user.tab();

    expect(updateLoomTransition).not.toHaveBeenCalled();
  });

  it('deletes one path by id', async () => {
    const user = userEvent.setup();
    deleteLoomTransition.mockResolvedValue({ id: 'loom-1' });
    const { onLoomUpdate } = renderEditor();

    await user.click(screen.getByRole('button', { name: 'Remove path' }));

    await waitFor(() => expect(deleteLoomTransition).toHaveBeenCalledTimes(1));
    expect(deleteLoomTransition).toHaveBeenCalledWith('loom-1', 'ep-1', 'n1', 'tr-1', { silent: true });
    expect(onLoomUpdate).toHaveBeenCalledWith({ id: 'loom-1' });
    expect(screen.getByText('Viewer paths (0)')).toBeInTheDocument();
  });
});

describe('LoomNodeEditor scene media', () => {
  it('selects a protagonist from the linked Universe and surfaces reference readiness', async () => {
    const user = userEvent.setup();
    updateLoomNode.mockResolvedValue({ id: 'loom-1' });
    renderEditor();

    await user.click(screen.getByLabelText('Live conversation window (off-screen voice)'));
    await user.selectOptions(screen.getByLabelText('Protagonist character'), 'char-1');

    await waitFor(() => expect(updateLoomNode).toHaveBeenLastCalledWith(
      'loom-1', 'ep-1', 'n1', {
        interactionWindow: expect.objectContaining({
          enabled: true,
          protagonistCharacterId: 'char-1',
        }),
      }, { silent: true },
    ));
    expect(screen.getByRole('status')).toHaveTextContent('Needs character sheet');
    expect(screen.getByRole('link', { name: 'Open Universe character sheets' })).toHaveAttribute(
      'href', '/universes/universe-1?tab=cast',
    );
  });

  it('does not call a pack ready in the canon or live section while a role has two approved images', async () => {
    const user = userEvent.setup();
    updateLoomNode.mockResolvedValue({ id: 'loom-1' });
    const assets = ['neutral', 'neutral', 'profile', 'full-body']
      .map((role, index) => ({ role, imageRef: `image-${index}.png`, approved: true }));
    renderCanonicalEditor('onscreen', { identityPack: { assets } });
    await user.click(screen.getByLabelText('Live conversation window (off-screen voice)'));

    expect(screen.getAllByText('More than one approved image for neutral. Keep one.')).toHaveLength(2);
    expect(screen.queryByText('Identity pack ready')).not.toBeInTheDocument();
  });

  it.each([[false, 'off-screen'], [true, 'on-screen']])('names the presence that a render uses by default (ending: %s)', (isEnding, presence) => {
    renderCanonicalEditor(null, {}, {
      loomFields: { participationMode: 'helper', audienceCommunicationMedium: 'radio' },
      nodeFields: { isEnding, playbackMode: 'decision', audienceConnection: 'connected' },
    });
    expect(screen.getByRole('option', { name: `Inherit story default (${presence})` })).toBeInTheDocument();
    expect(Boolean(screen.queryByText(/^Side-device conversation/))).toBe(!isEnding);
  });

  it('persists structured canon bindings and explicit storyboard approval', async () => {
    const user = userEvent.setup();
    updateLoomNode.mockResolvedValue({ id: 'loom-1' });
    renderEditor();

    await user.click(screen.getByLabelText('Bind this shot to Universe canon'));
    await user.click(screen.getByLabelText('Aria'));
    await user.selectOptions(screen.getByLabelText('Aria wardrobe'), 'coat');
    await user.selectOptions(screen.getByLabelText('Location'), 'place-1');
    await user.click(screen.getByLabelText('Compass'));
    await user.click(screen.getByLabelText("Approve the current storyboard image as this shot's video first frame"));

    await waitFor(() => expect(updateLoomNode).toHaveBeenLastCalledWith(
      'loom-1', 'ep-1', 'n1',
      { visualCanon: expect.objectContaining({
        mode: 'locked',
        characterAppearances: [expect.objectContaining({ characterId: 'char-1', wardrobeId: 'coat' })],
        placeId: 'place-1', objectIds: ['object-1'], storyboardImageApproved: true,
      }) },
      { silent: true },
    ));
  });

  it('resets storyboard approval for a replacement image and preserves unsaved shot notes', async () => {
    const user = userEvent.setup();
    updateLoomNode.mockResolvedValue({ id: 'loom-1' });
    const [node] = makeNodes([]);
    node.visualCanon = {
      mode: 'locked',
      characterAppearances: [],
      objectIds: [],
      shotNotes: 'Original notes',
      storyboardImageApproved: true,
    };
    const editor = (currentNode) => (
      <LoomNodeEditor
        loom={loom}
        episode={{ id: 'ep-1', startNodeId: 'n1', nodes: [currentNode] }}
        node={currentNode}
        onLoomUpdate={vi.fn()}
        onClearSelection={() => {}}
      />
    );
    const { rerender } = render(editor(node));

    const approval = screen.getByRole('checkbox', { name: 'Approve storyboard image for video' });
    expect(approval).toBeChecked();

    const notes = screen.getByLabelText('Shot continuity notes');
    await user.clear(notes);
    await user.type(notes, 'Keep the gate in frame');
    expect(updateLoomNode).not.toHaveBeenCalled();

    rerender(editor({
      ...node,
      image: 'scene-replacement.png',
      visualCanon: { ...node.visualCanon, storyboardImageApproved: false },
    }));

    expect(approval).not.toBeChecked();
    expect(notes).toHaveValue('Keep the gate in frame');

    await user.tab();
    expect(updateLoomNode).toHaveBeenCalledExactlyOnceWith(
      'loom-1', 'ep-1', 'n1',
      { visualCanon: { ...node.visualCanon, shotNotes: 'Keep the gate in frame', storyboardImageApproved: false } },
      { silent: true },
    );
  });

  it('shows canon that was deleted from the Universe and lets the author remove it', async () => {
    const user = userEvent.setup();
    updateLoomNode.mockResolvedValue({ id: 'loom-1' });
    const [node, ...rest] = makeNodes([existingPath]);
    node.visualCanon = {
      mode: 'locked', characterAppearances: [{ characterId: 'char-1' }, { characterId: 'char-gone' }], placeId: 'place-gone',
      objectIds: ['object-gone'], continuitySourceNodeId: null, shotNotes: '', storyboardImageApproved: false,
    };
    render(
      <MemoryRouter>
        <LoomNodeEditor
          loom={loom} episode={{ id: 'ep-1', startNodeId: 'n1', nodes: [node, ...rest] }} node={node}
          universe={{ id: 'universe-1', characters: [{ id: 'char-1', name: 'Aria' }], places: [], objects: [] }}
          onLoomUpdate={vi.fn()} onClearSelection={() => {}}
        />
      </MemoryRouter>,
    );
    const lastCanon = () => updateLoomNode.mock.lastCall[3].visualCanon;

    await user.click(screen.getByRole('checkbox', { name: 'Missing Universe character (char-gone)' }));
    expect(lastCanon().characterAppearances).toEqual([{ characterId: 'char-1' }]);
    await user.click(screen.getByRole('checkbox', { name: 'Missing object (object-gone)' }));
    expect(lastCanon().objectIds).toEqual([]);
    expect(screen.getByRole('combobox', { name: 'Location' })).toHaveValue('place-gone');
    await user.selectOptions(screen.getByRole('combobox', { name: 'Location' }), '');
    expect(lastCanon()).toMatchObject({ characterAppearances: [{ characterId: 'char-1' }], placeId: null, objectIds: [] });
  });

  it('offers the canonical protagonist as a one-click visual-cast binding', async () => {
    const user = userEvent.setup();
    updateLoomNode.mockResolvedValue({ id: 'loom-1' });
    renderCanonicalEditor('onscreen', {}, { loomFields: { protagonistWardrobeLocked: false } });

    await user.click(screen.getByRole('button', { name: 'Add canonical protagonist to visual cast' }));

    await waitFor(() => expect(updateLoomNode).toHaveBeenCalledWith(
      'loom-1', 'ep-1', 'n1', {
        visualCanon: expect.objectContaining({
          characterAppearances: [{
            characterId: 'char-1', wardrobeId: null, expression: '', continuityNotes: '',
          }],
        }),
      }, { silent: true },
    ));
    // The scene follows the wardrobe of the story, also after a change there.
    expect(screen.getByRole('combobox', { name: 'Aria wardrobe' })).toHaveDisplayValue('Story wardrobe (Travel coat)');
  });

  it('removes the protagonist visual binding when a scene becomes off-screen', async () => {
    const user = userEvent.setup();
    updateLoomNode.mockResolvedValue({ id: 'loom-1' });
    renderCanonicalEditor('offscreen');

    await user.selectOptions(screen.getByLabelText('Visual protagonist presence'), 'offscreen');

    await waitFor(() => expect(updateLoomNode).toHaveBeenCalledWith(
      'loom-1', 'ep-1', 'n1', {
        protagonistPresence: 'offscreen',
        visualCanon: expect.objectContaining({ characterAppearances: [] }),
      }, { silent: true },
    ));
    expect(screen.getByText(/Side-device conversation/)).toBeInTheDocument();
  });

  it('keeps the character of a live conversation that is off in the scene when it becomes off-screen', async () => {
    const user = userEvent.setup();
    updateLoomNode.mockResolvedValue({ id: 'loom-1' });
    renderCanonicalEditor('offscreen', {}, {
      loomFields: { protagonistCharacterId: 'char-2' },
      nodeFields: { interactionWindow: { enabled: false, protagonistCharacterId: 'char-1', protagonistPresence: 'offscreen' } },
    });

    await user.selectOptions(screen.getByLabelText('Visual protagonist presence'), 'offscreen');

    await waitFor(() => expect(updateLoomNode).toHaveBeenCalledWith('loom-1', 'ep-1', 'n1', {
      protagonistPresence: 'offscreen',
      visualCanon: expect.objectContaining({ characterAppearances: [{ characterId: 'char-1', wardrobeId: 'coat' }] }),
    }, { silent: true }));
  });

  it('queues a local video from the teleplay scene and rendered still', async () => {
    const user = userEvent.setup();
    const { onGenerateVideo } = renderEditor();

    expect(screen.getByLabelText('Video prompt')).toHaveValue('The gate opens in one continuous shot.');
    expect(screen.getByLabelText('Camera movement')).toHaveValue('slow-dolly-in');
    await user.click(screen.getByRole('button', { name: 'Generate video' }));

    await waitFor(() => expect(onGenerateVideo).toHaveBeenCalledTimes(1));
    expect(onGenerateVideo).toHaveBeenCalledWith(expect.objectContaining({
      id: 'n1', prose: scene, image: 'scene.png',
      videoPrompt: 'The gate opens in one continuous shot.', cameraMovement: 'slow-dolly-in',
    }));
  });

  it('saves and hands the current scene direction to fal browser automation', async () => {
    const user = userEvent.setup();
    updateLoomNode.mockResolvedValue({ id: 'loom-1' });
    const { onAutomateFalVideo } = renderEditor();

    await user.clear(screen.getByLabelText('Video prompt'));
    await user.type(screen.getByLabelText('Video prompt'), 'A fast practical-effects reveal.');
    await user.tab();
    await waitFor(() => expect(updateLoomNode).toHaveBeenCalledWith(
      'loom-1', 'ep-1', 'n1', { videoPrompt: 'A fast practical-effects reveal.' }, { silent: true },
    ));
    await findEnabledByRole('button', { name: 'Automate fal.ai' });
    await user.click(screen.getByRole('button', { name: 'Automate fal.ai' }));

    await waitFor(() => expect(onAutomateFalVideo).toHaveBeenCalledWith(expect.objectContaining({
      id: 'n1', videoPrompt: 'A fast practical-effects reveal.', cameraMovement: 'slow-dolly-in',
    })));
  });

  it('attaches an uploaded fal MP4 through the durable gallery history id', async () => {
    const user = userEvent.setup();
    updateLoomNode.mockResolvedValue({ id: 'loom-1' });
    renderEditor();

    await user.click(screen.getByRole('button', { name: 'Attach video' }));
    expect(pickerMocks.props).toHaveBeenLastCalledWith(expect.objectContaining({
      accept: 'video/mp4,.mp4',
    }));
    await user.click(screen.getByRole('button', { name: 'Pick gallery video' }));

    await waitFor(() => expect(updateLoomNode).toHaveBeenCalledWith(
      'loom-1', 'ep-1', 'n1', { videoHistoryId: 'upload-example' }, { silent: true },
    ));
  });

  it('refuses a non-MP4 history record that scene playback cannot address', async () => {
    const user = userEvent.setup();
    pickerMocks.item = { id: 'upload-example', filename: 'upload-example.mov' };
    renderEditor();

    await user.click(screen.getByRole('button', { name: 'Attach video' }));
    await user.click(screen.getByRole('button', { name: 'Pick gallery video' }));

    expect(updateLoomNode).not.toHaveBeenCalled();
  });

  it('uses the scene for text-to-video when no rendered still exists', async () => {
    const user = userEvent.setup();
    const onGenerateVideo = vi.fn().mockResolvedValue({ jobId: 'video-2' });
    const nodes = makeNodes([]).map((node) => node.id === 'n1'
      ? { ...node, image: null, videoPrompt: '', cameraMovement: '' }
      : node);
    render(
      <LoomNodeEditor
        loom={loom}
        episode={{ id: 'ep-1', nodes }}
        node={nodes[0]}
        onLoomUpdate={vi.fn()}
        onClearSelection={() => {}}
        onGenerateImage={vi.fn()}
        onGenerateVideo={onGenerateVideo}
      />,
    );

    await user.click(screen.getByRole('button', { name: 'Generate video' }));

    await waitFor(() => expect(onGenerateVideo).toHaveBeenCalledTimes(1));
    expect(onGenerateVideo).toHaveBeenCalledWith(expect.objectContaining({
      prose: scene, videoPrompt: '', image: null,
    }));
  });

  it('persists a selected camera movement from the shared vocabulary', async () => {
    const user = userEvent.setup();
    updateLoomNode.mockResolvedValue({ id: 'loom-1' });
    renderEditor();

    await user.selectOptions(screen.getByLabelText('Camera movement'), 'orbit-180');

    await waitFor(() => expect(updateLoomNode).toHaveBeenCalledWith(
      'loom-1', 'ep-1', 'n1', { cameraMovement: 'orbit-180' }, { silent: true },
    ));
  });

  it('marks a scene as an automatic cut', async () => {
    const user = userEvent.setup();
    updateLoomNode.mockResolvedValue({ id: 'loom-1' });
    renderEditor();

    await user.selectOptions(screen.getByLabelText('Playback behavior'), 'cut');

    await waitFor(() => expect(updateLoomNode).toHaveBeenCalledWith(
      'loom-1', 'ep-1', 'n1', { playbackMode: 'cut' }, { silent: true },
    ));
  });

  it('turns a helper scene into an automatic cut when its audience channel disconnects', async () => {
    const user = userEvent.setup();
    updateLoomNode.mockResolvedValue({ id: 'loom-1' });
    renderHelperEditor();

    expect(screen.getByText(/hear the audience through a field radio/)).toBeInTheDocument();
    await user.selectOptions(screen.getByLabelText('Audience connection'), 'disconnected');

    await waitFor(() => expect(updateLoomNode).toHaveBeenCalledWith(
      'loom-1', 'ep-1', 'n1',
      { audienceConnection: 'disconnected', playbackMode: 'cut' },
      { silent: true },
    ));
  });

  it('switches live answers of a protagonist decision scene without changing its playback', async () => {
    const user = userEvent.setup();
    updateLoomNode.mockResolvedValue({ id: 'loom-1' });
    renderEditor();

    const answers = screen.getByLabelText('Typed and spoken answers');
    expect(answers).toHaveDisplayValue('Off');
    await user.selectOptions(answers, 'On');
    await waitFor(() => expect(updateLoomNode).toHaveBeenCalledWith(
      'loom-1', 'ep-1', 'n1', { audienceConnection: 'connected' }, { silent: true },
    ));
    await user.selectOptions(answers, 'Off');
    expect(screen.getByLabelText('Playback behavior')).toHaveValue('decision');

    await user.selectOptions(screen.getByLabelText('Playback behavior'), 'cut');
    expect(screen.queryByLabelText('Typed and spoken answers')).not.toBeInTheDocument();
  });

  it('reflects the decision mode applied when AI adds branches', async () => {
    const user = userEvent.setup();
    const nodes = makeNodes([existingPath]);
    nodes[0].playbackMode = 'cut';
    branchLoomNode.mockResolvedValue({ loom: loomWith({ ...nodes[0], playbackMode: 'decision' }, nodes[1]) });
    render(<LiveEditor nodes={nodes} />);

    await user.click(screen.getByRole('button', { name: 'Branch with AI' }));

    await waitFor(() => expect(screen.getByLabelText('Playback behavior')).toHaveValue('decision'));
  });

  it('toggles live interaction window and patches node', async () => {
    const user = userEvent.setup();
    updateLoomNode.mockResolvedValue({ id: 'loom-1' });
    renderEditor();

    const checkbox = screen.getByLabelText('Live conversation window (off-screen voice)');
    expect(checkbox).not.toBeChecked();

    await user.click(checkbox);

    await waitFor(() => expect(updateLoomNode).toHaveBeenCalledWith(
      'loom-1', 'ep-1', 'n1',
      {
        interactionWindow: expect.objectContaining({
          enabled: true,
        }),
      },
      { silent: true },
    ));

    expect(screen.getByLabelText('Protagonist character')).toBeInTheDocument();
    expect(screen.getByLabelText('Protagonist presence')).toBeInTheDocument();
  });

  it('stores no character in a live scene of a story that has a protagonist, and drops an old copy', async () => {
    const user = userEvent.setup();
    updateLoomNode.mockResolvedValue({ id: 'loom-1' });
    renderCanonicalEditor('offscreen', {}, {
      nodeFields: { interactionWindow: { enabled: false, protagonistCharacterId: 'char-old', protagonistPresence: 'offscreen' } },
    });

    await user.click(screen.getByLabelText('Live conversation window (off-screen voice)'));

    expect(updateLoomNode).toHaveBeenCalledWith('loom-1', 'ep-1', 'n1', {
      interactionWindow: { enabled: true, protagonistCharacterId: null, protagonistPresence: 'offscreen' },
    }, { silent: true });
    expect(screen.getByText('Aria answers here. Choose the protagonist in Story settings.')).toBeInTheDocument();
    expect(screen.queryByLabelText('Protagonist character')).not.toBeInTheDocument();
  });

  it('opens a live conversation off-screen, also when an earlier one was left on-screen', async () => {
    const user = userEvent.setup();
    updateLoomNode.mockResolvedValue({ id: 'loom-1' });
    renderCanonicalEditor('offscreen', {}, {
      nodeFields: { interactionWindow: { enabled: false, protagonistCharacterId: null, protagonistPresence: 'onscreen' } },
    });

    await user.click(screen.getByLabelText('Live conversation window (off-screen voice)'));

    expect(updateLoomNode.mock.lastCall[3].interactionWindow).toMatchObject({ enabled: true, protagonistPresence: 'offscreen' });
  });

  // Nothing in Play or in an export used the ducking level (#26267) or the hold rotation (#26705).
  it('offers no ducking or rotation control and keeps the stored values when another setting is saved', async () => {
    const user = userEvent.setup();
    updateLoomNode.mockResolvedValue({ id: 'loom-1' });
    const nodes = makeNodes([existingPath]);
    nodes[0].interactionWindow = { enabled: true, protagonistCharacterId: 'char-1', ambientDuckDb: -20, holdLoopRotation: 'shuffle' };
    render(<LoomNodeEditor loom={loom} episode={{ id: 'ep-1', nodes }} node={nodes[0]} onLoomUpdate={vi.fn()} onClearSelection={() => {}} />);
    expect(screen.queryByLabelText(/duck|rotation/i)).not.toBeInTheDocument();

    await user.selectOptions(screen.getByLabelText('Protagonist character'), '');
    expect(updateLoomNode).toHaveBeenCalledWith('loom-1', 'ep-1', 'n1', {
      interactionWindow: { ...nodes[0].interactionWindow, protagonistCharacterId: null },
    }, { silent: true });
  });

  it('offers the presence that refuses answers, also in a story without a protagonist', async () => {
    const user = userEvent.setup();
    updateLoomNode.mockResolvedValue({ id: 'loom-1' });
    renderCanonicalEditor('onscreen', {}, {
      loomFields: { participationMode: 'helper', audienceCommunicationMedium: 'radio', protagonistCharacterId: null, protagonistWardrobeId: null },
      nodeFields: { audienceConnection: 'connected' },
    });
    expect(screen.getByText(/Set the visual protagonist presence to off-screen/)).toBeInTheDocument();

    await user.selectOptions(screen.getByLabelText('Visual protagonist presence'), 'offscreen');

    expect(updateLoomNode).toHaveBeenCalledWith('loom-1', 'ep-1', 'n1', expect.objectContaining({ protagonistPresence: 'offscreen' }), { silent: true });
  });

  it('shows one presence for a live scene, the one that its picture and its conversation use', async () => {
    const user = userEvent.setup();
    updateLoomNode.mockResolvedValue({ id: 'loom-1' });
    renderCanonicalEditor('onscreen');
    await user.click(screen.getByLabelText('Live conversation window (off-screen voice)'));

    expect(screen.getByLabelText('Protagonist presence')).toHaveValue('offscreen');
    expect(screen.getByLabelText('Visual protagonist presence')).toHaveValue('offscreen');
    await user.click(screen.getByLabelText('Live conversation window (off-screen voice)'));
    expect(screen.getByLabelText('Visual protagonist presence')).toHaveValue('onscreen');
  });

  it('displays production readiness findings for unsafe hold loop dialogue', () => {
    const nodes = makeNodes([existingPath]);
    nodes[0].interactionWindow = { enabled: true, protagonistCharacterId: 'char-1' };
    nodes[0].playbackAssets = {
      holdLoopVideoHistoryIds: ['vid-hold-1'],
      audioOccupancy: {
        'vid-hold-1': {
          characterDialogue: [{ startMs: 0, endMs: 2000 }],
        },
      },
    };

    render(
      <LoomNodeEditor
        loom={loom}
        episode={{ id: 'ep-1', nodes }}
        node={nodes[0]}
        onLoomUpdate={vi.fn()}
        onClearSelection={() => {}}
      />,
    );

    expect(screen.getByText(/contains rendered character dialogue/)).toBeInTheDocument();
    expect(screen.getByText(/Tip: Render dialogue separately/)).toBeInTheDocument();
  });
});

describe('LoomNodeEditor following the record', () => {
  it('shows text and path labels changed elsewhere, and leaving a field saves nothing', async () => {
    const user = userEvent.setup();
    const [node] = makeNodes([existingPath]);
    const { rerender } = render(editorFor(node));

    rerender(editorFor({ ...node, prose: 'The wind rises.', transitions: [{ ...existingPath, intent: 'retreat' }] }));

    expect(screen.getByDisplayValue('The wind rises.')).toBeInTheDocument();
    expect(screen.getByLabelText('Intent')).toHaveValue('retreat');
    await user.click(screen.getByDisplayValue('The wind rises.'));
    await user.tab();
    await user.click(screen.getByLabelText('Intent'));
    await user.tab();
    expect(updateLoomNode).not.toHaveBeenCalled();
    expect(updateLoomTransition).not.toHaveBeenCalled();
  });

  it('keeps unsaved typing when the update changes another field', async () => {
    const user = userEvent.setup();
    const [node] = makeNodes([existingPath]);
    const { rerender } = render(editorFor(node));
    await user.type(screen.getByLabelText('Video prompt'), ' Then dark.');
    await user.type(screen.getByLabelText('Intent'), ' slowly');
    // Typing in the path field blurred the prompt; only what follows is under test.
    await user.type(screen.getByLabelText('Image prompt'), ' at dusk');

    rerender(editorFor({ ...node, prose: 'The wind rises.', title: 'The Door' }));

    expect(screen.getByLabelText('Image prompt')).toHaveValue('an ancient gate at dusk');
    expect(screen.getByDisplayValue('The wind rises.')).toBeInTheDocument();
    expect(screen.getByDisplayValue('The Door')).toBeInTheDocument();
  });

  it('adds paths from Branch without discarding an unsaved path label', async () => {
    const user = userEvent.setup();
    const nodes = makeNodes([existingPath]);
    let finishBranch;
    branchLoomNode.mockImplementation(() => new Promise((resolve) => { finishBranch = resolve; }));
    render(<LiveEditor nodes={nodes} />);

    await user.click(screen.getByRole('button', { name: 'Branch with AI' }));
    await user.type(screen.getByLabelText('Intent'), ' quietly');
    const added = { id: 'tr-2', targetNodeId: 'n2', intent: 'climb over', triggers: [], description: '' };
    await act(async () => finishBranch({
      loom: loomWith({ ...nodes[0], transitions: [existingPath, added] }, nodes[1]),
    }));

    expect(screen.getByText('Viewer paths (2)')).toBeInTheDocument();
    expect(screen.getAllByLabelText('Intent').map((input) => input.value)).toEqual(['enter quietly', 'climb over']);
  });

  it('takes the stored form of its own save, then follows later changes', async () => {
    const user = userEvent.setup();
    const nodes = makeNodes([existingPath]);
    updateLoomNode.mockResolvedValue(loomWith({ ...nodes[0], imagePrompt: 'a red door' }, nodes[1]));
    render(<LiveEditor nodes={nodes} />);
    const prompt = screen.getByLabelText('Image prompt');

    await user.clear(prompt);
    await user.type(prompt, '  a red door  ');
    await user.tab();

    await waitFor(() => expect(prompt).toHaveValue('a red door'));
    updateLoomNode.mockClear();
    await user.click(prompt);
    await user.tab();
    expect(updateLoomNode).not.toHaveBeenCalled();
  });

  it('lets a path follow the record after typing that changes nothing', async () => {
    const user = userEvent.setup();
    const [node] = makeNodes([existingPath]);
    const { rerender } = render(editorFor(node));
    const triggers = screen.getByDisplayValue('go in');

    await user.type(triggers, ';');
    await user.tab();
    rerender(editorFor({ ...node, transitions: [{ ...existingPath, triggers: ['retreat'] }] }));

    expect(triggers).toHaveValue('retreat');
    expect(updateLoomTransition).not.toHaveBeenCalled();
  });

  it('keeps what was typed while the field was saving', async () => {
    const user = userEvent.setup();
    const nodes = makeNodes([existingPath]);
    let finishSave;
    updateLoomNode.mockImplementation(() => new Promise((resolve) => { finishSave = resolve; }));
    render(<LiveEditor nodes={nodes} />);
    const prompt = screen.getByLabelText('Image prompt');

    await user.type(prompt, ' at dusk');
    await user.tab();
    // Back to exactly what the record held before the save went out.
    await user.clear(prompt);
    await user.type(prompt, 'an ancient gate');
    await act(async () => finishSave(loomWith({ ...nodes[0], imagePrompt: 'an ancient gate at dusk' }, nodes[1])));

    expect(prompt).toHaveValue('an ancient gate');
  });

  it('replaces the whole form when the scene changes', async () => {
    const user = userEvent.setup();
    const [node, other] = makeNodes([existingPath]);
    const { rerender } = render(editorFor(node));
    await user.type(screen.getByLabelText('Image prompt'), ' at dusk');

    rerender(editorFor({ ...other, imagePrompt: 'torches' }));

    expect(screen.getByLabelText('Image prompt')).toHaveValue('torches');
    expect(screen.getByText('Viewer paths (0)')).toBeInTheDocument();
  });
});
