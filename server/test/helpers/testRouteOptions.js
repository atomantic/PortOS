/** Toolkit HTTP test wiring, using the same dependencies as server bootstrap. */
import { Router } from '../../lib/http/index.js';
import { asyncHandler, ServerError } from '../../lib/errorHandler.js';

export const toolkitRouteOptions = { Router, asyncHandler, ServerError };
