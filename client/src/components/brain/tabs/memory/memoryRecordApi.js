import {
  getBrainPeople, getBrainProjects, getBrainIdeas, getBrainAdmin, getBrainMemories,
  getBrainPerson, getBrainProject, getBrainIdea, getBrainAdminItem, getBrainMemory,
  updateBrainPerson, updateBrainProject, updateBrainIdea, updateBrainAdminItem, updateBrainMemory,
  createBrainPerson, createBrainProject, createBrainIdea, createBrainAdminItem, createBrainMemory,
  deleteBrainPerson, deleteBrainProject, deleteBrainIdea, deleteBrainAdminItem, deleteBrainMemory,
} from '../../../../services/apiBrain.js';

// Plain-text teaser for imported transcripts — avoids mounting full markdown
// for every card. The full thread is one click away via ConversationViewer.
export function transcriptTeaser(content, maxLen = 220) {
  if (typeof content !== 'string' || !content) return '';
  const plain = content
    .replace(/!\[[^\]]*]\([^)]*\)/g, '') // images
    .replace(/\[([^\]]*)]\([^)]*\)/g, '$1') // links → label
    .replace(/[#>*_`~-]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  if (plain.length <= maxLen) return plain;
  return `${plain.slice(0, maxLen).trimEnd()}…`;
}

// Comma lists are held as typed text and split only on save: splitting on every
// keystroke drops the comma or space being typed.
export const withCommaList = (form, inputKey, listKey) => {
  const { [inputKey]: text, ...data } = form;
  return text == null ? data : { ...data, [listKey]: text.split(',').map(s => s.trim()).filter(Boolean) };
};

const asIs = form => form;

// Methods resolve their API function at call time, so a partially mocked
// apiBrain module only fails for the types a caller actually uses.
// One adapter per record type. `preparePayload(form, mode)` normalizes the form
// into the request body; mode is 'create' or 'update'.
export const MEMORY_RECORD_ADAPTERS = {
  people: {
    list: (...args) => getBrainPeople(...args),
    get: (...args) => getBrainPerson(...args),
    create: (...args) => createBrainPerson(...args),
    update: (...args) => updateBrainPerson(...args),
    remove: (...args) => deleteBrainPerson(...args),
    requiredFields: ['name'],
    preparePayload: form => withCommaList(form, 'followUpsInput', 'followUps'),
  },
  projects: {
    list: (...args) => getBrainProjects(...args),
    get: (...args) => getBrainProject(...args),
    create: (...args) => createBrainProject(...args),
    update: (...args) => updateBrainProject(...args),
    remove: (...args) => deleteBrainProject(...args),
    markDone: (id, options) => updateBrainProject(id, { status: 'done' }, options),
    requiredFields: ['name', 'nextAction'],
    preparePayload: (form, mode) => (mode === 'create' ? { ...form, status: form.status || 'active' } : form),
  },
  ideas: {
    list: (...args) => getBrainIdeas(...args),
    get: (...args) => getBrainIdea(...args),
    create: (...args) => createBrainIdea(...args),
    update: (...args) => updateBrainIdea(...args),
    remove: (...args) => deleteBrainIdea(...args),
    markDone: (id, options) => updateBrainIdea(id, { status: 'done' }, options),
    requiredFields: ['title', 'oneLiner'],
    preparePayload: asIs,
  },
  admin: {
    list: (...args) => getBrainAdmin(...args),
    get: (...args) => getBrainAdminItem(...args),
    create: (...args) => createBrainAdminItem(...args),
    update: (...args) => updateBrainAdminItem(...args),
    remove: (...args) => deleteBrainAdminItem(...args),
    markDone: (id, options) => updateBrainAdminItem(id, { status: 'done' }, options),
    requiredFields: ['title'],
    preparePayload: (form, mode) => (mode === 'create' ? { ...form, status: form.status || 'open' } : form),
  },
  memories: {
    list: (...args) => getBrainMemories(...args),
    get: (...args) => getBrainMemory(...args),
    create: (...args) => createBrainMemory(...args),
    update: (...args) => updateBrainMemory(...args),
    remove: (...args) => deleteBrainMemory(...args),
    requiredFields: ['title'],
    preparePayload: form => withCommaList(form, 'tagInput', 'tags'),
  },
};

// Unknown types fall back to memories, matching the list reader's default.
export const adapterFor = type => MEMORY_RECORD_ADAPTERS[type] || MEMORY_RECORD_ADAPTERS.memories;

export const canCreate = (type, form) =>
  (MEMORY_RECORD_ADAPTERS[type]?.requiredFields || [])
    .every(field => typeof form[field] === 'string' && form[field].trim());
