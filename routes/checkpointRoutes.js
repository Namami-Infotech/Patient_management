// const express = require('express');
// const checkpointController = require('../controllers/checkpointController');

// const router = express.Router();

// // Get `type` and `typeext` master definitions
// router.get('/types', checkpointController.getCheckpointTypes);

// // Get submitted form values + checkpoint definitions (with type & typeExtension)
// router.get('/submissions', checkpointController.getSubmissionsAndCheckpoints);

// // Submit dynamic form into transactionhdr + transactiondtl
// router.post('/submit', checkpointController.submitTransactionForm);

// // Get dynamic checkpoint fields from menucheckpoints + checkpoints (default menuId = 1)
// router.get('/:menuId', checkpointController.getCheckpoints);
// router.get('/', checkpointController.getCheckpoints);

// module.exports = router;



const express = require('express');
const router = express.Router();

const {
  getCheckpoints,
  submitCheckpoints,
  getFormData
} = require('../controllers/checkpointController');

// Get submitted form values (transactionhdr + transactiondtl + checkpoint metadata)
router.get('/form-data/:activityId', getFormData);
router.get('/form-data', getFormData);
router.get('/submissions', getFormData);

// Submit dynamic checkpoint form values into transactionhdr + transactiondtl
router.post('/report-submit', submitCheckpoints);
router.post('/submit', submitCheckpoints);

// Get dynamic checkpoints for a particular MenuId
router.get('/:menuId', getCheckpoints);
router.get('/', getCheckpoints);

module.exports = router;
