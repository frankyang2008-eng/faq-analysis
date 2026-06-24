'use strict';

const { classifyTaskForRestore, decideRecheckResult } = require('../../src/services/restoreClassifier');

describe('classifyTaskForRestore', () => {
  const completedAt = '2026-01-01T00:00:00.000Z';

  test('completed 终态短路 → skip，不动 meta（避免 mount 时序把诊断字段写到已终态任务）', () => {
    const meta = { status: 'completed', id: 't1' };
    const r = classifyTaskForRestore(meta, null, { completedAt });
    expect(r.action).toBe('skip');
    expect(r.patch).toEqual({});
    expect(r.releaseSlot).toBeNull();
  });

  test('completed 终态短路：即便 outputCheck 不齐也不写 failReason（防脏数据）', () => {
    const meta = { status: 'completed', id: 't1' };
    // 模拟 mount 时序：产物实际齐全但 checkOutput 瞬时返回不齐
    const outputCheck = { complete: false, hasOutput: false, missing: ['x'] };
    const r = classifyTaskForRestore(meta, outputCheck, { completedAt });
    expect(r.action).toBe('skip');
    expect(r.patch.failReason).toBeUndefined();
    expect(r.patch.failCategory).toBeUndefined();
  });

  test('failed 终态短路 → skip', () => {
    const r = classifyTaskForRestore({ status: 'failed' }, null, { completedAt });
    expect(r.action).toBe('skip');
  });

  test('aborted 终态短路 → skip', () => {
    const r = classifyTaskForRestore({ status: 'aborted' }, null, { completedAt });
    expect(r.action).toBe('skip');
  });

  test('queued → reenqueue，无 patch，releaseSlot=null', () => {
    const meta = { status: 'queued', id: 't1', agentId: 'a1', queuedAt: '2026-01-01T00:00:00.000Z' };
    const r = classifyTaskForRestore(meta, null, { completedAt });
    expect(r.action).toBe('reenqueue');
    expect(r.releaseSlot).toBeNull();
    expect(r.patch).toEqual({});
  });

  test('queued 状态不依赖 outputCheck（传 null 即可）', () => {
    const meta = { status: 'queued' };
    const r = classifyTaskForRestore(meta, null);
    expect(r.action).toBe('reenqueue');
  });

  test('analyzing + 产物完整 → complete，patch 含 status=completed，releaseSlot=complete', () => {
    const meta = { status: 'analyzing', id: 't1' };
    const outputCheck = { complete: true, hasOutput: true, files: ['a.md', 'b.md', 'c.json'], missing: [] };
    const r = classifyTaskForRestore(meta, outputCheck, { completedAt });
    expect(r.action).toBe('complete');
    expect(r.releaseSlot).toBe('complete');
    expect(r.patch).toEqual({ status: 'completed', completedAt });
  });

  test('analyzing + 产物不完整(hasOutput) → recheck，patch 含诊断字段，releaseSlot=null（不占槽位）', () => {
    const meta = { status: 'analyzing', id: 't1' };
    const outputCheck = { complete: false, hasOutput: true, files: ['a.md'], missing: ['revised-faq.md', 'score-summary.json'] };
    const r = classifyTaskForRestore(meta, outputCheck, { completedAt });
    expect(r.action).toBe('recheck');
    expect(r.releaseSlot).toBeNull();
    expect(r.patch.failCategory).toBe('restart-recovery');
    expect(r.patch.failReason).toMatch(/产物不完整/);
    expect(r.patch.failReason).toMatch(/revised-faq\.md/);
    expect(r.patch.failReason).toMatch(/score-summary\.json/);
    // recheck 不写 status（保持 analyzing）
    expect(r.patch.status).toBeUndefined();
  });

  test('analyzing + 无输出 → recheck，failReason 含「无产物/mount 时序」语义，releaseSlot=null', () => {
    const meta = { status: 'analyzing', id: 't1' };
    const outputCheck = { complete: false, hasOutput: false, files: [], missing: ['revised-faq.md', 'analysis-report.md', 'score-summary.json'] };
    const r = classifyTaskForRestore(meta, outputCheck, { completedAt });
    expect(r.action).toBe('recheck');
    expect(r.releaseSlot).toBeNull();
    expect(r.patch.failCategory).toBe('restart-recovery');
    // 无输出时 failReason 不应含「产物不完整」字样
    expect(r.patch.failReason).not.toMatch(/产物不完整/);
    expect(r.patch.failReason).toMatch(/无产物|mount/);
  });

  test('no-auto-fail 守护：首扫阶段绝不标 failed，产物不齐走 recheck 保持 analyzing', () => {
    const meta = { status: 'analyzing' };
    const r = classifyTaskForRestore(meta, { complete: false, hasOutput: false, missing: ['x'] }, { completedAt });
    // 首扫不标 failed（留给复查耗尽后由 decideRecheckResult 标）
    expect(r.action).toBe('recheck');
    expect(r.patch.status).not.toBe('failed');
    expect(r.patch.status).not.toBe('completed');
  });

  test('analyzing + outputCheck 为 null 时按无输出 recheck 处理（防御）', () => {
    const meta = { status: 'analyzing' };
    const r = classifyTaskForRestore(meta, null, { completedAt });
    expect(r.action).toBe('recheck');
    expect(r.releaseSlot).toBeNull();
    expect(r.patch.failCategory).toBe('restart-recovery');
  });

  test('missing 为非数组时 failReason 不抛错（防御）', () => {
    const meta = { status: 'analyzing' };
    const outputCheck = { complete: false, hasOutput: true, files: ['a.md'], missing: null };
    expect(() => classifyTaskForRestore(meta, outputCheck, { completedAt })).not.toThrow();
    const r = classifyTaskForRestore(meta, outputCheck, { completedAt });
    expect(r.action).toBe('recheck');
    expect(r.patch.failReason).toMatch(/产物不完整/);
  });

  test('ctx 缺省时不抛错（completedAt 为 undefined，调用方应注入）', () => {
    const meta = { status: 'analyzing' };
    expect(() => classifyTaskForRestore(meta, { complete: true })).not.toThrow();
    const r = classifyTaskForRestore(meta, { complete: true });
    expect(r.action).toBe('complete');
    expect(r.patch.status).toBe('completed');
  });
});

describe('decideRecheckResult', () => {
  const completedAt = '2026-01-01T00:00:00.000Z';
  const maxAttempts = 3;

  test('产物齐全 → complete，标 completed + 清诊断字段，releaseSlot=complete，done=true', () => {
    const r = decideRecheckResult({ complete: true, hasOutput: true, missing: [] }, 1, maxAttempts, { completedAt });
    expect(r.action).toBe('complete');
    expect(r.releaseSlot).toBe('complete');
    expect(r.done).toBe(true);
    expect(r.patch.status).toBe('completed');
    expect(r.patch.failReason).toBeNull();
    expect(r.patch.failCategory).toBeNull();
  });

  test('产物不齐 + 未达上限（attempt < max）→ recheck，继续等待，done=false', () => {
    const r = decideRecheckResult({ complete: false, hasOutput: false, missing: ['x'] }, 1, maxAttempts, { completedAt });
    expect(r.action).toBe('recheck');
    expect(r.releaseSlot).toBeNull();
    expect(r.done).toBe(false);
    expect(r.patch).toEqual({});
  });

  test('产物不齐 + 第2次（attempt=2 < 3）→ 仍 recheck，done=false', () => {
    const r = decideRecheckResult({ complete: false, hasOutput: true, missing: ['x'] }, 2, maxAttempts, { completedAt });
    expect(r.action).toBe('recheck');
    expect(r.done).toBe(false);
  });

  test('产物不齐 + 达上限（attempt=3）→ fail，标 failed 释放槽位，done=true（no-auto-fail 重启例外，复查耗尽后确定失败）', () => {
    const outputCheck = { complete: false, hasOutput: false, missing: ['revised-faq.md', 'analysis-report.md', 'score-summary.json'] };
    const r = decideRecheckResult(outputCheck, 3, maxAttempts, { completedAt });
    expect(r.action).toBe('fail');
    expect(r.releaseSlot).toBe('fail');
    expect(r.done).toBe(true);
    expect(r.patch.status).toBe('failed');
    expect(r.patch.failCategory).toBe('restart-recovery');
    expect(r.patch.failReason).toMatch(/3 次复查/);
    expect(r.patch.failReason).toMatch(/无任何产物/);
  });

  test('产物不齐 + 达上限 + 有部分输出 → fail，failReason 含「产物不完整」+ 缺失文件', () => {
    const outputCheck = { complete: false, hasOutput: true, missing: ['score-summary.json'] };
    const r = decideRecheckResult(outputCheck, 3, maxAttempts, { completedAt });
    expect(r.action).toBe('fail');
    expect(r.patch.status).toBe('failed');
    expect(r.patch.failReason).toMatch(/产物仍不完整/);
    expect(r.patch.failReason).toMatch(/score-summary\.json/);
  });

  test('产物齐全优先于 attempt 上限：第3次复查时产物齐全仍标 completed（不死板按次数判 failed）', () => {
    const r = decideRecheckResult({ complete: true, hasOutput: true, missing: [] }, 3, maxAttempts, { completedAt });
    expect(r.action).toBe('complete');
    expect(r.patch.status).toBe('completed');
    expect(r.done).toBe(true);
  });

  test('maxAttempts 默认值为 3', () => {
    // attempt=3 + 默认上限 → fail
    const r = decideRecheckResult({ complete: false, hasOutput: false, missing: ['x'] }, 3);
    expect(r.action).toBe('fail');
  });

  test('自定义 maxAttempts：attempt=2 + max=2 → fail（达自定义上限）', () => {
    const r = decideRecheckResult({ complete: false, hasOutput: false, missing: ['x'] }, 2, 2, { completedAt });
    expect(r.action).toBe('fail');
    expect(r.done).toBe(true);
  });

  test('outputCheck 为 null 时按产物不齐处理（防御）', () => {
    const r1 = decideRecheckResult(null, 1, maxAttempts, { completedAt });
    expect(r1.action).toBe('recheck');
    const r2 = decideRecheckResult(null, 3, maxAttempts, { completedAt });
    expect(r2.action).toBe('fail');
    expect(r2.patch.failReason).toMatch(/无任何产物/);
  });

  test('ctx 缺省时不抛错', () => {
    expect(() => decideRecheckResult({ complete: true }, 1, maxAttempts)).not.toThrow();
    const r = decideRecheckResult({ complete: true }, 1, maxAttempts);
    expect(r.action).toBe('complete');
    expect(r.patch.status).toBe('completed');
  });
});
