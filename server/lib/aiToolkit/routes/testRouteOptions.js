/** Toolkit HTTP test wiring, using the same dependencies as server bootstrap. */
import { Router } from '../../http/index.js';
import { asyncHandler, ServerError } from '../../errorHandler.js';

export const toolkitRouteOptions = { Router, asyncHandler, ServerError };
