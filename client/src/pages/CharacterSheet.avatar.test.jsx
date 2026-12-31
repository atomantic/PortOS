import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { act, render, screen, fireEvent, waitFor } from '@testing-library/react';
import { MemoryRouter } from '../lib/router/index.js';
import { __resetInstanceFeatureCache } from '../hooks/useInstanceFeatures.js';
import { __resetRenderPracticeOfferCache } from '../components/meatspace/post/RenderPracticeOffer.jsx';

const get = vi.fn();
const generateAvatar = vi.fn();
const getMediaJob = vi.fn();
const postMock = vi.hoisted(() => ({
  getInstanceFeatures: vi.fn(),
  getPostStats: vi.fn(),
  reportPostFunnelStep: vi.fn(),
}));

vi.mock('../services/apiCore.js', () => ({
  default: { get: (...a) => get(...a), post: vi.fn(), put: vi.fn() },
}));
vi.mock('../services/apiImageVideo.js', () => ({ generateAvatar: (...a) => generateAvatar(...a) }));
vi.mock('../services/apiMediaJobs.js', () => ({ getMediaJob: (...a) => getMediaJob(...a) }));
vi.mock('../services/apiAppShell.js', async (importOriginal) => ({
  ...(await importOriginal()),
  getInstanceFeatures: (...args) => postMock.getInstanceFeatures(...args),
}));
vi.mock('../services/apiMeatspace.js', () => ({
  getPostStats: (...args) => postMock.getPostStats(...args),
}));
vi.mock('../services/apiPostFunnel.js', () => ({
  reportPostFunnelStep: (...args) => postMock.reportPostFunnelStep(...args),
}));
vi.mock('../components/character/GoalsCard', () => ({ default: () => null }));
vi.mock('../services/socket', async () => {
  const { EventEmitter } = await import('node:events');
  return { default: new EventEmitter() };
});
vi.mock('../components/ui/Toast');

import CharacterSheet from './CharacterSheet';
import socket from '../services/socket';
import toast from '../components/ui/Toast';

const CHARACTER = {
  name: 'Example Person', class: '', level: 42, hp: 15, maxHp: 15, xp: 0, ageYears: 42.5,
  avatarPath: '/data/images/old.png', events: [], metrics: [], skills: [],
};
const JOB = { jobId: 'job-1', generationId: 'job-1', path: '/data/images/job-1.png', status: 'running' };

const emit = (event, data) => act(async () => { socket.emit(event, data); });
// MediaImage serves the 512px WebP derivative of a gallery PNG first.
const thumbOf = (src) => src.replace(/^\/data\/images\/(.+)\.png$/, '/data/image-thumbnails/$1.webp');
const avatar = () => screen.getByRole('img', { name: CHARACTER.name });
const button = () => screen.getByRole('button', { name: 'Generate avatar' });

const startRender = async () => {
  render(<MemoryRouter><CharacterSheet /></MemoryRouter>);
  await screen.findByRole('heading', { name: 'Character' });
  await act(async () => { fireEvent.click(button()); });
};

beforeEach(() => {
  vi.resetAllMocks();
  localStorage.clear();
  __resetInstanceFeatureCache();
  __resetRenderPracticeOfferCache();
  postMock.getInstanceFeatures.mockResolvedValue({ features: [] });
  postMock.getPostStats.mockResolvedValue({ completedToday: false });
  get.mockResolvedValue(CHARACTER);
  generateAvatar.mockResolvedValue({ jobId: JOB.jobId });
  getMediaJob.mockResolvedValue({ status: 'queued' });
});
afterEach(() => socket.removeAllListeners());

describe('Character avatar generation', () => {
  it('shows progress until the job completes, then shows the completed image', async () => {
    await startRender();
    await emit('image-gen:progress', { generationId: 'other-job', step: 9, totalSteps: 9 });
    await emit('image-gen:completed', { generationId: 'other-job', path: '/data/images/other-job.png' });

    expect(button()).toBeDisabled();
    expect(avatar()).toHaveAttribute('src', thumbOf(CHARACTER.avatarPath));

    await emit('image-gen:progress', { generationId: 'job-1', step: 3, totalSteps: 20, progress: 0.15 });
    expect(screen.getByText('3/20')).toBeInTheDocument();

    await emit('image-gen:completed', { generationId: 'job-1', path: JOB.path });
    expect(avatar()).toHaveAttribute('src', thumbOf(JOB.path));
    expect(button()).toBeEnabled();
    expect(screen.queryByText('3/20')).not.toBeInTheDocument();
  });

  it('keeps the previous avatar and reports why when the job fails', async () => {
    await startRender();
    await emit('image-gen:failed', { generationId: 'job-1', error: 'Example render failure' });

    expect(avatar()).toHaveAttribute('src', thumbOf(CHARACTER.avatarPath));
    expect(button()).toBeEnabled();
    expect(toast.error).toHaveBeenCalledWith('Example render failure');
  });

  it('keeps the previous avatar and enables Render when the queue cancels the job', async () => {
    await startRender();
    await emit('image-gen:canceled', { generationId: 'job-1' });
    expect(avatar()).toHaveAttribute('src', thumbOf(CHARACTER.avatarPath));
    expect(button()).toBeEnabled();
    expect(toast.error).not.toHaveBeenCalled();
  });

  it('applies a completion that arrives before the request resolves', async () => {
    let respond;
    generateAvatar.mockReturnValue(new Promise((resolve) => { respond = resolve; }));
    await startRender();
    await emit('image-gen:started', { generationId: 'other-job', totalSteps: 9 });
    await emit('image-gen:progress', { generationId: 'other-job', step: 4, totalSteps: 9, progress: 0.45 });
    await emit('image-gen:started', { generationId: 'job-1', totalSteps: 20 });
    await emit('image-gen:progress', { generationId: 'job-1', step: 2, totalSteps: 20, progress: 0.1 });
    expect(screen.queryByText('4/9')).not.toBeInTheDocument();
    expect(screen.queryByText('2/20')).not.toBeInTheDocument();
    await emit('image-gen:failed', { generationId: 'other-job', error: 'Other render failure' });
    await emit('image-gen:completed', { generationId: 'job-1', path: JOB.path });
    await emit('image-gen:completed', { generationId: 'third-job', path: '/data/images/third.png' });
    getMediaJob.mockResolvedValue({ status: 'completed', result: { path: JOB.path } });
    await act(async () => { respond({ jobId: JOB.jobId }); });
    expect(toast.error).not.toHaveBeenCalled();

    expect(avatar()).toHaveAttribute('src', thumbOf(JOB.path));
    expect(button()).toBeEnabled();
  });

  it('reloads the saved avatar when the job ended while the socket was down', async () => {

    await startRender();
    await emit('connect');
    expect(button()).toBeDisabled();

    getMediaJob.mockResolvedValueOnce({ status: 'completed', result: { path: JOB.path } });
    await emit('connect');

    expect(avatar()).toHaveAttribute('src', thumbOf(JOB.path));
    expect(button()).toBeEnabled();
  });

  it('checks the job when the socket reconnected before the request resolved', async () => {
    let respond;
    generateAvatar.mockReturnValue(new Promise((resolve) => { respond = resolve; }));
    await startRender();
    await emit('connect');

    getMediaJob.mockResolvedValue({ status: 'completed', result: { path: JOB.path } });
    await act(async () => { respond({ jobId: JOB.jobId }); });

    expect(avatar()).toHaveAttribute('src', thumbOf(JOB.path));
    expect(button()).toBeEnabled();
  });

  it('shows RenderPracticeOffer while generating an avatar and hides it once complete', async () => {
    vi.stubGlobal('IntersectionObserver', class {
      constructor(callback) { this.callback = callback; }
      observe() { this.callback([{ isIntersecting: true }]); }
      disconnect() {}
    });
    try {
      postMock.getInstanceFeatures.mockResolvedValue({ features: [{ id: 'post', enabled: true }] });
      await startRender();

      const link = await screen.findByRole('link', { name: 'One-minute drill' });
      expect(link).toHaveAttribute('href', '/post/launcher?start=one&from=render');
      expect(avatar().closest('.overflow-hidden').contains(link)).toBe(false);
      await waitFor(() => expect(postMock.reportPostFunnelStep).toHaveBeenCalledWith('shown', 'render'));

      await emit('image-gen:completed', { generationId: 'job-1', path: JOB.path });
      expect(screen.queryByRole('link', { name: 'One-minute drill' })).toBeNull();
    } finally {
      vi.unstubAllGlobals();
    }
  });
});
