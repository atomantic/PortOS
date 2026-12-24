import { describe, expect, it, vi } from 'vitest';
import { act, render, screen } from '@testing-library/react';
import { MemoryRouter } from '../../../lib/router/index.js';
import userEvent from '@testing-library/user-event';

const socket = vi.hoisted(() => ({ handlers: {} }));
vi.mock('../../../hooks/useSocketEvent', () => ({
  useSocketEvent: (event, handler) => { socket.handlers[event] = handler; },
}));
vi.mock('../../../services/apiVoice', () => ({
  getFaceTimeStatus: vi.fn(async () => ({
    helper: { ok: 'missing', message: 'PortOS installs the FaceTime helper when FaceTime Audio is turned on.', action: 'install-helper' },
    blackHole2ch: { ok: 'missing', message: 'BlackHole 2ch is not installed.', action: 'install-call-audio' },
  })),
  controlFaceTime: vi.fn(),
  getFaceTimeSoftware: vi.fn(async () => ({ job: null, lastJob: null })),
  installFaceTimeHelper: vi.fn(async () => ({ started: true })),
  installFaceTimeCallAudio: vi.fn(async () => ({ started: true })),
}));

import { installFaceTimeCallAudio, installFaceTimeHelper } from '../../../services/apiVoice';
import VoiceFaceTimeSection from './VoiceFaceTimeSection';

const facetime = { targetName: 'Example Contact', targetHandle: 'contact@example.com' };

describe('VoiceFaceTimeSection software', () => {
  it('offers the in-app installs a setup check names, and streams their output', async () => {
    const user = userEvent.setup();
    render(<MemoryRouter><VoiceFaceTimeSection facetime={facetime} savedFacetime={facetime} saving={false} patch={() => {}} inputCls="" /></MemoryRouter>);
    expect(screen.queryByRole('button', { name: 'Install helper' })).toBeNull();
    await user.click(screen.getByRole('button', { name: 'Check setup' }));
    await user.click(await screen.findByRole('button', { name: 'Install helper' }));
    expect(installFaceTimeHelper).toHaveBeenCalledTimes(1);
    act(() => socket.handlers['software:facetime']({ event: 'complete', message: 'FaceTime Audio software installed', jobId: 'job-1', sequence: 2, startedAt: '2026-01-01T00:00:00.000Z' }));
    expect(await screen.findByText('FaceTime Audio software installed')).toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: 'Install call audio' }));
    expect(installFaceTimeCallAudio).toHaveBeenCalledTimes(1);
    expect(screen.getByText(/macOS asks for your Mac password/)).toBeInTheDocument();
  });
});
