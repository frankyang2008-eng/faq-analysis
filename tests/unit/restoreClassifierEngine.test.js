// tests/unit/restoreClassifierEngine.test.js
'use strict';
const { classifyTaskForRestore } = require('../../src/services/restoreClassifier');

describe('pi 任务重启恢复 immediate', () => {
  test('pi + analyzing + 产物不齐 → fail（不进 recheck）', () => {
    const d = classifyTaskForRestore(
      { status: 'analyzing', engine: 'pi', id: 't1' },
      { complete: false },
      { completedAt: 'x' }
    );
    expect(d.action).toBe('fail');
    expect(d.releaseSlot).toBe('fail');
  });

  test('pi + analyzing + 产物齐全 → complete', () => {
    const d = classifyTaskForRestore(
      { status: 'analyzing', engine: 'pi', id: 't2' },
      { complete: true },
      { completedAt: 'x' }
    );
    expect(d.action).toBe('complete');
  });

  test('openclaw + analyzing + 产物不齐 → recheck（行为不变）', () => {
    const d = classifyTaskForRestore(
      { status: 'analyzing', engine: 'openclaw', id: 't3' },
      { complete: false },
      { completedAt: 'x' }
    );
    expect(d.action).toBe('recheck');
  });
});

describe('dsh 任务重启恢复 immediate（与 pi 同语义：auto-fail，无 Gateway 续跑）', () => {
  test('dsh + analyzing + 产物不齐 → fail（不进 recheck）', () => {
    const d = classifyTaskForRestore(
      { status: 'analyzing', engine: 'dsh', id: 'd1' },
      { complete: false },
      { completedAt: 'x' }
    );
    expect(d.action).toBe('fail');
    expect(d.releaseSlot).toBe('fail');
    expect(d.patch.status).toBe('failed');
    expect(d.patch.failCategory).toBe('restart-recovery');
  });

  test('dsh + analyzing + 产物齐全 → complete', () => {
    const d = classifyTaskForRestore(
      { status: 'analyzing', engine: 'dsh', id: 'd2' },
      { complete: true },
      { completedAt: 'x' }
    );
    expect(d.action).toBe('complete');
    expect(d.releaseSlot).toBe('complete');
  });
});