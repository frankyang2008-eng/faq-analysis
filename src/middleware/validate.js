'use strict';

const TASK_ID_REGEX = /^task-(\d{4})(\d{2})(\d{2})-(\d{3,})$/;

/**
 * 验证 taskId 格式的中间件
 * 格式要求：task-YYYYMMDD-NNN
 * 包含日期合理性检查
 */
function validateTaskId(req, res, next) {
  const taskId = req.params.taskId;

  if (!taskId) {
    return next();
  }

  // 格式验证：task-YYYYMMDD-NNN
  const match = taskId.match(TASK_ID_REGEX);

  if (!match) {
    return res.status(400).json({
      success: false,
      error: 'Invalid task ID format'
    });
  }

  // 日期合理性检查
  const year = parseInt(match[1]);
  const month = parseInt(match[2]);
  const day = parseInt(match[3]);
  const date = new Date(year, month - 1, day);
  const now = new Date();

  // 日期有效性
  if (date.getFullYear() !== year || date.getMonth() !== month - 1 || date.getDate() !== day) {
    return res.status(400).json({ success: false, error: 'Invalid date in task ID' });
  }

  // 不接受未来日期（允许1天容差）
  const tomorrow = new Date(now.getTime() + 24 * 60 * 60 * 1000);
  if (date > tomorrow) {
    return res.status(400).json({ success: false, error: 'Task ID date is in the future' });
  }

  // 不接受365天前的日期
  const oneYearAgo = new Date(now.getTime() - 365 * 24 * 60 * 60 * 1000);
  if (date < oneYearAgo) {
    return res.status(400).json({ success: false, error: 'Task ID date is too old' });
  }

  next();
}

module.exports = { validateTaskId, TASK_ID_REGEX };
