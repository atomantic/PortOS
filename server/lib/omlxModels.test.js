import { describe, expect, it } from 'vitest';
import { OMLX_MODELS, selectOmlxRepoFiles, withOmlxModelSettings } from './omlxModels.js';

const names = (...list) => list.map((rfilename) => ({ rfilename }));

describe('reviewed oMLX models', () => {
  it('takes the checkpoint and its adapter, and leaves scripts, images and other adapters', () => {
    expect(selectOmlxRepoFiles(OMLX_MODELS[0], names(
      'README.md', 'serve_ajax.py', 'assets/logo.png', 'router/extra/adapter_model.safetensors', '../config.json', '/etc/config.json',
      'model.safetensors', 'mtp.safetensors', 'config.json', 'chat_template.jinja', 'ajax-adapter/adapters.safetensors', 'ajax-adapter/../../x.json',
    ))).toEqual(['ajax-adapter/adapters.safetensors', 'chat_template.jinja', 'config.json', 'model.safetensors', 'mtp.safetensors']);
  });

  it('always sets the adapter and keeps the choices an operator saved', () => {
    const saved = { version: 3, other: 1, models: { mine: { ttl: 5 }, 'ajax-9b-4bit': { mtp_enabled: false, temperature: 0.3, lora_adapter: '/old' } } };
    expect(withOmlxModelSettings(saved, [{ id: 'ajax-9b-4bit', adapterPath: '/new' }, { id: 'ajax-9b-8bit', adapterPath: '/b' }])).toEqual({
      version: 3, other: 1,
      models: {
        mine: { ttl: 5 },
        'ajax-9b-4bit': { mtp_enabled: false, temperature: 0.3, lora_adapter: '/new' },
        'ajax-9b-8bit': { mtp_enabled: true, lora_adapter: '/b' },
      },
    });
    expect(withOmlxModelSettings({}, [])).toEqual({ version: 3, models: {} });
  });
});
