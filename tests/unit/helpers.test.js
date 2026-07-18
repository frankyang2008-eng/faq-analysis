'use strict';

const { normalizeSession, inferSessionState } = require('../../src/routes/tasks/helpers');

describe('normalizeSession() — beta.2 sessions list --json 字段映射', () => {
  const NOW = 1_000_000_000_000; // 固定基准，避免 Date.now() 抖动

  test('由 updatedAt 计算 ageMs（不再依赖服务器相对值）', () => {
    const raw = { key: 'agent:main:t1', sessionId: 's1', status: 'done', model: 'gpt', updatedAt: new Date(NOW - 30_000).toISOString() };
    const n = normalizeSession(raw, NOW);
    expect(n.ageMs).toBe(30_000);
    expect(n.sessionId).toBe('s1');
  });

  test('updatedAt 为 epoch-ms 数字（beta.2 实测形状）也能算出 ageMs', () => {
    const raw = { key: 'agent:main:t1', sessionId: 's1', status: 'done', updatedAt: NOW - 30_000, ageMs: 999 };
    const n = normalizeSession(raw, NOW);
    expect(n.ageMs).toBe(30_000);
    expect(n.updatedAt).toBe(NOW - 30_000);
  });

  test('updatedAt 缺失时 ageMs 回落 raw.ageMs，再回落 0', () => {
    expect(normalizeSession({ key: 'k', ageMs: 5000 }, NOW).ageMs).toBe(5000);
    expect(normalizeSession({ key: 'k' }, NOW).ageMs).toBe(0);
  });

  test('abortedLastRun 缺失 → 由 status∈{failed,killed,timeout} 派生', () => {
    expect(normalizeSession({ status: 'failed' }, NOW).abortedLastRun).toBe(true);
    expect(normalizeSession({ status: 'killed' }, NOW).abortedLastRun).toBe(true);
    expect(normalizeSession({ status: 'timeout' }, NOW).abortedLastRun).toBe(true);
    expect(normalizeSession({ status: 'done' }, NOW).abortedLastRun).toBe(false);
  });

  test('显式 abortedLastRun=true 优先保留', () => {
    expect(normalizeSession({ status: 'done', abortedLastRun: true }, NOW).abortedLastRun).toBe(true);
  });

  test('thinkingLevel/modelProvider 缺失允许为 null，不抛错', () => {
    const n = normalizeSession({ key: 'k', status: 'running' }, NOW);
    expect(n.thinkingLevel).toBeNull();
    expect(n.modelProvider).toBeNull();
  });
});

describe('inferSessionState() — 用 normalizeSession 结果恢复状态判定', () => {
  const NOW = 1_000_000_000_000;

  test('failed 会话（status 派生 abortedLastRun）→ failed 状态', () => {
    const n = normalizeSession({ status: 'failed', updatedAt: new Date(NOW - 10_000).toISOString() }, NOW);
    const r = inferSessionState(n, { status: 'analyzing' });
    expect(r.sessionState).toBe('failed');
  });

  test('analyzing + 新鲜 updatedAt → processing', () => {
    const n = normalizeSession({ status: 'running', updatedAt: new Date(NOW - 10_000).toISOString() }, NOW);
    const r = inferSessionState(n, { status: 'analyzing' });
    expect(r.sessionState).toBe('processing');
  });

  test('analyzing + 陈旧 updatedAt(>5min) → stalled', () => {
    const n = normalizeSession({ status: 'running', updatedAt: new Date(NOW - 6 * 60 * 1000).toISOString() }, NOW);
    const r = inferSessionState(n, { status: 'analyzing' });
    expect(r.sessionState).toBe('stalled');
  });
});
