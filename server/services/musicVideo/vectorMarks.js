/** Stores vector artwork on the existing project record and authors new marks on explicit request. */
import { randomUUID } from 'node:crypto';
import { MARK_LIMIT } from '../../lib/musicVideo/vectorMarkLimits.js';
import { compileVectorMark } from '../../lib/musicVideo/vectorMarkSvg.js';
import { vectorMarkUploadSchema } from '../../lib/musicVideo/vectorMarkValidation.js';
import { buildVectorMarkPrompt } from '../../lib/musicVideo/vectorMarkPrompt.js';
import { validateRequest } from '../../lib/validateRequest.js';
import { ServerError } from '../../lib/errorHandler.js';
import { runModel } from './composition/codeGeneration.js';
import { requireProject } from './requireProject.js';
import { mutateProjectRecord } from './projects/projects.js';

function assertRoom(project) {
  if ((project.marks?.length || 0) >= MARK_LIMIT) throw new ServerError('A project can have up to 24 marks', { status: 409, code: 'MARK_LIMIT' });
}

function editMarks(projectId, edit) {
  return mutateProjectRecord(projectId, current => ({
    project: { ...current, marks: edit(current), updatedAt: new Date().toISOString() },
  }));
}

export function addVectorMark(projectId, input) {
  return editMarks(projectId, current => {
    assertRoom(current);
    return [...(current.marks || []), { id: `mark-${randomUUID()}`, ...input }];
  });
}

export async function vectorMarkPreview(projectId, id) {
  const project = await requireProject(projectId);
  const mark = project.marks?.find(item => item.id === id);
  if (!mark) throw new ServerError('Mark not found', { status: 404, code: 'NOT_FOUND' });
  const { paths } = compileVectorMark(mark.svg);
  const shapes = new Map();
  for (const path of paths) {
    const shape = shapes.get(path.shape) || { fill: path.fill, stroke: path.stroke, strokeWidth: path.strokeWidth, rule: path.fillRule, contours: [] };
    shape.contours.push(`M${path.start} ${path.segments.map(c => 'C' + c.join(' ')).join(' ')}${path.closed ? 'Z' : ''}`);
    shapes.set(path.shape, shape);
  }
  // Construct from finite numbers and allowlisted paint only, never source XML.
  const body = [...shapes.values()].map(shape => `<path fill="${shape.fill}" fill-rule="${shape.rule}" stroke="${shape.stroke}" stroke-width="${shape.strokeWidth}" d="${shape.contours.join(' ')}"/>`).join('');
  return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 1 1">${body}</svg>`;
}

export function changeVectorMark(projectId, id, name) {
  return editMarks(projectId, current => {
    const marks = current.marks || [];
    if (!marks.some(mark => mark.id === id)) throw new ServerError('Mark not found', { status: 404, code: 'NOT_FOUND' });
    return name == null ? marks.filter(mark => mark.id !== id) : marks.map(mark => mark.id === id ? { ...mark, name } : mark);
  });
}

export async function authorVectorMark(projectId, { name, description, providerId, model }) {
  const project = await requireProject(projectId);
  assertRoom(project);
  const { sentPrompt } = buildVectorMarkPrompt(description);
  const run = await runModel({ providerId, model, prompt: sentPrompt, source: 'music-video-document',
    beforeSubmit: async () => assertRoom(await requireProject(projectId)) });
  const raw = run.text.trim();
  const svg = /^\x60\x60\x60(?:svg|xml)?\s*\n([\s\S]*?)\n\x60\x60\x60$/i.exec(raw)?.[1] ?? raw;
  return addVectorMark(projectId, validateRequest(vectorMarkUploadSchema, { name, svg }));
}
