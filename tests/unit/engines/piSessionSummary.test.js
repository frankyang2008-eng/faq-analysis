'use strict';
const { summarizeEvents } = require('../../../src/services/agentEngine/PiSessionInspector');

describe('summarizeEvents 摘要映射', () => {
  test('toolCall → tool 摘要（arguments.command 截断 80）', () => {
    const long = 'x'.repeat(200);
    const out = summarizeEvents([{
      type: 'message', timestamp: 't1',
      message: { role: 'assistant', content: [{ type: 'toolCall', name: 'bash', arguments: { command: long } }] }
    }]);
    expect(out).toEqual([{ ts: 't1', type: 'tool', label: 'bash', detail: 'x'.repeat(80) }]);
  });

  test('text 块截断 200、thinking 块跳过', () => {
    const out = summarizeEvents([{
      type: 'message', timestamp: 't2',
      message: { role: 'assistant', content: [
        { type: 'thinking', thinking: 'y'.repeat(500) },
        { type: 'text', text: 'z'.repeat(300) }
      ] }
    }]);
    expect(out).toHaveLength(1);
    expect(out[0]).toEqual({ ts: 't2', type: 'text', label: 'z'.repeat(200) });
  });

  test('toolResult → tool-result（isError 标记 + 120 截断）', () => {
    const out = summarizeEvents([{
      type: 'message',
      message: { role: 'toolResult', toolName: 'bash', isError: true, timestamp: 123,
        content: [{ type: 'text', text: 'e'.repeat(300) }] }
    }]);
    expect(out).toEqual([{ ts: 123, type: 'tool-result', label: 'error', detail: 'e'.repeat(120) }]);
  });

  test('截尾 50 条', () => {
    const evts = Array.from({ length: 60 }, (_, i) => ({
      type: 'message', message: { role: 'assistant', content: [{ type: 'text', text: `m${i}` }] }
    }));
    const out = summarizeEvents(evts);
    expect(out).toHaveLength(50);
    expect(out[49].label).toBe('m59');
  });

  test('非法输入容忍（非数组/坏元素/非 message）', () => {
    expect(summarizeEvents(null)).toEqual([]);
    expect(summarizeEvents([null, { type: 'session' }, { type: 'message' }])).toEqual([]);
  });
});