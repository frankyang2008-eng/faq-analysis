'use strict';

const express = require('express');

const router = express.Router();

router.use(require('./tasks/crud'));
router.use(require('./tasks/session'));
router.use(require('./tasks/agent'));
router.use(require('./tasks/stream'));

module.exports = router;
