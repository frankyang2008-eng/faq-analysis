'use strict';

/**
 * 批量任务触发循环（策略A：遇 429 立即停止后续触发）
 *
 * 设计要点：
 * - 输入的 uploadedTasks 会被原地修改 status / error，便于 UI 即时更新
 * - 一旦遇到 isQueueFull=true 的错误，置位 queueFullHit 标志位，后续任务直接跳过 triggerFn 调用
 * - 普通错误（无 isQueueFull 字段）不中断循环，仅标记当前任务为 failed
 *
 * @param {Array} uploadedTasks - 状态为 'uploaded' 的任务数组（每项含 taskId, status, error 字段）
 * @param {Function} triggerFn  - 异步触发函数 (taskId) => Promise<void>，遇 429 时抛出 err.isQueueFull=true 的错误
 * @returns {Promise<{triggered: number, queueFull: number, failed: number}>}
 */
async function runBatchTriggerLoop(uploadedTasks, triggerFn) {
  // 中断标志：一旦命中 429，置 true 后所有后续任务直接标记 queue_full
  let queueFullHit = false;
  let triggered = 0;
  let queueFull = 0;
  let failed = 0;

  for (const task of uploadedTasks) {
    // 提前返回风格：已中断则跳过 triggerFn 调用，避免无谓网络请求
    if (queueFullHit) {
      task.status = 'queue_full';
      task.error = 'Agent 队列已满，未触发';
      queueFull++;
      continue;
    }

    try {
      await triggerFn(task.taskId);
      task.status = 'triggered';
      triggered++;
    } catch (e) {
      // 仅 isQueueFull 触发中断，其他错误不影响后续任务
      if (e && e.isQueueFull) {
        queueFullHit = true;
        task.status = 'queue_full';
        task.error = 'Agent 队列已满，未触发';
        queueFull++;
      } else {
        task.status = 'failed';
        task.error = e.message;
        failed++;
      }
    }
  }

  return { triggered, queueFull, failed };
}

/**
 * 汇总批量任务结果生成提示文案
 * @param {{triggered:number, queueFull:number, failed:number}} stats
 * @returns {string}
 */
function summarizeBatchResult(stats) {
  const { triggered, queueFull, failed } = stats;
  let msg = `${triggered} 个任务已开始分析`;
  if (queueFull > 0) {
    msg += `，${queueFull} 个因 Agent 队列已满未触发（可在任务列表手动触发）`;
  }
  if (failed > 0) {
    msg += `，${failed} 个失败`;
  }
  return msg;
}

// 双环境导出：Node.js（测试）+ 浏览器（前端）
if (typeof module !== 'undefined' && module.exports) {
  module.exports = { runBatchTriggerLoop, summarizeBatchResult };
}
if (typeof window !== 'undefined') {
  window.BatchAnalyzer = { runBatchTriggerLoop, summarizeBatchResult };
}
