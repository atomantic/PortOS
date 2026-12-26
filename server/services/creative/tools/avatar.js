/**
 * Humanoid Avatar creative agent tools.
 *
 * Lets PortOS agents (Creative Director, CoS, Persistent Mind) create and
 * customize procedural humanoid avatars, list saved avatars (including
 * user-imported MetaHumans), and attach any saved avatar to a Cast catalog entry.
 * Agents cannot author new MetaHumans — MetaHumans must be exported by the user
 * from Unreal Engine MetaHuman Creator and imported in PortOS.
 */

import { z } from '../../../lib/schema/index.js';
import { COST_FREE } from './shared.js';

export const AVATAR_TOOLS = [
  {
    name: 'avatar_customizeHumanoid',
    description: 'Create or iteratively customize a procedural rigged 3D humanoid avatar (17-bone Mixamo rig + 19 OpenXR face morphs) from natural-language instructions and/or a structured spec patch, optionally linked and attached to a Cast catalog entry. Agents cannot author new MetaHumans (users must export MetaHumans from Unreal Engine MetaHuman Creator and import them); to attach an already-imported MetaHuman to a Cast entry, use avatar_attachToCast.',
    costClass: COST_FREE,
    schema: z.object({
      avatarId: z.string().min(1).optional(),
      instructions: z.string().min(1).optional(),
      spec: z.record(z.string(), z.unknown()).optional(),
      castIngredientId: z.string().min(1).optional(),
      attachToCast: z.boolean().optional(),
      backend: z.enum(['auto', 'mhr', 'procedural', 'metahuman', 'makehuman', 'mpfb2']).optional(),
    }),
    parameters: {
      type: 'object',
      properties: {
        avatarId: { type: 'string', description: 'Existing avatar id to update; omit to create a new procedural humanoid avatar.' },
        instructions: { type: 'string', description: 'Natural-language appearance instructions (procedural avatars only), e.g. "tall woman in her 40s with short silver hair, leather jacket, stylized look".' },
        spec: { type: 'object', description: 'Optional partial HumanoidAvatarSpec JSON patch (body, face, skin, hair, outfit, style, name).' },
        castIngredientId: { type: 'string', description: 'Optional Cast catalog ingredient id to link this avatar to.' },
        attachToCast: { type: 'boolean', description: 'When true and castIngredientId is set, attach the rigged GLB directly to the Cast catalog entry.' },
        backend: { type: 'string', enum: ['auto', 'mhr', 'mpfb2', 'procedural', 'metahuman', 'makehuman'], description: 'Body backend to build with. Default "auto" uses MPFB2 (when Blender+MPFB2 are installed) or Meta MHR for realistic style, and procedural for stylized.' },
      },
    },
    execute: async ({ avatarId, instructions, spec, castIngredientId, attachToCast, backend }) => {
      const { createHumanoidAvatar, updateHumanoidAvatar } = await import('../../humanoidAvatars/humanoidAvatarService.js');
      return avatarId
        ? updateHumanoidAvatar(avatarId, { instructions, spec, castIngredientId, attachToCast, backend })
        : createHumanoidAvatar({ instructions, spec, castIngredientId, attachToCast, backend });
    },
  },
  {
    name: 'avatar_listHumanoids',
    description: 'List saved rigged 3D humanoid avatars — including both procedural avatars and user-imported MetaHumans (backend: "metahuman") — optionally filtered to one Cast catalog ingredient id. Agents cannot author new MetaHumans.',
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
  {
    name: 'avatar_attachToCast',
    description: 'Attach an existing saved humanoid avatar — including a user-imported MetaHuman (backend: "metahuman") — to a Cast catalog ingredient entry. Agents cannot author new MetaHumans, but can list and attach already-imported ones.',
    costClass: COST_FREE,
    schema: z.object({
      avatarId: z.string().min(1),
      castIngredientId: z.string().min(1).optional(),
    }),
    parameters: {
      type: 'object',
      properties: {
        avatarId: { type: 'string', description: 'Id of the saved humanoid avatar (procedural or imported MetaHuman) to attach.' },
        castIngredientId: { type: 'string', description: 'Cast catalog ingredient id to attach to (optional if the avatar is already linked to one).' },
      },
      required: ['avatarId'],
    },
    execute: async ({ avatarId, castIngredientId }) => {
      const { attachHumanoidAvatarToCast } = await import('../../humanoidAvatars/humanoidAvatarService.js');
      return attachHumanoidAvatarToCast(avatarId, { castIngredientId });
    },
  },
];
