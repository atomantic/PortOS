/** Save a finished Creative audio output with the operator's model and prompt. */
import { importGeneratedAudio } from '../pipeline/generatedAudioImport.js';
import { creativeError } from './client.js';

export const saveCreativeAudio = (buffer, { title, model, prompt, referenceTaskId, uploadedReference }) => importGeneratedAudio(buffer, {
  provider: 'Runway', fail: creativeError,
  record: {
    title, modelId: model, engine: 'Runway Creative', prompt,
    ...(referenceTaskId ? { concept: `Runway video reference task: ${referenceTaskId}` }
      : uploadedReference ? { concept: 'Soundtrack from an uploaded video reference.' } : {}),
  },
});
