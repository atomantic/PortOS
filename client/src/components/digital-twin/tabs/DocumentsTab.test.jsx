import { afterEach, describe, it, expect, vi, beforeEach } from 'vitest';
import { act, render, screen, waitFor, fireEvent } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { Link, MemoryRouter, Route, Routes, useLocation, useNavigate } from '../../../lib/router/index.js';

vi.mock('../../../services/apiDigitalTwin.js', () => ({
  getDigitalTwinDocuments: vi.fn(),
  getDigitalTwinDocument: vi.fn(),
  updateDigitalTwinDocument: vi.fn(),
  createDigitalTwinDocument: vi.fn(),
  deleteDigitalTwinDocument: vi.fn(),
}));

vi.mock('../../ui/Toast');
vi.mock('../../../services/socket', async () => {
  const { EventEmitter } = await import('node:events');
  return { default: new EventEmitter() };
});
import socket from '../../../services/socket';

import DocumentsTab from './DocumentsTab';
import {
  getDigitalTwinDocuments,
  getDigitalTwinDocument,
  updateDigitalTwinDocument,
  deleteDigitalTwinDocument,
} from '../../../services/apiDigitalTwin.js';
import toast from '../../ui/Toast';
import { pressControl } from '../../../test/pressControl.js';

const Where = () => <div data-testid="where">{useLocation().search}</div>;
const renderTab = (onRefresh = vi.fn(), entry = '/digital-twin/documents') => render(<MemoryRouter initialEntries={[entry]}><DocumentsTab onRefresh={onRefresh} /><Where /></MemoryRouter>);
const DOC = { id: 'doc-1', title: 'Core Values', category: 'core', enabled: true, weight: 5, content: 'original', lastModified: '2026-01-01T00:00:00.000Z' };

describe('DocumentsTab failed save', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    getDigitalTwinDocuments.mockResolvedValue([DOC]);
    getDigitalTwinDocument.mockResolvedValue(DOC);
  });

  it('re-enables Save after a rejected update so the unsaved edit can be retried', async () => {
    updateDigitalTwinDocument.mockRejectedValueOnce(new Error('Document is locked'));
    const user = userEvent.setup();
    renderTab();

    await user.click(await screen.findByRole('button', { name: /Core Values/ }));
    await user.type(await screen.findByLabelText('Soul document'), ' edited');
    await user.click(screen.getByRole('button', { name: 'Save' }));

    await waitFor(() => expect(updateDigitalTwinDocument).toHaveBeenCalledTimes(1));
    await waitFor(() => expect(screen.getByRole('button', { name: 'Save' })).not.toBeDisabled());
    expect(toast.success).not.toHaveBeenCalled();

    // The retry goes through: the editor was not stranded behind a stuck `saving` flag.
    updateDigitalTwinDocument.mockResolvedValueOnce({ ...DOC, content: 'original edited' });
    await user.click(screen.getByRole('button', { name: 'Save' }));
    await waitFor(() => expect(toast.success).toHaveBeenCalledWith('Document saved'));
  });
});

describe('DocumentsTab typing during a save', () => {
  it('keeps what was typed while the save was on its way', async () => {
    vi.clearAllMocks();
    getDigitalTwinDocuments.mockResolvedValue([DOC]);
    getDigitalTwinDocument.mockResolvedValue(DOC);
    let answer;
    updateDigitalTwinDocument.mockReturnValueOnce(new Promise((resolve) => { answer = resolve; }));
    renderTab(vi.fn(), '/digital-twin/documents?doc=doc-1');
    const editor = await screen.findByLabelText('Soul document');
    fireEvent.change(editor, { target: { value: 'first' } });
    fireEvent.click(screen.getByRole('button', { name: 'Save' }));
    fireEvent.change(editor, { target: { value: 'first and second' } });
    await act(async () => { answer({ ...DOC, content: 'first' }); });
    expect(editor).toHaveValue('first and second');
    expect(screen.getByRole('button', { name: 'Save' })).toBeEnabled();
  });
});

describe('DocumentsTab failed load', () => {
  beforeEach(() => vi.clearAllMocks());

  it('shows a retryable load error instead of "No documents yet", then the list once Retry succeeds', async () => {
    getDigitalTwinDocuments.mockRejectedValueOnce(new Error('boom')).mockResolvedValueOnce([DOC]);
    const user = userEvent.setup();
    renderTab();

    expect(await screen.findByRole('alert')).toHaveTextContent('Could not load documents');
    expect(screen.queryByText('No documents yet')).toBeNull();

    await user.click(screen.getByRole('button', { name: 'Retry' }));
    expect(await screen.findByRole('button', { name: /Core Values/ })).toBeInTheDocument();
    expect(screen.queryByRole('alert')).toBeNull();
  });

  it('keeps "No documents yet" for a genuinely empty library', async () => {
    getDigitalTwinDocuments.mockResolvedValue([]);
    renderTab();
    expect(await screen.findByText('No documents yet')).toBeInTheDocument();
    expect(screen.queryByRole('alert')).toBeNull();
  });
});

describe('DocumentsTab inline editing and deep link', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    getDigitalTwinDocuments.mockResolvedValue([DOC]);
    getDigitalTwinDocument.mockResolvedValue(DOC);
  });

  it('opens ?doc=<id> directly editable, saves with one PUT and no refetch', async () => {
    const user = userEvent.setup();
    renderTab(vi.fn(), '/digital-twin/documents?doc=doc-1');
    const box = await screen.findByLabelText('Soul document');
    expect(screen.queryByRole('button', { name: 'Save' })).toBeNull();
    updateDigitalTwinDocument.mockResolvedValueOnce({ ...DOC, content: 'original!' });
    await user.type(box, '!');
    await user.click(screen.getByRole('button', { name: 'Save' }));
    await waitFor(() => expect(toast.success).toHaveBeenCalledWith('Document saved'));
    expect(updateDigitalTwinDocument).toHaveBeenCalledTimes(1);
    expect(getDigitalTwinDocuments).toHaveBeenCalledTimes(1);
    expect(getDigitalTwinDocument).toHaveBeenCalledTimes(1);
    expect(screen.queryByRole('button', { name: 'Save' })).toBeNull();
  });

  it('selecting a row writes ?doc= and deleting confirms inline without a dialog', async () => {
    const user = userEvent.setup();
    renderTab();
    await user.click(await screen.findByRole('button', { name: /Core Values/ }));
    expect(screen.getByTestId('where')).toHaveTextContent('?doc=doc-1');
    await user.click(await screen.findByRole('button', { name: 'Delete' }));
    expect(screen.queryByRole('dialog')).toBeNull();
    deleteDigitalTwinDocument.mockResolvedValueOnce();
    await user.click(screen.getByRole('button', { name: 'Delete', exact: true }));
    await waitFor(() => expect(deleteDigitalTwinDocument).toHaveBeenCalledWith('doc-1'));
  });
});

describe('DocumentsTab delete question (#26712)', () => {
  it.each([
    ['an Enrich document', { enrichCategory: 'values' }, 'Delete? Its Enrich questions can be answered again.'],
    ['another document', {}, 'Delete?'],
  ])('for %s', async (_name, extra, question) => {
    getDigitalTwinDocuments.mockResolvedValue([DOC]);
    getDigitalTwinDocument.mockResolvedValue({ ...DOC, ...extra });
    const user = userEvent.setup();
    renderTab(vi.fn(), '/digital-twin/documents?doc=doc-1');
    await user.click(await screen.findByRole('button', { name: 'Delete' }));
    expect(screen.getByRole('group', { name: question })).toBeInTheDocument();
  });
});

describe('DocumentsTab unsaved edits and weight slider', () => {
  const OTHER = { ...DOC, id: 'doc-2', title: 'Other Doc', content: 'other' };
  beforeEach(() => {
    vi.clearAllMocks();
    getDigitalTwinDocuments.mockResolvedValue([DOC, OTHER]);
    getDigitalTwinDocument.mockImplementation((id) => Promise.resolve(id === 'doc-2' ? OTHER : DOC));
  });

  it('asks before discarding dirty edits when another document is selected', async () => {
    const user = userEvent.setup();
    renderTab();
    await user.click(await screen.findByRole('button', { name: /Core Values/ }));
    await user.type(await screen.findByLabelText('Soul document'), ' edited');

    await user.click(screen.getByRole('button', { name: /Other Doc/ }));
    expect(screen.getByText('You have unsaved changes to this document. Discard edits?')).toBeInTheDocument();
    expect(screen.getByTestId('where')).toHaveTextContent('doc=doc-1');
    expect(screen.getByLabelText('Soul document')).toHaveValue('original edited');

    await user.click(screen.getByRole('button', { name: 'Keep editing' }));
    expect(screen.getByTestId('where')).toHaveTextContent('doc=doc-1');
    expect(screen.getByLabelText('Soul document')).toHaveValue('original edited');

    await user.click(screen.getByRole('button', { name: /Other Doc/ }));
    await user.click(screen.getByRole('button', { name: 'Discard' }));
    await waitFor(() => expect(screen.getByTestId('where')).toHaveTextContent('doc=doc-2'));
    await waitFor(() => expect(screen.getByLabelText('Soul document')).toHaveValue('other'));
  });

  it('clears the discard prompt once the edit is saved', async () => {
    updateDigitalTwinDocument.mockResolvedValue({ ...DOC, content: 'original edited' });
    const user = userEvent.setup();
    renderTab();
    await user.click(await screen.findByRole('button', { name: /Core Values/ }));
    await user.type(await screen.findByLabelText('Soul document'), ' edited');
    await user.click(screen.getByRole('button', { name: /Other Doc/ }));
    expect(screen.getByText('You have unsaved changes to this document. Discard edits?')).toBeInTheDocument();

    await user.click(screen.getByRole('button', { name: 'Save' }));
    await waitFor(() => expect(screen.queryByText('You have unsaved changes to this document. Discard edits?')).toBeNull());
  });

  it('switches immediately when the editor is clean', async () => {
    const user = userEvent.setup();
    renderTab();
    await user.click(await screen.findByRole('button', { name: /Core Values/ }));
    await screen.findByLabelText('Soul document');
    await user.click(screen.getByRole('button', { name: /Other Doc/ }));
    await waitFor(() => expect(screen.getByTestId('where')).toHaveTextContent('doc=doc-2'));
    expect(screen.queryByText(/unsaved changes/)).toBeNull();
  });

  it('commits the weight once on release instead of on every drag tick', async () => {
    updateDigitalTwinDocument.mockResolvedValue({ ...DOC, weight: 8 });
    renderTab();
    fireEvent.click(await screen.findByRole('button', { name: /Core Values/ }));
    const slider = await screen.findByLabelText('Document weight');

    fireEvent.change(slider, { target: { value: '6' } });
    fireEvent.change(slider, { target: { value: '7' } });
    fireEvent.change(slider, { target: { value: '8' } });
    expect(updateDigitalTwinDocument).not.toHaveBeenCalled();

    fireEvent.pointerUp(slider);
    await waitFor(() => expect(updateDigitalTwinDocument).toHaveBeenCalledTimes(1));
    expect(updateDigitalTwinDocument).toHaveBeenCalledWith('doc-1', { weight: 8 });
    expect(toast.success).toHaveBeenCalledTimes(1);
  });

  it('counts every arrow press while a save runs, and saves the last weight', async () => {
    const answers = [];
    updateDigitalTwinDocument.mockImplementation((_id, { weight }) => new Promise((resolve, reject) => {
      answers.push({ save: () => resolve({ ...DOC, weight }), fail: () => reject(new Error('offline')) });
    }));
    renderTab(vi.fn(), '/digital-twin/documents?doc=doc-1');
    const slider = await screen.findByLabelText('Document weight');
    const press = (value) => {
      fireEvent.change(slider, { target: { value } });
      fireEvent.keyUp(slider, { key: 'ArrowRight' });
    };
    act(() => slider.focus());
    for (const value of [6, 7, 8, 9, 10]) press(value);
    expect(slider).toHaveFocus();
    expect(slider).toBeEnabled();
    await act(async () => answers[0].save());
    expect(slider).toHaveValue('10');
    await act(async () => answers[1].save());
    expect(updateDigitalTwinDocument.mock.calls.map(([, { weight }]) => weight)).toEqual([6, 10]);
    expect(slider).toHaveValue('10');

    press(9);
    await act(async () => answers[2].fail());
    expect(slider).toHaveValue('10');
  });

  it('does not leak an unhandled rejection when a toggle fails', async () => {
    updateDigitalTwinDocument.mockRejectedValueOnce(new Error('nope'));
    const user = userEvent.setup();
    renderTab();
    await user.click(await screen.findByRole('button', { name: /Core Values/ }));
    const toggle = await screen.findByRole('button', { name: 'Disable in Twin prompts' });
    await user.click(toggle);
    await waitFor(() => expect(screen.getByRole('button', { name: 'Disable in Twin prompts' })).toBeEnabled());
    expect(toast.success).not.toHaveBeenCalled();
  });
});

describe('DocumentsTab change events and leave guard', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    getDigitalTwinDocuments.mockResolvedValue([DOC]);
    getDigitalTwinDocument.mockResolvedValue(DOC);
  });

  it('re-reads the list on digital-twin:changed and follows the server copy while the editor is clean', async () => {
    renderTab(vi.fn(), '/digital-twin/documents?doc=doc-1');
    expect(await screen.findByLabelText('Soul document')).toHaveValue('original');

    getDigitalTwinDocuments.mockResolvedValue([{ ...DOC, title: 'Renamed Doc', content: undefined }]);
    getDigitalTwinDocument.mockResolvedValue({ ...DOC, content: 'from another device' });
    await act(async () => { socket.emit('digital-twin:changed', {}); });

    expect(await screen.findByRole('button', { name: /Renamed Doc/ })).toBeInTheDocument();
    await waitFor(() => expect(screen.getByLabelText('Soul document')).toHaveValue('from another device'));
  });

  it('shows the title and switch that a sync changed in the open document, also beside an unsaved edit', async () => {
    const user = userEvent.setup();
    renderTab(vi.fn(), '/digital-twin/documents?doc=doc-1');
    await user.type(await screen.findByLabelText('Soul document'), ' edited');
    expect(screen.getByRole('button', { name: 'Disable in Twin prompts' })).toBeInTheDocument();
    getDigitalTwinDocument.mockResolvedValue({ ...DOC, enabled: false, title: 'Renamed Doc' });
    await act(async () => { socket.emit('digital-twin:changed', {}); });
    expect(await screen.findByRole('button', { name: 'Enable in Twin prompts' })).toBeInTheDocument();
    expect(screen.getByRole('heading', { name: /Renamed Doc/ })).toBeInTheDocument();
    expect(screen.getByLabelText('Soul document')).toHaveValue('original edited');
    expect(screen.queryByText(/changed on another device/)).toBeNull();
  });

  it('keeps a dirty edit when the event arrives and flags that the document changed elsewhere', async () => {
    const user = userEvent.setup();
    renderTab(vi.fn(), '/digital-twin/documents?doc=doc-1');
    await user.type(await screen.findByLabelText('Soul document'), ' edited');

    getDigitalTwinDocument.mockResolvedValue({ ...DOC, content: 'from another device' });
    await act(async () => { socket.emit('digital-twin:changed', {}); });

    expect(await screen.findByText(/changed on another device/)).toBeInTheDocument();
    expect(screen.getByLabelText('Soul document')).toHaveValue('original edited');
  });

  it('parks navigation away behind the shared confirm while dirty and arms beforeunload only then', async () => {
    const user = userEvent.setup();
    const addSpy = vi.spyOn(window, 'addEventListener');
    render(
      <MemoryRouter initialEntries={['/digital-twin/documents?doc=doc-1']}>
        <DocumentsTab onRefresh={vi.fn()} />
        <Link to="/elsewhere">Leave</Link>
        <Where />
      </MemoryRouter>
    );
    const textarea = await screen.findByLabelText('Soul document');
    expect(addSpy.mock.calls.some(([type]) => type === 'beforeunload')).toBe(false);

    await user.type(textarea, ' edited');
    expect(addSpy.mock.calls.some(([type]) => type === 'beforeunload')).toBe(true);

    await user.click(screen.getByRole('link', { name: 'Leave' }));
    expect(screen.getByRole('button', { name: 'Keep editing' })).toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: 'Keep editing' }));
    expect(screen.getByLabelText('Soul document')).toHaveValue('original edited');
    addSpy.mockRestore();
  });
});

describe('DocumentsTab behavioral tests', () => {
  const SUITE = { ...DOC, id: 'doc-9', title: 'Behavior Suite', category: 'behavioral' };
  beforeEach(() => {
    vi.clearAllMocks();
    getDigitalTwinDocuments.mockResolvedValue([SUITE]);
    getDigitalTwinDocument.mockResolvedValue(SUITE);
  });

  it('offers no prompt switch or weight, and no new document of that kind', async () => {
    const user = userEvent.setup();
    renderTab(vi.fn(), '/digital-twin/documents?doc=doc-9');
    expect(await screen.findByLabelText('Soul document')).toHaveValue('original');
    expect(screen.queryByRole('button', { name: /in Twin prompts/ })).toBeNull();
    expect(screen.queryByRole('slider')).toBeNull();

    await user.click(screen.getByRole('button', { name: 'Create document' }));
    expect(screen.getByRole('option', { name: 'Core Identity' })).toBeInTheDocument();
    expect(screen.queryByRole('option', { name: 'Behavioral Tests' })).toBeNull();
  });
});

describe('DocumentsTab document stored with an unknown category', () => {
  it('lists it under Enrichment, where it can be opened, edited, switched off and deleted', async () => {
    vi.clearAllMocks();
    const stray = { ...DOC, title: 'Reading Notes', category: 'literature' };
    getDigitalTwinDocuments.mockResolvedValue([stray]);
    getDigitalTwinDocument.mockResolvedValue(stray);
    updateDigitalTwinDocument.mockImplementation(async (_id, patch) => ({ ...stray, ...patch }));
    deleteDigitalTwinDocument.mockResolvedValue({});
    const user = userEvent.setup();
    renderTab();

    await user.click(await screen.findByRole('button', { name: /Reading Notes/ }));
    await user.type(await screen.findByLabelText('Soul document'), ' edited');
    expect(screen.getAllByText('Enrichment')).toHaveLength(2);
    await user.click(screen.getByRole('button', { name: 'Save' }));
    expect(updateDigitalTwinDocument).toHaveBeenLastCalledWith('doc-1', { content: 'original edited' });
    await user.click(screen.getByRole('button', { name: 'Disable in Twin prompts' }));
    expect(updateDigitalTwinDocument).toHaveBeenLastCalledWith('doc-1', { enabled: false });
    await user.click(screen.getByRole('button', { name: 'Delete' }));
    await user.click(screen.getByRole('button', { name: /^(Yes|Confirm|Delete)$/ }));
    expect(deleteDigitalTwinDocument).toHaveBeenCalledWith('doc-1');
  });
});

describe('DocumentsTab keyboard focus', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    getDigitalTwinDocuments.mockResolvedValue([DOC]);
    getDigitalTwinDocument.mockResolvedValue(DOC);
  });

  it('goes to the text after Save and after Discard changes', async () => {
    const user = userEvent.setup();
    renderTab(vi.fn(), '/digital-twin/documents?doc=doc-1');
    const editor = await screen.findByLabelText('Soul document');
    expect(screen.getByRole('button', { name: /Core Values/ })).toHaveAttribute('aria-current', 'true');
    await user.type(editor, ' edited');
    updateDigitalTwinDocument.mockResolvedValueOnce({ ...DOC, content: 'original edited' });
    await pressControl(user, screen.getByRole('button', { name: 'Save' }));
    expect(editor).toHaveFocus();
    await user.type(editor, '!');
    await pressControl(user, screen.getByRole('button', { name: 'Discard changes' }));
    expect(editor).toHaveFocus();
  });

  it('goes to Back to list when a document opens on a narrow window, and back to the document', async () => {
    vi.stubGlobal('matchMedia', () => ({ matches: false }));
    const user = userEvent.setup();
    renderTab();
    await pressControl(user, await screen.findByRole('button', { name: /Core Values/ }));
    expect(await screen.findByRole('button', { name: 'Back to list' })).toHaveFocus();
    await user.keyboard('{Enter}');
    expect(await screen.findByRole('button', { name: /Core Values/ })).toHaveFocus();
    vi.unstubAllGlobals();
  });

  describe('side by side', () => {
    const docs = ['core', 'core', 'enrichment', 'entertainment'].map((category, index) => ({ ...DOC, id: `doc-${index}`, title: `Doc ${index}`, category }));
    const row = (index) => screen.getByRole('button', { name: new RegExp(`Doc ${index}`) });
    const announced = () => screen.getAllByRole('status').map((region) => region.textContent).filter(Boolean);
    const open = async (entry) => {
      vi.stubGlobal('matchMedia', () => ({ matches: true }));
      getDigitalTwinDocuments.mockResolvedValue(docs);
      getDigitalTwinDocument.mockImplementation(async (id) => docs.find((doc) => doc.id === id));
      renderTab(vi.fn(), entry);
      await screen.findByRole('button', { name: /Doc 0/ });
      return userEvent.setup();
    };
    afterEach(() => vi.unstubAllGlobals());

    it('is one Tab stop: the open document, with the editor behind it', async () => {
      const user = await open('/digital-twin/documents?doc=doc-1');
      // The editor's first control here: no stylesheet hides it in a test.
      const editor = await screen.findByRole('button', { name: 'Back to list' });
      await user.tab();
      await user.tab();
      expect(row(1)).toHaveFocus();
      await user.keyboard('{ArrowUp}');
      expect(row(0)).toHaveFocus();
      await user.tab();
      expect(editor).toHaveFocus();
      await user.tab({ shift: true });
      expect(row(1)).toHaveFocus();
    });

    it('moves between the documents without opening them', async () => {
      const user = await open('/digital-twin/documents');
      await user.tab();
      await user.tab();
      for (const [key, index] of [['{ArrowUp}', 0], ['{ArrowDown}', 1], ['{ArrowDown}', 2], ['{End}', 3], ['{ArrowDown}', 3], ['{Home}', 0]]) {
        await user.keyboard(key);
        expect(row(index)).toHaveFocus();
      }
      expect(getDigitalTwinDocument).not.toHaveBeenCalled();
      expect(screen.getByRole('group', { name: /arrow keys/ })).toContainElement(row(3));
    });

    it('says which document opened, and only after it has loaded', async () => {
      const user = await open('/digital-twin/documents');
      let answer;
      getDigitalTwinDocument.mockReturnValueOnce(new Promise((resolve) => { answer = resolve; }));
      await pressControl(user, row(2));
      expect(announced().join()).not.toContain('Opened');
      await act(async () => answer(docs[2]));
      expect(announced()).toEqual(['Opened Doc 2']);
      expect(row(2)).toHaveFocus();
    });
  });

  describe.each([['side by side', true], ['one pane at a time', false]])('after a delete, %s', (_name, wide) => {
    const NEXT = { ...DOC, id: 'doc-2', title: 'Next Doc', category: 'enrichment' };
    const open = async (id, docs = [NEXT, DOC]) => {
      vi.stubGlobal('matchMedia', () => ({ matches: wide }));
      getDigitalTwinDocuments.mockResolvedValue(docs);
      getDigitalTwinDocument.mockImplementation(async (docId) => docs.find((doc) => doc.id === docId));
      const user = userEvent.setup();
      renderTab(vi.fn(), `/digital-twin/documents?doc=${id}`);
      await screen.findByLabelText('Soul document');
      return user;
    };
    const confirm = async (user) => {
      await pressControl(user, screen.getByRole('button', { name: 'Delete' }));
      await pressControl(user, screen.getByRole('button', { name: 'Delete' }));
    };
    afterEach(() => vi.unstubAllGlobals());

    // The page shows Core before Enrichment, whatever the order of the reply.
    it.each([['doc-1', /Next Doc/], ['doc-2', /Core Values/]])('of %s goes to the document beside it', async (id, name) => {
      deleteDigitalTwinDocument.mockResolvedValue();
      await confirm(await open(id));
      await waitFor(() => expect(screen.queryByLabelText('Soul document')).toBeNull());
      expect(screen.getByRole('button', { name })).toHaveFocus();
      expect(screen.getByRole('button', { name })).toHaveAttribute('tabindex', '0');
      await waitFor(() => expect(screen.getAllByRole('button', { name: /Next Doc|Core Values/ })).toHaveLength(1));
      expect(screen.getByRole('button', { name })).toHaveFocus();
    });

    it('goes to Create document when none is left', async () => {
      deleteDigitalTwinDocument.mockResolvedValue();
      await confirm(await open('doc-1', [DOC]));
      expect(await screen.findByText('No documents yet')).toBeInTheDocument();
      expect(screen.getByRole('button', { name: 'Create document' })).toHaveFocus();
    });

    it('stays on Delete when the server refuses', async () => {
      deleteDigitalTwinDocument.mockRejectedValue(new Error('offline'));
      await confirm(await open('doc-1'));
      expect(await screen.findByRole('button', { name: 'Delete' })).toHaveFocus();
      expect(screen.getByLabelText('Soul document')).toBeInTheDocument();
    });

    it('leaves focus alone after a mouse click', async () => {
      deleteDigitalTwinDocument.mockResolvedValue();
      const user = await open('doc-1');
      await user.click(screen.getByRole('button', { name: 'Delete' }));
      await user.click(screen.getByRole('button', { name: 'Delete' }));
      await waitFor(() => expect(screen.queryByLabelText('Soul document')).toBeNull());
      expect(screen.getByRole('button', { name: /Next Doc/ })).not.toHaveFocus();
    });
  });
});

it('changes the title of a document, in the editor and in the list, and gives the keyboard back', async () => {
  vi.clearAllMocks();
  getDigitalTwinDocuments.mockResolvedValue([DOC]);
  getDigitalTwinDocument.mockResolvedValue(DOC);
  updateDigitalTwinDocument.mockResolvedValue({ ...DOC, title: 'What I value' });
  const user = userEvent.setup();
  renderTab(vi.fn(), '/digital-twin/documents?doc=doc-1');
  await pressControl(user, await screen.findByRole('button', { name: 'Change title' }));
  const field = screen.getByLabelText('Document title');
  expect(field).toHaveFocus();
  await user.clear(field);
  await user.type(field, 'What I value{Enter}');
  expect(updateDigitalTwinDocument).toHaveBeenCalledExactlyOnceWith('doc-1', { title: 'What I value' });
  expect(await screen.findByRole('heading', { name: 'What I value' })).toBeInTheDocument();
  expect(screen.getByRole('button', { name: 'Change title' })).toHaveFocus();
  expect(screen.queryByText('Core Values')).toBeNull();
});

it('asks before a navigation drops the text of a new document', async () => {
  vi.clearAllMocks();
  getDigitalTwinDocuments.mockResolvedValue([DOC]);
  let navigate;
  const Outside = () => { navigate = useNavigate(); return null; };
  const user = userEvent.setup();
  render(
    <MemoryRouter initialEntries={['/digital-twin/documents']}>
      <Outside />
      <Routes>
        <Route path="/digital-twin/documents" element={<DocumentsTab onRefresh={vi.fn()} />} />
        <Route path="/other" element={<p>Other page</p>} />
      </Routes>
    </MemoryRouter>,
  );
  await user.click(await screen.findByRole('button', { name: 'Create document' }));
  await user.type(screen.getByLabelText('Content'), 'A long text');
  act(() => navigate('/other'));
  await user.click(await screen.findByRole('button', { name: 'Keep editing' }));
  expect(screen.getByLabelText('Content')).toHaveValue('A long text');
  act(() => navigate('/other'));
  await user.click(await screen.findByRole('button', { name: 'Discard' }));
  expect(await screen.findByText('Other page')).toBeInTheDocument();
});

it('changes the category of a document, which moves it in the list', async () => {
  vi.clearAllMocks();
  getDigitalTwinDocuments.mockResolvedValue([DOC]);
  getDigitalTwinDocument.mockResolvedValue(DOC);
  updateDigitalTwinDocument.mockResolvedValue({ ...DOC, category: 'creative' });
  const user = userEvent.setup();
  renderTab(vi.fn(), '/digital-twin/documents?doc=doc-1');
  const category = await screen.findByRole('combobox', { name: 'Document category' });
  expect(category).toHaveValue('core');
  await user.selectOptions(category, 'creative');
  expect(updateDigitalTwinDocument).toHaveBeenCalledExactlyOnceWith('doc-1', { category: 'creative' });
  await waitFor(() => expect(category).toHaveValue('creative'));
  expect(toast.success).toHaveBeenCalledWith('Category saved');
});

it('asks before a half-typed title is dropped by another document or by a navigation (#26827)', async () => {
  getDigitalTwinDocuments.mockResolvedValue([DOC, { ...DOC, id: 'doc-2', title: 'Other Doc' }]);
  getDigitalTwinDocument.mockResolvedValue(DOC);
  const user = userEvent.setup();
  render(
    <MemoryRouter initialEntries={['/digital-twin/documents?doc=doc-1']}>
      <Link to="/other">Leave</Link>
      <Routes>
        <Route path="/digital-twin/documents" element={<DocumentsTab onRefresh={vi.fn()} />} />
        <Route path="/other" element={<p>Other page</p>} />
      </Routes>
    </MemoryRouter>,
  );
  await user.click(await screen.findByRole('button', { name: 'Change title' }));
  const title = screen.getByLabelText('Document title');
  await user.type(title, ' and more');
  for (const leave of [screen.getByRole('button', { name: /Other Doc/ }), screen.getByText('Leave')]) {
    await user.click(leave);
    await user.click(screen.getByRole('button', { name: 'Keep editing' }));
    expect(title).toHaveValue('Core Values and more');
  }
  await user.click(screen.getByText('Leave'));
  await user.click(screen.getByRole('button', { name: 'Discard' }));
  expect(await screen.findByText('Other page')).toBeInTheDocument();
});

it('asks before Back, or a link to another document, drops the edits of the open one', async () => {
  getDigitalTwinDocuments.mockResolvedValue([DOC, { ...DOC, id: 'doc-2', title: 'Other Doc' }]);
  getDigitalTwinDocument.mockImplementation(async (id) => (id === 'doc-1' ? DOC : { ...DOC, id, title: 'Other Doc', content: 'other' }));
  let navigate;
  const Outside = () => { navigate = useNavigate(); return <Where />; };
  const user = userEvent.setup();
  render(<MemoryRouter initialEntries={['/digital-twin/documents?doc=doc-2', '/digital-twin/documents?doc=doc-1']}><DocumentsTab onRefresh={vi.fn()} /><Outside /></MemoryRouter>);
  const editor = await screen.findByLabelText('Soul document');
  await user.type(editor, ' edited');
  for (const leave of [() => navigate(-1), () => navigate('/digital-twin/documents?doc=doc-2')]) {
    act(leave);
    await user.click(await screen.findByRole('button', { name: 'Keep editing' }));
    expect(editor).toHaveValue('original edited');
    expect(screen.getByTestId('where')).toHaveTextContent('doc=doc-1');
  }
});

it('deletes a document with unsaved edits without a second question', async () => {
  getDigitalTwinDocuments.mockResolvedValue([DOC]);
  getDigitalTwinDocument.mockResolvedValue(DOC);
  deleteDigitalTwinDocument.mockResolvedValue({});
  const user = userEvent.setup();
  renderTab(vi.fn(), '/digital-twin/documents?doc=doc-1');
  await user.type(await screen.findByLabelText('Soul document'), ' edited');
  await user.click(screen.getByRole('button', { name: 'Delete' }));
  await user.click(screen.getByRole('button', { name: /^(Yes|Confirm|Delete)$/ }));
  await waitFor(() => expect(screen.getByTestId('where')).toHaveTextContent(''));
  await waitFor(() => expect(screen.queryByLabelText('Soul document')).toBeNull());
  expect(screen.queryByRole('button', { name: 'Keep editing' })).toBeNull();
});
