import { z } from '../lib/schema/index.js';

export const runnerAgentIdSchema = z.string().regex(/^[a-zA-Z0-9_-]{1,200}$/, 'Invalid agent id');
