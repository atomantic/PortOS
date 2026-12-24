import { afterEach, describe, expect, it, vi } from 'vitest';
import { renderToStaticMarkup } from 'react-dom/server';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import StudioEditor from './StudioEditor';
import { studioColor } from './studioCode';

const CODE = 'const kick = sound("kick*4");\nconst bass = note("c2");\nexport default song({}, { kick, bass });';

describe('<StudioEditor>', () => {
  afterEach(() => cleanup());

  it('edits through a real textarea and mirrors the text in a highlighted, numbered copy', () => {
    const onChange = vi.fn();
    render(
      <>
        <label htmlFor="code">Song code</label>
        <StudioEditor id="code" value={CODE} onChange={onChange} maxLength={500} placeholder="Write a song" />
      </>,
    );
    const field = screen.getByLabelText('Song code');
    expect(field.tagName).toBe('TEXTAREA');
    expect(field).toHaveValue(CODE);
    expect(field).not.toHaveAttribute('maxlength');
    fireEvent.change(field, { target: { value: 'const hat = 1;' } });
    expect(onChange).toHaveBeenCalledTimes(1);

    const copy = document.querySelector('[data-studio-highlight]');
    expect(copy).toHaveAttribute('aria-hidden', 'true');
    expect(copy.children).toHaveLength(3);
    expect(copy.textContent).toBe(CODE.replaceAll('\n', ''));
  });

  it('retains source over the editor limit', () => {
    const source = 'x'.repeat(501);
    render(<>
      <label htmlFor="code">Song code</label>
      <StudioEditor id="code" value={source} onChange={vi.fn()} maxLength={500} />
    </>);
    const field = screen.getByLabelText('Song code');
    expect(field).toHaveValue(source);
    expect(field).toHaveAccessibleDescription('501 / 500 · 1 character over the limit');
  });

  // happy-dom drops a `color-mix()` from an inline style, so the text colors are read from the markup.
  const markup = (code) => {
    const page = document.createElement('div');
    page.innerHTML = renderToStaticMarkup(<StudioEditor id="code" value={code} onChange={() => {}} laneNames={['bass', 'kick']} />);
    const spans = [...page.querySelectorAll('[data-studio-highlight] span')];
    return { page, styles: (text) => spans.filter((span) => span.textContent === text).map((span) => span.getAttribute('style')) };
  };

  it('gives each section\'s gutter stripe the color of the lane of that name, and its name a readable mix of it', () => {
    const { page, styles } = markup(CODE);
    const stripe = (name) => page.querySelector(`[data-section="${name}"]`);
    expect(stripe('bass')).toHaveAttribute('data-lane', '0');
    expect(stripe('kick')).toHaveAttribute('data-lane', '1');
    expect(stripe('kick').getAttribute('style')).toContain(`background-color:${studioColor(1)};`);
    expect(styles('kick')).toEqual(Array(2).fill(`color:color-mix(in srgb, ${studioColor(1)} 25%, rgb(var(--port-text)))`));
  });

  it('draws a track\'s pattern strings and a wash behind its lines in the lane color, and leaves other lines plain', () => {
    const { page, styles } = markup(`const swing = "0.1";\n${CODE}`);
    expect(styles('"c2"')).toEqual([`color:color-mix(in srgb, ${studioColor(0)} 25%, rgb(var(--port-text)))`]);
    expect(styles('"0.1"')).toEqual([null]);
    const rows = [...page.querySelector('[data-studio-highlight]').children];
    expect(rows.map((row) => row.querySelector('[data-wash]')?.dataset.lane ?? null)).toEqual([null, '1', '0', null]);
    expect(page.querySelector('[data-section="swing"]')).toBeNull();
  });

  it('lights the stripes of sounding lanes while playing and settles them when playback stops', () => {
    const frames = [];
    vi.stubGlobal('requestAnimationFrame', (cb) => frames.push(cb));
    vi.stubGlobal('cancelAnimationFrame', () => {});
    const meter = () => [1, 0];
    const view = render(<StudioEditor id="code" value={CODE} onChange={() => {}} laneNames={['bass', 'kick']} meter={meter} playing />);
    const bass = document.querySelector('[data-section="bass"]');
    const kick = document.querySelector('[data-section="kick"]');
    frames.shift()();
    expect(Number(bass.style.opacity)).toBe(1);
    expect(Number(kick.style.opacity)).toBe(0.25);
    const wash = document.querySelector('[data-wash][data-lane="0"]');
    expect(Number(wash.style.opacity)).toBeGreaterThan(0);
    expect(Number(wash.style.opacity)).toBeLessThan(0.5);

    view.rerender(<StudioEditor id="code" value={CODE} onChange={() => {}} laneNames={['bass', 'kick']} meter={meter} playing={false} />);
    expect(bass.style.opacity).toBe(kick.style.opacity);
    vi.unstubAllGlobals();
  });
});
