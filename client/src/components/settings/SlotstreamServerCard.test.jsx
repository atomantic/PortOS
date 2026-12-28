import { describe, it, expect, vi } from 'vitest';
import { fireEvent, render, screen } from '@testing-library/react';
import SlotstreamServerCard from './SlotstreamServerCard.jsx';

const CATALOG = [
  { id: 'small-moe', repo: 'someone/small-moe', label: 'Small MoE', params: '30B total / 3B active', approxBytes: 17 * 1024 ** 3, note: 'Small enough to verify the whole install end to end.' },
  { id: 'big-moe', repo: 'someone/big-moe', label: 'Big MoE', params: '235B total / 22B active', approxBytes: 132 * 1024 ** 3, note: 'The headline case.' },
];

const renderCard = (status, props = {}) => {
  const handlers = {
    onRefresh: vi.fn(),
    onSaveLaunch: vi.fn(),
    onStart: vi.fn(),
    onStop: vi.fn(),
    onInstall: vi.fn(),
    onDownloadModel: vi.fn(),
    onCancelDownload: vi.fn(),
  };
  render(
    <SlotstreamServerCard status={status} loading={false} busy={false} actionInProgress={null} {...handlers} {...props} />,
  );
  return handlers;
};

describe('SlotstreamServerCard', () => {
  it('surfaces the memory plan instead of hiding it', () => {
    renderCard({
      installed: true,
      running: false,
      supported: true,
      cachedModels: ['qwen-moe'],
      memoryPlan: { targetGb: 22, expectedPeakGb: 22, expectedWarmDecodeToks: 8, auto: false },
    });
    expect(screen.getByText('Target').closest('p')).toHaveTextContent('22 GB');
    expect(screen.getByText('Expected peak').closest('p')).toHaveTextContent('22 GB');
    expect(screen.getByText('Warm decode').closest('p')).toHaveTextContent('~8 tok/s');
  });

  it('saves checkpoint, port, and memory-cap override', () => {
    const handlers = renderCard({
      installed: true,
      running: false,
      supported: true,
      port: 5564,
      cachedModels: ['qwen-moe'],
      memoryPlan: { targetGb: 32, expectedPeakGb: 32, expectedWarmDecodeToks: 12, auto: true },
    });
    fireEvent.change(screen.getByLabelText('Checkpoint'), { target: { value: 'qwen-moe' } });
    fireEvent.change(screen.getByLabelText('Port'), { target: { value: '5565' } });
    fireEvent.change(screen.getByLabelText('Memory cap (GB)'), { target: { value: '22' } });
    expect(screen.getByLabelText('Port')).toHaveAttribute('aria-describedby', 'slotstream-port-help');
    expect(screen.getByLabelText('Memory cap (GB)')).toHaveAttribute('aria-describedby', 'slotstream-memory-help');
    expect(screen.getByRole('button', { name: /Start Slotstream/ })).toHaveAttribute('type', 'button');
    expect(screen.getByRole('button', { name: /Start Slotstream/ }).parentElement).toHaveClass('flex', 'flex-wrap', 'gap-2');
    fireEvent.click(screen.getByRole('button', { name: /Save configuration/ }));
    expect(handlers.onSaveLaunch).toHaveBeenCalledWith({ model: 'qwen-moe', port: 5565, memoryGb: 22 });
  });

  it('seeds the form from the saved launch line so a saved cap survives a reload', () => {
    // Without this the memory cap the user saved is invisible on the next
    // visit, and re-saving after any other edit drops it — `launchPayload`
    // omits an empty field.
    const handlers = renderCard({
      installed: true,
      running: false,
      supported: true,
      cachedModels: ['qwen-moe'],
      launch: { model: 'qwen-moe', port: 5565, memoryGb: 22 },
      memoryPlan: { targetGb: 22, expectedPeakGb: 22, expectedWarmDecodeToks: 8, auto: false },
    });
    expect(screen.getByLabelText('Memory cap (GB)')).toHaveValue(22);
    fireEvent.change(screen.getByLabelText('Port'), { target: { value: '5566' } });
    fireEvent.click(screen.getByRole('button', { name: /Save configuration/ }));
    expect(handlers.onSaveLaunch).toHaveBeenCalledWith({ model: 'qwen-moe', port: 5566, memoryGb: 22 });
  });

  it('preserves a saved checkpoint when cache lookup fails', () => {
    const handlers = renderCard({
      installed: true,
      running: false,
      supported: true,
      cachedModels: [],
      cacheError: 'EACCES',
      launch: { model: 'qwen-moe', port: 5565 },
    });
    expect(screen.getByLabelText('Checkpoint')).toHaveValue('qwen-moe');
    expect(screen.getByRole('option', { name: 'qwen-moe (saved)' })).toBeInTheDocument();
    fireEvent.change(screen.getByLabelText('Port'), { target: { value: '5566' } });
    fireEvent.click(screen.getByRole('button', { name: /Save configuration/ }));
    expect(handlers.onSaveLaunch).toHaveBeenCalledWith({ model: 'qwen-moe', port: 5566 });
  });

  it('blocks the Ollama port with inline guidance', () => {
    const handlers = renderCard({
      installed: true,
      running: false,
      supported: true,
      cachedModels: ['qwen-moe'],
    });
    fireEvent.change(screen.getByLabelText('Port'), { target: { value: '11434' } });
    expect(screen.getByLabelText('Port')).toHaveAttribute('aria-invalid', 'true');
    expect(screen.getByText('Port 11434 is reserved for Ollama. Choose another port.')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: /Save configuration/ })).toBeDisabled();
    expect(screen.getByRole('button', { name: /Start Slotstream/ })).toBeDisabled();
    expect(handlers.onSaveLaunch).not.toHaveBeenCalled();
  });

  it.each(['0', '65536', '8010.5'])('rejects invalid port %s before saving or starting Slotstream', (value) => {
    const handlers = renderCard({
      installed: true,
      running: false,
      supported: true,
      cachedModels: ['qwen-moe'],
    });
    const port = screen.getByLabelText('Port');
    const save = screen.getByRole('button', { name: /Save configuration/ });
    const start = screen.getByRole('button', { name: /^Start Slotstream/ });

    expect(port).toHaveAttribute('min', '1');
    expect(port).toHaveAttribute('max', '65535');
    expect(port).toHaveAttribute('step', '1');
    fireEvent.change(port, { target: { value } });
    expect(port).toHaveAttribute('aria-invalid', 'true');
    expect(port).toHaveAccessibleDescription('Enter a whole number from 1 to 65535.');
    expect(save).toBeDisabled();
    expect(start).toBeDisabled();
    fireEvent.click(save);
    fireEvent.click(start);
    expect(handlers.onSaveLaunch).not.toHaveBeenCalled();
    expect(handlers.onStart).not.toHaveBeenCalled();

    fireEvent.change(port, { target: { value: '5565' } });
    expect(port).toHaveAttribute('aria-invalid', 'false');
    fireEvent.click(save);
    expect(handlers.onSaveLaunch).toHaveBeenCalledWith({ model: null, port: 5565 });
  });

  it('distinguishes malformed number input from a cleared port', () => {
    renderCard({
      installed: true,
      running: false,
      supported: true,
      cachedModels: ['qwen-moe'],
    });
    const port = screen.getByLabelText('Port');
    const save = screen.getByRole('button', { name: /Save configuration/ });
    const start = screen.getByRole('button', { name: /^Start Slotstream/ });

    const badInput = vi.spyOn(port.validity, 'badInput', 'get').mockReturnValueOnce(true);
    fireEvent.input(port);
    expect(port).toHaveAttribute('aria-invalid', 'true');
    expect(save).toBeDisabled();
    expect(start).toBeDisabled();
    badInput.mockRestore();

    fireEvent.input(port, { target: { value: '' } });
    expect(port).toHaveAttribute('aria-invalid', 'false');
    expect(save).toBeEnabled();
    expect(start).toBeEnabled();
  });

  it('places the Uninstall button below checkpoints and server logs', () => {
    renderCard(
      {
        installed: true,
        running: false,
        supported: true,
        canUninstall: true,
        cachedModels: ['qwen-moe'],
        cachedModelRows: [{ id: 'qwen-moe', sizeBytes: 1024, linked: false }],
        recentLogs: ['slotstream ready'],
      },
      { onUninstall: vi.fn() },
    );
    const checkpoints = screen.getByRole('heading', { name: 'Cached checkpoints' });
    const logs = screen.getByRole('button', { name: /View server logs/ });
    const uninstall = screen.getByRole('button', { name: 'Uninstall Slotstream' });

    expect(checkpoints.compareDocumentPosition(logs) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(logs.compareDocumentPosition(uninstall) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  });

  it('does not name a terminal command when the cache is empty', () => {
    renderCard({ installed: true, running: false, supported: true, cachedModels: [], cacheError: null });
    expect(screen.getByText(/choose one below and select download checkpoint/i)).toBeInTheDocument();
    expect(screen.getByRole('button', { name: /Save configuration/ })).toBeDisabled();
    expect(screen.queryByRole('button', { name: /Start Slotstream/ })).toBeNull();
  });

  it('offers a checkpoint to download when the cache is empty, instead of only a hand-placed directory', () => {
    // The empty cache used to be a dead end: the only way forward was to
    // assemble a 100 GB+ directory by hand outside the app.
    const handlers = renderCard({
      installed: true,
      running: false,
      supported: true,
      cachedModels: [],
      cacheDir: '/tmp/example-slotstream/models',
      catalog: CATALOG,
    });
    const picker = screen.getByLabelText('Add a checkpoint');
    expect(picker).toBeInTheDocument();

    const download = screen.getByRole('button', { name: /Download checkpoint/ });
    // Nothing chosen yet — a transfer this size never starts on an empty pick.
    expect(download).toBeDisabled();

    fireEvent.change(picker, { target: { value: 'small-moe' } });
    expect(screen.getByText(/verify the whole install/i)).toBeInTheDocument();
    fireEvent.click(download);
    expect(handlers.onDownloadModel).toHaveBeenCalledWith('small-moe');
  });

  it('renders download progress and blocks a second press while one is running', () => {
    renderCard(
      { installed: true, running: false, supported: true, cachedModels: [], catalog: CATALOG },
      { download: { model: 'someone/small-moe', received: 5 * 1024 ** 3, total: 20 * 1024 ** 3 } },
    );
    fireEvent.change(screen.getByLabelText('Add a checkpoint'), { target: { value: 'small-moe' } });
    expect(screen.getByRole('button', { name: /Download checkpoint/ })).toBeDisabled();
    expect(screen.getByText('5 GB of 20 GB (25%)')).toBeInTheDocument();
  });

  // Without this the only way out of a 100 GB+ transfer that is slow rather
  // than stalled was to wait out the 20-minute idle watchdog.
  it('offers a cancel beside the bar while a checkpoint is transferring', () => {
    const handlers = renderCard(
      { installed: true, running: false, supported: true, cachedModels: [], catalog: CATALOG },
      { download: { model: 'someone/small-moe', received: 5 * 1024 ** 3, total: 20 * 1024 ** 3 } },
    );
    fireEvent.click(screen.getByRole('button', { name: /Cancel/ }));
    expect(handlers.onCancelDownload).toHaveBeenCalledWith('someone/small-moe');
  });

  it('hides the cancel when nothing is transferring', () => {
    renderCard({ installed: true, running: false, supported: true, cachedModels: [], catalog: CATALOG });
    expect(screen.queryByRole('button', { name: /Cancel/ })).not.toBeInTheDocument();
  });

  it('offers a download while the server is running, so a second checkpoint needs no stop', () => {
    renderCard({
      installed: true,
      running: true,
      supported: true,
      endpoint: 'http://127.0.0.1:5564/v1',
      cachedModels: ['qwen-moe'],
      catalog: CATALOG,
    });
    expect(screen.getByLabelText('Add a checkpoint')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: /Stop Slotstream/ })).toBeInTheDocument();
  });

  it('blocks re-downloading the checkpoint being served but allows a different one', () => {
    const handlers = renderCard({
      installed: true,
      running: true,
      supported: true,
      config: { model: 'someone__small-moe' },
      cachedModels: ['someone__small-moe'],
      catalog: CATALOG,
    });
    const picker = screen.getByLabelText('Add a checkpoint');
    const download = screen.getByRole('button', { name: /Download checkpoint/ });

    fireEvent.change(picker, { target: { value: 'small-moe' } });
    expect(download).toBeDisabled();
    expect(download).toHaveAttribute('title', expect.stringMatching(/Stop Slotstream before re-downloading/));

    fireEvent.change(picker, { target: { value: 'big-moe' } });
    expect(download).toBeEnabled();
    fireEvent.click(download);
    expect(handlers.onDownloadModel).toHaveBeenCalledWith('big-moe');
  });

  it('leaves the picker out when the runtime is not installed', () => {
    renderCard({ installed: false, running: false, supported: true, catalog: CATALOG });
    expect(screen.queryByLabelText('Add a checkpoint')).toBeNull();
    expect(screen.getByRole('button', { name: /Install Slotstream/ })).toBeInTheDocument();
  });

  it('leaves the picker out when the runtime has no catalog to offer', () => {
    // An older status payload (a tab left open across an upgrade) carries no
    // catalog at all; the card must still render its launch controls.
    renderCard({ installed: true, running: false, supported: true, cachedModels: ['qwen-moe'] });
    expect(screen.queryByLabelText('Add a checkpoint')).toBeNull();
    expect(screen.getByLabelText('Checkpoint')).toBeInTheDocument();
  });

  it('disables the row copy on a non-Apple-Silicon host', () => {
    renderCard({ supported: false, unsupportedReason: 'Slotstream runs only on macOS with Apple Silicon.' });
    expect(screen.getByText(/macOS with Apple Silicon/)).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /Install Slotstream/ })).toBeNull();
  });

  it.each(['0', '3', '-5', '513'])('rejects invalid memory cap %s before saving or starting Slotstream', (value) => {
    const handlers = renderCard({
      installed: true,
      running: false,
      supported: true,
      cachedModels: ['qwen-moe'],
    });
    const memory = screen.getByLabelText('Memory cap (GB)');
    const save = screen.getByRole('button', { name: /Save configuration/ });
    const start = screen.getByRole('button', { name: /^Start Slotstream/ });

    expect(memory).toHaveAttribute('min', '6');
    expect(memory).toHaveAttribute('max', '512');
    expect(memory).toHaveAttribute('aria-invalid', 'false');
    expect(save).toBeEnabled();
    expect(start).toBeEnabled();

    fireEvent.change(memory, { target: { value } });
    expect(memory).toHaveAttribute('aria-invalid', 'true');
    expect(memory).toHaveAccessibleDescription('Enter a number from 6 to 512 GB, or leave blank to auto-size.');
    expect(save).toBeDisabled();
    expect(start).toBeDisabled();
    fireEvent.click(save);
    fireEvent.click(start);
    expect(handlers.onSaveLaunch).not.toHaveBeenCalled();
    expect(handlers.onStart).not.toHaveBeenCalled();

    fireEvent.change(memory, { target: { value: '6' } });
    expect(memory).toHaveAttribute('aria-invalid', 'false');
    expect(save).toBeEnabled();
    expect(start).toBeEnabled();
    fireEvent.click(save);
    expect(handlers.onSaveLaunch).toHaveBeenCalledWith({ model: null, memoryGb: 6 });

    fireEvent.change(memory, { target: { value: '512' } });
    expect(memory).toHaveAttribute('aria-invalid', 'false');
    fireEvent.click(start);
    expect(handlers.onStart).toHaveBeenCalledWith({ model: null, memoryGb: 512 });

    fireEvent.change(memory, { target: { value: '' } });
    expect(memory).toHaveAttribute('aria-invalid', 'false');
    expect(save).toBeEnabled();
    expect(start).toBeEnabled();
    fireEvent.click(save);
    expect(handlers.onSaveLaunch).toHaveBeenLastCalledWith({ model: null });
  });

  it('distinguishes malformed numeric text from a cleared memory cap', () => {
    renderCard({
      installed: true,
      running: false,
      supported: true,
      cachedModels: ['qwen-moe'],
    });
    const memory = screen.getByLabelText('Memory cap (GB)');
    const save = screen.getByRole('button', { name: /Save configuration/ });
    const start = screen.getByRole('button', { name: /^Start Slotstream/ });

    const badInput = vi.spyOn(memory.validity, 'badInput', 'get').mockReturnValueOnce(true);
    fireEvent.input(memory);
    expect(memory).toHaveAttribute('aria-invalid', 'true');
    expect(memory).toHaveAccessibleDescription('Enter a number from 6 to 512 GB, or leave blank to auto-size.');
    expect(save).toBeDisabled();
    expect(start).toBeDisabled();
    badInput.mockRestore();

    fireEvent.input(memory, { target: { value: '' } });
    expect(memory).toHaveAttribute('aria-invalid', 'false');
    expect(save).toBeEnabled();
    expect(start).toBeEnabled();
  });

  it('uses plain language without PM2 or filesystem path jargon', () => {
    renderCard({ installed: false, running: false, supported: true });
    const text = document.body.textContent;
    expect(text).toContain('managed background service');
    expect(text).toContain('Model weights download only on request');
    expect(text).not.toMatch(/PM2|system PATH|data\/tools\/mtplx|unpinned bootstrap|~\/\.slotstream\/bin/);
  });

  it.each([
    ['loading/absent status', null, {}, 'Status unavailable'],
    ['unsupported host', { supported: false }, {}, 'Unavailable on this platform'],
    ['not installed', { installed: false, running: false, supported: true }, {}, 'Not installed'],
    ['stopped', { installed: true, running: false, supported: true, cachedModels: ['qwen-moe'] }, {}, 'Stopped'],
    ['running', { installed: true, running: true, managed: true, supported: true }, {}, 'Running'],
    ['external running', { installed: true, running: true, managed: false, supported: true }, {}, 'Running (external)'],
    ['installing', { installed: false, running: false, supported: true }, { actionInProgress: 'runtime-install-slotstream' }, 'Installing'],
    ['starting', { installed: true, running: false, supported: true, cachedModels: ['qwen-moe'] }, { actionInProgress: 'runtime-start-slotstream' }, 'Starting'],
    ['stopping', { installed: true, running: true, managed: true, supported: true }, { actionInProgress: 'runtime-stop-slotstream' }, 'Stopping'],
    ['uninstalling', { installed: true, running: false, supported: true, cachedModels: ['qwen-moe'] }, { actionInProgress: 'runtime-uninstall-slotstream' }, 'Uninstalling'],
  ])('renders the RuntimeState header pill for %s', (_label, status, props, expectedPill) => {
    renderCard(status, props);
    const heading = screen.getByRole('heading', { name: /Slotstream/ });
    expect(heading.parentElement).toHaveTextContent(expectedPill);
  });
});
