'use strict';

const express = require('express');
const fileManager = require('../../services/fileManager');
const { validateTaskId } = require('../../middleware/validate');
const { getEngine } = require('../../services/agentEngine');
const childRegistry = require('../../services/childRegistry');
const configManager = require('../../services/configManager');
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

    const engine = getEngine(meta.engine || 'openclaw');
    const agentCfg = configManager.getAgent(meta.agentId) || { id: meta.agentId, model: meta.model, thinking: 'high' };
    await engine.nudge(taskId, agentCfg, meta.sessionKey, message.trim());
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

    // T2 后 childRegistry.abort 返回 boolean：true=SIGTERM 已发出；false=无子进程或进程已不存在（均无害）；
    // 非 ESRCH 的 kill 失败会抛出带 killOk=false 的错误（可能孤儿进程）
    let aborted = false;
    let killDetail = '未运行';
    let killOk = true;
    let killErrorCode = null;
    try {
      aborted = childRegistry.abort(taskId);
      if (aborted) killDetail = 'SIGTERM 已发送';
    } catch (e) {
      log.warn(`[abort] childRegistry.abort 失败（已忽略，继续标记状态）: ${e.message}`);
      killDetail = e.message;
      if (e.killOk === false) {
        killOk = false;
        killErrorCode = e.code || null;
      }
    }

    await fileManager.updateMeta(taskId, {
      status: 'aborted',
      failReason: '用户主动放弃任务',
      failCategory: 'user-aborted',
      completedAt: new Date().toISOString(),
      childKilled: aborted,
      childKillReason: killDetail,
      // P1 修复：把 kill 是否真的成功记录到 meta，便于后续排障
      childKillOk: killOk,
      childKillErrorCode: killErrorCode
    });

    try {
      queueManager.fail(taskId);
    } catch (_) { /* 队列可能无此任务，忽略 */ }
    // 排队中的任务需同时从队列移除，否则 tryDispatch 仍会调度它重新执行
    try {
      queueManager.cancel(taskId);
    } catch (_) { /* 队列可能无此任务，忽略 */ }

    // P1 修复：kill 真正失败（非 ESRCH）时返回 409，让前端可显式提示
    // "已标记 aborted，但子进程未确认终止，可能存在孤儿进程"
    if (killOk === false) {
      return res.status(409).json({
        success: false,
        warning: 'task marked aborted but kill signal not confirmed (possible orphan process)',
        taskId,
        childKilled: false,
        detail: killDetail,
        errorCode: killErrorCode
      });
    }

    res.json({
      success: true,
      message: '任务已放弃',
      childKilled: aborted,
      detail: killDetail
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
    const engine = getEngine(meta.engine || 'openclaw');
    const agentCfg = configManager.getAgent(meta.agentId) || { id: meta.agentId, model: meta.model, thinking };
    await engine.nudge(taskId, agentCfg, meta.sessionKey, message.trim());
    res.json({ success: true, message: '消息已发送' });
  } catch (err) {
    log.error('Send message error:', err);
    res.status(500).json({ success: false, error: 'Failed to send message: ' + err.message });
  }
});

module.exports = router;
