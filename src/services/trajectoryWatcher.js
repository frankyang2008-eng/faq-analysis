'use strict';

const log = require('../utils/logger').createLogger('trajectoryWatcher');

/**
 * TrajectoryWatcher — 旁路消费 OpenClaw trajectory.jsonl 事件流
 *
 * 设计目标：
 *   把 FAQ-V2 对 OpenClaw 的"黑盒 CLI + 文件存在判定"模式升级为
 *   "CLI + 事件流消费"，让应用层真正消费 OpenClaw 的内部决策
 *   （session.ended.status / terminalError / model.completed.stopReason 等）。
 *
 * 接入策略：
 *   - 旁路只读：watcher 只读取 trajectory.jsonl，不写入；不影响 OpenClaw 行为
 *   - 灰度开关：通过 ENABLE_TRAJECTORY_WATCHER 环境变量控制
 *   - 失败回退：watcher 自身错误时静默退化，主流程仍走 fileManager 文件轮询
 *
 * 事件契约（仅消费稳定字段）：
 *   - session.ended.data.status: "success" | "error" | "interrupted"
 *   - session.ended.data.terminalError: "non_deliverable_terminal_turn" | null
 *   - session.ended.data.aborted / timedOut / idleTimedOut（用于细分失败原因）
 *   - model.completed.data.messagesSnapshot[-1].stopReason: "length" 等（辅助分类）
 *
 * 注意：
 *   - 一个 trajectory 文件可能包含多次 attempt（重试），
 *     watcher 关注"最后一条 session.ended"作为最终状态判定
 *   - sessionKey 形如 agent:<agentId>:<channel>:<taskId>:<timestamp>
 */

const fs = require('fs');
const path = require('path');
const { EventEmitter } = require('events');
const readline = require('readline');

const LOG_PREFIX = '[TrajectoryWatcher]';

// 单 watcher 的最大监听时长（毫秒）：30 分钟，超时强制 close 防止泄漏
const DEFAULT_MAX_WATCH_MS = 30 * 60 * 1000;

// 文件未出现时的等待策略：每 1 秒轮询一次，最多等 60 秒
const FILE_APPEAR_RETRY_INTERVAL_MS = 1000;
const FILE_APPEAR_MAX_WAIT_MS = 60 * 1000;

// 文件追加（tail）的轮询间隔
const TAIL_POLL_INTERVAL_MS = 500;

/**
 * 把 session.ended 的 data 翻译成业务可用的失败分类
 * 返回 { category, reason }
 *   category: 'success' | 'length-truncated' | 'aborted' | 'timeout' | 'non-deliverable' | 'unknown-error' | 'interrupted'
 *   reason:   人类可读的简短描述
 */
function classifyTerminal(data, lastStopReason) {
  if (!data) return { category: 'unknown-error', reason: 'missing event data' };
  if (data.status === 'success') return { category: 'success', reason: 'session ended successfully' };
  if (data.status === 'interrupted') return { category: 'interrupted', reason: 'session interrupted' };

  // status === 'error'
  if (data.aborted || data.externalAbort) return { category: 'aborted', reason: '会话被中止' };
  if (data.timedOut || data.idleTimedOut) return { category: 'timeout', reason: '会话超时' };

  if (lastStopReason === 'length') {
    return { category: 'length-truncated', reason: '模型输出被 length 截断（thinking 过长 / maxTokens 不足）' };
  }
  if (data.terminalError === 'non_deliverable_terminal_turn') {
    return { category: 'non-deliverable', reason: 'agent 终止时无可交付内容（assistantTexts 为空）' };
  }
  return { category: 'unknown-error', reason: data.terminalError || 'unknown error' };
}

/**
 * 组装 terminal 事件的 emit 载荷（从 watch#processChunk 抽取，便于单测）
 * @param {object} cls - classifyTerminal 返回的 { category, reason }
 * @param {object} evt - session.ended 原始事件
 * @param {string|null} stopReason - 暂存的最近 model.completed stopReason
 * @returns {object} terminal 载荷
 */
function buildTerminalEmitPayload(cls, evt, stopReason) {
  return {
    category: cls.category,
    reason: cls.reason,
    sessionKey: evt.sessionKey || null,
    sessionId: evt.sessionId || null,
    stopReason: stopReason,
    raw: evt
  };
}

/**
 * 纯函数：解析一段 trajectory chunk 文本，返回待 emit 的事件与终态载荷
 * 从 watch#processChunk 抽取，消除 watch 的解析职责，使其可独立单测。
 *
 * 跨 chunk 状态通过 ctx 传入并返回更新后的 ctx：
 *   - pendingLastStopReason: 最近一次 model.completed 的 stopReason
 *   - lastEmittedTerminalTs: 已发出 terminal 事件的最大 ts（防重复）
 *
 * @param {string} chunkText - 一段（可能多行）trajectory 文本
 * @param {object} ctx - { pendingLastStopReason, lastEmittedTerminalTs }
 * @returns {{events:Array, modelCompleted:Array, sessionEnded:Array, terminals:Array, ctx:object}}
 */
function parseChunk(chunkText, ctx = {}) {
  let pendingLastStopReason = ctx.pendingLastStopReason || null;
  let lastEmittedTerminalTs = ctx.lastEmittedTerminalTs || null;
  const events = [];
  const modelCompleted = [];
  const sessionEnded = [];
  const terminals = [];

  const lines = (chunkText || '').split('\n');
  for (const line of lines) {
    const evt = safeParseLine(line);
    if (!evt || !evt.type) continue;

    events.push(evt);

    if (evt.type === 'model.completed') {
      const sr = extractLastStopReason(evt);
      if (sr) pendingLastStopReason = sr;
      modelCompleted.push(evt);
    } else if (evt.type === 'session.ended') {
      sessionEnded.push(evt);
      // 防重复：仅最新 ts 的 session.ended 触发 terminal
      const ts = evt.ts || '';
      if (lastEmittedTerminalTs && ts && ts <= lastEmittedTerminalTs) continue;
      lastEmittedTerminalTs = ts || lastEmittedTerminalTs;
      const cls = classifyTerminal(evt.data, pendingLastStopReason);
      terminals.push(buildTerminalEmitPayload(cls, evt, pendingLastStopReason));
      // 重置：下一次 attempt 会有新的 model.completed
      pendingLastStopReason = null;
    }
  }

  return {
    events,
    modelCompleted,
    sessionEnded,
    terminals,
    ctx: { pendingLastStopReason, lastEmittedTerminalTs }
  };
}

/**
 * 解析 trajectory.jsonl 的一行 JSON
 * 解析失败返回 null（容错：未知字段 / 非 JSON 行 / schema 升级）
 */
function safeParseLine(line) {
  if (!line || !line.trim()) return null;
  try {
    return JSON.parse(line);
  } catch (e) {
    return null;
  }
}

/**
 * 从 model.completed 事件里抽取最后一条 assistant 消息的 stopReason
 * 用于失败原因分类（如 length 截断）
 */
function extractLastStopReason(modelCompletedEvent) {
  try {
    const msgs = modelCompletedEvent?.data?.messagesSnapshot;
    if (!Array.isArray(msgs) || msgs.length === 0) return null;
    // 找到最后一条 assistant
    for (let i = msgs.length - 1; i >= 0; i--) {
      const m = msgs[i];
      if (m && m.role === 'assistant' && m.stopReason) return m.stopReason;
    }
    return null;
  } catch (e) {
    return null;
  }
}

/**
 * 启动一个 watcher
 *
 * @param {Object} options
 * @param {string} options.trajectoryPath - 完整路径
 * @param {string} [options.taskId]        - 仅用于日志标识
 * @param {number} [options.maxWatchMs]    - 最长监听时长，默认 30 分钟
 * @returns {EventEmitter} emitter
 *   事件：
 *     - 'event' (parsedEvent)            每条解析成功的事件
 *     - 'session.ended' (eventData)      session.ended 事件
 *     - 'model.completed' (eventData)    model.completed 事件
 *     - 'terminal' ({ category, reason, raw, sessionKey })
 *                                        最终状态确定时触发（会话结束）
 *     - 'error' (err)                    严重错误（注意：解析失败不算）
 *     - 'close' ({ reason })             watcher 主动关闭
 *
 * watcher 自身提供 .close() 方法，外部可主动停止。
 */
function watch({ trajectoryPath, taskId = '', maxWatchMs = DEFAULT_MAX_WATCH_MS } = {}) {
  if (!trajectoryPath) throw new Error('trajectoryPath 必填');

  const emitter = new EventEmitter();
  let closed = false;
  let lastSize = 0;
  let pollTimer = null;
  let appearTimer = null;
  let safetyTimer = null;
  // 用于失败分类：暂存最近一次 model.completed 中的 stopReason
  let pendingLastStopReason = null;
  // 已发出 terminal 事件的最大 ts，避免重复 emit（trajectory 可能有多次 session.ended）
  let lastEmittedTerminalTs = null;

  const tag = taskId ? `[task=${taskId}]` : '';

  function close(reason = 'manual') {
    if (closed) return;
    closed = true;
    if (pollTimer) clearInterval(pollTimer);
    if (appearTimer) clearInterval(appearTimer);
    if (safetyTimer) clearTimeout(safetyTimer);
    pollTimer = appearTimer = safetyTimer = null;
    emitter.emit('close', { reason });
  }

  // 安全网：超过最大监听时长强制关闭
  safetyTimer = setTimeout(() => {
    if (!closed) {
      log.warn(`${LOG_PREFIX} ${tag} 超过最长监听时长 ${maxWatchMs}ms，强制关闭`);
      close('max-watch-timeout');
    }
  }, maxWatchMs);

  function processChunk(chunkText) {
    // 委托纯函数 parseChunk 解析，watch 只负责 emit（编排职责单一）
    const result = parseChunk(chunkText, { pendingLastStopReason, lastEmittedTerminalTs });
    // 回填跨 chunk 状态
    pendingLastStopReason = result.ctx.pendingLastStopReason;
    lastEmittedTerminalTs = result.ctx.lastEmittedTerminalTs;

    for (const evt of result.events) emitter.emit('event', evt);
    for (const evt of result.modelCompleted) emitter.emit('model.completed', evt);
    for (const evt of result.sessionEnded) emitter.emit('session.ended', evt);
    for (const terminal of result.terminals) emitter.emit('terminal', terminal);
  }

  function startTailing() {
    pollTimer = setInterval(() => {
      if (closed) return;
      let stat;
      try {
        stat = fs.statSync(trajectoryPath);
      } catch (e) {
        return; // 文件被删除或暂时不可读，继续等
      }
      if (stat.size === lastSize) return;
      if (stat.size < lastSize) {
        // 文件被截断/重建，从头读
        lastSize = 0;
      }
      const start = lastSize;
      const end = stat.size;
      try {
        const fd = fs.openSync(trajectoryPath, 'r');
        const len = end - start;
        const buf = Buffer.alloc(len);
        fs.readSync(fd, buf, 0, len, start);
        fs.closeSync(fd);
        lastSize = end;
        processChunk(buf.toString('utf8'));
      } catch (e) {
        // 文件被并发写入，下次重试
      }
    }, TAIL_POLL_INTERVAL_MS);
  }

  // 文件可能晚于 watcher 启动出现：先轮询等待，再开始 tail
  function waitForFile() {
    const startedAt = Date.now();
    appearTimer = setInterval(() => {
      if (closed) {
        clearInterval(appearTimer);
        return;
      }
      if (fs.existsSync(trajectoryPath)) {
        clearInterval(appearTimer);
        appearTimer = null;
        // 如果文件已经较大（agent 重启场景），先把当前内容跑一遍
        try {
          const stat = fs.statSync(trajectoryPath);
          if (stat.size > 0) {
            const data = fs.readFileSync(trajectoryPath, 'utf8');
            lastSize = stat.size;
            processChunk(data);
          }
        } catch (_) {}
        startTailing();
      } else if (Date.now() - startedAt > FILE_APPEAR_MAX_WAIT_MS) {
        clearInterval(appearTimer);
        appearTimer = null;
        emitter.emit('error', new Error(`trajectory 文件 ${FILE_APPEAR_MAX_WAIT_MS}ms 内未出现: ${trajectoryPath}`));
        close('file-not-found');
      }
    }, FILE_APPEAR_RETRY_INTERVAL_MS);
  }

  if (fs.existsSync(trajectoryPath)) {
    // 已存在：启动时立刻消化历史 + 进入 tail
    // 关键：emit 必须推迟到下一个 tick，让 watch() 调用方有机会注册 listener
    // 否则同步 processChunk 会在 .on() 之前完成 emit，listener 收不到任何事件
    setImmediate(() => {
      if (closed) return;
      try {
        const data = fs.readFileSync(trajectoryPath, 'utf8');
        lastSize = Buffer.byteLength(data, 'utf8');
        processChunk(data);
      } catch (e) {
        lastSize = 0;
      }
      startTailing();
    });
  } else {
    waitForFile();
  }

  emitter.close = close;
  return emitter;
}

/**
 * 流式检查文件是否包含目标字符串，命中即停
 * 避免全量 readFileSync 大文件到内存
 * @param {string} filePath - 文件路径
 * @param {string} needle - 要查找的字符串
 * @returns {boolean}
 */
function _fileContains(filePath, needle) {
  const CHUNK_SIZE = 64 * 1024; // 64KB 缓冲区
  let fd;
  try {
    fd = fs.openSync(filePath, 'r');
  } catch (_) {
    return false;
  }
  try {
    const buf = Buffer.alloc(CHUNK_SIZE);
    let leftover = '';
    let bytesRead;
    // 循环读取文件块，命中即返回 true
    while ((bytesRead = fs.readSync(fd, buf, 0, CHUNK_SIZE, null)) > 0) {
      const chunk = leftover + buf.slice(0, bytesRead).toString('utf8');
      if (chunk.includes(needle)) return true;
      // 保留最后一段未以换行结尾的内容，防止跨块截断 needle
      const lastNewline = chunk.lastIndexOf('\n');
      leftover = lastNewline >= 0 ? chunk.slice(lastNewline + 1) : '';
    }
    // 检查文件末尾残留的 leftover
    return leftover.includes(needle);
  } catch (_) {
    return false;
  } finally {
    try { fs.closeSync(fd); } catch (_) {}
  }
}

/**
 * 根据 sessionKey 在指定目录下查找对应的 trajectory.jsonl 文件
 * 优化：流式逐块读取命中即停，避免全量加载大文件到内存
 * @param {string} baseDir - trajectory 根目录
 * @param {string} sessionKey - 会话标识
 * @returns {string|null} 找到的文件路径，未找到返回 null
 */
function findTrajectoryBySessionKey(baseDir, sessionKey) {
  return _findTrajectoryRecursive(baseDir, sessionKey, new Set());
}

/**
 * findTrajectoryBySessionKey 的递归实现，通过 visited Set 检测符号链接循环
 * @param {string} baseDir - trajectory 根目录
 * @param {string} sessionKey - 会话标识
 * @param {Set<string>} visited - 已访问的真实路径集合，防止符号链接循环导致栈溢出
 * @returns {string|null} 找到的文件路径，未找到返回 null
 */
function _findTrajectoryRecursive(baseDir, sessionKey, visited) {
  if (!baseDir || !sessionKey) return null;
  try {
    if (!fs.existsSync(baseDir)) return null;
    // 解析真实路径，检测符号链接循环
    const realBase = fs.realpathSync(baseDir);
    if (visited.has(realBase)) return null; // 已访问过，跳过避免循环
    visited.add(realBase);

    const entries = fs.readdirSync(baseDir, { withFileTypes: true });
    for (const entry of entries) {
      const full = path.join(baseDir, entry.name);
      if (entry.isDirectory()) {
        const nested = _findTrajectoryRecursive(full, sessionKey, visited);
        if (nested) return nested;
      } else if (entry.isFile() && entry.name.endsWith('.jsonl')) {
        if (_fileContains(full, sessionKey)) return full;
      }
    }
  } catch (_) {}
  return null;
}

/**
 * 同步解析整个 trajectory 文件，返回最终终态分类
 * 用于：单元测试、补偿性扫描
 * 不监听后续追加。
 */
function summarizeFile(trajectoryPath) {
  if (!fs.existsSync(trajectoryPath)) {
    return { found: false, terminal: null, eventCount: 0 };
  }
  const text = fs.readFileSync(trajectoryPath, 'utf8');
  const lines = text.split('\n');
  let lastStopReason = null;
  let lastEnded = null;
  let count = 0;
  for (const line of lines) {
    const evt = safeParseLine(line);
    if (!evt || !evt.type) continue;
    count++;
    if (evt.type === 'model.completed') {
      const sr = extractLastStopReason(evt);
      if (sr) lastStopReason = sr;
    } else if (evt.type === 'session.ended') {
      lastEnded = evt;
      // 注意：成功了下次又开新 attempt 的话，pendingLastStopReason 会被新 model.completed 刷新
      lastStopReason = null;
    }
  }
  if (!lastEnded) {
    return { found: true, terminal: null, eventCount: count, reason: 'no session.ended yet' };
  }
  // 注意：summarizeFile 关心"最终一次 session.ended"的状态
  // 但因为我们在 ended 事件后清空 lastStopReason，
  // 这里要重新扫一遍以拿到与最后 session.ended 同 attempt 的 stopReason
  // 简化处理：从尾部往前找最近的 model.completed
  let finalStopReason = null;
  for (let i = lines.length - 1; i >= 0; i--) {
    const evt = safeParseLine(lines[i]);
    if (!evt) continue;
    if (evt.type === 'session.ended') {
      // 已经过 lastEnded，跳过
      if (evt === lastEnded || evt.ts === lastEnded.ts) continue;
      // 在更早 attempt，停止
      break;
    }
    if (evt.type === 'model.completed') {
      const sr = extractLastStopReason(evt);
      if (sr) { finalStopReason = sr; break; }
    }
  }
  const cls = classifyTerminal(lastEnded.data, finalStopReason);
  return {
    found: true,
    terminal: {
      category: cls.category,
      reason: cls.reason,
      stopReason: finalStopReason,
      sessionKey: lastEnded.sessionKey || null,
      sessionId: lastEnded.sessionId || null,
      ts: lastEnded.ts || null,
      raw: lastEnded
    },
    eventCount: count
  };
}

// ===========================================================================
// 共享 watcher 池：让多路 SSE 客户端复用同一个 trajectory 文件 watcher
// 避免每个 SSE 连接都新建一个 watcher，重复 fs.statSync 与解析
// ===========================================================================
const _sharedWatchers = new Map(); // trajectoryPath → { handle, refCount, listeners:Set<fn> }

/**
 * 订阅指定 trajectory 文件的事件流（含历史回放）
 * 多路订阅共享同一个底层 watcher
 *
 * @param {string} trajectoryPath - 完整 trajectory.jsonl 路径
 * @param {Function} onEvent - 事件回调，签名 (parsedEvent) => void
 * @returns {Function} unsubscribe - 取消订阅函数
 */
function subscribe(trajectoryPath, onEvent) {
  if (!trajectoryPath || typeof onEvent !== 'function') {
    return () => {};
  }
  let entry = _sharedWatchers.get(trajectoryPath);
  if (!entry) {
    // 首个订阅者：创建底层 watcher
    const handle = watch({ trajectoryPath, taskId: '' });
    entry = { handle, refCount: 0, listeners: new Set() };
    handle.on('event', (evt) => {
      // 广播给所有当前订阅者
      for (const fn of entry.listeners) {
        try { fn(evt); } catch (_) { /* 单个监听器失败不影响其他 */ }
      }
    });
    handle.on('close', () => {
      _sharedWatchers.delete(trajectoryPath);
    });
    _sharedWatchers.set(trajectoryPath, entry);
  }

  entry.listeners.add(onEvent);
  entry.refCount += 1;

  return function unsubscribe() {
    if (!entry) return;
    entry.listeners.delete(onEvent);
    entry.refCount -= 1;
    if (entry.refCount <= 0) {
      try { entry.handle.close && entry.handle.close('no-subscriber'); } catch (_) {}
      _sharedWatchers.delete(trajectoryPath);
      entry = null;
    }
  };
}

module.exports = {
  watch,
  summarizeFile,
  classifyTerminal,
  extractLastStopReason,
  findTrajectoryBySessionKey,
  subscribe,
  parseChunk,
  buildTerminalEmitPayload,
  // 暴露给测试
  _internal: { safeParseLine, _sharedWatchers }
};
