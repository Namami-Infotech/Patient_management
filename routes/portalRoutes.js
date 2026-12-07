const express = require('express');
const { authenticate, authorize } = require('../middleware/auth');
const portalController = require('../controllers/portalController');

const router = express.Router();

router.use(authenticate);

router.get('/doctor/overview', authorize('doctor'), portalController.getDoctorOverview);
router.patch('/doctor/sessions/:id/attendance', authorize('doctor'), portalController.markSessionAttendance);

router.get('/patient/overview', authorize('patient'), portalController.getPatientOverview);

router.get('/notifications', portalController.listNotifications);
router.patch('/notifications/:id/read', portalController.markNotificationRead);

module.exports = router;
