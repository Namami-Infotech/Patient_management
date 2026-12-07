const express = require('express');
const { authenticate, authorize } = require('../middleware/auth');
const leaveController = require('../controllers/leaveController');

const router = express.Router();

router.use(authenticate);

router.get('/', authorize('admin', 'doctor'), leaveController.listLeaves);
router.post('/', authorize('admin', 'doctor'), leaveController.applyLeave);

module.exports = router;
