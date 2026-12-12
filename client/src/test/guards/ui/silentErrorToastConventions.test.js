import { join } from 'node:path';
import { trackedSourceFiles } from '../../trackedFiles.js';
import { parseSync } from 'vite';
import { describe, expect, it } from 'vitest';
import { guardCorpus, REPO_ROOT, walkBabelAst as walkAst } from '../../../../../scripts/lib/guardCorpus.js';

const isFunction = ({ type }) => /Function(?:Expression|Declaration)$|Method$/.test(type);
const isMember = (node, name) => node?.type === 'MemberExpression' && !node.computed
  && node.property.name === name;

function isSilentCatch(node) {
  if (node.type !== 'CallExpression' || !isMember(node.callee, 'catch')) return false;
  const [handler] = node.arguments;
  if (!handler || !isFunction(handler)) return false;
  const { body } = handler;
  const swallows = (body.type === 'Literal' && body.value === null) || (body.type === 'BlockStatement'
    && (body.body.length === 0 || (body.body.length === 1 && body.body[0].type === 'ReturnStatement'
      && body.body[0].argument?.type === 'Literal' && body.body[0].argument.value === null)));
  if (!swallows) return false;
  const request = node.callee.object;
  return request.type === 'CallExpression' && request.arguments.some((arg) =>
    arg.type === 'ObjectExpression' && arg.properties.some((prop) =>
      prop.type === 'Property' && !prop.computed && (prop.key.name ?? prop.key.value) === 'silent'
      && prop.value.type === 'Literal' && prop.value.value === true));
}

function isFixedToast(node) {
  if (node.type !== 'CallExpression' || !isMember(node.callee, 'error')
    || node.callee.object.name !== 'toast') return false;
  const [message] = node.arguments;
  if (message?.type === 'Literal' && typeof message.value === 'string') return true;
  if (message?.type !== 'TemplateLiteral') return false;
  let includesError = false;
  for (const expression of message.expressions) {
    walkAst(expression, (part) => {
      if ((part.type === 'Identifier' && /^(?:err|error|reason|failure)(?:Message)?$/i.test(part.name))
        || (part.type === 'MemberExpression'
          && /^(?:message|error)$/.test(part.property.name ?? part.property.value))) includesError = true;
    });
  }
  return !includesError;
}

function violations(ast) {
  const lines = [];
  walkAst(ast, (fn) => {
    if (!isFunction(fn)) return;
    let swallows = false;
    const toasts = [];
    walkAst(fn.body, (node) => {
      if (isFunction(node)) return false;
      if (isSilentCatch(node)) swallows = true;
      if (isFixedToast(node)) toasts.push(node.start);
    });
    if (swallows) lines.push(...toasts);
  });
  return lines;
}

describe('silent request error toasts', () => {
  it('reports fixed error messages in the function that swallowed the request error', () => {
    const { program, errors } = parseSync('fixture.jsx', `
      async function broken(id) {
        const first = await request(id, { silent: true }).catch(() => null);
        if (!first) toast.error('Could not update');
        toast.error(\`Could not update \${id}\`);
      }
      const alsoBroken = async () => {
        await request({ silent: true }).catch(() => {});
        toast.error(\`Could not update\`);
      };
      const withDetails = async (error) => {
        await request({ silent: true }).catch(() => null);
        toast.error(\`Could not update: \${error.message}\`);
      };
      function enclosing() {
        const read = () => request({ silent: true }).catch(() => null);
        toast.error('Unrelated validation');
      }
    `);
    expect(errors).toEqual([]);
    expect(violations(program).map((offset) => program.body.findIndex((node) => node.end > offset)))
      .toEqual([0, 0, 1]);
  });

  it('preserves actionable errors across client actions', () => {
    const corpus = guardCorpus();
    const failures = [];
    for (const name of trackedSourceFiles(join(REPO_ROOT, 'client'))) {
      const path = `client/${name.replaceAll('\\', '/')}`;
      const source = corpus.read(path);
      if (!source.includes('silent') || !source.includes('catch') || !source.includes('toast')) continue;
      const { program, errors } = parseSync(path, source);
      expect(errors, path).toEqual([]);
      for (const offset of violations(program)) {
        failures.push(`${path}:${source.slice(0, offset).split('\n').length}`);
      }
    }
    expect(failures, 'Let the request toast, or display the caught error message.').toEqual([]);
  });
});
