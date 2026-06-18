'use strict';

const express = require('express');
const fileManager = require('../../services/fileManager');
const { validateTaskId } = require('../../middleware/validate');
const { nudgeAgent, abortTask } = require('../../services/openclawRunner');
const queueManager = require('../../services/queueManager');
const log = require('../../utils/logger').createLogger('tasks:agent');

const router = express.Router();

router.post('/:taskId/nudge', validateTaskId, async (req, res) => {
  try {
    const { taskId } = req.params;
    const { message } = req.body || {};
    const meta = await fileManager.getMeta(taskId);
    if (!meta) return res.status(404).json({ error: '任务不存在' });
    if (meta.status !== 'analyzing') {
      return res.status(400).json({ error: `任务当前状态为 ${meta.status}，仅 analyzing 状态可催促` });
    }
    if (!message || typeof message !== 'string' || message.trim() === '') {
      return res.status(400).json({ error: '催促消息不能为空' });
    }

    await nudgeAgent(taskId, { id: meta.agentId, model: meta.model, thinking: 'high' }, message.trim(), meta.sessionKey);
    res.json({ success: true, message: '催促消息已发送' });
  } catch (err) {
    log.error('Nudge error:', err);
    res.status(500).json({ success: false, error: 'Failed to send nudge' });
  }
});

router.post('/:taskId/abort', validateTaskId, async (req, res) => {
  try {
    const { taskId } = req.params;
    const meta = await fileManager.getMeta(taskId);
    if (!meta) return res.status(404).json({ error: '任务不存在' });
    if (!['pending', 'analyzing', 'queued'].includes(meta.status)) {
      return res.status(400).json({ error: `任务状态为 ${meta.status}，无需放弃` });
    }

    let killResult = { aborted: false, reason: '未运行' };
    try {
      killResult = abortTask(taskId);
    } catch (e) {
      log.warn(`[abort] abortTask 失败（已忽略，继续标记状态）: ${e.message}`);
    }

    await fileManager.updateMeta(taskId, {
      status: 'aborted',
      failReason: '用户主动放弃任务',
      failCategory: 'user-aborted',
      completedAt: new Date().toISOString(),
      childKilled: killResult.aborted,
      childKillReason: killResult.reason
    });

    try {
      queueManager.fail(taskId);
    } catch (_) { /* 队列可能无此任务，忽略 */ }
    // 排队中的任务需同时从队列移除，否则 tryDispatch 仍会调度它重新执行
    try {
      queueManager.cancel(taskId);
    } catch (_) { /* 队列可能无此任务，忽略 */ }

    res.json({
      success: true,
      message: '任务已放弃',
      childKilled: killResult.aborted,
      detail: killResult.reason
    });
  } catch (err) {
    log.error('Abort task error:', err);
    res.status(500).json({ success: false, error: 'Failed to abort task' });
  }
});

router.post('/:taskId/messages', validateTaskId, async (req, res) => {
  try {
    const { taskId } = req.params;
    const { message } = req.body || {};
    const meta = await fileManager.getMeta(taskId);
    if (!meta) return res.status(404).json({ error: '任务不存在' });
    if (meta.status !== 'analyzing') {
      return res.status(400).json({ error: `任务当前状态为 ${meta.status}，仅 analyzing 状态可发送消息` });
    }
    if (!message || typeof message !== 'string' || message.trim() === '') {
      return res.status(400).json({ error: '消息内容不能为空' });
    }

    const thinking = meta.thinking || 'medium';
    await nudgeAgent(
      taskId,
      { id: meta.agentId, model: meta.model, thinking },
      message.trim(),
      meta.sessionKey
    );
    res.json({ success: true, message: '消息已发送' });
  } catch (err) {
    log.error('Send message error:', err);
    res.status(500).json({ success: false, error: 'Failed to send message: ' + err.message });
  }
});

module.exports = router;
