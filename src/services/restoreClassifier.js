'use strict';

/**
 * 启动恢复任务分类器（纯函数）
 *
 * 从 server.js#restoreQueue 抽取，把「半成品状态分类」逻辑独立成可单测的纯函数。
 * restoreQueue 只做编排（扫描 meta → checkOutput → 分类 → 落盘）。
 *
 * 分类规则：
 *   - queued                         → reenqueue（重新入队等待调度）
 *   - analyzing + 产物完整            → complete（标 completed）
 *   - analyzing + 产物不完整/无输出     → fail（标 failed + 释放槽位）
 *
 * no-auto-fail 边界修订（重启恢复例外，2026-06-24）：
 *   no-auto-fail 原意是「agent 可能还在跑、失败原因不确定时不标 failed」。
 *   但重启恢复时 openclaw agent 进程已确定终止（容器重启 = 所有子进程死亡），
 *   不存在「可能还在跑」的不确定性，产物不齐即为确定失败。
 *   此时保持 analyzing 会让孤儿任务永久占用并发槽位（槽位死锁），且前端永远
 *   显示「分析中...」误导用户。故重启恢复场景突破 no-auto-fail 字面约束，标 failed。
 *   该例外仅限重启恢复路径，运行时 openclawRunner 的 no-auto-fail（decideTerminalState）不动。
 *
 * @param {object} meta - fileManager.getMeta 返回的任务 meta
 * @param {object|null} outputCheck - fileManager.checkOutput 返回，仅 analyzing 状态需要
 * @param {object} [ctx] - { completedAt } 时间字段由调用方注入（纯函数不碰时间副作用）
 * @returns {{action:'reenqueue'|'complete'|'fail', patch:object, releaseSlot:'complete'|'fail'|null}}
 *   releaseSlot: 编排层据此调 queueManager.complete/fail 释放槽位；reenqueue 不释放（重新入队）
 */
function classifyTaskForRestore(meta, outputCheck, ctx = {}) {
  const { completedAt } = ctx;

  if (meta.status === 'queued') {
    return { action: 'reenqueue', patch: {}, releaseSlot: null };
  }

  // status === 'analyzing'
  if (outputCheck && outputCheck.complete) {
    return {
      action: 'complete',
      patch: { status: 'completed', completedAt },
      releaseSlot: 'complete'
    };
  }

  // 重启恢复：agent 进程已确定终止，产物不齐即为确定失败，标 failed 释放槽位
  const hasOutput = outputCheck && outputCheck.hasOutput;
  const missing = outputCheck && Array.isArray(outputCheck.missing) ? outputCheck.missing : [];
  const reason = hasOutput
    ? `服务重启，agent 进程已终止，产物不完整（缺 ${missing.join(', ')}），任务标记为失败`
    : '服务重启，agent 进程已终止且无任何产物，任务标记为失败';

  return {
    action: 'fail',
    patch: {
      status: 'failed',
      failReason: reason,
      failCategory: 'restart-recovery',
      completedAt
    },
    releaseSlot: 'fail'
  };
}

module.exports = { classifyTaskForRestore };
