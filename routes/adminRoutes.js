const express = require('express');
const { authenticate, authorize } = require('../middleware/auth');
const adminController = require('../controllers/adminController');

const router = express.Router();

router.use(authenticate, authorize('admin'));

router.get('/dashboard', adminController.getDashboardStats);

router.get('/doctors', adminController.listDoctors);
router.post('/doctors', adminController.createDoctor);
router.patch('/doctors/:doctorId', adminController.updateDoctor);

router.get('/patients', adminController.listPatients);
router.patch('/patients/:patientId/status', adminController.updatePatientStatus);

router.get('/reports/attendance', adminController.getAttendanceReport);

module.exports = router;
