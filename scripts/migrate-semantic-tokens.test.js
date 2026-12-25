import { describe, it, expect } from 'vitest';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { migrateFiles, transformSource } from './migrate-semantic-tokens.js';

describe('migrate-semantic-tokens codemod', () => {
  it('maps raw neutral text, bg, border, placeholder, and hover utilities to semantic port-* tokens', () => {
    const input = [
      '<div className="bg-gray-900 border border-gray-700 text-white">',
      '  <div className="bg-slate-800 text-gray-300 hover:text-gray-200 hover:border-gray-500">',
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
      '<div className="bg-port-bg border border-port-border text-port-text">',
      '  <div className="bg-port-card text-port-text hover:text-port-text hover:border-port-border">',
      '    <p className="text-port-text-muted">Muted</p>',
      '    <span className="text-port-text-subtle">Subtle</span>',
      '    <input className="bg-port-border placeholder:text-port-text-subtle text-port-text" />',
      '  </div>',
      '</div>',
    ].join('\n'));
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

  it('skips text-white inside .always-dark, .port-media-overlay, and .bg-black scrim contexts', () => {
    const input = [
      '<div className="always-dark">',
      '  <span className="text-white">Overlay caption</span>',
      '</div>',
      '<button className="port-media-overlay text-white hover:text-white">Play</button>',
      '<div className="bg-black/70 text-white">Scrim label</div>',
      '<div className="bg-black">',
      '  <p className="text-white">Fixed dark child</p>',
      '</div>',
      '<p className="text-white">Normal themed text</p>',
    ].join('\n');

    const result = transformSource(input, 'MediaOverlay.jsx');
    expect(result.code).toContain('<span className="text-white">Overlay caption</span>');
    expect(result.code).toContain('<button className="port-media-overlay text-white hover:text-white">Play</button>');
    expect(result.code).toContain('<div className="bg-black/70 text-white">Scrim label</div>');
    expect(result.code).toContain('<p className="text-white">Fixed dark child</p>');
    expect(result.code).toContain('<p className="text-port-text">Normal themed text</p>');
  });

  it('preserves text-white on solid semantic/status fills and leaves status hues untouched', () => {
    const input = [
      '<button className="bg-red-600 text-white hover:bg-red-500">Delete</button>',
      '<span className="bg-port-accent text-white">Badge</span>',
      '<span className="text-amber-400 bg-green-500/10 border-blue-500">Status</span>',
    ].join('\n');

    const result = transformSource(input, 'Status.jsx');
    expect(result.changed).toBe(false);
    expect(result.code).toBe(input);
  });

  it('flags ambiguous opacity modifiers for manual review instead of blindly rewriting them', () => {
    const input = [
      '<span className="bg-gray-400/10 border-gray-500/40 text-gray-400">Draft</span>',
      '<span className="text-white/80">Soft white</span>',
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

  it('supports dry-run and write modes on disk', () => {
    const dir = mkdtempSync(join(tmpdir(), 'portos-codemod-'));
    try {
      const file = join(dir, 'Card.jsx');
      const original = 'export default () => <div className="text-gray-400 bg-gray-800" />;\n';
      writeFileSync(file, original, 'utf8');

      const dry = migrateFiles([dir], { write: false });
      expect(dry.mode).toBe('dry-run');
      expect(dry.filesChanged).toBe(1);
      expect(readFileSync(file, 'utf8')).toBe(original);

      const written = migrateFiles([dir], { write: true });
      expect(written.mode).toBe('write');
      expect(written.filesChanged).toBe(1);
      expect(readFileSync(file, 'utf8')).toBe(
        'export default () => <div className="text-port-text-muted bg-port-card" />;\n',
      );

      const second = migrateFiles([dir], { write: true });
      expect(second.filesChanged).toBe(0);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
