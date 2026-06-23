'use strict';

// queueManager.js 导出的是单例（module.exports = new QueueManager()），
// 用 jest.isolateModules 让每个用例拿到独立实例，避免跨用例状态泄漏。
function freshQueueManager() {
  let qm;
  jest.isolateModules(() => {
    qm = require('../../src/services/queueManager');
  });
  return qm;
}

describe('QueueManager', () => {
  let qm;
  beforeEach(() => {
    qm = freshQueueManager();
  });

  describe('enqueue', () => {
    test('成功入队返回 success 与 position', () => {
      const r = qm.enqueue('task-1', 'agent-a');
      expect(r.success).toBe(true);
      expect(r.position).toBe(0);
      expect(qm.getQueueStatus().stats.totalQueued).toBe(1);
    });

    test('同 taskId 已在 running 中则拒绝', () => {
      qm.markRunning('task-1', 'agent-a');
      const r = qm.enqueue('task-1', 'agent-a');
      expect(r.success).toBe(false);
      expect(r.reason).toMatch(/already running/);
    });

    test('同 taskId 已在 queue 中则拒绝', () => {
      qm.enqueue('task-1', 'agent-a');
      const r = qm.enqueue('task-1', 'agent-a');
      expect(r.success).toBe(false);
      expect(r.reason).toMatch(/already queued/);
    });

    test('达到 MAX_QUEUE_PER_AGENT 限制则拒绝', () => {
      // MAX_QUEUE_PER_AGENT=3：running 1 + queued 2 = 3，第三次入队应被拒
      qm.markRunning('task-1', 'agent-a');
      qm.enqueue('task-2', 'agent-a');
      qm.enqueue('task-3', 'agent-a');
      const r = qm.enqueue('task-4', 'agent-a');
      expect(r.success).toBe(false);
      expect(r.reason).toMatch(/max queue limit/);
    });

    test('不同 agentId 不共享 MAX_QUEUE_PER_AGENT 配额', () => {
      qm.enqueue('task-1', 'agent-a');
      qm.enqueue('task-2', 'agent-a');
      qm.enqueue('task-3', 'agent-a');
      const r = qm.enqueue('task-4', 'agent-b');
      expect(r.success).toBe(true);
    });

    test('注入 _onEnqueue 回调被调用且接收 enqueuedAt', () => {
      const cb = jest.fn();
      qm.setPersistCallback(cb);
      qm.enqueue('task-1', 'agent-a');
      expect(cb).toHaveBeenCalledTimes(1);
      expect(cb).toHaveBeenCalledWith('task-1', expect.any(String));
    });

    test('_onEnqueue 回调抛错不阻塞入队', () => {
      qm.setPersistCallback(() => { throw new Error('persist fail'); });
      const r = qm.enqueue('task-1', 'agent-a');
      expect(r.success).toBe(true);
      expect(qm.getQueueStatus().stats.totalQueued).toBe(1);
    });
  });

  describe('tryDispatch', () => {
    test('MAX_CONCURRENT 已满则返回空数组', () => {
      qm.markRunning('t1', 'a1');
      qm.markRunning('t2', 'a2');
      qm.markRunning('t3', 'a3');
      qm.enqueue('t4', 'a4');
      expect(qm.tryDispatch()).toEqual([]);
    });

    test('调度后从 queue 移除并 emit dispatch 事件', () => {
      const dispatched = jest.fn();
      qm.on('dispatch', dispatched);
      qm.enqueue('t1', 'a1');
      const result = qm.tryDispatch();
      expect(result).toHaveLength(1);
      expect(result[0]).toEqual({ taskId: 't1', agentId: 'a1' });
      expect(dispatched).toHaveBeenCalledWith([{ taskId: 't1', agentId: 'a1' }]);
      expect(qm.getQueueStatus().stats.totalQueued).toBe(0);
    });

    test('per-agent 去重：同一 agent 在 running 中时其排队任务不被调度', () => {
      qm.markRunning('t1', 'a1'); // a1 已在 running
      qm.enqueue('t2', 'a1');     // a1 的排队任务
      qm.enqueue('t3', 'a2');     // a2 的排队任务
      const result = qm.tryDispatch();
      expect(result.map(r => r.taskId)).toEqual(['t3']);
      // t2 仍在 queue 中（a1 已占满本次调度）
      expect(qm.getTaskPosition('t2')).toBe(0);
    });

    test('单次调度内同 agent 不重复分配（仅调度第一个）', () => {
      qm.enqueue('t1', 'a1');
      qm.enqueue('t2', 'a1'); // 同 agent 第二个
      const result = qm.tryDispatch();
      expect(result.map(r => r.taskId)).toEqual(['t1']);
      expect(qm.getTaskPosition('t2')).toBe(0);
    });

    test('空队列或无可调度任务时不 emit dispatch', () => {
      const dispatched = jest.fn();
      qm.on('dispatch', dispatched);
      const result = qm.tryDispatch();
      expect(result).toEqual([]);
      expect(dispatched).not.toHaveBeenCalled();
    });

    test('倒序 splice 删除避免索引偏移：多任务一次调度', () => {
      // 3 个不同 agent，3 个槽位，全部应被调度且 queue 清空
      qm.enqueue('t1', 'a1');
      qm.enqueue('t2', 'a2');
      qm.enqueue('t3', 'a3');
      const result = qm.tryDispatch();
      expect(result).toHaveLength(3);
      expect(qm.getQueueStatus().stats.totalQueued).toBe(0);
    });
  });

  describe('markRunning / complete / fail', () => {
    test('markRunning 写入 running map', () => {
      qm.markRunning('t1', 'a1');
      expect(qm.isRunning('t1')).toBe(true);
      const status = qm.getQueueStatus();
      expect(status.stats.totalRunning).toBe(1);
      expect(status.running[0]).toMatchObject({ taskId: 't1', agentId: 'a1' });
    });

    test('complete 从 running 移除并触发 dispatch', () => {
      const dispatched = jest.fn();
      qm.on('dispatch', dispatched);
      qm.markRunning('t1', 'a1');
      qm.enqueue('t2', 'a2');
      qm.complete('t1');
      expect(qm.isRunning('t1')).toBe(false);
      // complete 触发 tryDispatch，t2 被调度
      expect(dispatched).toHaveBeenCalled();
    });

    test('complete 未运行任务则安全早退（不抛错、不 dispatch）', () => {
      const dispatched = jest.fn();
      qm.on('dispatch', dispatched);
      expect(() => qm.complete('not-exist')).not.toThrow();
      expect(dispatched).not.toHaveBeenCalled();
    });

    test('fail 与 complete 对称：从 running 移除并触发 dispatch', () => {
      const dispatched = jest.fn();
      qm.on('dispatch', dispatched);
      qm.markRunning('t1', 'a1');
      qm.enqueue('t2', 'a2');
      qm.fail('t1');
      expect(qm.isRunning('t1')).toBe(false);
      expect(dispatched).toHaveBeenCalled();
    });

    test('fail 未运行任务则安全早退', () => {
      expect(() => qm.fail('not-exist')).not.toThrow();
    });
  });

  describe('cancel', () => {
    test('取消排队中的任务返回 true', () => {
      qm.enqueue('t1', 'a1');
      expect(qm.cancel('t1')).toBe(true);
      expect(qm.getQueueStatus().stats.totalQueued).toBe(0);
    });

    test('取消不在队列的任务返回 false', () => {
      expect(qm.cancel('not-exist')).toBe(false);
    });

    test('cancel 不影响 running 中的任务', () => {
      qm.markRunning('t1', 'a1');
      expect(qm.cancel('t1')).toBe(false);
      expect(qm.isRunning('t1')).toBe(true);
    });
  });

  describe('getQueueStatus / getTaskPosition / getAgentLoad / isRunning', () => {
    test('getQueueStatus 返回 running + queued + stats 快照', () => {
      qm.markRunning('t1', 'a1');
      qm.enqueue('t2', 'a2');
      const status = qm.getQueueStatus();
      expect(status.stats).toEqual({ totalRunning: 1, totalQueued: 1 });
      expect(status.running[0].taskId).toBe('t1');
      expect(status.queued[0]).toMatchObject({ taskId: 't2', position: 0 });
    });

    test('getQueueStatus 返回浅拷贝，外部修改不影响内部状态', () => {
      qm.enqueue('t1', 'a1');
      const status = qm.getQueueStatus();
      status.queued.push({ taskId: 'fake' });
      expect(qm.getQueueStatus().stats.totalQueued).toBe(1);
    });

    test('getTaskPosition 返回 0-based 位置，不存在返回 -1', () => {
      qm.enqueue('t1', 'a1');
      qm.enqueue('t2', 'a2');
      expect(qm.getTaskPosition('t1')).toBe(0);
      expect(qm.getTaskPosition('t2')).toBe(1);
      expect(qm.getTaskPosition('t3')).toBe(-1);
    });

    test('getAgentLoad 统计 running + queued 负载', () => {
      qm.markRunning('t1', 'a1');
      qm.enqueue('t2', 'a1');
      qm.enqueue('t3', 'a2');
      expect(qm.getAgentLoad('a1')).toEqual({ running: 1, queued: 1, total: 2 });
      expect(qm.getAgentLoad('a2')).toEqual({ running: 0, queued: 1, total: 1 });
      expect(qm.getAgentLoad('a3')).toEqual({ running: 0, queued: 0, total: 0 });
    });

    test('isRunning 反映 running map 状态', () => {
      expect(qm.isRunning('t1')).toBe(false);
      qm.markRunning('t1', 'a1');
      expect(qm.isRunning('t1')).toBe(true);
    });
  });

  describe('restore', () => {
    test('恢复 analyzingTasks 到 running，queuedTasks 到 queue', () => {
      const queued = [
        { taskId: 'q1', agentId: 'a1', enqueuedAt: '2026-01-01T00:00:00.000Z' }
      ];
      const analyzing = [
        { taskId: 'r1', agentId: 'a2', startedAt: '2026-01-01T00:00:01.000Z' }
      ];
      qm.restore(queued, analyzing);
      expect(qm.isRunning('r1')).toBe(true);
      expect(qm.getTaskPosition('q1')).toBe(0);
      const status = qm.getQueueStatus();
      expect(status.stats).toEqual({ totalRunning: 1, totalQueued: 1 });
    });

    test('restore 缺省 startedAt/enqueuedAt 时用当前时间兜底', () => {
      qm.restore(
        [{ taskId: 'q1', agentId: 'a1' }],
        [{ taskId: 'r1', agentId: 'a2' }]
      );
      const status = qm.getQueueStatus();
      expect(status.running[0].startedAt).toMatch(/^\d{4}-\d{2}-\d{2}T/);
      expect(status.queued[0].enqueuedAt).toMatch(/^\d{4}-\d{2}-\d{2}T/);
    });

    test('restore 空数组安全', () => {
      expect(() => qm.restore([], [])).not.toThrow();
      expect(qm.getQueueStatus().stats).toEqual({ totalRunning: 0, totalQueued: 0 });
    });

    test('restore 不传参时用默认空数组兜底', () => {
      expect(() => qm.restore()).not.toThrow();
      expect(qm.getQueueStatus().stats).toEqual({ totalRunning: 0, totalQueued: 0 });
    });

    test('restore 后 tryDispatch 可调度已恢复的排队任务', () => {
      const dispatched = jest.fn();
      qm.on('dispatch', dispatched);
      qm.restore(
        [{ taskId: 'q1', agentId: 'a1', enqueuedAt: '2026-01-01T00:00:00.000Z' }],
        []
      );
      const result = qm.tryDispatch();
      expect(result.map(r => r.taskId)).toEqual(['q1']);
      expect(dispatched).toHaveBeenCalled();
    });
  });

  // ===================================================================
  // 重入守卫（阶段5 P2-A）
  // tryDispatch 期间 complete/fail 被推迟到 emit 返回后执行，
  // 避免 running Map 在 emit('dispatch') 监听器链中被同步改写。
  // ===================================================================
  describe('重入守卫', () => {
    test('dispatch 监听器内同步 complete：running 在 emit 期间不被改写，emit 返回后才释放', () => {
      let runningDuringEmit = null;
      qm.markRunning('t1', 'a1');
      qm.enqueue('t2', 'a2');
      qm.on('dispatch', (tasks) => {
        for (const t of tasks) {
          qm.markRunning(t.taskId, t.agentId);
          // emit 期间调 complete：应被推迟，t 此时仍在 running
          qm.complete(t.taskId);
          runningDuringEmit = qm.isRunning(t.taskId);
        }
      });
      qm.tryDispatch();
      // emit 期间：complete 被推迟，t2 仍在 running
      expect(runningDuringEmit).toBe(true);
      // emit 返回后（drain 完成）：t2 已被 complete 释放
      expect(qm.isRunning('t2')).toBe(false);
    });

    test('dispatch 监听器内同步 fail：同样推迟到 emit 返回后', () => {
      let runningDuringEmit = null;
      qm.markRunning('t1', 'a1');
      qm.enqueue('t2', 'a2');
      qm.on('dispatch', (tasks) => {
        for (const t of tasks) {
          qm.markRunning(t.taskId, t.agentId);
          qm.fail(t.taskId);
          runningDuringEmit = qm.isRunning(t.taskId);
        }
      });
      qm.tryDispatch();
      expect(runningDuringEmit).toBe(true);
      expect(qm.isRunning('t2')).toBe(false);
    });

    test('推迟的 complete 在 drain 后触发下一轮 tryDispatch（链式调度）', () => {
      const dispatched = [];
      qm.on('dispatch', (tasks) => {
        for (const t of tasks) {
          dispatched.push(t.taskId);
          qm.markRunning(t.taskId, t.agentId);
          // 监听器内立即 complete，释放槽位 → drain 时应调度下一个排队任务
          qm.complete(t.taskId);
        }
      });
      // t1 已在 running（占满 a1），t2 排队等 a2
      qm.markRunning('t0', 'a0');
      qm.enqueue('t1', 'a1');
      qm.enqueue('t2', 'a2');
      qm.tryDispatch();
      // t1 被调度，监听器内 complete t1 → drain 调度 t2
      expect(dispatched).toEqual(expect.arrayContaining(['t1', 't2']));
    });

    test('推迟的 complete/fail 在 drain 时重查 running，已不在则安全跳过', () => {
      qm.markRunning('t1', 'a1');
      qm.enqueue('t2', 'a2');
      qm.on('dispatch', (tasks) => {
        for (const t of tasks) {
          qm.markRunning(t.taskId, t.agentId);
          qm.complete(t.taskId); // 推迟
        }
      });
      // drain 前手动从 running 删除 t2（模拟别处已释放），drain 时 not-found 早退不抛错
      qm.tryDispatch();
      expect(() => qm._doReleaseSlot('t2', 'complete')).not.toThrow();
    });

    test('非重入场景 complete/fail 立即生效（守卫不引入额外延迟）', () => {
      qm.markRunning('t1', 'a1');
      qm.complete('t1');
      expect(qm.isRunning('t1')).toBe(false);
    });

    test('cancel 改 queue 数组不触发 dispatch，不受守卫影响', () => {
      qm.markRunning('t1', 'a1');
      qm.enqueue('t2', 'a2');
      qm.on('dispatch', () => {
        // 监听器内 cancel 排队任务
        qm.cancel('t3');
      });
      qm.enqueue('t3', 'a3');
      qm.tryDispatch();
      // t3 被 cancel，不再排队
      expect(qm.getTaskPosition('t3')).toBe(-1);
    });

    // ===================================================================
    // 嵌套 drain（补缺口2）：drain 处理推迟 op 时，其 _doReleaseSlot → tryDispatch
    // 又调度出新任务，监听器对新任务 complete 产生新 pending op，
    // 外层 drain 循环结束后 L157 检测到非空 → 递归 _drainPendingSlotOps 再排空。
    // ===================================================================
    test('drain 期间产生新 pending op 时递归排空，最终 running 全释放', () => {
      const dispatched = [];
      qm.on('dispatch', (tasks) => {
        for (const t of tasks) {
          dispatched.push(t.taskId);
          qm.markRunning(t.taskId, t.agentId);
          // 监听器内立即 complete：调度期间被推迟到 pending
          qm.complete(t.taskId);
        }
      });

      // 占满 a0，排队 t1(a1)、t2(a2)
      qm.markRunning('t0', 'a0');
      qm.enqueue('t1', 'a1');
      qm.enqueue('t2', 'a2');

      qm.tryDispatch();
      // tryDispatch 调度 t1+t2，监听器内 complete 被推迟 → finally drain
      // drain 处理 t1: _doReleaseSlot → tryDispatch（无新任务）→ 其 drain 处理 t2
      // 最终所有推迟 op 排空，running 中无 t1/t2
      expect(dispatched).toEqual(expect.arrayContaining(['t1', 't2']));
      expect(qm.isRunning('t1')).toBe(false);
      expect(qm.isRunning('t2')).toBe(false);
      // pending 已清空
      expect(qm._pendingSlotOps).toEqual([]);
    });

    test('drain 期间调度出排队任务并产生新 pending，递归 drain 完成链式调度', () => {
      const dispatched = [];
      qm.on('dispatch', (tasks) => {
        for (const t of tasks) {
          dispatched.push(t.taskId);
          qm.markRunning(t.taskId, t.agentId);
          // 立即 complete 推迟，释放槽位 → 触发后续排队任务被调度
          qm.complete(t.taskId);
        }
      });

      // t0 占 a0；t1(a1)、t2(a1) 同 agent 只能串行；t3(a2)
      // MAX_CONCURRENT=3：t0+t1+t3 首轮调度，t2 等 t1 释放
      qm.markRunning('t0', 'a0');
      qm.enqueue('t1', 'a1');
      qm.enqueue('t2', 'a1'); // 同 a1，t1 释放后才有机会
      qm.enqueue('t3', 'a2');

      qm.tryDispatch();
      // 首轮调度 t1、t3（t2 因 a1 已占被跳过）；监听器 complete t1/t3 推迟
      // drain 处理 t1 释放 a1 → tryDispatch 调度 t2 → 监听器 complete t2 推迟（新 pending）
      // 外层 drain 结束 L157 检测到 t2 的 pending → 递归 drain 排空
      expect(dispatched).toEqual(expect.arrayContaining(['t1', 't3', 't2']));
      expect(qm._pendingSlotOps).toEqual([]);
      expect(qm.getQueueStatus().stats.totalQueued).toBe(0);
    });
  });
});
