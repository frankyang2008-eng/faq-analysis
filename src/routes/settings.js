const express = require('express');
const configManager = require('../services/configManager');
const router = express.Router();

// Agent 配置验证
const AGENT_ID_REGEX = /^[a-zA-Z0-9_-]+$/;
const AGENT_MODEL_REGEX = /^[a-zA-Z0-9_\-\/\.]+$/;
const VALID_THINKING = ['low', 'medium', 'high'];

function validateAgentConfig(agent) {
  if (!agent.id || !AGENT_ID_REGEX.test(agent.id)) {
    throw new Error('Invalid agent id format');
  }
  if (!agent.name || agent.name.length > 100) {
    throw new Error('Agent name is required and must be under 100 chars');
  }
  if (!agent.model || !AGENT_MODEL_REGEX.test(agent.model)) {
    throw new Error('Invalid model format');
  }
  if (agent.thinking && !VALID_THINKING.includes(agent.thinking)) {
    throw new Error('Invalid thinking value');
  }
  if (agent.timeout !== undefined) {
    const t = Number(agent.timeout);
    if (!Number.isInteger(t) || t < 30 || t > 3600) {
      throw new Error('Timeout must be 30-3600 seconds');
    }
  }
}

// GET /api/settings/agents — 获取 Agent 列表
router.get('/agents', (req, res) => {
  try {
    const agents = configManager.getAgents();
    res.json({ success: true, agents });
  } catch (err) {
    console.error('Get agents error:', err);
    res.status(500).json({ error: 'Failed to get agents' });
  }
});

// GET /api/settings/config — 获取完整配置
router.get('/config', (req, res) => {
  try {
    const config = configManager.getConfig();
    res.json({ success: true, config });
  } catch (err) {
    console.error('Get config error:', err);
    res.status(500).json({ error: 'Failed to get config' });
  }
});

// PUT /api/settings/agents — 保存完整 Agent 列表
router.put('/agents', (req, res) => {
  try {
    const { agents } = req.body;
    if (!Array.isArray(agents) || agents.length === 0) {
      return res.status(400).json({ error: 'agents 必须是非空数组' });
    }
    // 验证每个 Agent 配置
    for (const agent of agents) {
      validateAgentConfig(agent);
    }
    configManager.saveAgents(agents);
    res.json({ success: true, agents: configManager.getAgents() });
  } catch (err) {
    res.status(400).json({ error: err.message });
  }
});

// POST /api/settings/agents — 新增单个 Agent
router.post('/agents', (req, res) => {
  try {
    const agent = req.body;
    validateAgentConfig(agent);
    configManager.addAgent(agent);
    res.json({ success: true, agents: configManager.getAgents() });
  } catch (err) {
    res.status(400).json({ error: err.message });
  }
});

// DELETE /api/settings/agents/:id — 删除 Agent
router.delete('/agents/:id', (req, res) => {
  try {
    configManager.deleteAgent(req.params.id);
    res.json({ success: true, agents: configManager.getAgents() });
  } catch (err) {
    res.status(400).json({ error: err.message });
  }
});

module.exports = router;
