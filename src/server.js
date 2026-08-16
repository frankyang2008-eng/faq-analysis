const express = require('express');
const path = require('path');
const crypto = require('crypto');
const cors = require('cors');
const config = require('./utils/config');
const { apiKeyAuth, assertApiKeyConfigured } = require('./middleware/auth');
const queueManager = require('./services/queueManager');
const fileManager = require('./services/fileManager');
const { classifyTaskForRestore, decideRecheckResult } = require('./services/restoreClassifier');
const { initDispatcher } = require('./services/taskDispatcher');
const log = require('./utils/logger').createLogger('server');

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
app.use(express.json({ limit: '10mb' }));

// 安全 HTTP 头：防止 MIME 嗅探、点击劫持、XSS 等
app.use((req, res, next) => {
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('X-Frame-Options', 'DENY');
  res.setHeader('X-XSS-Protection', '1; mode=block');
  res.setHeader('Referrer-Policy', 'strict-origin-when-cross-origin');
  next();
});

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

// Health check - 免认证（liveness：进程存活即可）
app.get('/api/health', (req, res) => {
  res.json({ status: 'ok', timestamp: new Date().toISOString() });
});

// Readiness check - 免认证（实质化：检查关键依赖是否就绪）
// 用途：Docker healthcheck / k8s readinessProbe 调用此端点
// 任一依赖故障 → 503 → 容器 unhealthy → 自动 restart
const { performReadinessCheck } = require('./utils/readiness');
const configManager = require('./services/configManager');
app.get('/api/ready', async (req, res) => {
  try {
    const result = await performReadinessCheck({
      dataDir: config.dataDir,
      getAgents: () => configManager.getAgents()
    });
    res.status(result.ready ? 200 : 503).json({
      ready: result.ready,
      checks: result.checks,
      timestamp: new Date().toISOString()
    });
  } catch (err) {
    // performReadinessCheck 自身崩溃也算未就绪
    res.status(503).json({ ready: false, error: err.message, timestamp: new Date().toISOString() });
  }
});

// API Key 验证端点 - 免认证
// 注意：此端点必须与 apiKeyAuth 中间件行为一致
// 启动期已 fail-fast 保证 API_KEY 一定配置；这里不再有 "未配置则 valid:true" 的特殊分支
app.post('/api/auth/verify', (req, res) => {
  const apiKey = process.env.API_KEY;
  // 与 apiKeyAuth 一致的兜底：运行时被 unset 时返回 503（语义是配置/依赖问题）
  if (!apiKey) {
    return res.status(503).json({ valid: false, error: 'Service unavailable: API_KEY missing at runtime' });
  }
  const providedKey = req.headers['x-api-key'] || req.body.apiKey;
  // 使用常量时间比较防止时序攻击；长度不等时直接拒绝（timingSafeEqual 要求等长 Buffer）
  if (providedKey && typeof providedKey === 'string' && providedKey.length === apiKey.length) {
    const a = Buffer.from(providedKey);
    const b = Buffer.from(apiKey);
    if (crypto.timingSafeEqual(a, b)) {
      return res.json({ valid: true });
    }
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
  log.error(`[${new Date().toISOString()}] Error:`, err.stack || err.message);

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
  log.error('[FATAL] Uncaught Exception:', err);
  process.exit(1);
});

process.on('unhandledRejection', (reason) => {
  log.error('[FATAL] Unhandled Rejection:', reason);
  process.exit(1);
});

// 注入队列持久化回调：入队时同步写入 meta
queueManager.setPersistCallback((taskId, enqueuedAt) => {
  fileManager.updateMeta(taskId, { status: 'queued', queuedAt: enqueuedAt }).catch(() => {});
});

// 重启恢复复查配置：最多 3 次、每次间隔 90s
// 应对 bind mount 时序（restart 后产物瞬时不可见）与 Gateway 续跑（60-120s 补产物）
const RESTORE_RECHECK_INTERVAL_MS = 90 * 1000;
const RESTORE_RECHECK_MAX_ATTEMPTS = 3;

// 单个任务的复查循环：最多 maxAttempts 次，每次间隔 intervalMs
// 任一次产物齐全 → completed + 释放槽位；耗尽仍不齐 → failed + 释放槽位
function scheduleRestoreRecheck(taskId, attempt, maxAttempts, intervalMs) {
  setTimeout(async () => {
    try {
      const meta = await fileManager.getMeta(taskId);
      // 任务已被用户手动 abort/删除等改状态，停止复查
      if (!meta || meta.status !== 'analyzing') {
        log.info(`[Server] 复查: 任务 ${taskId} 状态已变更为 ${meta ? meta.status : '不存在'}，停止复查`);
        return;
      }
      const outputCheck = await fileManager.checkOutput(taskId);
      const result = decideRecheckResult(outputCheck, attempt, maxAttempts, {
        completedAt: new Date().toISOString()
      });
      if (result.action === 'complete') {
        await fileManager.updateMeta(taskId, result.patch);
        log.info(`[Server] 复查第${attempt}/${maxAttempts}次: 任务 ${taskId} 产物已齐全，标记为 completed`);
      } else if (result.action === 'fail') {
        await fileManager.updateMeta(taskId, result.patch);
        log.info(`[Server] 复查第${attempt}/${maxAttempts}次: 任务 ${taskId} 复查耗尽仍无完整产物，标记为 failed`);
      } else {
        // recheck：未达上限，继续下一次复查
        log.info(`[Server] 复查第${attempt}/${maxAttempts}次: 任务 ${taskId} 产物仍不齐，等待下次复查`);
        scheduleRestoreRecheck(taskId, attempt + 1, maxAttempts, intervalMs);
      }
    } catch (e) {
      log.warn(`[Server] 复查: 任务 ${taskId} 第${attempt}次复查失败（已忽略）: ${e.message}`);
      // 复查失败不中断，未达上限则继续
      if (attempt < maxAttempts) {
        scheduleRestoreRecheck(taskId, attempt + 1, maxAttempts, intervalMs);
      }
    }
  }, intervalMs);
}

// 恢复队列状态（服务启动时调用）
async function restoreQueue() {
  try {
    const tasks = await fileManager.listTasks();
    const queuedTasks = [];
    const analyzingTasks = [];
    // 产物不齐需复查的任务（保持 analyzing 但不占 running Map 槽位，由复查机制最终释放）
    const recheckTasks = [];

    for (const task of tasks) {
      // analyzing 状态需要先查产物；其他状态（queued/终态）分类器不读 outputCheck
      // （终态 completed/failed/aborted 由 classifyTaskForRestore 终态短路 skip，不查产物不动 meta）
      const outputCheck = task.status === 'analyzing'
        ? await fileManager.checkOutput(task.id)
        : null;
      const decision = classifyTaskForRestore(task, outputCheck, {
        completedAt: new Date().toISOString()
      });

      if (decision.action === 'skip') {
        // 终态任务（completed/failed/aborted）不重新分类，不动 meta
        continue;
      } else if (decision.action === 'reenqueue') {
        queuedTasks.push({
          taskId: task.id,
          agentId: task.agentId,
          enqueuedAt: task.queuedAt || task.createdAt
        });
      } else if (decision.action === 'complete') {
        await fileManager.updateMeta(task.id, decision.patch);
        log.info(`[Server] 重启恢复: 任务 ${task.id} 已有完整输出，标记为 completed`);
        // 产物完整已标 completed，不再加入 analyzingTasks，避免占用并发槽位
      } else if (decision.action === 'fail') {
        // pi 引擎 immediate 判定：立即标 failed，不进复查队列（m1/M3）
        await fileManager.updateMeta(task.id, decision.patch);
        log.info(`[Server] 重启恢复: 任务 ${task.id} pi 引擎产物不齐，立即标记为 failed`);
      } else { // recheck：产物不齐，保持 analyzing + 写诊断字段，进复查队列（不占并发槽位）
        await fileManager.updateMeta(task.id, decision.patch);
        const hasOutput = outputCheck && outputCheck.hasOutput;
        log.info(`[Server] 重启恢复: 任务 ${task.id} ${hasOutput ? '产物不完整' : '无输出'}，进入复查队列（${RESTORE_RECHECK_MAX_ATTEMPTS}次×${RESTORE_RECHECK_INTERVAL_MS / 1000}s）`);
        recheckTasks.push(task.id);
      }
    }

    // 按入队时间排序，保证 FIFO
    queuedTasks.sort((a, b) => (a.enqueuedAt || '').localeCompare(b.enqueuedAt || ''));

    if (queuedTasks.length > 0 || analyzingTasks.length > 0) {
      queueManager.restore(queuedTasks, analyzingTasks);
      log.info(`[Server] 队列恢复: ${analyzingTasks.length} 运行中, ${queuedTasks.length} 排队中`);
      queueManager.tryDispatch();
    }

    // 启动复查循环：recheck 任务不进 running Map（不占槽位），由复查机制最终标 completed/failed
    if (recheckTasks.length > 0) {
      log.info(`[Server] 重启恢复: ${recheckTasks.length} 个产物不完整任务进入复查队列，开始 ${RESTORE_RECHECK_MAX_ATTEMPTS} 次 90s 复查`);
      for (const taskId of recheckTasks) {
        scheduleRestoreRecheck(taskId, 1, RESTORE_RECHECK_MAX_ATTEMPTS, RESTORE_RECHECK_INTERVAL_MS);
      }
    }
  } catch (err) {
    log.error('[Server] 队列恢复失败:', err.message);
  }
}

// 方案B：定期扫描 analyzing 任务，产物齐全的自动标 completed
// 解决 OpenClaw Gateway 续跑 / 网络延迟等场景下产物延迟落盘的问题
const ANALYZING_SCAN_INTERVAL_MS = 5 * 60 * 1000; // 每 5 分钟扫描一次
let _analyzingScanTimer = null;

function startAnalyzingScan() {
  if (_analyzingScanTimer) return;
  _analyzingScanTimer = setInterval(async () => {
    try {
      const tasks = await fileManager.listTasks();
      const analyzingTasks = tasks.filter(t => t.status === 'analyzing');
      if (analyzingTasks.length === 0) return;

      for (const task of analyzingTasks) {
        try {
          if (['pi', 'dsh'].includes(task.engine)) continue; // pi/dsh 无延迟落盘/续跑场景，跳过扫描（M3）
          const output = await fileManager.checkOutput(task.id);
          if (output.complete) {
            await fileManager.updateMeta(task.id, {
              status: 'completed',
              completedAt: new Date().toISOString(),
              failReason: null,
              failCategory: null
            });
            queueManager.fail(task.id); // 释放并发槽位
            log.info(`[Server] 定期扫描: 任务 ${task.id} 产物已齐全，标记为 completed`);
          }
        } catch (e) {
          // 单个任务检查失败不阻塞其他任务
        }
      }
    } catch (e) {
      log.warn(`[Server] 定期扫描 analyzing 任务失败（已忽略）: ${e.message}`);
    }
  }, ANALYZING_SCAN_INTERVAL_MS);
  log.info(`[Server] 定期扫描已启动: 每 ${ANALYZING_SCAN_INTERVAL_MS / 1000}s 检查 analyzing 任务的产物完整性`);
}

// Start server
if (require.main === module) {
  // ============================================
  // [startup-check] 阶段：统一启动期自检
  // 关键依赖一次性校验，任一缺失立刻 fail-fast
  // 避免出现"启动了但运行时全 500"的灰色态
  // ============================================
  const fs = require('fs');
  const startupChecks = [];

  // 1. API_KEY 必须配置且足够强
  const apiKeyCheck = assertApiKeyConfigured();
  startupChecks.push({
    name: 'API_KEY',
    ok: apiKeyCheck.ok,
    detail: apiKeyCheck.ok
      ? 'configured (length=' + process.env.API_KEY.length + ')'
      : apiKeyCheck.message,
    fatal: true
  });

  // 2. dataDir 必须可写
  let dataDirOk = false;
  let dataDirMsg = '';
  try {
    fs.accessSync(config.dataDir, fs.constants.W_OK);
    dataDirOk = true;
    dataDirMsg = config.dataDir;
  } catch (e) {
    dataDirMsg = `${config.dataDir}: ${e.code || e.message}`;
  }
  startupChecks.push({ name: 'dataDir', ok: dataDirOk, detail: dataDirMsg, fatal: true });

  // 3. agents.json 可读（非 fatal：空 agents 允许启动，由 /api/ready 报 unready）
  let agentsCount = 0;
  let agentsOk = false;
  let agentsMsg = '';
  try {
    const cm = require('./services/configManager');
    // 同步读，避免启动期异步竞态；getAgents 内部是 readFileSync
    const agents = cm.getAgentsSync ? cm.getAgentsSync() : null;
    if (Array.isArray(agents)) {
      agentsCount = agents.length;
      agentsOk = true;
      agentsMsg = `${agentsCount} agent(s) loaded`;
    } else {
      // 异步版本：跳过，让 /api/ready 兜底
      agentsOk = true;
      agentsMsg = 'deferred to /api/ready';
    }
  } catch (e) {
    agentsMsg = e.message;
  }
  startupChecks.push({ name: 'agents', ok: agentsOk, detail: agentsMsg, fatal: false });

  // 输出统一的启动检查清单
  log.info('========== [startup-check] ==========');
  for (const c of startupChecks) {
    const icon = c.ok ? '[OK]  ' : (c.fatal ? '[FATAL]' : '[WARN]');
    log.info(`${icon} ${c.name}: ${c.detail}`);
  }
  log.info('=====================================');

  // 任一 fatal 项失败 → 立即退出
  const fatalFailures = startupChecks.filter(c => !c.ok && c.fatal);
  if (fatalFailures.length > 0) {
    log.fatal({ failed: fatalFailures.map(c => c.name) },
      `[startup-check] FATAL: ${fatalFailures.length} 项关键检查失败，启动中止`);
    process.exit(1);
  }

  app.listen(config.port, async () => {
    log.info(`FAQ Upload Platform running on port ${config.port}`);
    log.info(`Data directory: ${config.dataDir}`);
    // 引擎中立分发：必须在 restoreQueue 之前注册，确保重启重派的 dispatch 有消费者
    initDispatcher();
    // await 确保队列恢复完成后才接受业务请求，避免启动期竞态
    await restoreQueue();
    // 启动定期扫描：检测 analyzing 任务的产物是否已齐全（OpenClaw 续跑等场景）
    startAnalyzingScan();
  });
}

module.exports = app;
