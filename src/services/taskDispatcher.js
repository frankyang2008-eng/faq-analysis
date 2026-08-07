'use strict';

const queueManager = require('./queueManager');
const fileManager = require('./fileManager');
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
          const engine = getEngine(meta && meta.engine ? meta.engine : 'openclaw');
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
