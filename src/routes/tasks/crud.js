'use strict';

const express = require('express');
const path = require('path');
const fs = require('fs').promises;
const fileManager = require('../../services/fileManager');
const { validateTaskId } = require('../../middleware/validate');
const queueManager = require('../../services/queueManager');
const log = require('../../utils/logger').createLogger('tasks:crud');

const router = express.Router();

async function getScoreSummary(taskId) {
  const scorePath = path.join(fileManager.getTaskDir(taskId), 'output', 'score-summary.json');
  try {
    const content = await fs.readFile(scorePath, 'utf-8');
    return JSON.parse(content);
  } catch (err) {
    // 文件不存在是正常情况（任务未完成），仅对解析失败等其他异常记录日志
    if (err.code !== 'ENOENT') {
      log.warn(`getScoreSummary: 读取 ${taskId} 的 score-summary.json 失败: ${err.message}`);
    }
    return null;
  }
}

router.get('/', async (req, res) => {
  try {
    const tasks = await fileManager.listTasks();
    res.json({ success: true, tasks });
  } catch (err) {
    // P1 修复：dataDir 消失等基础设施故障返 503（与 /api/ready 一致），
    // 让前端能区分"真实空数据"与"数据目录挂载丢失"
    if (err.code === 'EDATADIR_MISSING') {
      log.error('[crud] dataDir missing at runtime:', err.message);
      return res.status(503).json({
        success: false,
        error: 'Data directory unavailable (mount lost?)',
        detail: err.message,
        code: 'EDATADIR_MISSING'
      });
    }
    log.error('List tasks error:', err);
    res.status(500).json({ success: false, error: 'Failed to list tasks' });
  }
});

router.get('/:taskId', validateTaskId, async (req, res) => {
  try {
    const meta = await fileManager.getMeta(req.params.taskId);
    if (!meta) return res.status(404).json({ error: '任务不存在' });

    if (meta.status === 'queued') {
      meta.queuePosition = queueManager.getTaskPosition(req.params.taskId);
    }

    const output = await fileManager.checkOutput(req.params.taskId);
    const scoreSummary = await getScoreSummary(req.params.taskId);

    res.json({ success: true, task: meta, output, scoreSummary });
  } catch (err) {
    log.error('Get task error:', err);
    res.status(500).json({ success: false, error: 'Failed to get task' });
  }
});

router.get('/:taskId/output/:filename', validateTaskId, async (req, res) => {
  try {
    const content = await fileManager.getOutputContent(req.params.taskId, req.params.filename);
    if (!content) return res.status(404).json({ error: 'File not found' });

    if (req.query.download === '1') {
      const filename = req.params.filename;
      res.setHeader('Content-Type', 'text/markdown; charset=utf-8');
      res.setHeader('Content-Disposition', `attachment; filename="${encodeURIComponent(filename)}"`);
      return res.send(content);
    }

    res.json({ success: true, content });
  } catch (err) {
    if (err.message.includes('Access denied') || err.message.includes('path traversal')) {
      return res.status(403).json({ success: false, error: 'Access denied' });
    }
    log.error('Output read error:', err);
    res.status(500).json({ success: false, error: 'Failed to read file' });
  }
});

router.delete('/:taskId', validateTaskId, async (req, res) => {
  try {
    const { taskId } = req.params;
    const meta = await fileManager.getMeta(taskId);
    if (!meta) return res.status(404).json({ error: '任务不存在' });

    if (meta.status === 'analyzing') {
      return res.status(400).json({ error: '任务正在分析中，无法删除' });
    }

    fileManager.deleteTask(taskId);
    // 排队中的任务需同时从队列移除，否则 tryDispatch 会调度已删除的任务导致报错
    try {
      queueManager.cancel(taskId);
    } catch (_) { /* 队列可能无此任务，忽略 */ }
    res.json({ success: true, message: '任务已删除' });
  } catch (err) {
    log.error('Delete task error:', err);
    res.status(500).json({ success: false, error: 'Failed to delete task' });
  }
});

module.exports = router;
