/** World Builder's workspace tabs, and what each stage that is not built yet will hold. */

export const WORLD_PROJECT_EVENTS = ['world-project:changed'];

/** `holds` marks a stage that is not built yet. */
export const WORLD_BUILDER_TABS = [
  { id: 'overview', label: 'Overview' },
  { id: 'concepts', label: 'Concepts', holds: 'concept images from several angles, each with a depth map, for the characters, props and rooms in this world' },
  { id: 'assets', label: 'Assets', holds: 'the Blender models built from approved concepts, with their real size and triangle budget' },
  { id: 'scene', label: 'Scene', holds: 'the assembled Blender environment, with its placed assets and named positions' },
  { id: 'direct', label: 'Direct', holds: 'shots with their action, camera and lighting, and preview renders' },
  { id: 'runs', label: 'Runs', holds: 'the history of agent runs and reviews, and which model did each one' },
];

export const worldProjectPath = (id, tab) => `/world-builder/${encodeURIComponent(id)}${tab ? `/${tab}` : ''}`;
