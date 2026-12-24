import { describe, expect, it } from 'vitest';
import { loadYaml, loadYamlWithLocations } from './yamlLoad.js';

// Expected values are what js-yaml 4 (CORE schema) produced for the same input,
// the loader this module replaced for SKILL.md frontmatter and forge CLI configs.
const value = (yaml) => loadYaml(yaml).a;
const reasonOf = (yaml) => {
  try {
    loadYaml(yaml);
  } catch (error) {
    return error.reason;
  }
  throw new Error('expected loadYaml to throw');
};

describe('loadYaml — CORE schema scalar resolution', () => {
  it.each([
    ['~', null], ['null', null], ['Null', null], ['NULL', null], ['', null],
    ['true', true], ['True', true], ['TRUE', true], ['false', false], ['FALSE', false],
    // YAML 1.1 booleans are plain strings under the 1.2 CORE schema.
    ['yes', 'yes'], ['no', 'no'], ['on', 'on'],
    ['0', 0], ['012', 12], ['+12', 12], ['-7', -7], ['0x1F', 31], ['-0x1F', -31], ['0o17', 15], ['0b101', 5],
    ['1_000', '1_000'], ['0X1F', '0X1F'], ['0b', '0b'], ['+', '+'],
    ['1.5', 1.5], ['.5', 0.5], ['1.', 1], ['1e3', 1000], ['-1.5e-2', -0.015],
    ['.inf', Number.POSITIVE_INFINITY], ['-.Inf', Number.NEGATIVE_INFINITY], ['+.INF', Number.POSITIVE_INFINITY],
    // CORE has no timestamp type, and dotted versions are not numbers.
    ['2024-01-01', '2024-01-01'], ['1.2.3', '1.2.3'],
    ['"1"', '1'], ["'true'", 'true'], ['"~"', '~'],
  ])('a: %s', (scalar, expected) => {
    expect(value(`a: ${scalar}`)).toEqual(expected);
  });

  it('keeps NaN and negative zero', () => {
    expect(value('a: .NaN')).toBeNaN();
    expect(Object.is(value('a: -0.0'), -0)).toBe(true);
    expect(Object.is(value('a: -0'), 0)).toBe(true);
  });

  it('resolves plain keys before using them as property names', () => {
    expect(loadYaml('1.0: a\nnull: b\ntrue: c\n0x10: d')).toEqual({ 1: 'a', null: 'b', true: 'c', 16: 'd' });
    expect(loadYaml('[a, b]: c')).toEqual({ 'a,b': 'c' });
  });
});

describe('loadYaml — plain and quoted scalars', () => {
  it('folds multi-line plain scalars and stops at comments', () => {
    expect(value('a: one\n  two\n\n  three')).toBe('one two\nthree');
    expect(value('a: x - y\n  - z')).toBe('x - y - z');
    expect(value('a: one # comment')).toBe('one');
    expect(value('a: one#two')).toBe('one#two');
    expect(value('a: url http://example.com:80/x')).toBe('url http://example.com:80/x');
    expect(loadYaml('one\ntwo')).toBe('one two');
    expect(loadYaml('a:b')).toBe('a:b');
  });

  it('decodes double-quoted escapes and folds quoted line breaks', () => {
    expect(value('a: "x\\ny\\t\\"q\\" \\u00e9\\x41\\U0001F600 \\\\ \\/ \\0 \\e \\N \\_ \\L"'))
      .toBe('x\ny\t"q" éA😀 \\ / \0 \x1B \x85 \xA0 \u2028');
    expect(value('a: "one\n  two\n\n  three"')).toBe('one two\nthree');
    expect(value('a: "ab\\\n   cd"')).toBe('abcd');
    expect(value('a: "#x" # c')).toBe('#x');
  });

  it("unescapes '' in single-quoted scalars", () => {
    expect(value("a: 'it''s'")).toBe("it's");
    expect(value("a: 'one\n  two'")).toBe('one two');
    expect(value("a: '#x'")).toBe('#x');
  });
});

describe('loadYaml — block scalars', () => {
  it.each([
    ['|\n  one\n  two\n', 'one\ntwo\n'],
    ['|-\n  one\n\n', 'one'],
    ['|+\n  one\n\n', 'one\n\n'],
    ['>\n  one\n  two\n\n  three\n', 'one two\nthree\n'],
    ['>\n  one\n    indented\n  two\n', 'one\n  indented\ntwo\n'],
    ['>\n\n  lead\n', '\nlead\n'],
    ['>-\n  x', 'x'],
    ['|2\n   x\n', ' x\n'],
    ['| # comment\n  x\n', 'x\n'],
  ])('a: %j', (body, expected) => {
    expect(value(`a: ${body}`)).toBe(expected);
  });

  it('ends at a less-indented line and allows an empty body', () => {
    expect(loadYaml('a: |\nb: 1')).toEqual({ a: '', b: 1 });
    expect(loadYaml('a: >\n  text\nb: 2')).toEqual({ a: 'text\n', b: 2 });
  });
});

describe('loadYaml — collections', () => {
  it('reads nested block mappings and sequences, including same-indent and compact entries', () => {
    expect(loadYaml('a:\n  b:\n    c: 1\n  d: [1, 2]')).toEqual({ a: { b: { c: 1 }, d: [1, 2] } });
    expect(loadYaml('a:\n- x\n- y')).toEqual({ a: ['x', 'y'] });
    expect(loadYaml('a:\n  - x\n  - y')).toEqual({ a: ['x', 'y'] });
    expect(loadYaml('- a: 1\n  b: 2\n- c')).toEqual([{ a: 1, b: 2 }, 'c']);
    expect(loadYaml('- - x\n  - y')).toEqual([['x', 'y']]);
    expect(loadYaml('-\n- x')).toEqual([null, 'x']);
    expect(loadYaml('"quoted key": 1\na b: c')).toEqual({ 'quoted key': 1, 'a b': 'c' });
  });

  it('reads flow collections across lines, with pairs, bare keys and a trailing comma', () => {
    expect(value('a: [x, "y", 1, [z], {k: v}]')).toEqual(['x', 'y', 1, ['z'], { k: 'v' }]);
    expect(value('a: [x, y,]')).toEqual(['x', 'y']);
    expect(value('a: [x y]')).toEqual(['x y']);
    expect(value('a: [x,\n  y] # c')).toEqual(['x', 'y']);
    expect(value('a: {k: v, bare, "q":1}')).toEqual({ k: 'v', bare: null, q: 1 });
    expect(value('a: [k: v]')).toEqual([{ k: 'v' }]);
  });

  it('stores __proto__ as an own key without touching the prototype', () => {
    const parsed = loadYaml('__proto__:\n  polluted: true');
    expect(Object.getPrototypeOf(parsed)).toBe(Object.prototype);
    expect(Object.getOwnPropertyDescriptor(parsed, '__proto__').value).toEqual({ polluted: true });
    expect({}.polluted).toBeUndefined();
  });
});

describe('loadYaml — documents', () => {
  it('distinguishes empty input from a comment-only document', () => {
    expect(loadYaml('')).toBeUndefined();
    expect(loadYaml('# only a comment\n')).toBeNull();
  });

  it('accepts document markers, a BOM and CRLF line breaks', () => {
    expect(loadYaml('---\na: 1')).toEqual({ a: 1 });
    expect(loadYaml('a: 1\n...\n')).toEqual({ a: 1 });
    expect(loadYaml('\uFEFFa: 1')).toEqual({ a: 1 });
    expect(loadYaml('a: 1\r\nb: |\r\n  x\r\n')).toEqual({ a: 1, b: 'x\n' });
  });
});

describe('loadYaml — refusals', () => {
  it.each([
    ['a: b\n  c: d', 'bad indentation of a mapping entry'],
    ['a: 1\n b: 2', 'bad indentation of a mapping entry'],
    ['a: [x] y', 'bad indentation of a mapping entry'],
    ['a: - x', 'bad indentation of a mapping entry'],
    ['a: 1\na: 2', 'duplicated mapping key'],
    ['"a": 1\n"a": 2', 'duplicated mapping key'],
    ['a:\n\tb: 1', 'tab characters must not be used in indentation'],
    ['a: [x', 'unexpected end of the stream within a flow collection'],
    ['a: [x,, y]', "expected the node content, but found ','"],
    ['a: "x', 'unexpected end of the stream within a double quoted scalar'],
    ["a: 'x", 'unexpected end of the stream within a single quoted scalar'],
    ['a: "\\q"', 'unknown escape sequence'],
    ['a: | x\n', 'a line break is expected'],
    ['a: |0\n  x', 'bad explicit indentation width of a block scalar; it cannot be less than one'],
    ['a: 1\n---\nb: 2', 'expected a single document in the stream, but found more'],
    ['a: \0', 'null byte is not allowed in input'],
    [`a: ${'['.repeat(101)}`, 'nesting exceeded maxDepth (100)'],
  ])('%j', (yaml, reason) => {
    expect(reasonOf(yaml)).toBe(reason);
  });

  // Unused by SKILL.md frontmatter and forge CLI configs; refused rather than read as text.
  it.each([
    ['a: &x 1\nb: *x', 'YAML tags and anchors are not supported'],
    ['a: !!str 1', 'YAML tags and anchors are not supported'],
    ['a: *x', 'YAML aliases are not supported'],
    ['? a\n: b', 'YAML explicit mapping keys are not supported'],
    ['%YAML 1.2\n---\na: 1', 'YAML directives are not supported'],
  ])('%j', (yaml, reason) => {
    expect(reasonOf(yaml)).toBe(reason);
  });

  it('reports the line and column in the message', () => {
    expect(() => loadYaml('a: 1\nb: [x')).toThrow('unexpected end of the stream within a flow collection (3:1)');
  });
});

describe('loadYamlWithLocations', () => {
  it('tracks 1-based lines and per-line scalar maps across block/flow collections and block/quoted scalars', () => {
    const yaml = [
      'runs:',
      '  using: composite',
      '  steps:',
      "    - { shell: bash, run: 'echo hi' }",
      '    -',
      '      shell: bash',
      '      run: >',
      '        echo',
      '        one',
      '',
      '        echo two',
      '    - shell: sh',
      '      run: "a\\nb"',
    ].join('\n');
    const { value, locations } = loadYamlWithLocations(yaml);
    const runsMeta = locations.get(value.runs);
    expect(runsMeta.keys.get('using')).toMatchObject({ keyLine: 2, valueLine: 2 });

    const flowMeta = locations.get(value.runs.steps[0]);
    expect(flowMeta.line).toBe(4);
    expect(flowMeta.keys.get('run')).toMatchObject({ keyLine: 4, valueLine: 4, isBlock: false, lineMap: [4] });

    const foldedMeta = locations.get(value.runs.steps[1]);
    expect(foldedMeta.line).toBe(6);
    expect(foldedMeta.keys.get('run')).toMatchObject({ keyLine: 7, valueLine: 8, isBlock: true, lineMap: [8, 11] });
    expect(value.runs.steps[1].run).toBe('echo one\necho two\n');

    const quotedMeta = locations.get(value.runs.steps[2]);
    expect(quotedMeta.keys.get('run')).toMatchObject({ keyLine: 13, valueLine: 13, isBlock: false, lineMap: [13, 13] });
    expect(value.runs.steps[2].run).toBe('a\nb');
  });
});
