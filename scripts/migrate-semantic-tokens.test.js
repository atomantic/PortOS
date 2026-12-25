import { describe, it, expect } from 'vitest';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { migrateFiles, transformSource } from './migrate-semantic-tokens.js';

describe('migrate-semantic-tokens codemod', () => {
  it('maps raw neutral text, bg, border, placeholder, and hover utilities in positively identified class literals', () => {
    const input = [
      'const labelClassName = "block text-sm text-gray-400";',
      'const STATUS_CLASSES = { idle: "bg-gray-800 text-gray-300" };',
      'const combined = cn("text-gray-500", active && "hover:text-gray-200");',
      '<div className="bg-gray-900 border border-gray-700 text-white">',
      '  <div className={`bg-slate-800 ${active ? "text-gray-300 hover:text-gray-200" : "hover:border-gray-500"}`}>',
      '    <p className="text-zinc-400">Muted</p>',
      '    <span className="text-neutral-600">Subtle</span>',
      '    <input className="bg-stone-700 placeholder-gray-600 text-white" />',
      '  </div>',
      '</div>',
    ].join('\n');

    const result = transformSource(input, 'Sample.jsx');
    expect(result.changed).toBe(true);
    expect(result.manualReview).toEqual([]);
    expect(result.code).toBe([
      'const labelClassName = "block text-sm text-port-text-muted";',
      'const STATUS_CLASSES = { idle: "bg-port-card text-port-text" };',
      'const combined = cn("text-port-text-muted", active && "hover:text-port-text");',
      '<div className="bg-port-bg border border-port-border text-port-text">',
      '  <div className={`bg-port-card ${active ? "text-port-text hover:text-port-text" : "hover:border-port-border"}`}>',
      '    <p className="text-port-text-muted">Muted</p>',
      '    <span className="text-port-text-subtle">Subtle</span>',
      '    <input className="bg-port-border placeholder:text-port-text-subtle text-port-text" />',
      '  </div>',
      '</div>',
    ].join('\n'));
  });

  it('leaves prompts, serialized data, and other non-class strings unchanged while flagging them for manual review', () => {
    const input = [
      "const prompt = 'Use text-gray-400 in this generated page';",
      'const template = `Render a card with bg-gray-800 and text-gray-300 for ${name}`;',
      'const serialized = \'{"class":"text-gray-400","border":"border-gray-700"}\';',
      'const payload = { description: "Avoid text-white on light cards", class: "text-slate-400" };',
    ].join('\n');

    const result = transformSource(input, 'PromptAndData.js');
    expect(result.changed).toBe(false);
    expect(result.code).toBe(input);
    expect(result.replacements).toEqual([]);
    expect(result.manualReview.map((r) => r.token)).toEqual([
      'text-gray-400',
      'bg-gray-800',
      'text-gray-300',
      'text-gray-400',
      'border-gray-700',
      'text-white',
      'text-slate-400',
    ]);
    expect(result.manualReview.every((r) => r.reason.includes('uncertain string literal'))).toBe(true);
  });

  it('does not rewrite ASI-separated data, comparison literals, or arbitrary nested helper arguments', () => {
    const input = [
      "const buttonClass = 'text-gray-500'",
      "const prompt = 'Use text-gray-400 in the generated HTML'",
      "const value = 'text-gray-300'",
      'const Card = <div className={value === "text-gray-300" ? "text-gray-200" : format("text-gray-400")} />',
      'const cls = cn("bg-gray-800", format("text-gray-500"))',
    ].join('\n');
    const result = transformSource(input, 'SafeValues.jsx');
    expect(result.code).toContain("const buttonClass = 'text-port-text-muted'");
    expect(result.code).toContain("const prompt = 'Use text-gray-400 in the generated HTML'");
    expect(result.code).toContain("const value = 'text-gray-300'");
    expect(result.code).toContain('value === "text-gray-300" ? "text-port-text" : format("text-gray-400")');
    expect(result.code).toContain('cn("bg-port-card", format("text-gray-500"))');
  });

  it('reports but never rewrites a source file that cannot be parsed', () => {
    const input = 'const buttonClass = "text-gray-400"; const =';
    const result = transformSource(input, 'Invalid.jsx');
    expect(result.code).toBe(input);
    expect(result.manualReview.map(item => item.token)).toEqual(['text-gray-400']);
  });

  it('is idempotent across repeated runs', () => {
    const input = '<button className="text-gray-400 hover:text-white bg-gray-800 border-gray-700">Go</button>';
    const first = transformSource(input, 'Idempotent.jsx');
    expect(first.changed).toBe(true);
    const second = transformSource(first.code, 'Idempotent.jsx');
    expect(second.changed).toBe(false);
    expect(second.code).toBe(first.code);
    expect(second.replacements).toEqual([]);
  });

  it('preserves fixed-light ink including light grays and hover variants in .always-dark and .bg-black scrims across multiline and nested overlays', () => {
    const input = [
      '<>',
      '<div',
      '  id="lightbox"',
      '  onClick={() => count > 0}',
      '  className="always-dark bg-black/90"',
      '>',
      '  <button',
      '    type="button"',
      '    className="text-gray-200 hover:text-white focus:text-gray-300"',
      '  >',
      '    Close',
      '  </button>',
      '  <div className="group">',
      '    <span className="text-gray-400 hover:text-gray-200 group-hover:text-gray-300">Meta</span>',
      '  </div>',
      '  <aside',
      '    className="port-themed-surface bg-port-card"',
      '  >',
      '    <p className="text-gray-400 hover:text-gray-200">Themed pane inside overlay</p>',
      '  </aside>',
      '  <span className="text-gray-300 hover:text-gray-400">Still overlay</span>',
      '</div>',
      '<button',
      '  type="button"',
      '  className="bg-black/70 text-gray-200 hover:text-gray-300"',
      '>',
      '  Scrim button',
      '</button>',
      '<p className="text-gray-200 hover:text-gray-300 text-white">Normal themed text</p>',
      '</>',
    ].join('\n');

    const result = transformSource(input, 'MediaOverlay.jsx');
    expect(result.changed).toBe(true);
    expect(result.manualReview).toEqual([]);
    // Fixed-dark overlay light ink + hover preserved
    expect(result.code).toContain('className="text-gray-200 hover:text-white focus:text-gray-300"');
    expect(result.code).toContain('className="text-gray-400 hover:text-gray-200 group-hover:text-gray-300"');
    expect(result.code).toContain('className="text-gray-300 hover:text-gray-400"');
    expect(result.code).toContain('className="bg-black/70 text-gray-200 hover:text-gray-300"');
    // Nested .port-themed-surface opt-out IS migrated
    expect(result.code).toContain('<p className="text-port-text-muted hover:text-port-text">Themed pane inside overlay</p>');
    // Normal themed text outside overlays IS migrated
    expect(result.code).toContain('<p className="text-port-text hover:text-port-text text-port-text">Normal themed text</p>');
  });

  it('preserves fixed-light ink inside a fixed-dark element immediately after a JSX expression container', () => {
    const input = [
      '<section>',
      '  {heading && <h3 className="text-sm">{heading}</h3>}',
      '  <div className="bg-black">',
      '    <span className="text-xs text-gray-400">No render yet</span>',
      '  </div>',
      '</section>',
    ].join('\n');

    const result = transformSource(input, 'AfterExpr.jsx');
    expect(result.changed).toBe(false);
    expect(result.code).toBe(input);
  });

  it('preserves text-white on solid semantic/status fills and leaves status hues untouched', () => {
    const input = [
      '<>',
      '<button className="bg-red-600 text-white hover:bg-red-500">Delete</button>',
      '<span className="bg-port-accent text-white">Badge</span>',
      '<span className="text-amber-400 bg-green-500/10 border-blue-500">Status</span>',
      '</>',
    ].join('\n');

    const result = transformSource(input, 'Status.jsx');
    expect(result.changed).toBe(false);
    expect(result.code).toBe(input);
  });

  it('flags ambiguous opacity modifiers for manual review instead of blindly rewriting them', () => {
    const input = [
      '<>',
      '<span className="bg-gray-400/10 border-gray-500/40 text-gray-400">Draft</span>',
      '<span className="text-white/80">Soft white</span>',
      '</>',
    ].join('\n');

    const result = transformSource(input, 'Opacity.jsx');
    expect(result.code).toContain('bg-gray-400/10');
    expect(result.code).toContain('border-gray-500/40');
    expect(result.code).toContain('text-white/80');
    expect(result.code).toContain('text-port-text-muted');
    expect(result.manualReview.map((r) => r.token)).toEqual([
      'bg-gray-400/10',
      'border-gray-500/40',
      'text-white/80',
    ]);
  });

  it('does not touch comments', () => {
    const input = [
      '// text-gray-400 bg-slate-900',
      '/* text-white border-gray-700 */',
      'const cls = "text-gray-400";',
    ].join('\n');

    const result = transformSource(input, 'Comments.jsx');
    expect(result.code).toBe([
      '// text-gray-400 bg-slate-900',
      '/* text-white border-gray-700 */',
      'const cls = "text-port-text-muted";',
    ].join('\n'));
  });

  it('supports dry-run and write modes on disk without altering non-class prompt strings', () => {
    const dir = mkdtempSync(join(tmpdir(), 'portos-codemod-'));
    try {
      const file = join(dir, 'Card.jsx');
      const original = [
        "const prompt = 'Use text-gray-400 in this generated page';",
        'export default () => <div className="text-gray-400 bg-gray-800">{prompt}</div>;',
        '',
      ].join('\n');
      writeFileSync(file, original, 'utf8');

      const dry = migrateFiles([dir], { write: false });
      expect(dry.mode).toBe('dry-run');
      expect(dry.filesChanged).toBe(1);
      expect(dry.totalManualReview).toBe(1);
      expect(readFileSync(file, 'utf8')).toBe(original);

      const written = migrateFiles([dir], { write: true });
      expect(written.mode).toBe('write');
      expect(written.filesChanged).toBe(1);
      expect(readFileSync(file, 'utf8')).toBe([
        "const prompt = 'Use text-gray-400 in this generated page';",
        'export default () => <div className="text-port-text-muted bg-port-card">{prompt}</div>;',
        '',
      ].join('\n'));

      const second = migrateFiles([dir], { write: true });
      expect(second.filesChanged).toBe(0);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
