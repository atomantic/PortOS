import { EventEmitter, once } from 'node:events';
import { expect, it, vi } from 'vitest';
import { invalidateModelObservation, registerModelObservationSocket } from './modelObservation.js';
import { loadedObservation, voiceObservation } from './localModelObservations.js';

const probes = vi.hoisted(() => ({
  models: vi.fn(async () => []),
  config: vi.fn(async () => ({ enabled: true, stt: { engine: 'test' }, tts: { engine: 'test' } })),
}));
vi.mock('./settings.js', () => ({ getSettings: async () => ({}) }));
vi.mock('./ollamaManager.js', () => ({ getLoadedModels: probes.models, getLastLoadedModelsError: () => null }));
vi.mock('./lmStudioManager.js', () => ({ getLoadedModels: async () => [], getLastLoadedModelsError: () => null }));
vi.mock('./voice/config.js', () => ({ getVoiceConfig: probes.config }));
vi.mock('./voice/health.js', () => ({ checkAll: async () => ({}) }));
vi.mock('./voice/bootstrap.js', () => ({ verifyBinaries: async () => ({}), verifyModels: async () => ({}) }));

it('starts each model probe on a socket subscription before any HTTP request', async () => {
  const socket = new EventEmitter();
  socket.connected = true;
  registerModelObservationSocket(socket);
  for (const [name, probe, observation, next] of [
    ['voice-readiness', probes.config, voiceObservation, { enabled: false, stt: { engine: 'test' }, tts: { engine: 'test' } }],
    ['loaded-models', probes.models, loadedObservation, [{ id: 'example-model' }]],
  ]) {
    expect(probe).not.toHaveBeenCalled();
    socket.emit(name + ':subscribe');
    await vi.waitFor(() => expect(probe).toHaveBeenCalledTimes(1));
    await observation.read();
    const changed = once(socket, name + ':changed');
    probe.mockResolvedValueOnce(next);
    invalidateModelObservation(name);
    await changed;
    expect(probe).toHaveBeenCalledTimes(2);
  }
  socket.emit('disconnect');
});
