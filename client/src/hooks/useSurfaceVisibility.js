// Tracks whether an ancestor preserved surface (such as an inactive
// DockWorkspace TabPanel) is currently hidden. Defaults to true for normal
// mounted surfaces.
import { createContext, useContext } from 'react';

export const SurfaceVisibilityContext = createContext(true);

export const useSurfaceVisible = () => useContext(SurfaceVisibilityContext);
