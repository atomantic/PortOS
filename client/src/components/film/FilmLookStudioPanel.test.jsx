// #28734: Film Look shows the whole film's settings or the shot's override, and opens on the shot that has its own look.
import { describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen } from '@testing-library/react';

vi.mock('../../hooks/useFilmLookPresets.js', () => ({ default: () => ({ presets: [] }) }));
vi.mock('../../hooks/useListResource', () => ({ default: () => ({ items: [], state: 'ready' }) }));
vi.mock('../media/FilmLookStudio.jsx', () => ({ default: () => <p>Whole film grade</p> }));
vi.mock('../musicVideo/shot/ShotFilmLook.jsx', () => ({ default: ({ scene }) => <p>Own look of {scene.sceneId}</p> }));
vi.mock('./shell/FilmFrameControls.jsx', () => ({ default: () => <p>Project frame</p> }));
vi.mock('../writers-room/StoryboardConfigTab.jsx', () => ({ WorldStyleRow: () => null }));

const { default: FilmLookStudioPanel } = await import('./FilmLookStudioPanel.jsx');

const finishing = { available: true, shots: { b: { filmLook: { preset: 'none' } } }, filmLook: null };
const panel = (sceneId) => <FilmLookStudioPanel project={{ scenes: [] }} shot={{ sceneId }} posters={new Map()} finishing={finishing} />;
const whole = () => screen.queryByText('Whole film grade');

describe('Film Look scope', () => {
  it('opens on the film for a shot without its own look and keeps the chosen view as the playhead moves', () => {
    const { rerender } = render(panel('a'));
    expect(whole()).toBeTruthy();
    rerender(panel('b'));
    expect(whole()).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'This shot' }));
    expect(screen.getByText('Own look of b')).toBeTruthy();
    expect(screen.queryByText('Project frame')).toBeNull();
  });

  it('opens on a shot that has its own look', () => {
    render(panel('b'));
    expect(screen.getByText('Own look of b')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'Whole film' }));
    expect(screen.getByText('Project frame')).toBeTruthy();
  });
});
