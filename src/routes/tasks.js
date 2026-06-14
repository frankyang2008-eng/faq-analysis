const express = require('express');
const path = require('path');
const fileManager = require('../services/fileManager');
const { validateTaskId } = require('../middleware/validate');
const { openclawExec, nudgeAgent } = require('../services/openclawRunner');
const trajectoryWatcher = require('../services/trajectoryWatcher');

const router = express.Router();

// trajectory 根目录（与 openclawRunner.TRAJECTORY_BASE_DIR 保持一致）
const TRAJECTORY_BASE_DIR = process.env.OPENCLAW_AGENTS_DIR
  || (process.env.HOME ? path.join(process.env.HOME, '.openclaw', 'agents') : '/home/node/.openclaw/agents');

// GET /api/tasks - 获取所有任务（只读，不修改任何状态）
// 任务状态的变更完全由用户决策（"放弃任务"按钮），系统不再自动检测完成或超时失败
router.get('/', (req, res) => {
  try {
    const tasks = fileManager.listTasks();
    res.json({ success: true, tasks });
  } catch (err) {
    console.error('List tasks error:', err);
    res.status(500).json({ success: false, error: 'Failed to list tasks' });
  }
});

// GET /api/tasks/:taskId - 获取单个任务详情（只读，不自动改写状态）
// 取消原"超时自动标 failed"和"output 存在自动标 completed"逻辑
router.get('/:taskId', validateTaskId, (req, res) => {
  try {
    const meta = fileManager.getMeta(req.params.taskId);
    if (!meta) return res.status(404).json({ error: '任务不存在' });

    // queued 状态：附加队列位置
    if (meta.status === 'queued') {
      const queueManager = require('../services/queueManager');
      meta.queuePosition = queueManager.getTaskPosition(req.params.taskId);
    }

    const output = fileManager.checkOutput(req.params.taskId);

    res.json({ success: true, task: meta, output });
  } catch (err) {
    console.error('Get task error:', err);
    res.status(500).json({ success: false, error: 'Failed to get task' });
  }
});

// GET /api/tasks/:taskId/output/:filename - 获取分析结果文件内容
router.get('/:taskId/output/:filename', validateTaskId, (req, res) => {
  try {
    const content = fileManager.getOutputContent(req.params.taskId, req.params.filename);
    if (!content) return res.status(404).json({ error: 'File not found' });

    // 如果请求下载，直接返回文件内容
    if (req.query.download === '1') {
      const filename = req.params.filename;
      res.setHeader('Content-Type', 'text/markdown; charset=utf-8');
      res.setHeader('Content-Disposition', `attachment; filename="${encodeURIComponent(filename)}"`);
      return res.send(content);
    }

    res.json({ success: true, content });
  } catch (err) {
    if (err.message.includes('Access denied') || err.message.includes('path traversal')) {
      return res.status(403).json({ success: false, error: 'Access denied' });
    }
    console.error('Output read error:', err);
    res.status(500).json({ success: false, error: 'Failed to read file' });
  }
});

// GET /api/tasks/:taskId/session - 获取会话内容
router.get('/:taskId/session', validateTaskId, async (req, res) => {
  try {
    const meta = fileManager.getMeta(req.params.taskId);
    if (!meta) return res.status(404).json({ error: '任务不存在' });
    if (!meta.sessionKey) {
      return res.json({ success: true, events: [], message: '暂无会话记录（可能是旧任务）' });
    }

    // 修复：使用任务实际使用的 agentId，不再硬编码为 faq-analysis
    const agentId = meta.agentId || 'main';
    const fullSessionKey = `agent:${agentId}:${meta.sessionKey}`;

    const { stdout } = await openclawExec([
      'sessions', 'tail',
      '--agent', agentId,
      '--session-key', fullSessionKey,
      '--tail', '100'
    ], { timeout: 15000 });

    // 解析输出为事件数组
    const events = [];
    const lines = stdout.split('\n').filter(l => l.trim());
    for (const line of lines) {
      // 尝试解析 JSON 行
      try {
        const parsed = JSON.parse(line);
        events.push({
          time: parsed.timestamp || parsed.time || '',
          type: parsed.type || parsed.event || 'unknown',
          detail: parsed.content || parsed.message || parsed.detail || JSON.stringify(parsed).substring(0, 500)
        });
      } catch {
        // 非 JSON 行，作为纯文本事件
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
    console.warn('[tasks/session] Error:', e.message);
    res.json({ success: true, events: [], message: '获取会话内容失败: ' + e.message });
  }
});

// DELETE /api/tasks/:taskId - 删除任务
router.delete('/:taskId', validateTaskId, (req, res) => {
  try {
    const { taskId } = req.params;
    const meta = fileManager.getMeta(taskId);
    if (!meta) return res.status(404).json({ error: '任务不存在' });

    // 不允许删除正在分析中的任务
    if (meta.status === 'analyzing') {
      return res.status(400).json({ error: '任务正在分析中，无法删除' });
    }

    fileManager.deleteTask(taskId);
    res.json({ success: true, message: '任务已删除' });
  } catch (err) {
    console.error('Delete task error:', err);
    res.status(500).json({ success: false, error: 'Failed to delete task' });
  }
});

// POST /api/tasks/:taskId/nudge - 手动发送催促消息到 Agent 会话
// 替代原系统自动催促逻辑，仅在用户明确触发时执行
router.post('/:taskId/nudge', validateTaskId, async (req, res) => {
  try {
    const { taskId } = req.params;
    const { message } = req.body || {};
    const meta = fileManager.getMeta(taskId);
    if (!meta) return res.status(404).json({ error: '任务不存在' });
    if (meta.status !== 'analyzing') {
      return res.status(400).json({ error: `任务当前状态为 ${meta.status}，仅 analyzing 状态可催促` });
    }
    if (!message || typeof message !== 'string' || message.trim() === '') {
      return res.status(400).json({ error: '催促消息不能为空' });
    }

    await nudgeAgent(taskId, { id: meta.agentId, model: meta.model, thinking: 'high' }, message.trim(), meta.sessionKey);
    res.json({ success: true, message: '催促消息已发送' });
  } catch (err) {
    console.error('Nudge error:', err);
    res.status(500).json({ success: false, error: 'Failed to send nudge' });
  }
});

// GET /api/tasks/:taskId/agent-info - 获取 Agent 当前工作状态、进度与预计剩余时间
router.get('/:taskId/agent-info', validateTaskId, async (req, res) => {
  try {
    const { taskId } = req.params;
    const meta = fileManager.getMeta(taskId);
    if (!meta) return res.status(404).json({ error: '任务不存在' });

    const agentId = meta.agentId || 'main';
    const triggeredAt = meta.triggeredAt ? new Date(meta.triggeredAt).getTime() : Date.now();
    const elapsedSec = Math.max(0, Math.round((Date.now() - triggeredAt) / 1000));

    // 基础信息：即使 CLI 调用失败也能返回
    // outputReady 反映前端关心的"是否可以查看完整结果"，使用严格判定（complete=三件套齐全）
    // outputPartial 给前端额外信息：仅有部分产物（agent 中断或失败）
    // failCategory / terminalError 来自 trajectory watcher，用于区分 length 截断、超时、中止等失败原因
    const outputCheck = fileManager.checkOutput(taskId);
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
      // watcher 透传字段：由 openclawRunner 在终态时回写到 meta
      failCategory: meta.failCategory || null,
      failReason: meta.failReason || null,
      terminalError: meta.terminalError || null
    };

    // 调用 openclaw sessions list 获取本任务对应的 session 详情
    // 注意：OpenClaw 仅注册了 'main' agent（其他 agent id 会被静默忽略），
    // 所以用 --all-agents 列出所有 session，再用 meta.sessionKey 反查匹配
    try {
      const { stdout } = await openclawExec([
        'sessions', 'list',
        '--all-agents',
        '--json'
      ], { timeout: 10000 });

      // 解析 JSON 并按 sessionKey 反查匹配
      let matchedSession = null;
      let sessionsList = null;
      try {
        const j = JSON.parse(stdout);
        sessionsList = j.sessions || [];
        if (meta.sessionKey) {
          // meta.sessionKey 形如 "faq:task-20260612-001:1781244551221"
          // session.key 形如 "agent:main:faq:task-20260612-001:1781244551221"
          // 用 endsWith 匹配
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
      // CLI 调用失败时返回基础信息（不影响主流程）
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
    console.error('Get agent info error:', err);
    res.status(500).json({ success: false, error: 'Failed to get agent info' });
  }
});

// POST /api/tasks/:taskId/abort - 用户主动放弃任务（需求 #2：用户主导取消）
// 升级行为：除了标记 status=aborted + 释放槽位之外，
// 还会尝试 SIGTERM 到 OpenClaw CLI 子进程（之前不杀进程，CLI 仍跑到结束）
router.post('/:taskId/abort', validateTaskId, (req, res) => {
  try {
    const { taskId } = req.params;
    const meta = fileManager.getMeta(taskId);
    if (!meta) return res.status(404).json({ error: '任务不存在' });
    if (!['pending', 'analyzing', 'queued'].includes(meta.status)) {
      return res.status(400).json({ error: `任务状态为 ${meta.status}，无需放弃` });
    }

    // 1. 尝试真正杀掉 OpenClaw CLI 子进程（lazy require 避免循环依赖）
    let killResult = { aborted: false, reason: '未运行' };
    try {
      const openclawRunner = require('../services/openclawRunner');
      killResult = openclawRunner.abortTask(taskId);
    } catch (e) {
      console.warn(`[abort] abortTask 失败（已忽略，继续标记状态）: ${e.message}`);
    }

    // 2. 标记 meta 状态
    fileManager.updateMeta(taskId, {
      status: 'aborted',
      failReason: '用户主动放弃任务',
      failCategory: 'user-aborted',
      completedAt: new Date().toISOString(),
      childKilled: killResult.aborted,
      childKillReason: killResult.reason
    });

    // 3. 释放并发槽位
    try {
      const queueManager = require('../services/queueManager');
      queueManager.fail(taskId);
    } catch (_) { /* 队列可能无此任务，忽略 */ }

    res.json({
      success: true,
      message: '任务已放弃',
      childKilled: killResult.aborted,
      detail: killResult.reason
    });
  } catch (err) {
    console.error('Abort task error:', err);
    res.status(500).json({ success: false, error: 'Failed to abort task' });
  }
});

// GET /api/tasks/:taskId/stream - SSE 端点：实时推送 trajectory 事件
router.get('/:taskId/stream', validateTaskId, (req, res) => {
  // 鉴权后立即抹除 query 中的 apiKey，避免被下游 access log / 错误日志记录
  if (req.query && req.query.apiKey) {
    delete req.query.apiKey;
  }
  try {
    const { taskId } = req.params;
    const meta = fileManager.getMeta(taskId);
    if (!meta) return res.status(404).json({ error: '任务不存在' });
    if (!meta.sessionKey) {
      return res.status(400).json({ error: '任务尚未触发分析（无 sessionKey）' });
    }

    // SSE 头部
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

    // 初始事件：告知客户端连接成功
    sendEvent('connected', { taskId, sessionKey: meta.sessionKey, status: meta.status });

    // 反查 trajectory 路径并订阅
    const sessionsDir = path.join(TRAJECTORY_BASE_DIR, meta.agentId || 'faq-analysis-v2', 'sessions');
    const trajectoryPath = trajectoryWatcher.findTrajectoryBySessionKey(sessionsDir, meta.sessionKey);

    let unsubscribe = null;
    if (trajectoryPath && typeof trajectoryWatcher.subscribe === 'function') {
      unsubscribe = trajectoryWatcher.subscribe(trajectoryPath, (event) => {
        sendEvent('trajectory', event);
      });
    } else {
      sendEvent('warning', { message: 'trajectory 文件尚未生成或不支持订阅' });
    }

    // 心跳保活：每 15 秒发送一次注释
    const heartbeat = setInterval(() => {
      try { res.write(': heartbeat\n\n'); } catch (_) { /* ignore */ }
    }, 15000);

    // 客户端断开清理
    req.on('close', () => {
      clearInterval(heartbeat);
      if (typeof unsubscribe === 'function') {
        try { unsubscribe(); } catch (_) { /* ignore */ }
      }
    });
  } catch (err) {
    console.error('SSE stream error:', err);
    try { res.status(500).end(); } catch (_) { /* ignore */ }
  }
});

// POST /api/tasks/:taskId/messages - 向运行中的 agent 会话发送消息
router.post('/:taskId/messages', validateTaskId, async (req, res) => {
  try {
    const { taskId } = req.params;
    const { message } = req.body || {};
    const meta = fileManager.getMeta(taskId);
    if (!meta) return res.status(404).json({ error: '任务不存在' });
    if (meta.status !== 'analyzing') {
      return res.status(400).json({ error: `任务当前状态为 ${meta.status}，仅 analyzing 状态可发送消息` });
    }
    if (!message || typeof message !== 'string' || message.trim() === '') {
      return res.status(400).json({ error: '消息内容不能为空' });
    }

    // thinking 优先取任务 meta 中的实际配置，回退到 medium（与默认 agent 一致）
    const thinking = meta.thinking || 'medium';
    await nudgeAgent(
      taskId,
      { id: meta.agentId, model: meta.model, thinking },
      message.trim(),
      meta.sessionKey
    );
    res.json({ success: true, message: '消息已发送' });
  } catch (err) {
    console.error('Send message error:', err);
    res.status(500).json({ success: false, error: 'Failed to send message: ' + err.message });
  }
});

// GET /api/tasks/:taskId/trajectory - 返回会话事件流（需求 #1：会话可见性）
// 让用户能查看 agent 的所有会话内容：思考过程、执行步骤、tool 调用、中间结果
router.get('/:taskId/trajectory', validateTaskId, (req, res) => {
  try {
    const { taskId } = req.params;
    const meta = fileManager.getMeta(taskId);
    if (!meta) return res.status(404).json({ error: '任务不存在' });
    if (!meta.sessionKey) {
      return res.status(400).json({ error: '任务尚未触发分析（无 sessionKey），无 trajectory' });
    }

    const fs = require('fs');

    // 反查对应 trajectory 文件路径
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

    // 读取并解析事件流
    // 性能保护：默认仅返回最后 N 条；? full=1 返回全部
    const full = req.query && req.query.full === '1';
    const limit = parseInt(req.query && req.query.limit) || (full ? Infinity : 500);

    const text = fs.readFileSync(trajectoryPath, 'utf8');
    const lines = text.split('\n');
    const events = [];
    for (const line of lines) {
      if (!line || !line.trim()) continue;
      try {
        events.push(JSON.parse(line));
      } catch (_) {
        // 容错：跳过不能解析的行
      }
    }

    // 取最后 N 条（保留时序）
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
    console.error('Get trajectory error:', err);
    res.status(500).json({ success: false, error: 'Failed to read trajectory: ' + err.message });
  }
});

/**
 * 从 OpenClaw session 推断任务状态
 * 推断规则（基于 ageMs / abortedLastRun / session 是否存在）：
 *   - 找到 session + abortedLastRun=false + ageMs<30s  → 'processing'
 *   - 找到 session + abortedLastRun=false + ageMs>=30s → 'idle'（或 'completed' 如果有 output）
 *   - 找到 session + abortedLastRun=true              → 'failed'
 *   - 找不到 session                                  → 'unknown'
 */
function inferSessionState(matchedSession, meta) {
  if (!matchedSession) {
    return { sessionState: 'unknown', lastProgress: '未找到对应 session，可能尚未创建或已被清理' };
  }
  const ageMs = matchedSession.ageMs || 0;
  const ageSec = Math.round(ageMs / 1000);

  if (matchedSession.abortedLastRun) {
    return {
      sessionState: 'failed',
      lastProgress: `上次运行被中止（${ageSec}秒前更新）`
    };
  }

  // 如果任务状态是 analyzing 且 session 仍活跃（< 5 分钟更新）则视为 processing
  if (meta && meta.status === 'analyzing' && ageMs < 5 * 60 * 1000) {
    return {
      sessionState: 'processing',
      lastProgress: `最近 ${ageSec} 秒前更新（活跃中）`
    };
  }

  // analyzing 状态但 session 长时间未更新（> 5 分钟）
  if (meta && meta.status === 'analyzing' && ageMs >= 5 * 60 * 1000) {
    return {
      sessionState: 'stalled',
      lastProgress: `已 ${Math.round(ageSec / 60)} 分钟未更新，可能卡住`
    };
  }

  return { sessionState: 'idle', lastProgress: `${ageSec} 秒前更新` };
}

/**
 * 解析 openclaw sessions list 的输出
 * @param {string} stdout - 原始输出
 * @param {object|null} matchedSession - 已匹配的本任务 session
 * @param {object} meta - 任务 meta（含 sessionKey, status 等）
 */
function parseOpenclawSessionOutput(stdout, matchedSession, meta) {
  const result = {
    sessionState: null,
    lastProgress: null,
    lastProgressAt: null,
    progressPercent: null,
    estimatedRemainingSec: null,
    model: matchedSession?.model || null,
    modelProvider: matchedSession?.modelProvider || null,
    thinkingLevel: matchedSession?.thinkingLevel || null
  };

  // 主路径：用匹配的 session 推断
  if (matchedSession) {
    const inferred = inferSessionState(matchedSession, meta);
    Object.assign(result, inferred);
  } else if (stdout) {
    // 回退：解析整段或按行解析
    try {
      const j = JSON.parse(stdout);
      Object.assign(result, extractSessionFields(j));
    } catch (_) {
      const lines = stdout.split('\n').filter(l => l.trim());
      for (const line of lines) {
        try {
          const j = JSON.parse(line);
          Object.assign(result, extractSessionFields(j));
        } catch (_) { /* 跳过非 JSON 行 */ }
      }
      const lower = stdout.toLowerCase();
      if (lower.includes('processing') || lower.includes('active')) result.sessionState = result.sessionState || 'processing';
      else if (lower.includes('idle')) result.sessionState = result.sessionState || 'idle';
      else if (lower.includes('aborted') || lower.includes('failed')) result.sessionState = result.sessionState || 'failed';
      else if (result.sessionState === null) result.sessionState = 'unknown';
    }
  } else {
    result.sessionState = 'unknown';
  }

  // 预计剩余：基于 task 配置的 agentTimeout 推断
  if (meta && result.sessionState === 'processing') {
    const triggeredAt = meta.triggeredAt ? new Date(meta.triggeredAt).getTime() : Date.now();
    const elapsedSec = Math.max(0, Math.round((Date.now() - triggeredAt) / 1000));
    // 默认 30 分钟预算
    const budgetSec = 30 * 60;
    result.estimatedRemainingSec = Math.max(0, budgetSec - elapsedSec);
  }

  return result;
}

function extractSessionFields(obj) {
  const out = {};
  if (obj.state) out.sessionState = String(obj.state).toLowerCase();
  if (obj.status) out.sessionState = out.sessionState || String(obj.status).toLowerCase();
  if (obj.lastProgress) out.lastProgress = obj.lastProgress;
  if (obj.progressPercent != null) out.progressPercent = Number(obj.progressPercent);
  if (obj.estimatedRemainingSec != null) out.estimatedRemainingSec = Number(obj.estimatedRemainingSec);
  if (obj.estimatedRemaining != null) out.estimatedRemainingSec = Number(obj.estimatedRemaining);
  return out;
}

module.exports = router;
