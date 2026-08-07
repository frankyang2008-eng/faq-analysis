'use strict';

/**
 * 启动恢复任务分类器（纯函数）
 *
 * 从 server.js#restoreQueue 抽取，把「半成品状态分类」逻辑独立成可单测的纯函数。
 * restoreQueue 只做编排（扫描 meta → checkOutput → 分类 → 落盘）。
 *
 * 分类规则：
 *   - completed/failed/aborted       → skip（终态任务不重新分类，不动 meta）
 *   - queued                         → reenqueue（重新入队等待调度）
 *   - analyzing + 产物完整            → complete（标 completed）
 *   - analyzing + pi 引擎 + 产物不齐  → fail（立即标 failed，不进复查：pi 无 Gateway 续跑）
 *   - analyzing + 产物不完整/无输出     → recheck（保持 analyzing + 写诊断字段 + 进复查队列）
 *
 * 复查机制（解决两个问题）：
 *   1. bind mount 时序：docker restart 后产物文件对容器内进程有短暂不可见窗口，
 *      restoreQueue 首扫可能误判「无输出」，需延迟复查确认。
 *   2. Gateway 续跑：OpenClaw Gateway 重启可能续跑未完成会话，60-120s 内补齐产物。
 *   编排层对 recheck 任务做最多 3 次、每次间隔 90s 的复查：
 *     - 任一次产物齐全 → 标 completed + 释放槽位
 *     - 3 次后仍不齐 → 标 failed + 释放槽位（此时 agent 已确定终止且产物确定缺失）
 *
 * no-auto-fail 边界（重启恢复例外，2026-06-24）：
 *   no-auto-fail 原意是「agent 可能还在跑、失败原因不确定时不标 failed」。
 *   重启恢复时 agent 进程已确定终止，但产物可能因 mount 时序瞬时不可见，故不立即
 *   判 failed，而是经 3 次 90s 复查确认产物确实缺失后才标 failed。这既避免误杀
 *   mount 时序导致的瞬时不可见任务，又在复查耗尽后释放槽位（不永久死锁）。
 *   该例外仅限重启恢复路径，运行时 openclawRunner 的 no-auto-fail（decideTerminalState）不动。
 *
 * @param {object} meta - fileManager.getMeta 返回的任务 meta
 * @param {object|null} outputCheck - fileManager.checkOutput 返回，仅 analyzing 状态需要
 * @param {object} [ctx] - { completedAt } 时间字段由调用方注入（纯函数不碰时间副作用）
 * @returns {{action:'skip'|'reenqueue'|'complete'|'fail'|'recheck', patch:object, releaseSlot:'complete'|'fail'|null}}
 *   releaseSlot: 编排层据此调 queueManager.complete/fail 释放槽位；skip/reenqueue/recheck 不释放
 *   （recheck 任务保持 analyzing 但不进 running Map，不占并发槽位，由复查机制最终释放）
 */
function classifyTaskForRestore(meta, outputCheck, ctx = {}) {
  const { completedAt } = ctx;

  // 终态短路：已 completed/failed/aborted 的任务不再重新分类，避免 mount 时序导致
  // checkOutput 不齐时把诊断字段写到已终态任务的 meta（status 与 failReason 自相矛盾的脏数据）
  if (meta.status === 'completed' || meta.status === 'failed' || meta.status === 'aborted') {
    return { action: 'skip', patch: {}, releaseSlot: null };
  }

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

  // pi 引擎：无 Gateway，进程随容器重启已死，立即判定（m1/M3）
  if (meta.engine === 'pi') {
    if (outputCheck && outputCheck.complete) {
      return { action: 'complete', patch: { status: 'completed', completedAt }, releaseSlot: 'complete' };
    }
    return {
      action: 'fail',
      patch: { status: 'failed', failReason: 'pi 任务随容器重启终止且产物不齐', failCategory: 'restart-recovery', completedAt },
      releaseSlot: 'fail'
    };
  }

  // 产物不完整/无输出：保持 analyzing + 写诊断字段，进复查队列（不立即 fail，等 mount 时序/Gateway 续跑）
  const hasOutput = outputCheck && outputCheck.hasOutput;
  const missing = outputCheck && Array.isArray(outputCheck.missing) ? outputCheck.missing : [];
  const reason = hasOutput
    ? `服务重启，agent 进程已终止，产物不完整（缺 ${missing.join(', ')}），进入复查队列等待产物补齐`
    : '服务重启，agent 进程已终止且暂无产物，进入复查队列等待产物补齐（可能是 mount 时序延迟）';

  return {
    action: 'recheck',
    patch: { failReason: reason, failCategory: 'restart-recovery' },
    releaseSlot: null
  };
}

/**
 * 复查结果判定纯函数：根据本次复查的产物状态决定下一步
 *
 * @param {object} outputCheck - fileManager.checkOutput 返回
 * @param {number} attempt - 当前复查次数（1-based）
 * @param {number} maxAttempts - 最大复查次数（默认 3）
 * @param {object} [ctx] - { completedAt } 时间字段由调用方注入
 * @returns {{action:'complete'|'recheck'|'fail', patch:object, releaseSlot:'complete'|'fail'|null, done:boolean}}
 *   - complete: 产物齐全，标 completed 释放槽位
 *   - recheck: 产物仍不齐但未达上限，继续等待下次复查
 *   - fail: 产物仍不齐且已达上限，标 failed 释放槽位（no-auto-fail 重启例外，复查耗尽后确定失败）
 */
function decideRecheckResult(outputCheck, attempt, maxAttempts = 3, ctx = {}) {
  const { completedAt } = ctx;
  const reachedLimit = attempt >= maxAttempts;

  if (outputCheck && outputCheck.complete) {
    return {
      action: 'complete',
      patch: { status: 'completed', completedAt, failReason: null, failCategory: null },
      releaseSlot: 'complete',
      done: true
    };
  }

  if (reachedLimit) {
    // 复查耗尽：agent 已确定终止且产物确定缺失，标 failed 释放槽位
    const hasOutput = outputCheck && outputCheck.hasOutput;
    const missing = outputCheck && Array.isArray(outputCheck.missing) ? outputCheck.missing : [];
    const reason = hasOutput
      ? `服务重启后经 ${maxAttempts} 次复查产物仍不完整（缺 ${missing.join(', ')}），agent 进程已终止，任务标记为失败`
      : `服务重启后经 ${maxAttempts} 次复查仍无任何产物，agent 进程已终止，任务标记为失败`;
    return {
      action: 'fail',
      patch: { status: 'failed', failReason: reason, failCategory: 'restart-recovery', completedAt },
      releaseSlot: 'fail',
      done: true
    };
  }

  // 产物仍不齐但未达上限，继续等待下次复查
  return {
    action: 'recheck',
    patch: {},
    releaseSlot: null,
    done: false
  };
}

module.exports = { classifyTaskForRestore, decideRecheckResult };
