'use strict';

/**
 * L3 实时链路核心逻辑单测（beta.2 SQLite 迁移修复）：
 *   实时事件源是 transcript_events（gateway 运行期增量追加），
 *   而非 trajectory_runtime_events（对 gateway 会话恒空）。
 *   终态信号来自 FAQ 侧 meta（completed / 运行终止诊断字段），
 *   而非 session_entries.status（beta.2 下不翻转、恒为 running）。
 */

const streamRouter = require('../../src/routes/tasks/stream');
const { pollTranscriptOnce, metaToTerminal } = streamRouter;

describe('metaToTerminal（用 FAQ meta 判定运行是否结束）', () => {
  test('status=completed → success 终态', () => {
    expect(metaToTerminal({ status: 'completed' })).toMatchObject({ category: 'success' });
  });

  test('status=failed → failed 终态', () => {
    expect(metaToTerminal({ status: 'failed' })).toMatchObject({ category: 'failed' });
  });

  test('no-auto-fail：status 仍 analyzing 但 runtimeExitedAt 存在 → 用 failCategory 判终态', () => {
    const t = metaToTerminal({ status: 'analyzing', runtimeExitedAt: '2026-07-18T00:00:00Z', failCategory: 'cli-error' });
    expect(t).toMatchObject({ category: 'cli-error' });
  });

  test('产物不齐：completedAt + failCategory（status 仍 analyzing）→ 用 failCategory', () => {
    const t = metaToTerminal({ status: 'analyzing', completedAt: '2026-07-18T00:00:00Z', failCategory: 'missing-output' });
    expect(t).toMatchObject({ category: 'missing-output' });
  });

  test('运行中（analyzing 且无任何终止字段）→ null', () => {
    expect(metaToTerminal({ status: 'analyzing' })).toBeNull();
  });

  test('meta 为空 → null', () => {
    expect(metaToTerminal(null)).toBeNull();
  });
});

describe('pollTranscriptOnce（读 transcript_events 增量 + meta 终态）', () => {
  test('运行中：从 transcript_events 读增量事件并返回游标，done=false', async () => {
    const readEvents = jest.fn().mockResolvedValue({
      events: [{ type: 'message', message: { role: 'assistant', content: 'hi' } }, { type: 'model_change' }],
      cursor: { seq: 12 }
    });
    const getMeta = jest.fn().mockResolvedValue({ status: 'analyzing' });

    const result = await pollTranscriptOnce({ cursor: { seq: 5 }, readEvents, getMeta });

    expect(readEvents).toHaveBeenCalledWith({ seq: 5 });
    expect(result.events.map((e) => e.type)).toEqual(['message', 'model_change']);
    expect(result.cursor).toEqual({ seq: 12 });
    expect(result.done).toBe(false);
    expect(result.terminal).toBeNull();
  });

  test('终态：meta=completed 时冲刷尾部事件后返回 done=true + success 终态', async () => {
    const readEvents = jest.fn()
      .mockResolvedValueOnce({ events: [{ type: 'message', message: { role: 'assistant', content: 'a' } }], cursor: { seq: 20 } })
      .mockResolvedValueOnce({ events: [{ type: 'session' }], cursor: { seq: 21 } }); // 尾部冲刷
    const getMeta = jest.fn().mockResolvedValue({ status: 'completed' });

    const result = await pollTranscriptOnce({ cursor: { seq: 19 }, readEvents, getMeta });

    expect(readEvents).toHaveBeenCalledTimes(2);
    expect(readEvents).toHaveBeenNthCalledWith(2, { seq: 20 }); // 用首读后的游标续读尾部
    expect(result.events.map((e) => e.type)).toEqual(['message', 'session']);
    expect(result.cursor).toEqual({ seq: 21 });
    expect(result.done).toBe(true);
    expect(result.terminal).toMatchObject({ category: 'success' });
  });

  test('空库首读无事件且仍运行 → 空事件、保持原游标、done=false', async () => {
    const readEvents = jest.fn().mockResolvedValue({ events: [], cursor: null });
    const getMeta = jest.fn().mockResolvedValue({ status: 'analyzing' });

    const result = await pollTranscriptOnce({ cursor: { seq: 3 }, readEvents, getMeta });

    expect(result.events).toEqual([]);
    expect(result.cursor).toEqual({ seq: 3 });
    expect(result.done).toBe(false);
  });
});
