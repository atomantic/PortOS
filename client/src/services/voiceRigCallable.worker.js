/** Opaque-origin blob worker. Input is local verified asset bytes and bounded scheduled assistant PCM. */
let initialize;
let busy = false;
let started = false;

self.onmessage = async ({ data }) => {
  if (data?.event === 'init' && !started) {
    started = true;
    try {
      if (self.location.origin !== 'null') throw new Error('Callable Tiny worker is not opaque');
      const url = source => URL.createObjectURL(new Blob([source], { type: 'text/javascript' }));
      const { sources, assets } = data;
      const resample = url(sources.resampler);
      const pose = url(sources.pose);
      const processor = url(sources.processor
        .replace("'./voiceRigResampler.js'", JSON.stringify(resample))
        .replace("'./voiceRigCallablePose.js'", JSON.stringify(pose)));
      const runtime = url(sources.runtime
        .replace("'../lib/voiceRigCallablePose.js'", JSON.stringify(pose)));
      initialize = Promise.all([import(processor), import(runtime)]).then(async ([proc, rt]) => {
        const loaded = await rt.loadVoiceRigCallableRuntime(assets);
        return proc.createVoiceRigCallableProcessor(loaded);
      });
      await initialize;
      self.postMessage({ event: 'ready' });
    } catch { self.postMessage({ event: 'failed' }); }
    return;
  }
  if (data?.event !== 'pcm' || !initialize || busy) { self.postMessage({ event: 'failed' }); return; }
  busy = true;
  try {
    const process = await initialize;
    const frames = await process(data);
    self.postMessage({ event: 'result', epoch: data.epoch, frames }, frames.map(frame => frame.weights.buffer));
  } catch { self.postMessage({ event: 'failed' }); }
  finally { busy = false; }
};
