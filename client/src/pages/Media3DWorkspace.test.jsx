import { expect, it } from 'vitest';
import { fireEvent, render, screen, within } from '@testing-library/react';
import { MemoryRouter, Route, Routes } from '../lib/router/index.js';
import Media3DWorkspace from './Media3DWorkspace';

it('ties the rendered 3D route, including nested content, to its selected tab', () => {
  render(
    <MemoryRouter initialEntries={['/3d/threejs/example-model']}>
      <Routes>
        <Route path="/3d" element={<Media3DWorkspace />}>
          <Route index element={<p>Mesh library</p>} />
          <Route path="threejs" element={<p>Three.js library</p>} />
          <Route path="threejs/:id" element={<p>Three.js model details</p>} />
        </Route>
      </Routes>
    </MemoryRouter>,
  );

  const tabs = within(screen.getByRole('tablist', { name: '3D sections' }));
  const assertPanel = (name, content) => {
    const tab = tabs.getByRole('tab', { name, selected: true });
    const panel = screen.getByRole('tabpanel', { name });
    expect(tab).toHaveAttribute('aria-controls', panel.id);
    expect(panel).toHaveAttribute('aria-labelledby', tab.id);
    expect(within(panel).getByText(content)).toBeInTheDocument();
    expect(screen.getAllByRole('tabpanel')).toEqual([panel]);
  };

  assertPanel('Three.js', 'Three.js model details');
  fireEvent.click(tabs.getByRole('tab', { name: 'Meshes & Blender' }));
  assertPanel('Meshes & Blender', 'Mesh library');
  fireEvent.click(tabs.getByRole('tab', { name: 'Three.js' }));
  assertPanel('Three.js', 'Three.js library');
});
