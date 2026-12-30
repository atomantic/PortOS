import { describe, expect, it, vi } from 'vitest';
import { act, fireEvent, render, screen } from '@testing-library/react';
import ShotReferences from '../../shotStudio/ShotReferences.jsx';
import { frameReferences } from './frameReferences.js';
import { musicVideoLinkedReferenceId } from '../../../../../server/lib/musicVideo/musicVideoConditioning.js';

const FrameReferences = (props) => {
  const references = frameReferences(props);
  return references && <ShotReferences references={references} />;
};

const project = { visualSpec: { references: [
  { id: 'r1', imageId: 'lead.png', role: 'character', label: 'Lead — character sheet, black sweater', condition: true },
  { id: 'r2', imageId: 'pier.png', role: 'set', label: 'The pier at night', note: 'wet boards, sodium lights', condition: false },
] } };
const scene = { sceneId: 's1' };

describe('a shot\'s References row', () => {
  it('offers Retry when failed catalog guides are the only possible references', () => {
    const linked = { concept: { subjects: [{ id: 'kit', kind: 'character', name: 'Kit', ingredientId: 'cat-chr-kit' }] } };
    const shot = { sceneId: 's1', characterVariant: { ingredientId: 'cat-chr-kit' } };
    const onReload = vi.fn();
    const { rerender } = render(<FrameReferences project={linked} scene={shot} castMedia={{ 'cat-chr-kit': null }} onReloadCastMedia={onReload} onEditLocal={vi.fn()} onSave={vi.fn()} />);
    expect(screen.getByText(/Cast guides could not be loaded/)).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'Retry' }));
    expect(onReload).toHaveBeenCalledTimes(1);
    rerender(<FrameReferences project={linked} scene={shot} castMedia={{ 'cat-chr-kit': [] }} onReloadCastMedia={onReload} onEditLocal={vi.fn()} onSave={vi.fn()} />);
    expect(screen.queryByRole('button', { name: 'Retry' })).toBeNull();
  });

  // Uniquely catches a failed cast-guide read showing nothing, so a frame render looks possible with no way to retry.
  it('warns with a Retry for a cast member whose guides failed to load, and leaves the row editable', () => {
    const linked = { ...project, concept: { subjects: [{ id: 'kit', kind: 'character', name: 'Kit', ingredientId: 'cat-chr-kit' }] } };
    const onReload = vi.fn();
    const { rerender } = render(<FrameReferences project={linked} scene={{ sceneId: 's1', characterVariant: { ingredientId: 'cat-chr-kit' } }} castMedia={{ 'cat-chr-kit': null }} onReloadCastMedia={onReload} onEditLocal={vi.fn()} onSave={vi.fn()} />);
    expect(screen.getByText(/Cast guides could not be loaded/)).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Add' }).disabled).toBe(false);
    fireEvent.click(screen.getByRole('button', { name: 'Retry' }));
    expect(onReload).toHaveBeenCalledTimes(1);
    rerender(<FrameReferences project={linked} scene={{ sceneId: 's1', characterVariant: { ingredientId: 'cat-chr-kit' } }} castMedia={{ 'cat-chr-kit': [] }} onReloadCastMedia={onReload} onEditLocal={vi.fn()} onSave={vi.fn()} />);
    expect(screen.queryByText(/Cast guides could not be loaded/)).toBeNull();
  });

  // Uniquely catches a linked character whose face and character sheets never reach the picker.
  it('offers every approved catalog asset of a linked character, and saves the pick', () => {
    const onSave = vi.fn();
    const linked = { ...project, concept: { subjects: [{ id: 'kit', kind: 'character', name: 'Kit', ingredientId: 'cat-chr-kit' }] } };
    const castMedia = { 'cat-chr-kit': [
      { kind: 'portrait', mediaKey: 'kit.png' },
      { kind: 'reference', role: 'sheet:face', mediaKey: 'kit-face.png' },
      { kind: 'reference', role: 'sheet:standard', mediaKey: 'kit-sheet.png' },
      { kind: 'reference', role: 'design:1', mediaKey: 'kit-candidate.png' },
    ] };
    render(<FrameReferences project={linked} scene={scene} castMedia={castMedia} onEditLocal={vi.fn()} onSave={onSave} />);
    fireEvent.click(screen.getByRole('button', { name: 'Add' }));
    const picker = screen.getByRole('list', { name: 'References to add' });
    expect(picker.textContent).toContain('Kit · Portrait');
    expect(picker.textContent).toContain('Kit · Character sheet');
    expect(picker.textContent).not.toContain('candidate');
    fireEvent.click(screen.getByRole('button', { name: 'Kit · Face sheet' }));
    expect(onSave).toHaveBeenCalledWith('s1', { frameReferenceIds: ['r1', musicVideoLinkedReferenceId('kit-face.png')] });
    expect(screen.queryByRole('list', { name: 'References to add' })).toBeNull();
  });

  it('combines search with cast, environment, and object filters and adds the matching catalog image', () => {
    const onSave = vi.fn();
    const linked = { ...project, concept: { subjects: [
      { id: 'guest', kind: 'character', name: 'Harbor guest', ingredientId: 'cat-guest' },
      { id: 'street', kind: 'place', name: 'Harbor street', ingredientId: 'cat-street' },
      { id: 'bike', kind: 'object', name: 'Harbor bicycle', ingredientId: 'cat-bike' },
      { id: 'lamp', kind: 'object', name: 'Desk lamp', ingredientId: 'cat-lamp' },
    ] } };
    const castMedia = Object.fromEntries(['guest', 'street', 'bike', 'lamp']
      .map((id) => [`cat-${id}`, [{ kind: 'portrait', mediaKey: `${id}.png` }]]));
    render(<FrameReferences project={linked} scene={scene} castMedia={castMedia} onEditLocal={vi.fn()} onSave={onSave} />);
    fireEvent.click(screen.getByRole('button', { name: 'Add' }));
    expect(screen.getByRole('button', { name: 'Desk lamp · Canonical image' })).toBeTruthy();

    const search = screen.getByRole('searchbox', { name: 'Search references' });
    fireEvent.change(search, { target: { value: ' HARBOR ' } });
    expect(screen.queryByRole('button', { name: 'Desk lamp · Canonical image' })).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'Cast' }));
    expect(screen.getByRole('button', { name: 'Harbor guest · Portrait' })).toBeTruthy();
    expect(screen.queryByRole('button', { name: /^Harbor street/ })).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'Environments' }));
    expect(screen.getByRole('button', { name: 'Harbor street · Canonical image' })).toBeTruthy();
    expect(screen.queryByRole('button', { name: /^Harbor guest/ })).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'Objects' }));
    fireEvent.change(search, { target: { value: 'nonexistent' } });
    expect(screen.getByRole('status').textContent).toBe('No matching references.');
    fireEvent.change(search, { target: { value: 'bicycle harbor' } });
    fireEvent.click(screen.getByRole('button', { name: 'Harbor bicycle · Canonical image' }));
    expect(onSave).toHaveBeenCalledExactlyOnceWith('s1', { frameReferenceIds: ['r1', musicVideoLinkedReferenceId('bike.png')] });

    fireEvent.click(screen.getByRole('button', { name: 'Add' }));
    expect(screen.getByRole('searchbox').value).toBe('');
    expect(screen.getByRole('button', { name: 'All' }).getAttribute('aria-pressed')).toBe('true');
    expect(screen.getByRole('button', { name: 'The pier at night' })).toBeTruthy();
  });

  // Uniquely catches the renderer-limit note returning to the working surface instead of the info icon.
  it('keeps the reference-order note behind a tap on the References info icon', () => {
    render(<FrameReferences project={project} scene={scene} onEditLocal={vi.fn()} onSave={vi.fn()} />);
    expect(screen.queryByText(/each render attaches/)).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'How references are sent' }));
    expect(screen.getByRole('tooltip').textContent).toContain('each render attaches');
  });

  it('holds a saved catalog pick and the row until its cast media loads', () => {
    const onSave = vi.fn();
    const linked = { ...project, concept: { subjects: [{ id: 'kit', kind: 'character', name: 'Kit', ingredientId: 'cat-chr-kit' }] } };
    render(<FrameReferences project={linked} scene={{ sceneId: 's1', frameReferenceIds: ['r1', musicVideoLinkedReferenceId('kit-face.png')] }} castMedia={{}} onEditLocal={vi.fn()} onSave={onSave} />);
    expect(screen.getByRole('button', { name: 'Add' }).disabled).toBe(true);
  });

  it('warns when a saved catalog pick cannot resolve after its media failed to load', () => {
    const linked = { ...project, concept: { subjects: [{ id: 'kit', kind: 'character', name: 'Kit', ingredientId: 'cat-chr-kit' }] } };
    render(<FrameReferences project={linked} scene={{ sceneId: 's1', frameReferenceIds: ['r1', musicVideoLinkedReferenceId('kit-face.png')] }} castMedia={{ 'cat-chr-kit': null }} onEditLocal={vi.fn()} onSave={vi.fn()} />);
    expect(screen.getByText(/picked cast reference is unavailable/)).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Back to auto' }).disabled).toBe(false);
  });

  // Uniquely catches a shot's picked sheet leaving renders with nothing on the shot to say so.
  it('warns when the catalog check-in does not offer a saved pick, and stays quiet once the shot is on Auto', () => {
    const catalog = { visualSpec: { references: [{ id: 'mvr-cs-character', imageId: 'old-sheet.png', role: 'character', label: 'Lead sheet' }] },
      castAndSets: { source: 'catalog', catalogCheckin: { problems: [], items: [{ subjectId: 'kit', kind: 'character', name: 'Kit', images: ['kit.png'] }] } } };
    const { rerender } = render(<FrameReferences project={catalog} scene={{ sceneId: 's1', frameReferenceIds: ['mvr-cs-character'] }} onEditLocal={vi.fn()} onSave={vi.fn()} />);
    expect(screen.getByText(/does not offer Lead sheet/)).toBeTruthy();
    rerender(<FrameReferences project={catalog} scene={scene} onEditLocal={vi.fn()} onSave={vi.fn()} />);
    expect(screen.queryByText(/does not offer/)).toBeNull();
  });

  // Uniquely catches a truncated reference chip with no way to see its sheet and full name, or a long-press that also adds it.
  it('previews a reference large on mouse hover, and on a long-press without adding it', () => {
    vi.useFakeTimers();
    const onSave = vi.fn();
    render(<FrameReferences project={project} scene={scene} onEditLocal={vi.fn()} onSave={onSave} />);
    fireEvent.click(screen.getByRole('button', { name: 'Add' }));
    const pier = screen.getByRole('button', { name: /The pier at night/ });

    fireEvent.pointerEnter(pier, { pointerType: 'mouse' });
    const preview = screen.getByRole('figure', { name: 'Preview of The pier at night' });
    expect(preview.textContent).toContain('wet boards, sodium lights');
    fireEvent.pointerLeave(pier, { pointerType: 'mouse' });
    expect(screen.queryByRole('figure')).toBeNull();

    fireEvent.pointerDown(pier, { pointerType: 'touch' });
    act(() => { vi.advanceTimersByTime(500); });
    fireEvent.pointerUp(pier, { pointerType: 'touch' });
    fireEvent.click(pier);
    expect(screen.getByRole('figure', { name: 'Preview of The pier at night' })).toBeTruthy();
    expect(onSave).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole('button', { name: 'Close preview' }));
    expect(screen.queryByRole('figure')).toBeNull();

    // A plain tap still adds it.
    fireEvent.click(pier);
    expect(onSave).toHaveBeenCalledWith('s1', { frameReferenceIds: ['r1', 'r2'] });
    vi.useRealTimers();
  });

  // Uniquely catches a removed reference's preview staying open (its chip unmounts under the cursor, so no pointerleave).
  it('closes the preview of a reference taken off the shot', () => {
    render(<FrameReferences project={project} scene={scene} onEditLocal={vi.fn()} onSave={vi.fn()} />);
    fireEvent.pointerEnter(screen.getByTitle(/^Lead/), { pointerType: 'mouse' });
    expect(screen.getByRole('figure', { name: /Preview of Lead/ })).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: /Don't send Lead/ }));
    expect(screen.queryByRole('figure')).toBeNull();
  });

  it('shows an approved overflow face sheet and lets the director remove it from the shot', () => {
    const onSave = vi.fn();
    const full = {
      visualSpec: { references: [{ id: 'mvr-cs-character', imageId: 'lead.png', role: 'character', label: 'Lead' }] },
      castAndSets: { status: 'approved', direction: { cast: [] }, overflowFaceReferences: [{ id: 'mvr-cs-expressions', imageId: 'face.png', role: 'character', label: 'Lead face sheet' }] },
    };
    render(<FrameReferences project={full} scene={{ sceneId: 's1', framePrompt: 'Close up of Lead' }} onEditLocal={vi.fn()} onSave={onSave} />);
    fireEvent.click(screen.getByRole('button', { name: "Don't send Lead face sheet" }));
    expect(onSave).toHaveBeenCalledWith('s1', { frameReferenceIds: ['mvr-cs-character'] });
  });
});

describe('a shot that names a Casting cast member', () => {
  // Uniquely catches the References row hiding the Casting guides a frame render sends, or removing one dropping the rest.
  it('shows only age-compatible guides and keeps them when another reference is taken off', () => {
    const cast = { ...project, concept: { subjects: [{ id: 'mvc-1', kind: 'character', name: 'Example Lead', ingredientId: 'cat-chr-x' }] } };
    const castMedia = { 'cat-chr-x': [
      { mediaKey: 'adult.png', kind: 'reference', library: { variant: { age: 30 }, guide: true } },
      { mediaKey: 'child.png', kind: 'reference', library: { variant: { age: 7 }, guide: true } },
    ] };
    const onSave = vi.fn();
    render(<FrameReferences project={cast} scene={{ sceneId: 's1', characterVariant: { ingredientId: 'cat-chr-x', age: 7 } }} castMedia={castMedia} onEditLocal={vi.fn()} onSave={onSave} />);
    expect(screen.getAllByRole('listitem').map((li) => li.getAttribute('title')).filter(Boolean)).toEqual(['Example Lead · age 7', expect.stringMatching(/^Lead/)]);
    fireEvent.click(screen.getByRole('button', { name: /Don't send Lead/ }));
    expect(onSave).toHaveBeenCalledWith('s1', { frameReferenceIds: ['mvr-guide-child.png'] });
  });
});

describe('a shot whose Casting guides are still loading', () => {
  // Uniquely catches an edit made before the guides load saving the shot's references without them.
  it('locks the row until the cast member\'s media arrives', () => {
    const scene = { sceneId: 's1', characterVariant: { ingredientId: 'cat-chr-x' }, frameReferenceIds: ['r1', 'mvr-guide-child.png'] };
    const { rerender } = render(<FrameReferences project={project} scene={scene} castMedia={{}} onEditLocal={vi.fn()} onSave={vi.fn()} />);
    expect(screen.getByRole('button', { name: /Don't send Lead/ }).disabled).toBe(true);
    rerender(<FrameReferences project={project} scene={scene} castMedia={{ 'cat-chr-x': null }} onEditLocal={vi.fn()} onSave={vi.fn()} />);
    expect(screen.getByRole('button', { name: /Don't send Lead/ }).disabled).toBe(false);
  });
});

describe('a shot whose Casting guides failed to load', () => {
  // Uniquely catches an edit made while guides are unresolved permanently dropping the saved guide ids.
  it('keeps saved guide ids that do not resolve when another reference is taken off', () => {
    const onSave = vi.fn();
    const scene = { sceneId: 's1', characterVariant: { ingredientId: 'cat-chr-x' }, frameReferenceIds: ['r1', 'r2', 'mvr-guide-child.png'] };
    render(<FrameReferences project={project} scene={scene} castMedia={{ 'cat-chr-x': null }} onEditLocal={vi.fn()} onSave={onSave} />);
    fireEvent.click(screen.getByRole('button', { name: /Don't send Lead/ }));
    expect(onSave).toHaveBeenCalledWith('s1', { frameReferenceIds: ['r2', 'mvr-guide-child.png'] });
  });

  it('counts unresolved guides before allowing another pick', () => {
    const references = Array.from({ length: 16 }, (_, i) => ({ id: `r${i}`, imageId: `${i}.png`, condition: false }));
    const picked = references.slice(0, 15).map((ref) => ref.id);
    render(<FrameReferences project={{ visualSpec: { references } }} scene={{ sceneId: 's1', frameReferenceIds: [...picked, 'mvr-guide-missing.png'] }} castMedia={{}} onEditLocal={vi.fn()} onSave={vi.fn()} />);
    expect(screen.getByRole('button', { name: 'Add' }).disabled).toBe(true);
    expect(screen.getByText(/A picked cast reference is unavailable/)).toHaveTextContent('Back to auto');
  });

  it('keeps all saved picks visible and editable when a greybox is also selected', () => {
    const references = Array.from({ length: 16 }, (_, i) => ({ id: `r${i}`, imageId: `${i}.png`, label: `Reference ${i}`, condition: false }));
    const onSave = vi.fn();
    const greybox = { reference: { id: 'mvr-greybox-wide', imageId: 'layout.png', label: 'Layout', greybox: true } };
    render(<FrameReferences project={{ visualSpec: { references } }} scene={{ sceneId: 's1', frameReferenceIds: references.map((ref) => ref.id) }} greybox={greybox} onEditLocal={vi.fn()} onSave={onSave} />);
    expect(screen.getByText('Reference 15')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: "Don't send Reference 0" }));
    expect(onSave).toHaveBeenCalledWith('s1', { frameReferenceIds: references.slice(1).map((ref) => ref.id) });
  });
});
