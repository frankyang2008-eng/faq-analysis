const express = require('express');
const fileManager = require('../services/fileManager');
const { validateTaskId } = require('../middleware/validate');

const router = express.Router();

// 超时时间可通过环境变量配置
const TIMEOUT_MS = parseInt(process.env.TASK_TIMEOUT_MS) || 30 * 60 * 1000;

// GET /api/tasks - 获取所有任务
router.get('/', (req, res) => {
  try {
    const tasks = fileManager.listTasks();
    const now = Date.now();

    // 遍历检查超时（仅对 analyzing 状态）
    for (const task of tasks) {
      if (task.status === 'analyzing' && task.triggeredAt) {
        const triggeredTime = new Date(task.triggeredAt).getTime();
        if (now - triggeredTime > TIMEOUT_MS) {
          fileManager.updateMeta(task.id, {
            status: 'failed',
            failReason: `分析超时（超过${Math.round(TIMEOUT_MS / 60000)}分钟无结果）`
          });
          task.status = 'failed';
          task.failReason = `分析超时（超过${Math.round(TIMEOUT_MS / 60000)}分钟无结果）`;
        }
      }
    }

    res.json({ success: true, tasks });
  } catch (err) {
    console.error('List tasks error:', err);
    res.status(500).json({ success: false, error: 'Failed to list tasks' });
  }
});

// GET /api/tasks/:taskId - 获取单个任务详情
router.get('/:taskId', validateTaskId, (req, res) => {
  try {
    const meta = fileManager.getMeta(req.params.taskId);
    if (!meta) return res.status(404).json({ error: '任务不存在' });

    // queued 状态：附加队列位置，不做超时检查
    if (meta.status === 'queued') {
      const queueManager = require('../services/queueManager');
      meta.queuePosition = queueManager.getTaskPosition(req.params.taskId);
    }

    // 在检查 output 之前，先检查超时（仅对 analyzing 状态）
    if (meta.status === 'analyzing') {
      const triggeredTime = new Date(meta.triggeredAt).getTime();
      const now = Date.now();

      if (now - triggeredTime > TIMEOUT_MS) {
        fileManager.updateMeta(req.params.taskId, {
          status: 'failed',
          failReason: `分析超时（超过${Math.round(TIMEOUT_MS / 60000)}分钟无结果）`
        });
        meta.status = 'failed';
        meta.failReason = `分析超时（超过${Math.round(TIMEOUT_MS / 60000)}分钟无结果）`;
      } else {
        // 检查是否有输出（已有逻辑）
        const output = fileManager.checkOutput(req.params.taskId);
        if (output.hasOutput) {
          fileManager.updateMeta(req.params.taskId, {
            status: 'completed',
            completedAt: new Date().toISOString()
          });
          meta.status = 'completed';
          meta.completedAt = new Date().toISOString();
        }
      }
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

    const agentId = meta.agentId || 'main';
    const fullSessionKey = `agent:faq-analysis:${meta.sessionKey}`;

    const { execFile } = require('child_process');
    const { promisify } = require('util');
    const execFileAsync = promisify(execFile);

    const { stdout } = await execFileAsync('openclaw', [
      'sessions', 'tail',
      '--agent', agentId,
      '--session-key', fullSessionKey,
      '--tail', '100'
    ], { encoding: 'utf-8', timeout: 15000 });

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

module.exports = router;
