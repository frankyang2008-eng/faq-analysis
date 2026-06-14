const express = require('express');
const path = require('path');
const cors = require('cors');
const config = require('./utils/config');
const { apiKeyAuth } = require('./middleware/auth');

const app = express();

// 速率限制（如果安装了 express-rate-limit）
let rateLimit;
try {
  rateLimit = require('express-rate-limit');
} catch (e) {
  // express-rate-limit 不可用时不阻止启动
}

// Middleware
app.use(cors());
app.use(express.json());
app.use(express.static(path.join(__dirname, '../public')));

// 细粒度速率限制
//
// 容量计算（典型场景）：
//   - 前端每 10 秒轮询每个 analyzing task：每 task 12 次/分钟 = 180 次/15min
//   - 设置页 / 任务列表页 用户可能开多个标签 → 单用户峰值轻松破 500/15min
//   - GET /api/tasks/* 与 /api/settings/* 为只读类，应宽松；写入 / 触发类才严格
// 修复：把全局阈值从 100 提到 1000；GET 类轮询路径用 skip 直接放行
//      触发类 / 写入类继续保持严格（max=5/20/70）
if (rateLimit) {
  // 全局限制：1000 req / 15min（覆盖前端轮询 + 多 task 场景）
  const globalLimiter = rateLimit({
    windowMs: 15 * 60 * 1000,
    max: 1000,
    message: { success: false, error: 'Too many requests, please try again later' },
    standardHeaders: true,
    legacyHeaders: false,
    // 跳过只读 GET 的轮询/查询类端点：
    //   - /api/tasks(/:id)        前端 10s 轮询 + 列表
    //   - /api/settings/*         设置页加载 / 切换 tab
    //   - /api/health             心跳
    // 这些端点本身仍受到 apiKeyAuth 与 server 处理能力的天然限制
    skip: (req) => {
      if (req.method !== 'GET') return false;
      const p = req.path || '';
      return (
        p === '/tasks' ||
        p.startsWith('/tasks/') ||
        p.startsWith('/settings') ||
        p === '/health'
      );
    }
  });

  // 上传限制：70 req / 15min
  const uploadLimiter = rateLimit({
    windowMs: 15 * 60 * 1000,
    max: 70,
    message: { success: false, error: 'Upload rate limit exceeded' },
    standardHeaders: true,
    legacyHeaders: false
  });

  // 触发分析限制：5 req / 15min
  const triggerLimiter = rateLimit({
    windowMs: 15 * 60 * 1000,
    max: 5,
    message: { success: false, error: 'Analysis trigger rate limit exceeded' },
    standardHeaders: true,
    legacyHeaders: false
  });

  // 认证端点限制：20 req / 15min（防暴力破解）
  const authLimiter = rateLimit({
    windowMs: 15 * 60 * 1000,
    max: 20,
    message: { success: false, error: 'Auth rate limit exceeded' },
    standardHeaders: true,
    legacyHeaders: false
  });

  app.use('/api/', globalLimiter);
  app.use('/api/upload', uploadLimiter);
  app.use('/api/trigger', triggerLimiter);
  app.use('/api/auth', authLimiter);
}

// Health check - 免认证
app.get('/api/health', (req, res) => {
  res.json({ status: 'ok', timestamp: new Date().toISOString() });
});

// API Key 验证端点 - 免认证
app.post('/api/auth/verify', (req, res) => {
  const apiKey = process.env.API_KEY;
  if (!apiKey) {
    // 未设置 API_KEY 时，任何 key 都有效
    return res.json({ valid: true });
  }
  const providedKey = req.headers['x-api-key'] || req.body.apiKey;
  if (providedKey === apiKey) {
    return res.json({ valid: true });
  }
  return res.status(401).json({ valid: false, error: 'Invalid API key' });
});

// 认证中间件 - 保护所有 /api/ 端点（health 和 auth/verify 除外）
app.use('/api/', apiKeyAuth);

// Routes
app.use('/api/upload', require('./routes/upload'));
app.use('/api/tasks', require('./routes/tasks'));
app.use('/api/trigger', require('./routes/trigger'));
app.use('/api/settings', require('./routes/settings'));

// 统一 404 处理
app.use('/api/*', (req, res) => {
  res.status(404).json({ success: false, error: 'Endpoint not found' });
});

// 全局错误处理器
app.use((err, req, res, next) => {
  // 记录详细错误到控制台（仅管理员可见）
  console.error(`[${new Date().toISOString()}] Error:`, err.stack || err.message);

  // 对外返回脱敏信息
  const statusCode = err.statusCode || err.status || 500;
  const message = statusCode === 500 ? 'Internal server error' : err.message;

  res.status(statusCode).json({
    success: false,
    error: message
  });
});

// 未捕获异常处理
process.on('uncaughtException', (err) => {
  console.error('[FATAL] Uncaught Exception:', err);
  process.exit(1);
});

process.on('unhandledRejection', (reason) => {
  console.error('[FATAL] Unhandled Rejection:', reason);
  process.exit(1);
});

// 恢复队列状态（服务启动时调用）
async function restoreQueue() {
  try {
    const queueManager = require('./services/queueManager');
    const fileManager = require('./services/fileManager');

    const tasks = await fileManager.listTasks();
    const queuedTasks = [];
    const analyzingTasks = [];

    for (const task of tasks) {
      if (task.status === 'queued') {
        queuedTasks.push({ taskId: task.id, agentId: task.agentId });
      } else if (task.status === 'analyzing') {
        // 重启恢复策略（需求 #5：移除自动 status='failed'）：
        //   - 三件套完整 → 标 completed（确实跑完了）
        //   - 否则 → 仅写 failReason / failCategory，保持 status=analyzing
        //     由用户在 UI 主动决定"放弃"或"重试"
        const output = fileManager.checkOutput(task.id);
        if (output.complete) {
          fileManager.updateMeta(task.id, {
            status: 'completed',
            completedAt: new Date().toISOString()
          });
          console.log(`[Server] 重启恢复: 任务 ${task.id} 已有完整输出，标记为 completed`);
        } else {
          const reason = output.hasOutput
            ? `服务重启，agent 进程已终止，产物不完整（缺 ${output.missing.join(', ')}），请用户决定是否放弃或重试`
            : '服务重启，agent 进程已终止，请用户决定是否放弃或重试';
          fileManager.updateMeta(task.id, {
            failReason: reason,
            failCategory: 'restart-recovery'
            // 故意不写 status：保持 analyzing 让用户决策
          });
          console.log(`[Server] 重启恢复: 任务 ${task.id} ${output.hasOutput ? '产物不完整' : '无输出'}，保持 analyzing 等待用户决策`);
        }
      }
    }

    if (queuedTasks.length > 0) {
      queueManager.restore(queuedTasks, []);
      console.log(`[Server] 队列恢复: ${queuedTasks.length} 个排队任务`);
      // 恢复后尝试调度
      queueManager.tryDispatch();
    }
  } catch (err) {
    console.error('[Server] 队列恢复失败:', err.message);
  }
}

// Start server
if (require.main === module) {
  app.listen(config.port, () => {
    console.log(`FAQ Upload Platform running on port ${config.port}`);
    console.log(`Data directory: ${config.dataDir}`);
    if (process.env.API_KEY) {
      console.log('API Key authentication: ENABLED');
    } else {
      console.log('API Key authentication: DISABLED (no API_KEY env)');
    }
    restoreQueue();
  });
}

module.exports = app;
