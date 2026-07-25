'use strict';

const {
  deriveDisplayStatus,
  displayStatusMeta,
  resolveQueuePosition,
  formatElapsed,
  formatAgo,
} = require('../../public/js/taskDisplay');

describe('deriveDisplayStatus', () => {
  test('analyzing 且有 failReason 派生为 needs_attention', () => {
    expect(deriveDisplayStatus({ status: 'analyzing', failReason: 'CLI exit 1' }))
      .toBe('needs_attention');
  });

  test('analyzing 且无 failReason 保持 analyzing', () => {
    expect(deriveDisplayStatus({ status: 'analyzing' })).toBe('analyzing');
    expect(deriveDisplayStatus({ status: 'analyzing', failReason: '' })).toBe('analyzing');
    expect(deriveDisplayStatus({ status: 'analyzing', failReason: null })).toBe('analyzing');
  });

  test('其余状态原样透传', () => {
    for (const s of ['pending', 'queued', 'completed', 'failed']) {
      expect(deriveDisplayStatus({ status: s })).toBe(s);
    }
  });

  test('failed 带 failReason 不派生 needs_attention（仅 analyzing 派生）', () => {
    expect(deriveDisplayStatus({ status: 'failed', failReason: 'x' })).toBe('failed');
  });

  test('aborted 原样透传，带 failReason 也不派生 needs_attention', () => {
    expect(deriveDisplayStatus({ status: 'aborted' })).toBe('aborted');
    expect(deriveDisplayStatus({ status: 'aborted', failReason: '用户主动放弃任务' })).toBe('aborted');
  });

  test('空入参与未知状态回退 pending', () => {
    expect(deriveDisplayStatus(null)).toBe('pending');
    expect(deriveDisplayStatus({})).toBe('pending');
    expect(deriveDisplayStatus({ status: 'weird' })).toBe('pending');
  });
});

describe('displayStatusMeta', () => {
  test('六个展示状态各有 label/tone/pulse', () => {
    expect(displayStatusMeta('analyzing')).toEqual({ label: '分析中', tone: 'blue', pulse: true });
    expect(displayStatusMeta('needs_attention')).toEqual({ label: '需要处理', tone: 'orange', pulse: false });
    expect(displayStatusMeta('pending').label).toBe('待分析');
    expect(displayStatusMeta('queued').label).toBe('排队中');
    expect(displayStatusMeta('completed').tone).toBe('green');
    expect(displayStatusMeta('failed').tone).toBe('red');
  });

  test('未知状态回退 pending 配置', () => {
    expect(displayStatusMeta('nope')).toEqual(displayStatusMeta('pending'));
  });

  test('aborted 有独立展示配置', () => {
    expect(displayStatusMeta('aborted')).toEqual({ label: '已放弃', tone: 'gray', pulse: false });
  });
});

describe('resolveQueuePosition', () => {
  test('优先使用后端 queuePosition', () => {
    expect(resolveQueuePosition({ status: 'queued', queuePosition: 2 }, [])).toBe(2);
    expect(resolveQueuePosition({ status: 'queued', queuePosition: 0 }, [])).toBe(0);
  });

  test('无 queuePosition 时按同 agent queuedAt 排序推算', () => {
    const tasks = [
      { id: 'a', status: 'queued', agentId: 'g1', queuedAt: '2026-07-25T10:00:02Z' },
      { id: 'b', status: 'queued', agentId: 'g1', queuedAt: '2026-07-25T10:00:01Z' },
      { id: 'c', status: 'queued', agentId: 'g2', queuedAt: '2026-07-25T10:00:00Z' },
      { id: 'd', status: 'analyzing', agentId: 'g1' },
    ];
    expect(resolveQueuePosition(tasks[0], tasks)).toBe(1); // a 在 b 之后
    expect(resolveQueuePosition(tasks[1], tasks)).toBe(0);
    expect(resolveQueuePosition(tasks[2], tasks)).toBe(0); // g2 独占
  });

  test('queuePosition 为 -1 或 NaN 时不直接返回，回退 queuedAt 推算', () => {
    const task = { id: 'a', status: 'queued', queuePosition: -1, queuedAt: '2026-07-25T10:00:00Z', agentId: 'g1' };
    const tasks = [task];
    expect(resolveQueuePosition(task, tasks)).toBe(0);
    const nanTask = { ...task, queuePosition: NaN };
    expect(resolveQueuePosition(nanTask, [nanTask])).toBe(0);
  });

  test('非 queued / 缺 queuedAt / 列表缺失时返回 null', () => {
    expect(resolveQueuePosition({ status: 'analyzing' }, [])).toBe(null);
    expect(resolveQueuePosition({ status: 'queued' }, [])).toBe(null);
    expect(resolveQueuePosition({ status: 'queued', queuedAt: 'x', id: 'z' }, null)).toBe(null);
    expect(resolveQueuePosition(null, [])).toBe(null);
  });
});

describe('formatElapsed', () => {
  const now = Date.parse('2026-07-25T10:05:30Z');

  test('格式化为 MM:SS', () => {
    expect(formatElapsed('2026-07-25T10:00:00Z', now)).toBe('05:30');
    expect(formatElapsed('2026-07-25T10:05:25Z', now)).toBe('00:05');
  });

  test('不足 1 小时保持 MM:SS（边界 59:59）', () => {
    expect(formatElapsed('2026-07-25T09:05:31Z', now)).toBe('59:59');
  });

  test('满 1 小时起显示 H:MM:SS', () => {
    expect(formatElapsed('2026-07-25T09:05:30Z', now)).toBe('1:00:00');
    const start = Date.parse('2026-07-25T10:05:30Z') - 6000 * 1000;
    expect(formatElapsed(new Date(start).toISOString(), now)).toBe('1:40:00');
    const twoHours = Date.parse('2026-07-25T10:05:30Z') - 7265 * 1000;
    expect(formatElapsed(new Date(twoHours).toISOString(), now)).toBe('2:01:05');
  });

  test('负值钳制为 00:00', () => {
    expect(formatElapsed('2026-07-25T10:06:00Z', now)).toBe('00:00');
  });

  test('空/非法输入返回空串', () => {
    expect(formatElapsed(null, now)).toBe('');
    expect(formatElapsed('', now)).toBe('');
    expect(formatElapsed('not-a-date', now)).toBe('');
    expect(formatElapsed('2026-07-25T10:00:00Z', NaN)).toBe('');
  });
});

describe('formatAgo', () => {
  const now = Date.parse('2026-07-25T10:05:30Z');

  test('不足 60 秒显示 Ns 前', () => {
    expect(formatAgo(now - 5 * 1000, now)).toBe('5s 前');
    expect(formatAgo(now, now)).toBe('0s 前');
    expect(formatAgo(now - 59 * 1000, now)).toBe('59s 前');
  });

  test('满 60 秒不足 1 小时显示 Nmin 前', () => {
    expect(formatAgo(now - 60 * 1000, now)).toBe('1min 前');
    expect(formatAgo(now - 150 * 1000, now)).toBe('2min 前');
    expect(formatAgo(now - 3599 * 1000, now)).toBe('59min 前');
  });

  test('满 1 小时显示 Nh 前', () => {
    expect(formatAgo(now - 3600 * 1000, now)).toBe('1h 前');
    expect(formatAgo(now - 7300 * 1000, now)).toBe('2h 前');
  });

  test('负值钳制为 0s 前', () => {
    expect(formatAgo(now + 5000, now)).toBe('0s 前');
  });

  test('空/非法输入返回空串', () => {
    expect(formatAgo(null, now)).toBe('');
    expect(formatAgo(NaN, now)).toBe('');
    expect(formatAgo(now - 1000, NaN)).toBe('');
  });
});
