'use strict';

const fs = require('fs');
const path = require('path');
const config = require('../utils/config');

const CONFIG_FILE = path.join(config.configDir, 'agents.json');
const lockFile = CONFIG_FILE + '.lock';

// OpenClaw runtime 配置文件（容器内路径）
// 用户在 FAQ-V2 设置 UI 修改 model/thinking 时，必须同步到这个文件
// 否则 OpenClaw Control UI 显示的 agent 默认值仍是旧值
const OPENCLAW_JSON = process.env.OPENCLAW_CONFIG_FILE
  || '/home/node/.openclaw/openclaw.json';

/**
 * Agent 配置 Schema 验证
 * @param {object} agent
 * @returns {string[]} 错误消息数组
 */
function validateAgentConfig(agent) {
  const errors = [];

  if (!agent.id || typeof agent.id !== 'string') {
    errors.push('Agent ID is required and must be a string');
  }

  if (!agent.model || typeof agent.model !== 'string') {
    errors.push('Model is required and must be a string');
  }

  if (agent.timeout !== undefined) {
    const timeout = parseInt(agent.timeout);
    if (isNaN(timeout) || timeout < 60 || timeout > 1800) {
      errors.push('Timeout must be between 60 and 1800 seconds');
    }
  }

  const validThinking = ['off', 'minimal', 'low', 'medium', 'high', 'xhigh', 'adaptive', 'max'];
  if (agent.thinking && !validThinking.includes(agent.thinking)) {
    errors.push(`Thinking must be one of: ${validThinking.join(', ')}`);
  }

  return errors;
}

/**
 * 获取文件锁（简单 busy-wait 实现）
 * @param {number} maxWaitMs - 最大等待毫秒数
 */
function acquireLock(maxWaitMs = 5000) {
  const start = Date.now();
  while (fs.existsSync(lockFile)) {
    if (Date.now() - start > maxWaitMs) {
      throw new Error('Config file lock timeout');
    }
    // busy wait 50ms
    const end = Date.now() + 50;
    while (Date.now() < end) {}
  }
  fs.writeFileSync(lockFile, process.pid.toString());
}

/**
 * 释放文件锁
 */
function releaseLock() {
  try { fs.unlinkSync(lockFile); } catch (e) {}
}

/**
 * 配置变更前自动备份
 */
function backupConfig() {
  const backupPath = CONFIG_FILE + '.bak';
  if (fs.existsSync(CONFIG_FILE)) {
    fs.copyFileSync(CONFIG_FILE, backupPath);
  }
}

/**
 * 读取完整配置对象
 */
function getConfig() {
  const raw = fs.readFileSync(CONFIG_FILE, 'utf-8');
  return JSON.parse(raw);
}

/**
 * 保存完整配置对象（内部使用，带锁和备份）
 * 写入失败时抛出语义化错误，便于上层（路由）转化为友好提示
 */
function _saveConfig(configObj) {
  // 写入前预检：明确捕获权限问题，给出可操作的修复指引
  // 背景：宿主机 root 用户调试时（mv/cp）会污染 bind mount 文件 owner，
  //       导致容器内 node(uid=1000) 写入失败 EACCES
  try {
    fs.accessSync(CONFIG_FILE, fs.constants.W_OK);
  } catch (accessErr) {
    if (accessErr && accessErr.code === 'EACCES') {
      const hint = `配置文件无写权限：${CONFIG_FILE}。`
        + ` 请在宿主机执行：chown 1000:1000 <bind mount 路径>/agents.json`
        + `（如 /usrdata/faq-v2/data/config/agents.json）`;
      const err = new Error(hint);
      err.code = 'EACCES_CONFIG';
      err.path = CONFIG_FILE;
      throw err;
    }
    // 其他错误（如文件不存在）走正常写入分支让 fs.writeFileSync 报告
  }

  acquireLock();
  try {
    backupConfig();
    fs.writeFileSync(CONFIG_FILE, JSON.stringify(configObj, null, 2) + '\n', 'utf-8');
  } finally {
    releaseLock();
  }
  // 双向同步：把 agents.json 中的 model/thinking/timeout 写回 openclaw.json
  // 让 OpenClaw Control UI 显示的 agent 默认值与 FAQ-V2 设置 UI 一致
  // 此操作失败不影响主流程（仅打印 warn）
  try {
    _syncToOpenclawJson(configObj.agents || []);
  } catch (syncErr) {
    console.warn(`[configManager] 同步 openclaw.json 失败（不影响主流程）: ${syncErr.message}`);
  }
}

/**
 * 把 agents.json 的 model/thinking/timeout 同步到 openclaw.json
 * 仅修改 OpenClaw 已有的 agents.list[]；不增加/删除条目（避免破坏其他 agent）
 *
 * @param {Array} agents - FAQ-V2 自有的 agents 数组（来自 agents.json）
 */
function _syncToOpenclawJson(agents) {
  if (!agents || agents.length === 0) return;
  if (!fs.existsSync(OPENCLAW_JSON)) {
    // 容器外 / 测试环境无 openclaw.json，静默跳过
    return;
  }
  let oc;
  try {
    oc = JSON.parse(fs.readFileSync(OPENCLAW_JSON, 'utf-8'));
  } catch (e) {
    throw new Error(`openclaw.json 解析失败: ${e.message}`);
  }
  if (!oc.agents || !Array.isArray(oc.agents.list)) {
    // schema 不符（也可能是旧版结构），保险起见跳过
    return;
  }
  let touched = 0;
  for (const a of agents) {
    const idx = oc.agents.list.findIndex(x => x.id === a.id);
    if (idx === -1) continue;
    const target = oc.agents.list[idx];
    if (a.model && target.model !== a.model) {
      target.model = a.model;
      touched++;
    }
    if (a.thinking && target.thinkingDefault !== a.thinking) {
      target.thinkingDefault = a.thinking;
      touched++;
    }
    if (a.timeout && target.timeoutSecondsDefault !== a.timeout) {
      // 注意: timeoutSecondsDefault 不是所有 OpenClaw schema 版本都接受为 agents.list[] 下的字段
      // 旧版/严格 schema 会报 "agents.list.0: Invalid input" 导致 Gateway 启动失败
      // 仅当 target 本身已存在该字段时才更新（说明 schema 接受），否则跳过避免破坏现有 agent 条目
      if (Object.prototype.hasOwnProperty.call(target, 'timeoutSecondsDefault')) {
        target.timeoutSecondsDefault = a.timeout;
        touched++;
      }
    }
  }
  if (touched === 0) return;
  // 写入前先备份；写入后调用 openclaw config validate 自检；失败则回滚
  const backup = fs.readFileSync(OPENCLAW_JSON, 'utf-8');
  fs.writeFileSync(OPENCLAW_JSON, JSON.stringify(oc, null, 2) + '\n', 'utf-8');
  try {
    require('child_process').execSync('openclaw config validate', {
      stdio: 'pipe',
      encoding: 'utf-8',
      timeout: 5000
    });
    console.log(`[configManager] openclaw.json 已同步 (${touched} 字段, schema valid)`);
  } catch (e) {
    // schema 校验失败 → 立即回滚，避免容器重启时 Gateway 启动失败
    fs.writeFileSync(OPENCLAW_JSON, backup, 'utf-8');
    const stderr = e.stderr ? e.stderr.toString().slice(0, 200) : e.message.slice(0, 200);
    throw new Error(`openclaw.json schema 校验失败，已回滚: ${stderr}`);
  }
}

/**
 * 返回 agents 数组
 */
function getAgents() {
  const cfg = getConfig();
  return cfg.agents || [];
}

/**
 * 按 ID 获取单个 Agent
 * 兜底逻辑：若 saveAgents 去重失效（直接写文件），同 id 多条时优先返回 default=true 的那条
 */
function getAgent(id) {
  if (!id) throw new Error('Agent id 不能为空');
  const agents = getAgents();
  const matches = agents.filter(a => a.id === id);
  if (matches.length === 0) return null;
  if (matches.length === 1) return matches[0];
  // 同 id 多条时（数据异常），优先返回 default=true，否则取第一个
  return matches.find(a => a.default === true) || matches[0];
}

/**
 * 返回 default:true 的 Agent（如果没有则返回第一个）
 */
function getDefaultAgent() {
  const agents = getAgents();
  if (agents.length === 0) return null;
  return agents.find(a => a.default === true) || agents[0];
}

/**
 * 保存完整 agents 数组（保留其他配置字段不变）
 */
function saveAgents(agents) {
  if (!Array.isArray(agents) || agents.length === 0) {
    throw new Error('agents 数组不能为空');
  }
  // R: id 唯一性保护（防止两个 agent 撞 id 导致 .find() 永远命中第一条）
  const seen = new Set();
  const dups = [];
  for (const a of agents) {
    if (!a || !a.id) throw new Error('Agent 必须包含有效的 id');
    if (seen.has(a.id)) dups.push(a.id);
    seen.add(a.id);
  }
  if (dups.length > 0) {
    throw new Error(`Agent id 重复: ${[...new Set(dups)].join(', ')}。同 id 不允许多条配置`);
  }
  // default=true 至多一个（多个 default 时，让 getDefaultAgent 行为不可预期）
  const defaultCount = agents.filter(a => a.default === true).length;
  if (defaultCount > 1) {
    throw new Error(`只能设置一个默认 Agent，当前有 ${defaultCount} 个 default=true`);
  }
  // R: 每个 agent.id 必须在 OpenClaw agents.list[] 中注册
  // 否则 openclaw CLI 报 "Unknown agent id"，导致 sessions tail 等命令全部失败
  const registered = _getRegisteredOpenClawAgentIds();
  if (registered !== null) {
    const unknown = agents.map(a => a.id).filter(id => !registered.includes(id));
    if (unknown.length > 0) {
      throw new Error(
        `Agent id 必须在 OpenClaw agents.list[] 中注册。未注册 id: ${unknown.join(', ')}。` +
        `已注册 id: ${registered.join(', ') || '(空)'}。` +
        `若要新增 agent，需先在 openclaw.json 中注册同名 agent；FAQ-V2 不支持运行时为 OpenClaw 添加 agent。`
      );
    }
  }
  const cfg = getConfig();
  cfg.agents = agents;
  _saveConfig(cfg);
}

/**
 * 读取 OpenClaw agents.list[] 中已注册的 agent id 列表
 * @returns {string[]|null} 注册的 id 列表；openclaw.json 不存在时返回 null（跳过校验）
 */
function _getRegisteredOpenClawAgentIds() {
  try {
    if (!fs.existsSync(OPENCLAW_JSON)) return null;
    const raw = fs.readFileSync(OPENCLAW_JSON, 'utf8');
    const data = JSON.parse(raw);
    const list = data && data.agents && Array.isArray(data.agents.list) ? data.agents.list : [];
    return list.map(a => a && a.id).filter(Boolean);
  } catch (err) {
    console.warn(`[configManager] 读取 openclaw.json 失败，跳过 agent id 注册校验: ${err.message}`);
    return null;
  }
}

/**
 * 添加一个 Agent（自动去重 id，带 schema 验证）
 */
function addAgent(agent) {
  if (!agent || !agent.id) {
    throw new Error('Agent 必须包含有效的 id');
  }

  // Schema 验证
  const validationErrors = validateAgentConfig(agent);
  if (validationErrors.length > 0) {
    throw new Error(`Agent 配置验证失败: ${validationErrors.join('; ')}`);
  }

  const cfg = getConfig();
  const agents = cfg.agents || [];
  // 去重：如果已存在相同 id 则抛出错误
  if (agents.some(a => a.id === agent.id)) {
    throw new Error(`Agent id "${agent.id}" 已存在`);
  }
  // R: agent.id 必须在 OpenClaw agents.list[] 中注册
  const registered = _getRegisteredOpenClawAgentIds();
  if (registered !== null && !registered.includes(agent.id)) {
    throw new Error(
      `Agent id "${agent.id}" 未在 OpenClaw agents.list[] 中注册。` +
      `已注册 id: ${registered.join(', ') || '(空)'}。` +
      `若要新增 agent，需先在 openclaw.json 中注册同名 agent；FAQ-V2 不支持运行时为 OpenClaw 添加 agent。`
    );
  }
  agents.push(agent);
  cfg.agents = agents;
  _saveConfig(cfg);
  return agent;
}

/**
 * 更新指定 Agent 的字段（带 schema 验证）
 */
function updateAgent(id, data) {
  if (!id) throw new Error('Agent id 不能为空');
  const cfg = getConfig();
  const agents = cfg.agents || [];
  const index = agents.findIndex(a => a.id === id);
  if (index === -1) {
    throw new Error(`Agent "${id}" 不存在`);
  }
  // 合并字段，不允许修改 id
  const merged = { ...agents[index], ...data, id };

  // Schema 验证
  const validationErrors = validateAgentConfig(merged);
  if (validationErrors.length > 0) {
    throw new Error(`Agent 配置验证失败: ${validationErrors.join('; ')}`);
  }

  agents[index] = merged;
  cfg.agents = agents;
  _saveConfig(cfg);
  return agents[index];
}

/**
 * 删除指定 Agent（不允许删除最后一个）
 */
function deleteAgent(id) {
  if (!id) throw new Error('Agent id 不能为空');
  const cfg = getConfig();
  const agents = cfg.agents || [];
  if (agents.length <= 1) {
    throw new Error('不允许删除最后一个 Agent');
  }
  const index = agents.findIndex(a => a.id === id);
  if (index === -1) {
    throw new Error(`Agent "${id}" 不存在`);
  }
  agents.splice(index, 1);
  cfg.agents = agents;
  _saveConfig(cfg);
}

/**
 * 返回 skillName
 */
function getSkillName() {
  const cfg = getConfig();
  return cfg.skillName || '';
}

/**
 * 返回 dataDir
 */
function getDataDir() {
  const cfg = getConfig();
  return cfg.dataDir || '';
}

module.exports = {
  getConfig,
  getAgents,
  getAgent,
  getDefaultAgent,
  saveAgents,
  addAgent,
  updateAgent,
  deleteAgent,
  getSkillName,
  getDataDir,
  validateAgentConfig
};
