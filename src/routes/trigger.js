const express = require('express');
const fs = require('fs');
const path = require('path');
const fileManager = require('../services/fileManager');
const { getEngine } = require('../services/agentEngine');
const log = require('../utils/logger').createLogger('trigger');
const configManager = require('../services/configManager');
const queueManager = require('../services/queueManager');
const { validateTaskId } = require('../middleware/validate');

const router = express.Router();

// GET /api/queue/status - 查询队列状态
router.get('/queue/status', (req, res) => {
  try {
    res.json({ success: true, ...queueManager.getQueueStatus() });
  } catch (err) {
    log.error('Queue status error:', err);
    res.status(500).json({ error: 'Failed to get queue status' });
  }
});

// POST /api/trigger/:taskId - 触发 openclaw 分析
router.post('/:taskId', validateTaskId, async (req, res) => {
  try {
    const { taskId } = req.params;
    const { agentId } = req.body || {};

    // 验证任务存在
    const meta = await fileManager.getMeta(taskId);
    if (!meta) return res.status(404).json({ error: '任务不存在' });
    if (meta.status === 'analyzing') return res.status(400).json({ error: '任务正在分析中' });
    if (meta.status === 'queued') return res.status(400).json({ error: '任务已在队列中等待执行' });

    // 验证任务文件完整性
    const taskDir = fileManager.getTaskDir(taskId);
    const originalExists = fs.existsSync(path.join(taskDir, 'original.md'));
    const faqExists = fs.existsSync(path.join(taskDir, 'faq.md'));

    if (!originalExists || !faqExists) {
      return res.status(400).json({ 
        success: false, 
        error: '任务文件不完整：缺少 original.md 或 faq.md' 
      });
    }

    // 获取 Agent 配置（指定或默认）
    // 鲁棒性处理：如果指定 agentId 不存在，自动降级到默认 agent（防止前端缓存了过时的 agentId）
    let agent = null;
    let usedFallback = false;
    if (agentId) {
      agent = configManager.getAgent(agentId);
      if (!agent) {
        log.warn(`[Trigger] 指定 agent "${agentId}" 不存在，自动降级到默认 agent`);
        agent = configManager.getDefaultAgent();
        usedFallback = true;
      }
    } else {
      agent = configManager.getDefaultAgent();
    }
    if (!agent) return res.status(400).json({ error: '未配置任何 Agent，请先在系统设置中添加' });

    // 入队
    const enqueueResult = queueManager.enqueue(taskId, agent.id);
    if (!enqueueResult.success) {
      return res.status(429).json({
        success: false,
        error: enqueueResult.reason,
        code: 'QUEUE_FULL'
      });
    }

    // 更新状态为 queued
    await fileManager.updateMeta(taskId, { status: 'queued' });

    // 触发调度（可能立即执行）
    queueManager.tryDispatch();

    res.json({
      success: true,
      message: '任务已加入队列',
      position: enqueueResult.position,
      status: 'queued',
      agent: { id: agent.id, name: agent.name, model: agent.model },
      // 鲁棒性提示：若前端传了不存在的 agentId，告知前端已降级
      warning: usedFallback
        ? `前端指定的 Agent "${agentId}" 不存在，已自动使用默认 Agent "${agent.id}"。请刷新页面以同步最新 Agent 配置。`
        : null
    });
  } catch (err) {
    log.error('Trigger error:', err);
    res.status(500).json({ error: 'Failed to trigger analysis' });
  }
});

// GET /api/trigger/:taskId/message - 获取 CLI 命令预览
router.get('/:taskId/message', validateTaskId, async (req, res) => {
  try {
    const meta = await fileManager.getMeta(req.params.taskId);
    if (!meta) return res.status(404).json({ error: '任务不存在' });

    const agent = configManager.getDefaultAgent();
    const engine = getEngine(agent && agent.engine ? agent.engine : 'openclaw');
    const built = engine.buildCommand(agent, req.params.taskId, meta.sessionKey || 'preview');
    // dsh 引擎走 SDK 进程内运行无 CLI 命令：buildCommand 返回 SDK 选项而非 {cmd,args}，退化为描述性预览
    const commandPreview = Array.isArray(built.args)
      ? built.cmd + ' ' + built.args.join(' ')
      : `dsh(SDK 进程内运行，无 CLI 命令) --model ${built.model || (agent && agent.model) || ''} --session-id ${meta.sessionKey || 'preview'}`;

    res.json({ success: true, command: commandPreview });
  } catch (err) {
    log.error('Message preview error:', err);
    res.status(500).json({ error: 'Failed to generate command preview' });
  }
});

module.exports = router;
