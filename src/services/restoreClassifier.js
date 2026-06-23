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
 *   - analyzing + 产物不完整(hasOutput) → hold（保持 analyzing + 写诊断字段 + 标记延迟复查）
 *   - analyzing + 无输出               → hold（保持 analyzing + 写诊断字段 + 标记延迟复查）
 *
 * 不变量：hold 路径绝不写 status='failed'，保持 analyzing 由用户决策（需求 #5 no auto-fail）。
 *
 * @param {object} meta - fileManager.getMeta 返回的任务 meta
 * @param {object|null} outputCheck - fileManager.checkOutput 返回，仅 analyzing 状态需要
 * @param {object} [ctx] - { completedAt } 时间字段由调用方注入（纯函数不碰时间副作用）
 * @returns {{action:'reenqueue'|'complete'|'hold', patch:object, incomplete:boolean}}
 */
function classifyTaskForRestore(meta, outputCheck, ctx = {}) {
  const { completedAt } = ctx;

  if (meta.status === 'queued') {
    return { action: 'reenqueue', patch: {}, incomplete: false };
  }

  // status === 'analyzing'
  if (outputCheck && outputCheck.complete) {
    return {
      action: 'complete',
      patch: { status: 'completed', completedAt },
      incomplete: false
    };
  }

  // 产物不完整或无输出：保持 analyzing，写诊断字段，标记延迟复查
  const hasOutput = outputCheck && outputCheck.hasOutput;
  const missing = outputCheck && Array.isArray(outputCheck.missing) ? outputCheck.missing : [];
  const reason = hasOutput
    ? `服务重启，agent 进程已终止，产物不完整（缺 ${missing.join(', ')}），请用户决定是否放弃或重试`
    : '服务重启，agent 进程已终止，请用户决定是否放弃或重试';

  return {
    action: 'hold',
    patch: { failReason: reason, failCategory: 'restart-recovery' },
    incomplete: true
  };
}

module.exports = { classifyTaskForRestore };
