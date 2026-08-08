'use strict';

const queueManager = require('./queueManager');
const fileManager = require('./fileManager');
const configManager = require('./configManager');
const { getEngine } = require('./agentEngine');
const log = require('../utils/logger').createLogger('taskDispatcher');

let initialized = false;

function initDispatcher() {
  if (initialized) return;
  initialized = true;
  queueManager.on('dispatch', (tasks) => {
    for (const { taskId, agentId } of tasks) {
      // 同步占位，避免 await getMeta 窗口内新任务突破并发上限
      queueManager.markRunning(taskId, agentId);
      Promise.resolve()
        .then(async () => {
          const meta = await fileManager.getMeta(taskId);
          // 引擎解析链：meta.engine（运行时写入，续跑/nudge 保持原引擎）
          // → agent 配置 engine（首跑时 meta 尚无该字段）→ 缺省 openclaw
          const agentConfig = configManager.getAgent(agentId);
          const engineName = (meta && meta.engine) || (agentConfig && agentConfig.engine) || 'openclaw';
          const engine = getEngine(engineName);
          engine.safeRunAnalysis(taskId, agentId);
        })
        .catch((err) => {
          log.error(`dispatch 处理失败，任务 ${taskId}:`, err);
          try { queueManager.fail(taskId); } catch (_) { /* ignore */ }
        });
    }
  });
}

module.exports = { initDispatcher };
