'use strict';

const express = require('express');
const path = require('path');
const fs = require('fs');
const readline = require('readline');
const fileManager = require('../../services/fileManager');
const { validateTaskId } = require('../../middleware/validate');
const trajectoryWatcher = require('../../services/trajectoryWatcher');
const log = require('../../utils/logger').createLogger('tasks:stream');

const router = express.Router();

const TRAJECTORY_BASE_DIR = process.env.OPENCLAW_AGENTS_DIR
  || (process.env.HOME ? path.join(process.env.HOME, '.openclaw', 'agents') : '/home/node/.openclaw/agents');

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

    const sessionsDir = path.join(TRAJECTORY_BASE_DIR, meta.agentId || 'faq-analysis-v2', 'sessions');

    let unsubscribe = null;
    let retryTimer = null;
    let subscribed = false;

    // 尝试订阅 trajectory 文件；首次未找到时自动重试，直到连接关闭或找到文件
    const attemptSubscribe = () => {
      if (subscribed) return;
      const trajectoryPath = trajectoryWatcher.findTrajectoryBySessionKey(sessionsDir, meta.sessionKey);
      if (trajectoryPath && typeof trajectoryWatcher.subscribe === 'function') {
        subscribed = true;
        unsubscribe = trajectoryWatcher.subscribe(trajectoryPath, (event) => {
          sendEvent('trajectory', event);
        });
        sendEvent('subscribed', { trajectoryPath });
      } else {
        // 文件尚未生成，3 秒后重试（OpenClaw 可能延迟 60-90 秒创建 trajectory.jsonl）
        retryTimer = setTimeout(attemptSubscribe, 3000);
      }
    };
    attemptSubscribe();

    const heartbeat = setInterval(() => {
      try { res.write(': heartbeat\n\n'); } catch (_) { /* ignore */ }
    }, 15000);

    req.on('close', () => {
      clearInterval(heartbeat);
      if (retryTimer) clearTimeout(retryTimer);
      if (typeof unsubscribe === 'function') {
        try { unsubscribe(); } catch (_) { /* ignore */ }
      }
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

    const sessionsDir = path.join(TRAJECTORY_BASE_DIR, meta.agentId || 'faq-analysis-v2', 'sessions');
    const trajectoryPath = trajectoryWatcher.findTrajectoryBySessionKey(sessionsDir, meta.sessionKey);

    if (!trajectoryPath) {
      return res.json({
        success: true,
        taskId,
        sessionKey: meta.sessionKey,
        events: [],
        eventCount: 0,
        message: 'trajectory 文件尚未生成（agent 可能仍在初始化）'
      });
    }

    const full = req.query && req.query.full === '1';
    const limit = parseInt(req.query && req.query.limit) || (full ? Infinity : 500);

    // 逐行读取 trajectory 文件，避免大文件全量加载到内存
    const events = [];
    const fileStream = fs.createReadStream(trajectoryPath, { encoding: 'utf8' });
    const rl = readline.createInterface({ input: fileStream, crlfDelay: Infinity });
    for await (const line of rl) {
      if (!line || !line.trim()) continue;
      try {
        events.push(JSON.parse(line));
      } catch (_) {
        // 容错：跳过不能解析的行
      }
    }

    const tail = events.length > limit ? events.slice(-limit) : events;
    const summary = trajectoryWatcher.summarizeFile(trajectoryPath);

    res.json({
      success: true,
      taskId,
      sessionKey: meta.sessionKey,
      trajectoryPath,
      eventCount: events.length,
      returnedCount: tail.length,
      truncated: events.length > tail.length,
      terminal: summary.terminal,
      events: tail
    });
  } catch (err) {
    log.error('Get trajectory error:', err);
    res.status(500).json({ success: false, error: 'Failed to read trajectory: ' + err.message });
  }
});

module.exports = router;
