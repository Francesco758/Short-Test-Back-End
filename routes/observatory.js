const express = require('express');
const router = express.Router();
const { authRequired, observatoryAccess } = require('../middleware/auth');
const controller = require('../controllers/admin/dashboardController');

// Observatory routes - read-only dashboard data for admins (SUPER_ADMIN +
// COMPANY_ADMIN, existing behaviour) and Personal (individual) profiles, who
// see the same global observatory.
router.get('/stats', authRequired, observatoryAccess, controller.getDashboardStats);
router.get('/global-metrics', authRequired, observatoryAccess, controller.getGlobalCKPIMetrics);
router.get('/ckpi-trend', authRequired, observatoryAccess, controller.getGlobalCKPITrend);
router.get('/problem-solution-overview', authRequired, observatoryAccess, controller.getProblemSolutionOverview);
router.post('/query', authRequired, observatoryAccess, controller.querySystemData);

module.exports = router;
