const express = require('express');
const { authenticate, authorize } = require('../middleware/auth');
const appointmentController = require('../controllers/appointmentController');

const router = express.Router();

router.use(authenticate);

router.get('/session-types', authorize('admin', 'patient', 'doctor'), appointmentController.listSessionTypes);
router.post('/session-types', authorize('admin'), appointmentController.createSessionType);
router.delete('/session-types/:id', authorize('admin'), appointmentController.deleteSessionType);

router.get('/patients', authorize('admin'), appointmentController.listActivePatients);
router.get('/doctors', authorize('admin', 'patient'), appointmentController.listDoctorsBySpecialization);
router.get('/planner', authorize('admin', 'patient'), appointmentController.getPlanner);
router.get('/slots', authorize('admin', 'patient'), appointmentController.getSlots);

router.get('/packages', authorize('admin', 'patient'), appointmentController.listPackages);
router.post('/packages', authorize('admin'), appointmentController.createPackage);

router.get('/', authorize('admin', 'patient'), appointmentController.listAppointments);
router.post('/book', authorize('admin', 'patient'), appointmentController.bookSlot);
router.post('/book-batch', authorize('admin', 'patient'), appointmentController.bookBatch);
router.patch('/:id/cancel', authorize('admin', 'patient'), appointmentController.cancelAppointment);

module.exports = router;
