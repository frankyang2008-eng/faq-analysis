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