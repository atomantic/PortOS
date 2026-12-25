/**
 * Humanoid Avatar creative agent tools.
 *
 * Lets PortOS agents (Creative Director, CoS, Persistent Mind) create,
 * iteratively customize from natural-language instructions or spec patches,
 * and list rigged humanoid avatars linked to Cast catalog entries.
 */

import { z } from '../../../lib/schema/index.js';
import { COST_FREE } from './shared.js';

export const AVATAR_TOOLS = [
  {
    name: 'avatar_customizeHumanoid',
    description: 'Create or iteratively customize a rigged 3D humanoid avatar (17-bone Mixamo rig + 19 OpenXR face morphs) from natural-language instructions and/or a structured spec patch, optionally linked and attached to a Cast catalog entry.',
    costClass: COST_FREE,
    schema: z.object({
      avatarId: z.string().min(1).optional(),
      instructions: z.string().min(1).optional(),
      spec: z.record(z.string(), z.unknown()).optional(),
      castIngredientId: z.string().min(1).optional(),
      attachToCast: z.boolean().optional(),
    }),
    parameters: {
      type: 'object',
      properties: {
        avatarId: { type: 'string', description: 'Existing avatar id to update; omit to create a new humanoid avatar.' },
        instructions: { type: 'string', description: 'Natural-language appearance instructions, e.g. "tall woman in her 40s with short silver hair, leather jacket, stylized look".' },
        spec: { type: 'object', description: 'Optional partial HumanoidAvatarSpec JSON patch (body, face, skin, hair, outfit, style, name).' },
        castIngredientId: { type: 'string', description: 'Optional Cast catalog ingredient id to link this avatar to.' },
        attachToCast: { type: 'boolean', description: 'When true and castIngredientId is set, attach the built rigged GLB directly to the Cast catalog entry.' },
      },
    },
    execute: async ({ avatarId, instructions, spec, castIngredientId, attachToCast }) => {
      const { createHumanoidAvatar, updateHumanoidAvatar } = await import('../../humanoidAvatars/humanoidAvatarService.js');
      return avatarId
        ? updateHumanoidAvatar(avatarId, { instructions, spec, castIngredientId, attachToCast })
        : createHumanoidAvatar({ instructions, spec, castIngredientId, attachToCast });
    },
  },
  {
    name: 'avatar_listHumanoids',
    description: 'List saved rigged 3D humanoid avatars, optionally filtered to one Cast catalog ingredient id.',
    costClass: COST_FREE,
    schema: z.object({
      castIngredientId: z.string().min(1).optional(),
    }),
    parameters: {
      type: 'object',
      properties: {
        castIngredientId: { type: 'string', description: 'Optional Cast catalog ingredient id to filter by.' },
      },
    },
    execute: async ({ castIngredientId } = {}) => {
      const { listHumanoidAvatars } = await import('../../humanoidAvatars/humanoidAvatarService.js');
      return listHumanoidAvatars({ castIngredientId });
    },
  },
];
