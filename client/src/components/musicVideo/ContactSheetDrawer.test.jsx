import { act, render, screen, fireEvent } from '@testing-library/react';
import { expect, it, vi } from 'vitest';
import ContactSheetDrawer from './ContactSheetDrawer.jsx';

const take = (id, kind, status = 'candidate') => ({ takeId: `t-${id}`, kind, assetId: id, source: 'generated', status });
const scenes = [
  { sceneId: 's1', order: 0, label: 'Decided', referenceImageId: 'a.png', takes: [take('a.png', 'image')] },
  { sceneId: 's2', order: 1, label: 'Undecided', referenceImageId: 'b.png', takes: [take('b.png', 'image'), take('c.png', 'image')] },
];
const props = { open: true, onClose: () => {}, project: { name: 'Example', scenes }, busy: false, onSelectTake: vi.fn(), onReviewTake: vi.fn(), onOpenPreview: vi.fn() };

it('Pending decisions shows only scenes with an undecided candidate', () => {
  const { rerender } = render(<ContactSheetDrawer {...props} />);
  expect(screen.getByText(/Decided/)).toBeInTheDocument();
  rerender(<ContactSheetDrawer {...props} pendingOnly />);
  expect(screen.queryByText(/1\. Decided/)).not.toBeInTheDocument();
  expect(screen.getByText(/2\. Undecided/)).toBeInTheDocument();
});

it('regenerates a scene frame and moves focus with the arrow keys', () => {
  const onRegenerateFrame = vi.fn();
  render(<ContactSheetDrawer {...props} onRegenerateFrame={onRegenerateFrame} />);
  fireEvent.click(screen.getAllByRole('button', { name: /Regenerate frame/ })[1]);
  expect(onRegenerateFrame).toHaveBeenCalledWith(scenes[1]);
  const thumbs = screen.getAllByRole('button', { name: /view frame full size$/ });
  act(() => thumbs[1].focus());
  fireEvent.keyDown(thumbs[1], { key: 'ArrowRight' });
  expect(document.activeElement).toBe(thumbs[2]);
  fireEvent.keyDown(thumbs[2], { key: 'ArrowUp' });
  expect(document.activeElement).toBe(thumbs[0]);
});

it('renders end-frame take strips and forwards asset marks to the take menu', () => {
  const onMarkTake = vi.fn();
  const endScene = { sceneId: 's3', order: 2, label: 'Ends', endImageId: 'e.png', takes: [take('e.png', 'endImage'), take('f.png', 'endImage')] };
  const project = { name: 'Example', scenes: [endScene], assetMarks: { 'image:f.png': 'bad' } };
  render(<ContactSheetDrawer {...props} project={project} pendingOnly onMarkTake={onMarkTake} />);
  expect(screen.getByText(/End frame takes/)).toBeInTheDocument();
  expect(screen.queryByText('No takes yet.')).not.toBeInTheDocument();
  const menus = screen.getAllByRole('button', { name: /^More actions for shot \d+ end frame take/ });
  fireEvent.click(menus[1]);
  const toggle = screen.getByRole('menuitemcheckbox', { name: 'Bad' });
  expect(toggle.getAttribute('aria-checked')).toBe('true');
  fireEvent.click(toggle);
  expect(onMarkTake).toHaveBeenCalledWith(endScene.takes[1], null);
});

it('names each shot take and its actions by shot and slot, so no two share an accessible name', () => {
  const clip = (id) => ({ takeId: `v-${id}`, kind: 'video', assetId: id, source: 'generated', status: 'candidate' });
  const shots = [
    { sceneId: 's1', order: 0, label: 'Door', referenceImageId: 'a.png', videoHistoryId: 'a.mp4', takes: [take('a.png', 'image'), clip('a.mp4')] },
    { sceneId: 's2', order: 1, label: 'Window', referenceImageId: 'b.png', videoHistoryId: 'b.mp4', takes: [take('b.png', 'image'), clip('b.mp4')] },
  ];
  render(<ContactSheetDrawer {...props} project={{ name: 'Example', scenes: shots }} onRegenerateFrame={vi.fn()} />);
  expect(screen.getByRole('button', { name: 'Regenerate frame for shot 2' })).toBeInTheDocument();
  expect(screen.getByRole('button', { name: 'More actions for shot 2 clip take 1' })).toBeInTheDocument();
  expect(screen.getByRole('button', { name: 'More actions for shot 1 frame take 1' })).toBeInTheDocument();
  const labels = screen.getAllByRole('button').map((button) => button.getAttribute('aria-label')).filter((label) => label && /take|Regenerate frame/.test(label));
  expect(labels.length).toBeGreaterThanOrEqual(10);
  expect(new Set(labels).size).toBe(labels.length);
});
