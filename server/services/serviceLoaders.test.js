import { describe, expect, it, vi } from 'vitest';

const startCreativeDirectorProject = vi.fn(async (projectId) => ({ started: projectId }));
vi.mock('./creativeDirector/completionHook.js', () => ({ startCreativeDirectorProject }));

const { hasCreativeDirectorProjectStarter, requestCreativeDirectorProjectStart } = await import('./creativeDirector/projectStartSink.js');
await import('./serviceLoaders.js');

// #5920: the pipeline starts a CD project through the sink, and the composition root arms it.
// If the registration is dropped, every pipeline episode silently stops advancing.
describe('serviceLoaders arms the Creative Director project starter', () => {
  it('registers a starter that loads the completion hook on first use', async () => {
    expect(hasCreativeDirectorProjectStarter()).toBe(true);
    expect(startCreativeDirectorProject).not.toHaveBeenCalled();
    await expect(requestCreativeDirectorProjectStart('cd-1')).resolves.toEqual({ started: 'cd-1' });
    expect(startCreativeDirectorProject).toHaveBeenCalledWith('cd-1');
  });
});
