/**
 * A rigged cast member, a book and a chair in a plain room, with beats that walk,
 * pick up, sit, read, stand and put the book away: the scene both the JS checks
 * (sceneBeats.test.js) and the Blender-side plan (portos_film/actions.py) run on.
 */
export const beatScene = () => ({
  schema: 1, title: 'Reading scene',
  room: { widthM: 6, depthM: 5, heightM: 2.6, cameraHeightM: 1.5, fovDeg: 50, shell: null },
  assets: [
    { slug: 'reader', catalogId: 'cast-1', name: 'Reader', type: 'character', sizeMeters: { x: 0.5, y: 0.3, z: 1.7 }, actions: ['walk', 'sit', 'reach', 'carry'] },
    { slug: 'book', catalogId: 'obj-1', name: 'Book', type: 'object', sizeMeters: { x: 0.2, y: 0.15, z: 0.04 }, actions: ['open'] },
    { slug: 'chair', catalogId: 'obj-2', name: 'Chair', type: 'object', sizeMeters: { x: 0.5, y: 0.5, z: 0.9 } },
  ],
  placements: [
    { slug: 'reader', position: [-2, -1, 0], rotationDeg: 0 },
    { slug: 'book', position: [1, 1.5, 0], rotationDeg: 0 },
    { slug: 'chair', position: [2, 0.5, 0], rotationDeg: 0 },
  ],
  anchors: [
    { id: 'book_spot', label: 'By the book', position: [1, 0.4, 0], facingDeg: 180, slug: 'book' },
    { id: 'chair_seat', label: 'Chair seat', position: [2, 0, 0], facingDeg: 90, slug: 'chair' },
    { id: 'shelf', label: 'Shelf', position: [-2, 2, 1], facingDeg: 0, slug: null },
  ],
  beats: [
    { kind: 'walk_to', actor: 'reader', anchor: 'book_spot', start: 0 },
    { kind: 'pick_up', actor: 'reader', prop: 'book', start: 3 },
    { kind: 'walk_to', actor: 'reader', anchor: 'chair_seat', start: 4.5 },
    { kind: 'sit', actor: 'reader', start: 5.5 },
    { kind: 'read', actor: 'reader', prop: 'book', start: 7 },
    { kind: 'stand', actor: 'reader', start: 11.5 },
    { kind: 'walk_to', actor: 'reader', anchor: 'shelf', start: 13 },
    { kind: 'place_on', actor: 'reader', prop: 'book', anchor: 'shelf', start: 17 },
  ],
});
