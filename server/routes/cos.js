/**
 * Chief of Staff API Routes
 */

import { Router } from '../lib/http/index.js';
import statusRoutes from './cosStatusRoutes.js';
import taskRoutes from './cosTaskRoutes.js';
import agentRoutes from './cosAgentRoutes.js';
import reportRoutes from './cosReportRoutes.js';
import learningRoutes from './cosLearningRoutes.js';
import scheduleRoutes from './cosScheduleRoutes.js';
import jobRoutes from './cosJobRoutes.js';
import templateRoutes from './cosTemplateRoutes.js';
import insightRoutes from './cosInsightRoutes.js';
import workflowRoutes from './cosWorkflowRoutes.js';
import automationOptimizerRoutes from './cosAutomationOptimizerRoutes.js';
import mindRoutes from './cosMindRoutes.js';
import toolRoutes from './cosToolRoutes.js';
import permissionRoutes from './cosPermissionRoutes.js';

const router = Router();

router.use(statusRoutes);
router.use(taskRoutes);
router.use(agentRoutes);
router.use(reportRoutes);
router.use(learningRoutes);
router.use(scheduleRoutes);
router.use(jobRoutes);
router.use(templateRoutes);
router.use(insightRoutes);
router.use(workflowRoutes);
router.use(automationOptimizerRoutes);
router.use(mindRoutes);
router.use(toolRoutes);
router.use(permissionRoutes);

export default router;
