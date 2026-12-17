/**
 * Which schema validates a route handler's `req.body` / `req.query`.
 *
 * One recognizer serves two readers so they cannot disagree about what
 * "validated" means: the route-validation guard
 * (`server/test/guards/runtime/routeValidationConventions.test.js`) asks
 * whether a handler validates its input at all, and the route graph
 * (`server/lib/apiRouteGraph.js`) records which schema did so the internal OpenAPI
 * document can publish it.
 *
 * Input is handler source already passed through `blankLiterals`
 * (`server/lib/sourceScan.js`), so quoted examples and comments never count.
 */

import { matchBracket } from '../sourceScan.js';

const VALIDATE_CALL = /\bvalidateRequest\s*\(|\bvalidate\s*\(|\bparseBody\s*\(|\.safeParse\s*\(|[Ss]chema\w*\.parse\s*\(/g;
// `validateRequest(schema, data)` / `validate(schema, data)` / `parseBody(schema, data, label)` take the
// data second; `.safeParse(data)` / `Schema.parse(data)` take it first and name the schema as the receiver.
const SCHEMA_FIRST = /^(?:validateRequest|validate|parseBody)\b/;
// The receiver chain ending at a `.safeParse` / `.parse` dot: an identifier plus any method calls.
const RECEIVER = /[A-Za-z_$][\w$]*(?:\s*\.\s*[A-Za-z_$][\w$]*\s*\([^()]*\))*\s*$/;

/** Index of the first comma outside any bracket pair, or -1 (→ the whole string is one argument). */
export function topLevelComma(args) {
  let depth = 0;
  for (let i = 0; i < args.length; i += 1) {
    const ch = args[i];
    if ('([{'.includes(ch)) depth += 1;
    else if (')]}'.includes(ch)) depth -= 1;
    else if (ch === ',' && depth === 0) return i;
  }
  return -1;
}

/**
 * Names bound to the whole `source` object (`req.body` / `req.query`) or to a
 * rest-copy of it. A field initializer (`const limit = req.query.limit`) is not
 * an alias: `\b` would stop at the dot and treat `limit` as the query object.
 */
export function inputAliases(text, source) {
  const escaped = source.replaceAll('.', '\\.');
  const alias = new RegExp(
    `\\b(?:const|let|var)\\s+(\\{[^}]*\\}|[A-Za-z_$][\\w$]*)\\s*=\\s*${escaped}\\b(?!\\s*(?:\\?\\.|\\.|\\[))`,
    'g',
  );
  const names = [];
  for (const m of text.matchAll(alias)) {
    if (!m[1].startsWith('{')) names.push(m[1]);
    else for (const rest of m[1].matchAll(/\.\.\.\s*([A-Za-z_$][\w$]*)/g)) names.push(rest[1]);
  }
  return names;
}

/**
 * Every validation call in `text` that receives `source` (`req.body` or
 * `req.query`) as its DATA argument. A field read (`req.body.name`) does not count.
 *
 * Each hit names the schema expression and whether the data argument is the
 * whole input (`req.body`, `req.body || {}`, an alias or rest copy), as opposed
 * to an input reshaped first (`{ ...req.body, id }`, `coerce(req.body)`).
 * @returns {{ schema: string, whole: boolean }[]}
 */
export function validatedInputs(text, source) {
  const names = [source.replaceAll('.', '\\.'), ...inputAliases(text, source)].join('|');
  const carries = new RegExp(`\\b(?:${names})\\b(?!\\s*(?:\\?\\.|\\.|\\[))`);
  const whole = new RegExp(`^(?:${names})(?:\\s*(?:\\|\\||\\?\\?)\\s*\\{\\s*\\})?$`);
  const hits = [];
  for (const call of text.matchAll(VALIDATE_CALL)) {
    const open = call.index + call[0].length - 1;
    const end = matchBracket(text, open);
    if (end === -1) continue;
    const args = text.slice(open + 1, end - 1);
    let schema;
    let dataArg;
    if (SCHEMA_FIRST.test(call[0])) {
      const comma = topLevelComma(args);
      schema = comma === -1 ? '' : args.slice(0, comma).trim();
      const rest = args.slice(comma + 1);
      const next = topLevelComma(rest);
      dataArg = next === -1 ? rest : rest.slice(0, next);
    } else {
      const dot = call.index + call[0].lastIndexOf('.');
      schema = RECEIVER.exec(text.slice(0, dot))?.[0].replace(/\s+/g, '') ?? '';
      dataArg = args;
    }
    if (carries.test(dataArg)) hits.push({ schema, whole: whole.test(dataArg.trim()) });
  }
  return hits;
}
