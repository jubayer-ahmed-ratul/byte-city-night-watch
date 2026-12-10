const express = require('express');
const decideController = require('../controllers/decide.controller');

const router = express.Router();

router.get('/health', (req, res) => {
  res.status(200).json({ status: 'ok' });
});

router.post('/decide', decideController.decide);

module.exports = router;
