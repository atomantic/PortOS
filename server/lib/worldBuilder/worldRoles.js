/**
 * World Builder's eight jobs: what each is called, what it does, what its AI must be able to do, and which run does it.
 *
 * The pages and the server's refusals read the same names. Dependency-free, so the browser can load it.
 */

/** `capability` is the providers route's flag for an AI that can do the job. In the order a world is made. */
export const WORLD_ROLES = Object.freeze({
  concept: { label: 'Ideas', help: 'Suggests cast, objects and places from your description.', capability: 'authoringOneShot' },
  modeler: { label: 'Modeling', help: 'Writes the Blender model from the item\'s pictures and maps.', capability: 'imageReview' },
  rigger: { label: 'Joints and movement', help: 'Gives a finished model joints and actions such as walk or open.', capability: 'imageReview' },
  assembler: { label: 'Scene layout', help: 'Places the models in the scene.', capability: 'imageReview' },
  animator: { label: 'Action', help: 'Decides what the cast and objects do, from your instructions.', capability: 'authoringOneShot' },
  director: { label: 'Camera and light', help: 'Sets the shots and the lighting, from your instruction.', capability: 'authoringOneShot' },
  reviewer: { label: 'Checking', help: 'Looks at the pictures, maps and renders and says what is wrong.', capability: 'imageReview' },
  editor: { label: 'Fixing pictures', help: 'Remakes the pictures and maps a check found fault with.', capability: 'authoringOneShot' },
});

/** The role whose agent does each kind of run. */
export const ROLE_FOR_RUN_KIND = Object.freeze({
  concept: 'concept', prepare: 'modeler', build: 'modeler', assemble: 'assembler', rig: 'rigger',
  animate: 'animator', direct: 'director', review: 'reviewer', improve: 'editor',
});
