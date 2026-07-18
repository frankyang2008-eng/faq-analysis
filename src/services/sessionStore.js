'use strict';

const path = require('path');
const { classifyTerminal, extractLastStopReason } = require('./trajectoryWatcher');

// beta.2 每 agent 会话库固定布局：<baseDir>/<agentId>/agent/openclaw-agent.sqlite
const DEFAULT_BASE_DIR = process.env.OPENCLAW_AGENTS_DIR
  || (process.env.HOME ? path.join(process.env.HOME, '.openclaw', 'agents') : '/home/node/.openclaw/agents');

/** 解析某 agent 的 SQLite 会话库绝对路径。 */
function resolveDbPath(agentId, baseDir = DEFAULT_BASE_DIR) {
  return path.join(baseDir, agentId, 'agent', 'openclaw-agent.sqlite');
}

/**
 * 由完整 session_key 解析 session_id。
 * 先查 session_routes（权威路由表），未命中再回落 sessions 表；都无则返回 null。
 * @param {string} fullSessionKey - 形如 agent:<agentId>:<shortKey>
 * @param {object} deps
 * @param {(sql:string, params:Array)=>Promise<Array<object>>} deps.query - 只读查询（注入便于单测）
 * @returns {Promise<string|null>}
 */
async function resolveSessionId(fullSessionKey, { query } = {}) {
  const routeRows = await query(
    'SELECT session_id FROM session_routes WHERE session_key = ? LIMIT 1',
    [fullSessionKey]
  );
  if (routeRows && routeRows[0] && routeRows[0].session_id) return routeRows[0].session_id;

  const sessRows = await query(
    'SELECT session_id FROM sessions WHERE session_key = ? LIMIT 1',
    [fullSessionKey]
  );
  if (sessRows && sessRows[0] && sessRows[0].session_id) return sessRows[0].session_id;

  return null;
}

/**
 * L2 历史详情编排：session_key → session_id → 读 transcript_events。
 * @param {string} fullSessionKey
 * @param {object} deps
 * @param {(sql:string, params:Array)=>Promise<Array<object>>} deps.query - 只读查询
 * @param {(sessionId:string)=>Promise<{events:object[]}>} deps.readTranscript - 历史事件读取器
 * @returns {Promise<{sessionId:string|null, events:object[]}>}
 */
async function getTranscript(fullSessionKey, { query, readTranscript } = {}) {
  const sessionId = await resolveSessionId(fullSessionKey, { query });
  if (!sessionId) return { sessionId: null, events: [] };
  const { events = [] } = await readTranscript(sessionId);
  return { sessionId, events };
}

// session_entries.status → 粗粒度终态回落（M7 空退出歧义：runtime 已被 prune 时）
function statusToTerminal(status) {
  if (status === 'done') {
    return { category: 'success', reason: 'session_entries.status=done', source: 'status-fallback' };
  }
  // failed / killed / timeout / 其他非 running 终态：粗粒度归为 unknown-error
  return { category: 'unknown-error', reason: `session_entries.status=${status}`, source: 'status-fallback' };
}

/**
 * 单次拉取 runtime 事件并判定终态（L3 编排核心，隔离 SQLite）
 *
 * @param {object} opts
 * @param {(cursor:object|null)=>Promise<{events:object[],cursor:object|null}>} opts.readEvents
 *        读取自 (run_id, seq) 游标之后的 runtime 事件（注入，便于单测）
 * @param {object|null} [opts.cursor] - 起始复合游标 { runId, seq }
 * @param {()=>Promise<string>} [opts.getStatus] - 空退出时查询 session_entries.status（M7 消歧）
 * @returns {Promise<{events:object[], cursor:object|null, terminal:object|null, done:boolean}>}
 */
async function pollRuntimeOnce({ readEvents, cursor = null, getStatus } = {}) {
  const { events = [], cursor: nextCursor } = await readEvents(cursor);

  // 无新事件：借 session_entries.status 消解“运行中 / 已 prune / 不存在”三义
  if (events.length === 0) {
    if (getStatus) {
      const status = await getStatus();
      if (status && status !== 'running') {
        return { events: [], cursor: nextCursor != null ? nextCursor : cursor, terminal: statusToTerminal(status), done: true };
      }
    }
    return { events: [], cursor: nextCursor != null ? nextCursor : cursor, terminal: null, done: false };
  }

  // 有新事件：扫描 model.completed 暂存 stopReason，见 session.ended 判定终态
  let pendingStopReason = null;
  let terminal = null;
  for (const evt of events) {
    if (!evt || !evt.type) continue;
    if (evt.type === 'model.completed') {
      const sr = extractLastStopReason(evt);
      if (sr) pendingStopReason = sr;
    } else if (evt.type === 'session.ended') {
      const cls = classifyTerminal(evt.data, pendingStopReason);
      terminal = { category: cls.category, reason: cls.reason, source: 'runtime-event' };
      pendingStopReason = null;
    }
  }

  return { events, cursor: nextCursor != null ? nextCursor : cursor, terminal, done: terminal != null };
}

module.exports = { pollRuntimeOnce, resolveDbPath, resolveSessionId, getTranscript, _internal: { statusToTerminal, DEFAULT_BASE_DIR } };
