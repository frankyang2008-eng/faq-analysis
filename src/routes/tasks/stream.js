'use strict';

const express = require('express');
const fs = require('fs');
const fileManager = require('../../services/fileManager');
const { validateTaskId } = require('../../middleware/validate');
const sqliteReader = require('../../services/sqliteReader');
const sessionStore = require('../../services/sessionStore');
const { getEngine } = require('../../services/agentEngine');
const log = require('../../utils/logger').createLogger('tasks:stream');

const router = express.Router();

// beta.2：会话不再落 trajectory.jsonl，全部存 SQLite（openclaw-agent.sqlite）
//   - 历史详情（/trajectory）读 transcript_events
//   - 实时流（/stream）同样读 transcript_events：gateway 驱动的运行期会话把实时
//     事件增量追加到 transcript_events，而 trajectory_runtime_events 对 gateway 会话恒空。
//     终态信号取自 FAQ 侧 meta（session_entries.status 在 beta.2 下不翻转、恒为 running）。
const POLL_INTERVAL_MS = 2500;
const RESOLVE_RETRY_MS = 3000;

function makeQuery(dbPath) {
  return (sql, params) => sqliteReader.queryReadOnly(dbPath, sql, params);
}

/**
 * 用 FAQ 任务 meta 判定「运行是否结束」。
 * 不依赖 session SQLite 的 status（beta.2 下恒为 running）。
 * @param {object|null} meta
 * @returns {{category:string, reason:string}|null} 终态或 null（仍运行中）
 */
function metaToTerminal(meta) {
  if (!meta) return null;
  if (meta.status === 'completed') {
    return { category: 'success', reason: 'meta.status=completed' };
  }
  // no-auto-fail：CLI 已退出但 status 仍 analyzing —— 用运行终止诊断字段判定
  if (meta.runtimeFailed || meta.runtimeFailedAt || meta.runtimeExitedAt) {
    return { category: meta.failCategory || 'runtime-failed', reason: meta.failReason || 'runtime exited' };
  }
  // 产物不齐：completedAt 已写但带 failCategory（status 仍 analyzing）
  if (meta.completedAt) {
    return meta.failCategory
      ? { category: meta.failCategory, reason: meta.failReason || 'incomplete output' }
      : { category: 'success', reason: 'meta.completedAt' };
  }
  if (meta.status === 'failed') {
    return { category: 'failed', reason: 'meta.status=failed' };
  }
  return null;
}

/**
 * 单次实时轮询：读 transcript_events 增量事件 + 用 meta 判终态（隔离 IO，便于单测）。
 * 判为终态时再冲刷一次尾部，避免漏掉运行结束瞬间刚落库的最后事件。
 *
 * @param {object} opts
 * @param {(cursor:object|null)=>Promise<{events:object[],cursor:object|null}>} opts.readEvents
 * @param {object|null} [opts.cursor] - seq 游标
 * @param {()=>Promise<object|null>} opts.getMeta - 读取 FAQ 任务 meta
 * @returns {Promise<{events:object[], cursor:object|null, terminal:object|null, done:boolean}>}
 */
async function pollTranscriptOnce({ readEvents, cursor = null, getMeta } = {}) {
  const first = await readEvents(cursor);
  let events = (first && first.events) || [];
  let nextCursor = first && first.cursor != null ? first.cursor : cursor;

  const meta = getMeta ? await getMeta() : null;
  const terminal = metaToTerminal(meta);

  if (terminal) {
    const tail = await readEvents(nextCursor);
    if (tail && tail.events && tail.events.length) {
      events = events.concat(tail.events);
      nextCursor = tail.cursor != null ? tail.cursor : nextCursor;
    }
    return { events, cursor: nextCursor, terminal, done: true };
  }
  return { events, cursor: nextCursor, terminal: null, done: false };
}

router.get('/:taskId/stream', validateTaskId, async (req, res) => {
  if (req.query && req.query.apiKey) {
    delete req.query.apiKey;
  }
  try {
    const { taskId } = req.params;
    const meta = await fileManager.getMeta(taskId);
    if (!meta) return res.status(404).json({ error: '任务不存在' });
    if (!meta.sessionKey) {
      return res.status(400).json({ error: '任务尚未触发分析（无 sessionKey）' });
    }

    res.setHeader('Content-Type', 'text/event-stream');
    res.setHeader('Cache-Control', 'no-cache');
    res.setHeader('Connection', 'keep-alive');
    res.setHeader('X-Accel-Buffering', 'no');
    res.flushHeaders && res.flushHeaders();

    const sendEvent = (eventName, data) => {
      try {
        if (eventName) res.write(`event: ${eventName}\n`);
        res.write(`data: ${JSON.stringify(data)}\n\n`);
      } catch (_) { /* 连接已断开 */ }
    };

    sendEvent('connected', { taskId, sessionKey: meta.sessionKey, status: meta.status });

    // pi/dsh 引擎不走 SQLite：直接轮询各自 jsonl 转写文件增量推送
    if (['pi', 'dsh'].includes(meta.engine || 'openclaw')) {
      const inspector = getEngine(meta.engine).getSessionInspector();
      const taskDir = fileManager.getTaskDir(taskId);
      let sent = 0;
      let piClosed = false;
      let piTimer = null;
      const poll = async () => {
        if (piClosed) return;
        try {
          const { sessionId, events } = await inspector.getTranscript(meta.sessionKey, taskDir);
          if (sessionId && sent === 0) sendEvent('subscribed', { sessionId, source: meta.engine === 'dsh' ? 'dsh-jsonl' : 'pi-jsonl' });
          for (const evt of events.slice(sent)) sendEvent('trajectory', evt);
          sent = events.length;
          const fresh = await fileManager.getMeta(taskId);
          if (fresh && (fresh.status === 'completed' || fresh.status === 'failed' || fresh.status === 'aborted')) {
            sendEvent('terminal', { status: fresh.status });
            return res.end();
          }
        } catch (e) {
          log.warn({ taskId, err: e.message }, 'jsonl 转写轮询失败，稍后重试');
        }
        if (!piClosed) piTimer = setTimeout(poll, POLL_INTERVAL_MS);
      };
      poll();

      const piHeartbeat = setInterval(() => {
        try { res.write(': heartbeat\n\n'); } catch (_) { /* ignore */ }
      }, 15000);

      req.on('close', () => {
        piClosed = true;
        clearInterval(piHeartbeat);
        if (piTimer) clearTimeout(piTimer);
      });
      return;
    }

    const agentId = meta.agentId || 'faq-analysis-v2';
    const dbPath = sessionStore.resolveDbPath(agentId);
    const fullSessionKey = `agent:${agentId}:${meta.sessionKey}`;

    let closed = false;
    let pollTimer = null;
    let retryTimer = null;
    let cursor = null;
    let sessionId = null;

    const scheduleNext = (fn, ms) => {
      if (closed) return;
      return setTimeout(fn, ms);
    };

    // 单次轮询：读 transcript_events 增量事件 → 推送 → 用 meta 判终态
    const pollOnce = async () => {
      if (closed) return;
      try {
        const result = await pollTranscriptOnce({
          cursor,
          readEvents: (c) => sqliteReader.readTranscriptEvents(dbPath, sessionId, c),
          getMeta: () => fileManager.getMeta(taskId)
        });
        cursor = result.cursor;
        for (const evt of result.events) {
          sendEvent('trajectory', evt);
        }
        if (result.done) {
          sendEvent('terminal', result.terminal || { category: 'unknown', reason: 'ended' });
          return; // 终态后停止轮询（连接由前端或心跳超时收尾）
        }
      } catch (e) {
        log.warn({ taskId, err: e.message }, 'transcript 轮询失败，稍后重试');
      }
      pollTimer = scheduleNext(pollOnce, POLL_INTERVAL_MS);
    };

    // 会话库/ session_id 可能延迟生成：解析成功前定时重试
    const attemptResolve = async () => {
      if (closed) return;
      try {
        if (fs.existsSync(dbPath)) {
          sessionId = await sessionStore.resolveSessionId(fullSessionKey, { query: makeQuery(dbPath) });
        }
      } catch (e) {
        log.warn({ taskId, err: e.message }, 'session_id 解析失败');
      }
      if (sessionId) {
        sendEvent('subscribed', { sessionId, source: 'sqlite-runtime' });
        pollOnce();
      } else {
        retryTimer = scheduleNext(attemptResolve, RESOLVE_RETRY_MS);
      }
    };
    attemptResolve();

    const heartbeat = setInterval(() => {
      try { res.write(': heartbeat\n\n'); } catch (_) { /* ignore */ }
    }, 15000);

    req.on('close', () => {
      closed = true;
      clearInterval(heartbeat);
      if (pollTimer) clearTimeout(pollTimer);
      if (retryTimer) clearTimeout(retryTimer);
    });
  } catch (err) {
    log.error('SSE stream error:', err);
    try { res.status(500).end(); } catch (_) { /* ignore */ }
  }
});

router.get('/:taskId/trajectory', validateTaskId, async (req, res) => {
  try {
    const { taskId } = req.params;
    const meta = await fileManager.getMeta(taskId);
    if (!meta) return res.status(404).json({ error: '任务不存在' });
    if (!meta.sessionKey) {
      return res.status(400).json({ error: '任务尚未触发分析（无 sessionKey），无 trajectory' });
    }

    // pi/dsh 引擎：不走 openclaw sqlite 会话库，直接读各自 JSONL 转写
    if (['pi', 'dsh'].includes(meta.engine || 'openclaw')) {
      const inspector = getEngine(meta.engine).getSessionInspector();
      const taskDir = fileManager.getTaskDir(taskId);
      const { sessionId, events } = await inspector.getTranscript(meta.sessionKey, taskDir);
      const full = req.query && req.query.full === '1';
      const limit = parseInt(req.query && req.query.limit) || (full ? Infinity : 500);
      const tail = events.length > limit ? events.slice(-limit) : events;
      return res.json({
        success: true,
        taskId,
        sessionKey: meta.sessionKey,
        sessionId,
        engine: meta.engine,
        eventCount: events.length,
        returnedCount: tail.length,
        truncated: events.length > tail.length,
        events: tail,
        ...(events.length === 0 ? { message: '会话库尚未生成（agent 可能仍在初始化）' } : {})
      });
    }

    const agentId = meta.agentId || 'faq-analysis-v2';
    const dbPath = sessionStore.resolveDbPath(agentId);
    const fullSessionKey = `agent:${agentId}:${meta.sessionKey}`;

    if (!fs.existsSync(dbPath)) {
      return res.json({
        success: true,
        taskId,
        sessionKey: meta.sessionKey,
        events: [],
        eventCount: 0,
        message: '会话库尚未生成（agent 可能仍在初始化）'
      });
    }

    const { sessionId, events } = await sessionStore.getTranscript(fullSessionKey, {
      query: makeQuery(dbPath),
      readTranscript: (sid) => sqliteReader.readTranscriptEvents(dbPath, sid)
    });

    if (!sessionId) {
      return res.json({
        success: true,
        taskId,
        sessionKey: meta.sessionKey,
        events: [],
        eventCount: 0,
        message: '未找到对应会话（session_id 无法解析，可能已被清理）'
      });
    }

    const full = req.query && req.query.full === '1';
    const limit = parseInt(req.query && req.query.limit) || (full ? Infinity : 500);
    const tail = events.length > limit ? events.slice(-limit) : events;

    res.json({
      success: true,
      taskId,
      sessionKey: meta.sessionKey,
      sessionId,
      eventCount: events.length,
      returnedCount: tail.length,
      truncated: events.length > tail.length,
      events: tail
    });
  } catch (err) {
    log.error('Get trajectory error:', err);
    res.status(500).json({ success: false, error: 'Failed to read trajectory: ' + err.message });
  }
});

module.exports = router;
module.exports.pollTranscriptOnce = pollTranscriptOnce;
module.exports.metaToTerminal = metaToTerminal;
