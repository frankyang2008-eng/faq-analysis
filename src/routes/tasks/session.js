'use strict';

const express = require('express');
const fileManager = require('../../services/fileManager');
const { validateTaskId } = require('../../middleware/validate');
const { openclawExec } = require('../../services/openclawRunner');
const { parseOpenclawSessionOutput } = require('./helpers');
const log = require('../../utils/logger').createLogger('tasks:session');

const router = express.Router();

router.get('/:taskId/session', validateTaskId, async (req, res) => {
  try {
    const meta = await fileManager.getMeta(req.params.taskId);
    if (!meta) return res.status(404).json({ error: '任务不存在' });
    if (!meta.sessionKey) {
      return res.json({ success: true, events: [], message: '暂无会话记录（可能是旧任务）' });
    }

    const agentId = meta.agentId || 'main';
    const fullSessionKey = `agent:${agentId}:${meta.sessionKey}`;

    const { stdout } = await openclawExec([
      'sessions', 'tail',
      '--agent', agentId,
      '--session-key', fullSessionKey,
      '--tail', '100'
    ], { timeout: 15000 });

    const events = [];
    const lines = stdout.split('\n').filter(l => l.trim());
    for (const line of lines) {
      try {
        const parsed = JSON.parse(line);
        events.push({
          time: parsed.timestamp || parsed.time || '',
          type: parsed.type || parsed.event || 'unknown',
          detail: parsed.content || parsed.message || parsed.detail || JSON.stringify(parsed).substring(0, 500)
        });
      } catch {
        const timeMatch = line.match(/^\[([^\]]+)\]\s*(.+)/);
        if (timeMatch) {
          events.push({ time: timeMatch[1], type: 'log', detail: timeMatch[2] });
        } else if (line.trim()) {
          events.push({ time: '', type: 'log', detail: line.trim() });
        }
      }
    }

    res.json({ success: true, events, sessionKey: meta.sessionKey, status: meta.status });
  } catch (e) {
    log.warn('[tasks/session] Error:', e.message);
    res.json({ success: true, events: [], message: '获取会话内容失败: ' + e.message });
  }
});

router.get('/:taskId/agent-info', validateTaskId, async (req, res) => {
  try {
    const { taskId } = req.params;
    const meta = await fileManager.getMeta(taskId);
    if (!meta) return res.status(404).json({ error: '任务不存在' });

    const agentId = meta.agentId || 'main';
    const triggeredAt = meta.triggeredAt ? new Date(meta.triggeredAt).getTime() : Date.now();
    const elapsedSec = Math.max(0, Math.round((Date.now() - triggeredAt) / 1000));

    const outputCheck = await fileManager.checkOutput(taskId);
    const baseInfo = {
      taskId,
      agentId,
      status: meta.status,
      sessionKey: meta.sessionKey,
      triggeredAt: meta.triggeredAt,
      elapsedSec,
      outputReady: outputCheck.complete,
      outputPartial: outputCheck.hasOutput && !outputCheck.complete,
      outputMissing: outputCheck.missing,
      failCategory: meta.failCategory || null,
      failReason: meta.failReason || null,
      terminalError: meta.terminalError || null
    };

    try {
      const { stdout } = await openclawExec([
        'sessions', 'list',
        '--all-agents',
        '--json'
      ], { timeout: 10000 });

      let matchedSession = null;
      let sessionsList = null;
      try {
        const j = JSON.parse(stdout);
        sessionsList = j.sessions || [];
        if (meta.sessionKey) {
          matchedSession = sessionsList.find(s => s.key && s.key.endsWith(meta.sessionKey)) || null;
        }
      } catch (_) {
        // JSON 解析失败时回退到启发式
      }

      const sessionDetail = parseOpenclawSessionOutput(stdout, matchedSession, meta);
      res.json({
        success: true,
        agentInfo: {
          ...baseInfo,
          ...sessionDetail,
          source: 'openclaw-cli',
          matchedSession: matchedSession ? {
            key: matchedSession.key,
            model: matchedSession.model,
            modelProvider: matchedSession.modelProvider,
            thinkingLevel: matchedSession.thinkingLevel,
            abortedLastRun: matchedSession.abortedLastRun,
            ageMs: matchedSession.ageMs,
            sessionId: matchedSession.sessionId
          } : null,
          sessionsScanned: sessionsList ? sessionsList.length : null
        }
      });
    } catch (cliErr) {
      res.json({
        success: true,
        agentInfo: {
          ...baseInfo,
          source: 'meta-only',
          cliError: cliErr.message?.slice(0, 200) || 'openclaw CLI unavailable'
        }
      });
    }
  } catch (err) {
    log.error('Get agent info error:', err);
    res.status(500).json({ success: false, error: 'Failed to get agent info' });
  }
});

module.exports = router;
