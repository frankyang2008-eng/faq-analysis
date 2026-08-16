const express = require('express');
const configManager = require('../services/configManager');
const fileManager = require('../services/fileManager');
const childRegistry = require('../services/childRegistry');
const { getEngine } = require('../services/agentEngine');
const log = require('../utils/logger').createLogger('settings');
const router = express.Router();

const AGENT_ID_REGEX = /^[a-zA-Z0-9_-]+$/;
const AGENT_MODEL_REGEX = /^[a-zA-Z0-9_\-\/\.]+$/;

function validateAgentInput(agent) {
  if (!agent.id || !AGENT_ID_REGEX.test(agent.id)) {
    throw new Error('Invalid agent id format');
  }
  if (!agent.name || agent.name.length > 100) {
    throw new Error('Agent name is required and must be under 100 chars');
  }
  if (!agent.model || !AGENT_MODEL_REGEX.test(agent.model)) {
    throw new Error('Invalid model format');
  }
  if (agent.timeout !== undefined) {
    const t = Number(agent.timeout);
    if (!Number.isInteger(t) || t < 60 || t > 1800) {
      throw new Error('Timeout must be 60-1800 seconds');
    }
  }
  const errors = configManager.validateAgentConfig(agent);
  if (errors.length > 0) {
    throw new Error(`Agent 配置验证失败: ${errors.join('; ')}`);
  }
}

// GET /api/settings/agents — 获取 Agent 列表
router.get('/agents', (req, res) => {
  try {
    const agents = configManager.getAgents();
    res.json({ success: true, agents });
  } catch (err) {
    log.error('Get agents error:', err);
    res.status(500).json({ error: 'Failed to get agents' });
  }
});

// GET /api/settings/config — 获取完整配置
router.get('/config', (req, res) => {
  try {
    const config = configManager.getConfig();
    res.json({ success: true, config });
  } catch (err) {
    log.error('Get config error:', err);
    res.status(500).json({ error: 'Failed to get config' });
  }
});

// GET /api/settings/pi-monitor — pi 运行时监控聚合（只读；设计 docs/plans/2026-08-09-pi-monitor-panel-design.md）
router.get('/pi-monitor', async (req, res) => {
  try {
    const running = [];
    for (const taskId of childRegistry.listRunning()) {
      try {
        const meta = await fileManager.getMeta(taskId);
        if (!meta || !['pi', 'dsh'].includes(meta.engine)) continue;
        const inspector = getEngine(meta.engine).getSessionInspector();
        const { events } = await inspector.getTranscript(meta.sessionKey, fileManager.getTaskDir(taskId));
        // 摘要函数随 inspector 所属引擎取（pi/dsh 输出键一致，事件形状不同）
        const { summarizeEvents } = inspector.constructor;
        const startedAt = meta.triggeredAt || null;
        running.push({
          taskId,
          status: meta.status,
          engine: meta.engine,
          model: meta.model || null,
          sessionKey: meta.sessionKey || null,
          startedAt,
          elapsedSec: startedAt ? Math.max(0, Math.round((Date.now() - new Date(startedAt).getTime()) / 1000)) : null,
          turns: events.filter((e) => meta.engine === 'dsh'
            ? e && e.type === 'assistant/message'
            : e && e.type === 'message' && e.message && e.message.role === 'assistant').length,
          events: summarizeEvents(events),
          eventCount: events.length
        });
      } catch (err) {
        log.warn(`pi-monitor 单任务聚合失败 ${taskId}: ${err.message}`);
        running.push({ taskId, error: '读取失败' });
      }
    }
    const tasks = await fileManager.listTasks();
    const recent = tasks
      .filter((t) => ['pi', 'dsh'].includes(t.engine) && ['completed', 'failed', 'aborted'].includes(t.status))
      .slice(0, 10)
      .map((t) => ({
        taskId: t.id, status: t.status,
        failCategory: t.failCategory || null, failReason: t.failReason || null,
        completedAt: t.completedAt || null
      }));
    res.json({ success: true, running, recent });
  } catch (err) {
    log.error('Get pi-monitor error:', err);
    res.status(500).json({ error: 'Failed to get pi monitor' });
  }
});

// PUT /api/settings/agents — 保存完整 Agent 列表
router.put('/agents', async (req, res) => {
  try {
    const { agents } = req.body;
    if (!Array.isArray(agents) || agents.length === 0) {
      return res.status(400).json({ error: 'agents 必须是非空数组' });
    }
    for (const agent of agents) {
      validateAgentInput(agent);
    }
    await configManager.saveAgents(agents);
    res.json({ success: true, agents: configManager.getAgents() });
  } catch (err) {
    res.status(400).json({ error: err.message });
  }
});

// POST /api/settings/agents — 新增单个 Agent
router.post('/agents', async (req, res) => {
  try {
    const agent = req.body;
    validateAgentInput(agent);
    await configManager.addAgent(agent);
    res.json({ success: true, agents: configManager.getAgents() });
  } catch (err) {
    res.status(400).json({ error: err.message });
  }
});

// DELETE /api/settings/agents/:id — 删除 Agent
router.delete('/agents/:id', async (req, res) => {
  try {
    await configManager.deleteAgent(req.params.id);
    res.json({ success: true, agents: configManager.getAgents() });
  } catch (err) {
    res.status(400).json({ error: err.message });
  }
});

module.exports = router;
