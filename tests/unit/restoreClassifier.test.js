'use strict';

const { classifyTaskForRestore } = require('../../src/services/restoreClassifier');

describe('classifyTaskForRestore', () => {
  const completedAt = '2026-01-01T00:00:00.000Z';

  test('queued → reenqueue，无 patch，incomplete=false', () => {
    const meta = { status: 'queued', id: 't1', agentId: 'a1', queuedAt: '2026-01-01T00:00:00.000Z' };
    const r = classifyTaskForRestore(meta, null, { completedAt });
    expect(r.action).toBe('reenqueue');
    expect(r.incomplete).toBe(false);
    expect(r.patch).toEqual({});
  });

  test('queued 状态不依赖 outputCheck（传 null 即可）', () => {
    const meta = { status: 'queued' };
    const r = classifyTaskForRestore(meta, null);
    expect(r.action).toBe('reenqueue');
  });

  test('analyzing + 产物完整 → complete，patch 含 status=completed', () => {
    const meta = { status: 'analyzing', id: 't1' };
    const outputCheck = { complete: true, hasOutput: true, files: ['a.md', 'b.md', 'c.json'], missing: [] };
    const r = classifyTaskForRestore(meta, outputCheck, { completedAt });
    expect(r.action).toBe('complete');
    expect(r.incomplete).toBe(false);
    expect(r.patch).toEqual({ status: 'completed', completedAt });
  });

  test('analyzing + 产物不完整(hasOutput) → hold，patch 含诊断字段 + incomplete=true', () => {
    const meta = { status: 'analyzing', id: 't1' };
    const outputCheck = { complete: false, hasOutput: true, files: ['a.md'], missing: ['revised-faq.md', 'score-summary.json'] };
    const r = classifyTaskForRestore(meta, outputCheck, { completedAt });
    expect(r.action).toBe('hold');
    expect(r.incomplete).toBe(true);
    expect(r.patch.failCategory).toBe('restart-recovery');
    expect(r.patch.failReason).toMatch(/产物不完整/);
    expect(r.patch.failReason).toMatch(/revised-faq\.md/);
    expect(r.patch.failReason).toMatch(/score-summary\.json/);
  });

  test('analyzing + 无输出 → hold，failReason 含「无输出」语义 + incomplete=true', () => {
    const meta = { status: 'analyzing', id: 't1' };
    const outputCheck = { complete: false, hasOutput: false, files: [], missing: ['revised-faq.md', 'analysis-report.md', 'score-summary.json'] };
    const r = classifyTaskForRestore(meta, outputCheck, { completedAt });
    expect(r.action).toBe('hold');
    expect(r.incomplete).toBe(true);
    expect(r.patch.failCategory).toBe('restart-recovery');
    // 无输出时 failReason 不应含「产物不完整」字样
    expect(r.patch.failReason).not.toMatch(/产物不完整/);
    expect(r.patch.failReason).toMatch(/已终止/);
  });

  test('no-auto-fail 不变量：hold 路径绝不写 status=failed', () => {
    const meta = { status: 'analyzing' };
    const r = classifyTaskForRestore(meta, { complete: false, hasOutput: false, missing: ['x'] }, { completedAt });
    expect(r.patch.status).toBeUndefined();
    expect(r.patch.status).not.toBe('failed');
    expect(r.patch.status).not.toBe('completed');
  });

  test('analyzing + outputCheck 为 null 时按无输出 hold 处理（防御）', () => {
    const meta = { status: 'analyzing' };
    const r = classifyTaskForRestore(meta, null, { completedAt });
    expect(r.action).toBe('hold');
    expect(r.incomplete).toBe(true);
    expect(r.patch.failCategory).toBe('restart-recovery');
  });

  test('missing 为非数组时 failReason 不抛错（防御）', () => {
    const meta = { status: 'analyzing' };
    const outputCheck = { complete: false, hasOutput: true, files: ['a.md'], missing: null };
    expect(() => classifyTaskForRestore(meta, outputCheck, { completedAt })).not.toThrow();
    const r = classifyTaskForRestore(meta, outputCheck, { completedAt });
    expect(r.action).toBe('hold');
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
