import { getNavPageForPath } from '../../../../server/lib/navManifest.js';

function bundledSetupAction(runtime, model, setup) {
  if (!setup?.action) return null;
  if (runtime.kind === 'vllm') {
    return {
      kind: 'runtime-setup',
      icon: 'play',
      label: setup.actionLabel,
      title: 'Set up dedicated model host',
      description: 'Use the prepared vLLM image and checkpoint, reserve the GPU, and start the shared queue.',
      urlBase: '/api/providers/fleet-host/setup',
      params: {},
    };
  }
  return {
    kind: 'runtime-setup',
    icon: runtime.installed ? 'play' : 'download',
    label: setup.actionLabel,
    action: setup.action,
    title: setup.actionLabel,
    description: setup.provisions
      ? `${setup.actionLabel} — downloads ${model.label} (${model.downloadSize}) and starts the local server.`
      : `Starting ${runtime.label} with cached ${model.label} weights.`,
  };
}

function buildBundledStep(runtime, { model, contextLabel }, setup) {
  const needsServing = runtime.kind === 'vllm' || runtime.kind === 'splash';
  const ready = needsServing ? runtime.serving : runtime.running && runtime.modelPresent;
  const blockedReason = setup?.blockedReason || (runtime.kind === 'splash' && runtime.running && !ready
    ? `Splash is running without serving ${model.label}. Use the Splash card in Runtimes to select and start it.` : null);
  const status = ready ? 'ready' : blockedReason ? 'blocked' : 'todo';
  let detail;
  if (status === 'ready') {
    detail = `${runtime.label} is running and serving ${runtime.servedModelId || model.servedId}.`;
  } else if (status === 'blocked') {
    detail = blockedReason;
  } else if (runtime.kind === 'vllm') {
    detail = runtime.installed
      ? `Use the prepared ${model.label} runtime to serve this machine and federated peers.`
      : 'Start Docker with NVIDIA GPU support, then run dedicated host setup.';
  } else if (runtime.installed && !runtime.running) {
    detail = `${runtime.label} and ${model.label} are installed — start the local server${contextLabel ? ` (${contextLabel})` : ''}.`;
  } else {
    detail = `Install ${runtime.label} with ${model.label} (${model.downloadSize})${contextLabel ? ` at ${contextLabel}` : ''} and start the local server.`;
  }

  return {
    id: 'runtime-model',
    title: `${runtime.label} + ${model.label}`,
    status,
    detail,
    action: status === 'todo' ? bundledSetupAction(runtime, model, setup) : null,
  };
}

function buildRuntimeStep(runtime, setup) {
  const ollama = runtime.kind === 'ollama';
  const ready = runtime.installed && (!ollama || runtime.running);
  const status = ready ? 'ready' : setup?.blockedReason ? 'blocked' : 'todo';
  let detail;
  if (status === 'ready') {
    detail = runtime.running
      ? `${runtime.label} is installed and running.`
      : `${runtime.label} is installed.`;
  } else if (status === 'blocked') {
    detail = setup.blockedReason;
  } else if (runtime.installed && !runtime.running) {
    detail = `${runtime.label} is installed — start the daemon.`;
  } else {
    detail = `Install ${runtime.label} on this machine.`;
  }

  let action = null;
  if (status === 'todo' && setup?.action) {
    const label = ollama ? setup.actionLabel : `Install ${runtime.label}`;
    action = {
      kind: 'runtime-setup',
      icon: runtime.installed ? 'play' : 'download',
      label,
      action: ollama ? setup.action : 'install',
      title: label,
      description: `Setting up ${runtime.label} on this machine…`,
    };
  }

  return { id: 'runtime', title: `${runtime.label} runtime`, status, detail, action };
}

function ollamaModelSetup(model) {
  return {
    detail: `Pull ${model.label} (${model.downloadSize}) into Ollama.`,
    action: {
      kind: 'pull-ollama',
      icon: 'download',
      label: `Pull ${model.label} (${model.downloadSize})`,
      modelId: model.ollamaPullId,
      successMessage: `Pulled ${model.label}`,
      description: `Download ${model.label} (${model.downloadSize}) to Ollama?`,
    },
  };
}

function llamaModelSetup(runtime, model, contextTarget) {
  if (!runtime.modelPresent && model.specPresetId) {
    return {
      detail: `Download ${model.label} GGUF (${model.downloadSize}) for llama-server.`,
      action: {
        kind: 'download-llama',
        icon: 'download',
        label: `Download ${model.label} (${model.downloadSize})`,
        presetId: model.specPresetId,
        successMessage: `Downloaded ${model.label}`,
        description: `Download ${model.label} (${model.downloadSize})?`,
      },
    };
  }
  return {
    detail: `${model.label} GGUF is on disk — start llama-server.`,
    action: {
      kind: 'start-llama',
      icon: 'play',
      label: 'Start llama-server',
      params: { model: model.modelPath, specType: 'none', alias: model.servedId, ctxSize: contextTarget },
      successMessage: `Started llama-server with ${model.label}`,
      description: `Start the local server with ${model.label}?`,
    },
  };
}

function mtplxModelSetup(runtime, recommendation, setup) {
  const { model } = recommendation;
  const page = getNavPageForPath(recommendation.runtime.manageUrl)?.breadcrumb || 'Runtimes';
  return {
    detail: runtime.weights === 'ready'
      ? `Start MTPLX to serve ${model.label}, or download the Inkling 2 Mini checkpoint on ${page}.`
      : `Download a checkpoint (${model.downloadSize}) and start MTPLX.`,
    action: setup?.action ? {
      kind: 'runtime-setup',
      icon: setup.provisions ? 'download' : 'play',
      label: setup.actionLabel,
      action: setup.action,
      title: setup.actionLabel,
      description: setup.provisions
        ? `${setup.actionLabel} — multi-gigabyte download on first run.`
        : 'Starting MTPLX with cached checkpoint…',
    } : null,
  };
}

function buildModelStep(runtime, recommendation, setup, runtimeStatus) {
  const { model, contextTarget } = recommendation;
  const status = runtime.running && runtime.modelPresent ? 'ready' : runtimeStatus === 'ready' ? 'todo' : 'blocked';
  const step = { id: 'model', title: `${model.label} model & server`, status, detail: undefined, action: null };
  if (status === 'ready') {
    return { ...step, detail: `${model.label} is ready (${runtime.servedModelId || model.servedId}).` };
  }
  if (status === 'blocked') {
    const prerequisite = runtime.kind === 'ollama' ? 'Install and start' : 'Install';
    return { ...step, detail: `${prerequisite} ${runtime.label} first, then download ${model.label} (${model.downloadSize}).` };
  }
  switch (runtime.kind) {
    case 'ollama': return { ...step, ...ollamaModelSetup(model) };
    case 'llama': return { ...step, ...llamaModelSetup(runtime, model, contextTarget) };
    case 'mtplx': return { ...step, ...mtplxModelSetup(runtime, recommendation, setup) };
    default: return step;
  }
}

function buildHarnessStep(option, harness) {
  const status = harness?.installed === true ? 'ready' : harness?.installable ? 'todo' : 'blocked';
  const step = { id: 'harness', title: `${option.shortLabel} harness`, status, action: null };
  if (status === 'ready') {
    const version = harness.version ? ` v${harness.version}` : '';
    return { ...step, detail: `${harness.label || option.label}${version} is installed.` };
  }
  if (status === 'todo') {
    return {
      ...step,
      detail: `${harness.label} is not installed yet.`,
      action: {
        kind: 'install-harness',
        icon: 'terminal',
        label: `Install ${harness.label}`,
        description: `Install ${harness.label} on this machine?`,
      },
    };
  }
  return { ...step, detail: harness?.blockedReason || `Install ${option.shortLabel} CLI on this machine, then refresh.` };
}

function presetAction({ option, preset, embedded, autoWiring, providerName, model, servedId, endpoint }) {
  if (option.fleetClientSelfHost) {
    return {
      kind: 'link',
      icon: 'wand',
      variant: 'primary',
      to: `/ai/fleet?fleetStep=client&selfHost=1&harness=${encodeURIComponent(option.id)}`,
      label: `Configure ${option.shortLabel} preset`,
    };
  }
  if (embedded && preset?.manualRepair) {
    return { kind: 'link', to: '/ai/presets', label: 'Inspect customized preset in Providers' };
  }
  if (autoWiring) return null;

  const description = `${preset?.exists ? 'Update' : 'Add'} ${providerName}: ${preset?.enabled ? 'enabled' : 'disabled or absent'} → enabled, model ${preset?.currentModel || 'unset'} → ${servedId}. Endpoint: ${endpoint}. ${preset?.affectedIds?.length > 1 ? 'Shared model settings also apply to the linked CLI/TUI pair.' : ''}`;
  return {
    kind: 'apply-preset',
    icon: 'wand',
    variant: 'primary',
    label: preset?.exists ? 'Enable & configure preset' : 'Add & configure preset',
    params: { harnessId: option.id, ...(embedded ? { expectedRevision: preset?.revision ?? null } : {}) },
    successMessage: `${providerName} configured for ${model.label}`,
    description,
  };
}

function buildPresetStep(runtime, model, option, preset, embedded) {
  const autoWiring = runtime.kind === 'vllm' && !option.fleetClientSelfHost && !preset?.exists;
  const status = preset?.configured ? 'ready' : autoWiring ? 'blocked' : 'todo';
  const providerName = preset?.providerName || option.label;
  const servedId = runtime.servedModelId || model.servedId;
  const detail = option.fleetClientSelfHost
    ? `Wire ${option.shortLabel} to this machine’s shared queue once the host is running.`
    : autoWiring
      ? 'Dedicated host setup creates and wires this Direct API provider automatically with the host API key.'
      : `${preset?.exists ? 'Enable' : 'Create'} ${providerName} configured for ${servedId}.`;

  return {
    id: 'preset',
    title: 'Provider preset',
    status,
    detail,
    action: presetAction({ option, preset, embedded, autoWiring, providerName, model, servedId, endpoint: runtime.endpoint }),
  };
}

export function buildSetupSteps({ status, recommendation, selectedOption, harnessStatus, presetMeta, embedded }) {
  const runtime = status.runtime || {};
  const setup = runtime.setup || null;
  const steps = [];
  if (recommendation.runtime.bundlesModel) {
    steps.push(buildBundledStep(runtime, recommendation, setup));
  } else {
    const runtimeStep = buildRuntimeStep(runtime, setup);
    steps.push(runtimeStep, buildModelStep(runtime, recommendation, setup, runtimeStep.status));
  }
  if (selectedOption.command) {
    steps.push(buildHarnessStep(selectedOption, harnessStatus));
  }
  steps.push(buildPresetStep(runtime, recommendation.model, selectedOption, presetMeta, embedded));
  return steps;
}
