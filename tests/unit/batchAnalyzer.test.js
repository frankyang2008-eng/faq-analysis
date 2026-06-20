'use strict';

/**
 * batchAnalyzer 单元测试
 * 重点覆盖策略 A：遇 429 立即中断后续触发
 */

const {
  runBatchTriggerLoop,
  summarizeBatchResult,
} = require('../../public/js/batchAnalyzer');

// 工厂函数：构造一个待触发任务（status='uploaded'）
function makeTask(taskId) {
  return { taskId, status: 'uploaded', error: '' };
}

// 工厂函数：构造一个 429 队列满错误
function makeQueueFullError() {
  const err = new Error('Agent 队列已满');
  err.isQueueFull = true;
  return err;
}

describe('batchAnalyzer.runBatchTriggerLoop - 策略A 429处理', () => {
  test('全部成功：所有任务都标记为 triggered', async () => {
    const tasks = [makeTask('t1'), makeTask('t2'), makeTask('t3')];
    const triggerFn = jest.fn().mockResolvedValue();

    const stats = await runBatchTriggerLoop(tasks, triggerFn);

    expect(stats).toEqual({ triggered: 3, queueFull: 0, failed: 0 });
    expect(tasks.map(t => t.status)).toEqual(['triggered', 'triggered', 'triggered']);
    expect(triggerFn).toHaveBeenCalledTimes(3);
  });

  test('触发遇429立即停止：第3个任务429后，第4、5个任务标记为 queue_full 不再调用 triggerFn', async () => {
    const tasks = [
      makeTask('t1'),
      makeTask('t2'),
      makeTask('t3'),
      makeTask('t4'),
      makeTask('t5'),
    ];
    const triggerFn = jest.fn()
      .mockResolvedValueOnce()
      .mockResolvedValueOnce()
      .mockRejectedValueOnce(makeQueueFullError());
    // 注意：mockRejectedValueOnce 后的调用会返回 undefined（resolved），所以策略A必须靠 queueFullHit 判断中断

    const stats = await runBatchTriggerLoop(tasks, triggerFn);

    expect(stats).toEqual({ triggered: 2, queueFull: 3, failed: 0 });
    expect(tasks[0].status).toBe('triggered');
    expect(tasks[1].status).toBe('triggered');
    expect(tasks[2].status).toBe('queue_full');
    expect(tasks[3].status).toBe('queue_full');
    expect(tasks[4].status).toBe('queue_full');
    expect(tasks[3].error).toBe('Agent 队列已满，未触发');
    expect(triggerFn).toHaveBeenCalledTimes(3); // 关键断言：策略A中断后不再调用
  });

  test('全部429：第一个任务就遇429，其余全部标记 queue_full', async () => {
    const tasks = [makeTask('t1'), makeTask('t2'), makeTask('t3')];
    const triggerFn = jest.fn().mockRejectedValue(makeQueueFullError());

    const stats = await runBatchTriggerLoop(tasks, triggerFn);

    expect(stats).toEqual({ triggered: 0, queueFull: 3, failed: 0 });
    expect(triggerFn).toHaveBeenCalledTimes(1); // 仅调用一次就中断
  });

  test('普通错误不中断：单个任务失败但其他继续触发', async () => {
    const tasks = [makeTask('t1'), makeTask('t2'), makeTask('t3')];
    const triggerFn = jest.fn()
      .mockResolvedValueOnce()
      .mockRejectedValueOnce(new Error('网络错误'))
      .mockResolvedValueOnce();

    const stats = await runBatchTriggerLoop(tasks, triggerFn);

    expect(stats).toEqual({ triggered: 2, queueFull: 0, failed: 1 });
    expect(tasks[0].status).toBe('triggered');
    expect(tasks[1].status).toBe('failed');
    expect(tasks[1].error).toBe('网络错误');
    expect(tasks[2].status).toBe('triggered');
    expect(triggerFn).toHaveBeenCalledTimes(3); // 普通错误不中断
  });

  test('混合场景：成功+失败+429依次出现，429后立即停止', async () => {
    const tasks = [makeTask('t1'), makeTask('t2'), makeTask('t3'), makeTask('t4')];
    const triggerFn = jest.fn()
      .mockResolvedValueOnce()                          // t1 成功
      .mockRejectedValueOnce(new Error('网络错误'))      // t2 失败
      .mockRejectedValueOnce(makeQueueFullError());      // t3 429

    const stats = await runBatchTriggerLoop(tasks, triggerFn);

    expect(stats).toEqual({ triggered: 1, queueFull: 2, failed: 1 });
    expect(tasks.map(t => t.status)).toEqual([
      'triggered',
      'failed',
      'queue_full',
      'queue_full',
    ]);
    expect(triggerFn).toHaveBeenCalledTimes(3);
  });

  test('空任务列表：返回零统计', async () => {
    const triggerFn = jest.fn();
    const stats = await runBatchTriggerLoop([], triggerFn);

    expect(stats).toEqual({ triggered: 0, queueFull: 0, failed: 0 });
    expect(triggerFn).not.toHaveBeenCalled();
  });

  test('单任务成功', async () => {
    const tasks = [makeTask('t1')];
    const triggerFn = jest.fn().mockResolvedValue();

    const stats = await runBatchTriggerLoop(tasks, triggerFn);

    expect(stats).toEqual({ triggered: 1, queueFull: 0, failed: 0 });
    expect(tasks[0].status).toBe('triggered');
  });

  test('错误对象无 isQueueFull 字段：视为普通错误', async () => {
    const tasks = [makeTask('t1'), makeTask('t2')];
    const triggerFn = jest.fn()
      .mockRejectedValueOnce(new Error('400 Bad Request'))
      .mockResolvedValueOnce();

    const stats = await runBatchTriggerLoop(tasks, triggerFn);

    expect(stats).toEqual({ triggered: 1, queueFull: 0, failed: 1 });
    expect(tasks[0].status).toBe('failed');
    expect(tasks[1].status).toBe('triggered');
  });
});

describe('batchAnalyzer.summarizeBatchResult - 结果汇总文案', () => {
  test('全部成功：仅显示成功数', () => {
    expect(summarizeBatchResult({ triggered: 3, queueFull: 0, failed: 0 }))
      .toBe('3 个任务已开始分析');
  });

  test('成功+队列满', () => {
    expect(summarizeBatchResult({ triggered: 2, queueFull: 3, failed: 0 }))
      .toBe('2 个任务已开始分析，3 个因 Agent 队列已满未触发（可在任务列表手动触发）');
  });

  test('成功+队列满+失败', () => {
    expect(summarizeBatchResult({ triggered: 1, queueFull: 2, failed: 1 }))
      .toBe('1 个任务已开始分析，2 个因 Agent 队列已满未触发（可在任务列表手动触发），1 个失败');
  });

  test('全部失败', () => {
    expect(summarizeBatchResult({ triggered: 0, queueFull: 0, failed: 3 }))
      .toBe('0 个任务已开始分析，3 个失败');
  });
});
