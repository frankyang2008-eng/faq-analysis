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
if (rateLimit) {
  // 全局限制：100 req / 15min
  const globalLimiter = rateLimit({
    windowMs: 15 * 60 * 1000,
    max: 100,
    message: { success: false, error: 'Too many requests, please try again later' },
    standardHeaders: true,
    legacyHeaders: false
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
        // 重启恢复：仅当三件套完整时才标 completed，否则标 failed
        // 注意：checkOutput().complete 是严格判定（必需的三个文件都在），避免不完整产物被误判成功
        const output = fileManager.checkOutput(task.id);
        if (output.complete) {
          fileManager.updateMeta(task.id, {
            status: 'completed',
            completedAt: new Date().toISOString()
          });
          console.log(`[Server] 重启恢复: 任务 ${task.id} 已有完整输出，标记为 completed`);
        } else {
          const reason = output.hasOutput
            ? `服务重启，agent 进程已终止，产物不完整（缺 ${output.missing.join(', ')}），请重新触发分析`
            : '服务重启，agent 进程已终止，请重新触发分析';
          fileManager.updateMeta(task.id, {
            status: 'failed',
            failReason: reason
          });
          console.log(`[Server] 重启恢复: 任务 ${task.id} ${output.hasOutput ? '产物不完整' : '无输出'}，标记为 failed`);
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
