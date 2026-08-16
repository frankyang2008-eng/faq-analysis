'use strict';

const fs = require('fs');
const fsPromises = require('fs').promises;
const path = require('path');
const log = require('../utils/logger').createLogger('configManager');
const config = require('../utils/config');

const CONFIG_FILE = path.join(config.configDir, 'agents.json');
const lockFile = CONFIG_FILE + '.lock';

const STALE_LOCK_MS = 30000;

// OpenClaw runtime 配置文件（容器内路径）
// 用户在 FAQ-V2 设置 UI 修改 model/thinking 时，必须同步到这个文件
// 否则 OpenClaw Control UI 显示的 agent 默认值仍是旧值
const OPENCLAW_JSON = process.env.OPENCLAW_CONFIG_FILE
  || path.join(process.env.HOME || '/home/node', '.openclaw', 'openclaw.json');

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

  const validEngines = ['openclaw', 'pi', 'dsh'];
  if (agent.engine !== undefined && !validEngines.includes(agent.engine)) {
    errors.push(`Engine must be one of: ${validEngines.join(', ')}`);
  }

  return errors;
}

/**
 * 获取文件锁（异步实现，不阻塞事件循环）
 * 使用 fs.promises.writeFile + 'wx' flag 实现原子性锁获取
 * 锁超过 STALE_LOCK_MS 未释放视为过期，自动清理
 * @param {number} maxWaitMs - 最大等待毫秒数
 */
async function acquireLock(maxWaitMs = 5000) {
  const start = Date.now();
  while (Date.now() - start < maxWaitMs) {
    try {
      await fsPromises.writeFile(lockFile, String(process.pid), { flag: 'wx' });
      return;
    } catch (e) {
      if (e.code !== 'EEXIST') throw e;
      try {
        const stat = await fsPromises.stat(lockFile);
        if (Date.now() - stat.mtimeMs > STALE_LOCK_MS) {
          await fsPromises.unlink(lockFile).catch(() => {});
          continue;
        }
      } catch (_) {}
      await new Promise(r => setTimeout(r, 50));
    }
  }
  throw new Error('Config file lock timeout');
}

/**
 * 释放文件锁
 */
async function releaseLock() {
  try { await fsPromises.unlink(lockFile); } catch (e) {}
}

/**
 * 配置变更前自动备份（异步，不阻塞事件循环）
 */
async function backupConfig() {
  const backupPath = CONFIG_FILE + '.bak';
  try {
    await fsPromises.copyFile(CONFIG_FILE, backupPath);
  } catch (e) {
    if (e.code !== 'ENOENT') throw e; // 源文件不存在（首次写入）是正常，其余抛出
  }
}

/**
 * 读取完整配置对象（带 mtime 缓存，避免频繁磁盘 I/O）
 * 缓存策略：记录文件 mtime，仅当文件变更时重新读取解析
 */
let _configCache = null;
let _configMtime = 0;

function getConfig() {
  const stat = fs.statSync(CONFIG_FILE);
  if (_configCache && stat.mtimeMs === _configMtime) {
    return _configCache;
  }
  const raw = fs.readFileSync(CONFIG_FILE, 'utf-8');
  _configCache = JSON.parse(raw);
  _configMtime = stat.mtimeMs;
  return _configCache;
}

/** 配置写入后使缓存失效，下次 getConfig 重新读取 */
function _invalidateConfigCache() {
  _configCache = null;
  _configMtime = 0;
}

/**
 * 保存完整配置对象（内部使用，带锁和备份）
 * 写入失败时抛出语义化错误，便于上层（路由）转化为友好提示
 */
async function _saveConfig(configObj) {
  try {
    await fsPromises.access(CONFIG_FILE, fs.constants.W_OK);
  } catch (accessErr) {
    if (accessErr && accessErr.code === 'EACCES') {
      const hint = `配置文件无写权限：${CONFIG_FILE}。`
        + ` 请在宿主机执行：chown ${process.getuid()}:${process.getgid()} <bind mount 路径>/agents.json`
        + `（如 /usrdata/faq-v2/data/config/agents.json）`;
      const err = new Error(hint);
      err.code = 'EACCES_CONFIG';
      err.path = CONFIG_FILE;
      throw err;
    }
  }

  await acquireLock();
  try {
    await backupConfig();
    await fsPromises.writeFile(CONFIG_FILE, JSON.stringify(configObj, null, 2) + '\n', 'utf-8');
    // 写入成功后使缓存失效，下次 getConfig 重新读取
    _invalidateConfigCache();
  } finally {
    await releaseLock();
  }
  // 同步 openclaw.json：失败不再吞错，记录 drift 供观测
  // agents.json 始终是 source of truth，已写成功不因同步失败回滚
  const drift = await _syncToOpenclawJson(configObj.agents || []);
  if (drift) {
    log.warn(`[configManager] openclaw.json 同步 drift（agents.json 已更新，需人工核对）: ${drift}`);
  }
}

/**
 * 把 agents.json 的 model/thinking/timeout 同步到 openclaw.json
 * 仅修改 OpenClaw 已有的 agents.list[]；不增加/删除条目（避免破坏其他 agent）
 *
 * 异步实现：读/写用 fsPromises，schema 校验用 promisified exec（带 5s timeout）。
 * 失败不抛错，返回 drift 描述字符串供 _saveConfig 记录；agents.json 已写成功不回滚。
 *
 * @param {Array} agents - FAQ-V2 自有的 agents 数组（来自 agents.json）
 * @returns {Promise<string|null>} drift 描述（同步失败/校验失败时），成功或跳过返回 null
 */
async function _syncToOpenclawJson(agents) {
  if (!agents || agents.length === 0) return null;
  try {
    await fsPromises.access(OPENCLAW_JSON);
  } catch (_) {
    // 容器外 / 测试环境无 openclaw.json，静默跳过
    return null;
  }
  let oc;
  try {
    oc = JSON.parse(await fsPromises.readFile(OPENCLAW_JSON, 'utf-8'));
  } catch (e) {
    return `openclaw.json 解析失败: ${e.message}`;
  }
  if (!oc.agents || !Array.isArray(oc.agents.list)) {
    // schema 不符（也可能是旧版结构），保险起见跳过
    return null;
  }
  let touched = 0;
  for (const a of agents) {
    if (['pi', 'dsh'].includes(a.engine)) continue; // pi/dsh agent 不在 openclaw.json 注册，无需同步
    const idx = oc.agents.list.findIndex(x => x.id === a.id);
    if (idx === -1) continue;
    const target = oc.agents.list[idx];
    if (a.model) {
      const isPlainObject = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);
      if (isPlainObject(target.model)) {
        if (target.model.primary !== a.model) {
          target.model.primary = a.model;
          touched++;
        }
      } else if (target.model !== a.model) {
        target.model = a.model;
        touched++;
      }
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
  if (touched === 0) return null;
  // 写入前先备份；写入后调用 openclaw config validate 自检；失败则回滚
  const backup = await fsPromises.readFile(OPENCLAW_JSON, 'utf-8');
  await fsPromises.writeFile(OPENCLAW_JSON, JSON.stringify(oc, null, 2) + '\n', 'utf-8');
  const { exec } = require('child_process');
  const execAsync = require('util').promisify(exec);
  try {
    await execAsync('openclaw config validate', {
      encoding: 'utf-8',
      timeout: 5000,
      killSignal: 'SIGTERM'
    });
    log.info(`[configManager] openclaw.json 已同步 (${touched} 字段, schema valid)`);
    return null;
  } catch (e) {
    // schema 校验失败 → 立即回滚，避免 Gateway 重启（svc restart openclaw-gateway 或容器重启）时启动失败
    await fsPromises.writeFile(OPENCLAW_JSON, backup, 'utf-8');
    const stderr = e.stderr ? e.stderr.toString().slice(0, 200) : (e.message || '').slice(0, 200);
    return `openclaw.json schema 校验失败，已回滚: ${stderr}`;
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
async function saveAgents(agents) {
  if (!Array.isArray(agents) || agents.length === 0) {
    throw new Error('agents 数组不能为空');
  }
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
  const defaultCount = agents.filter(a => a.default === true).length;
  if (defaultCount > 1) {
    throw new Error(`只能设置一个默认 Agent，当前有 ${defaultCount} 个 default=true`);
  }
  const registered = _getRegisteredOpenClawAgentIds();
  if (registered !== null) {
    const unknown = agents.filter(a => !['pi', 'dsh'].includes(a.engine)).map(a => a.id).filter(id => !registered.includes(id));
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
  await _saveConfig(cfg);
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
    log.warn(`[configManager] 读取 openclaw.json 失败，跳过 agent id 注册校验: ${err.message}`);
    return null;
  }
}

/**
 * 添加一个 Agent（自动去重 id，带 schema 验证）
 */
async function addAgent(agent) {
  if (!agent || !agent.id) {
    throw new Error('Agent 必须包含有效的 id');
  }

  const validationErrors = validateAgentConfig(agent);
  if (validationErrors.length > 0) {
    throw new Error(`Agent 配置验证失败: ${validationErrors.join('; ')}`);
  }

  const cfg = getConfig();
  const agents = cfg.agents || [];
  if (agents.some(a => a.id === agent.id)) {
    throw new Error(`Agent id "${agent.id}" 已存在`);
  }
  const registered = _getRegisteredOpenClawAgentIds();
  if (registered !== null && !['pi', 'dsh'].includes(agent.engine) && !registered.includes(agent.id)) {
    throw new Error(
      `Agent id "${agent.id}" 未在 OpenClaw agents.list[] 中注册。` +
      `已注册 id: ${registered.join(', ') || '(空)'}。` +
      `若要新增 agent，需先在 openclaw.json 中注册同名 agent；FAQ-V2 不支持运行时为 OpenClaw 添加 agent。`
    );
  }
  agents.push(agent);
  cfg.agents = agents;
  await _saveConfig(cfg);
  return agent;
}

/**
 * 更新指定 Agent 的字段（带 schema 验证）
 */
async function updateAgent(id, data) {
  if (!id) throw new Error('Agent id 不能为空');
  const cfg = getConfig();
  const agents = cfg.agents || [];
  const index = agents.findIndex(a => a.id === id);
  if (index === -1) {
    throw new Error(`Agent "${id}" 不存在`);
  }
  const merged = { ...agents[index], ...data, id };

  const validationErrors = validateAgentConfig(merged);
  if (validationErrors.length > 0) {
    throw new Error(`Agent 配置验证失败: ${validationErrors.join('; ')}`);
  }

  agents[index] = merged;
  cfg.agents = agents;
  await _saveConfig(cfg);
  return agents[index];
}

/**
 * 删除指定 Agent（不允许删除最后一个）
 */
async function deleteAgent(id) {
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
  await _saveConfig(cfg);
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
