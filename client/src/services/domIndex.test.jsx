import { describe, it, expect, beforeEach } from 'vitest';
import { buildIndex, extractVisibleText } from './domIndex.js';

// jsdom doesn't do layout, so isVisible()'s offsetParent / getBoundingClientRect
// checks would drop every element. Stub the geometry so elements register as
// visible for these structural tests.
const makeVisible = () => {
  Object.defineProperty(HTMLElement.prototype, 'offsetParent', {
    configurable: true,
    get() { return this.parentNode; },
  });
  HTMLElement.prototype.getBoundingClientRect = function getBoundingClientRect() {
    return { width: 100, height: 20, top: 0, left: 0, right: 100, bottom: 20, x: 0, y: 0 };
  };
};

describe('domIndex buildIndex — lazy vs eager text', () => {
  beforeEach(() => {
    document.body.innerHTML = `
      <main>
        <h1>Tasks</h1>
        <p>Three tasks pending.</p>
        <button>Add task</button>
      </main>
    `;
    makeVisible();
  });

  it('omits the visible-text blob and sets textOnDemand by default (lazy)', () => {
    const idx = buildIndex();
    expect(idx.text).toBeUndefined();
    expect(idx.textOnDemand).toBe(true);
    // Lightweight structure still ships.
    expect(idx.title).toBe('Tasks');
    expect(Array.isArray(idx.elements)).toBe(true);
    expect(idx.elements.some((e) => e.label === 'Add task')).toBe(true);
  });

  it('embeds the text eagerly when includeText:true (fallback path)', () => {
    const idx = buildIndex({ includeText: true });
    expect(typeof idx.text).toBe('string');
    expect(idx.text).toMatch(/Three tasks pending/);
    // Capability flag NOT set on the eager path — the two are mutually exclusive.
    expect(idx.textOnDemand).toBeUndefined();
  });

  it('extractVisibleText is independently callable and returns the main text', () => {
    const text = extractVisibleText();
    expect(text).toMatch(/Tasks/);
    expect(text).toMatch(/Three tasks pending/);
  });
});

// #5907 — `data-voice-guard="exclude"` is the one way to keep a control out of
// the voice index entirely. No other value changes how a control is indexed.
describe('domIndex buildIndex — data-voice-guard', () => {
  beforeEach(() => {
    document.body.innerHTML = `
      <main>
        <button data-voice-guard="exclude">Secret internal control</button>
        <button data-voice-guard="confirm">Send</button>
        <button>Save</button>
      </main>
    `;
    makeVisible();
  });

  it('never indexes an exclude-guarded control', () => {
    const idx = buildIndex();
    expect(idx.elements.some((e) => e.label === 'Secret internal control')).toBe(false);
  });

  it('does not assign a data-voice-ref to an excluded control', () => {
    buildIndex();
    const excluded = document.querySelector('button[data-voice-guard="exclude"]');
    expect(excluded.hasAttribute('data-voice-ref')).toBe(false);
  });

  it('indexes every other control as an ordinary entry with no guard field', () => {
    const idx = buildIndex();
    for (const label of ['Send', 'Save']) {
      const entry = idx.elements.find((e) => e.label === label);
      expect(entry).toBeTruthy();
      expect(entry).not.toHaveProperty('guard');
    }
  });
});

// The annotation resolves from the nearest annotated ancestor so a container
// covers everything inside it — annotating each descendant by hand would miss
// whichever control gets added next.
describe('domIndex buildIndex — data-voice-guard on a container', () => {
  beforeEach(() => {
    document.body.innerHTML = `
      <main>
        <div data-voice-guard="exclude">
          <button>Widget stop</button>
        </div>
        <div>
          <button>Publish</button>
          <div data-voice-guard="exclude"><button>Nested opt-out</button></div>
        </div>
        <button>Save</button>
      </main>
    `;
    makeVisible();
  });

  it('excludes every control inside an exclude-marked container', () => {
    const idx = buildIndex();
    expect(idx.elements.some((e) => e.label === 'Widget stop')).toBe(false);
  });

  it('excludes a nested annotated control and keeps its unannotated siblings', () => {
    const idx = buildIndex();
    expect(idx.elements.some((e) => e.label === 'Nested opt-out')).toBe(false);
    expect(idx.elements.some((e) => e.label === 'Publish')).toBe(true);
  });

  it('indexes a control outside every annotated container', () => {
    const idx = buildIndex();
    expect(idx.elements.some((e) => e.label === 'Save')).toBe(true);
  });
});

describe('domIndex — data-ai-private content (#27283)', () => {
  beforeEach(() => {
    document.body.innerHTML = `
      <main>
        <h1 data-ai-private>Placeholder subject</h1>
        <button data-ai-private>sam@example.com Placeholder subject</button>
        <div data-ai-private><button>Archive sam@example.com</button></div>
        <a href="/calendar">Agenda <span data-ai-private>Placeholder event</span></a>
        <textarea aria-label="Reply message body" data-ai-private>Placeholder draft</textarea>
        <button>Refresh</button>
      </main>
    `;
    makeVisible();
  });

  it('keeps marked content out of labels, title and text, and says so', () => {
    const idx = buildIndex({ includeText: true });
    expect(idx.elements.map((e) => e.label)).toEqual(['Agenda', 'Reply message body', 'Refresh']);
    expect(JSON.stringify(idx)).not.toMatch(/sam@|Placeholder/);
    expect(idx.privateOmitted).toBe(true);
  });
});
