'use strict';
const { summarizeEvents } = require('../../../src/services/agentEngine/DshSessionInspector');
const { summarizeEvents: piSummarizeEvents } = require('../../../src/services/agentEngine/PiSessionInspector');

// dsh SessionEvent 信封：{type, seq, time, data}
const ev = (type, seq, time, data) => ({ type, seq, time, data });

const assistantMessage = (content, time = 100) => ev('assistant/message', 1, time, {
  turn: 1, step: 1,
  message: { id: 'm1', role: 'assistant', content, source: { kind: 'model', provider: 'p', model: 'm' } }
});

const toolResult = (text, isError = false, time = 200) => ev('tool/result', 2, time, {
  turn: 1, step: 1,
  message: {
    id: 'm2', role: 'user',
    content: [{ type: 'tool-result', toolCallId: 'c1', content: [{ type: 'text', text }], isError }],
    source: { kind: 'tool', callId: 'c1' }
  }
});

describe('dsh summarizeEvents 摘要映射', () => {
  test('assistant/message 的 text 块 → text（200 截断）', () => {
    const out = summarizeEvents([assistantMessage([{ type: 'text', text: 'z'.repeat(300) }], 111)]);
    expect(out).toEqual([{ ts: 111, type: 'text', label: 'z'.repeat(200) }]);
  });

  test('assistant/message 的 tool-call 块 → tool（名称 + arguments.command 80 截断）', () => {
    const long = 'x'.repeat(200);
    const out = summarizeEvents([assistantMessage([
      { type: 'tool-call', id: 'c1', name: 'bash', arguments: JSON.stringify({ command: long }) }
    ], 112)]);
    expect(out).toEqual([{ ts: 112, type: 'tool', label: 'bash', detail: 'x'.repeat(80) }]);
  });

  test('arguments 非 command/path 时回退 JSON.stringify', () => {
    const out = summarizeEvents([assistantMessage([
      { type: 'tool-call', id: 'c2', name: 'read', arguments: JSON.stringify({ foo: 'bar' }) }
    ], 113)]);
    expect(out[0]).toMatchObject({ ts: 113, type: 'tool', label: 'read' });
    expect(out[0].detail).toBe(JSON.stringify({ foo: 'bar' }).slice(0, 80));
  });

  test('arguments 为坏 JSON 时原样截断', () => {
    const out = summarizeEvents([assistantMessage([
      { type: 'tool-call', id: 'c3', name: 'bash', arguments: '{bad-json' }
    ], 114)]);
    expect(out[0].detail).toBe('{bad-json');
  });

  test('reasoning 块跳过（对齐 pi 跳过 thinking）', () => {
    const out = summarizeEvents([assistantMessage([
      { type: 'reasoning', text: 'y'.repeat(500) },
      { type: 'text', text: 'visible' }
    ], 115)]);
    expect(out).toHaveLength(1);
    expect(out[0]).toEqual({ ts: 115, type: 'text', label: 'visible' });
  });

  test('tool/result → tool-result（isError 标记 + 120 截断）', () => {
    const out = summarizeEvents([toolResult('e'.repeat(300), true, 201)]);
    expect(out).toEqual([{ ts: 201, type: 'tool-result', label: 'error', detail: 'e'.repeat(120) }]);
  });

  test('tool/result 正常 → ok', () => {
    const out = summarizeEvents([toolResult('done', false, 202)]);
    expect(out).toEqual([{ ts: 202, type: 'tool-result', label: 'ok', detail: 'done' }]);
  });

  test('turn/end → turn-end 终态标记（reason.kind）', () => {
    const out = summarizeEvents([ev('turn/end', 9, 300, { turn: 1, reason: { kind: 'completed' } })]);
    expect(out).toEqual([{ ts: 300, type: 'turn-end', label: 'completed' }]);
  });

  test('header / turn-start / chunk / user-message 等不产生摘要', () => {
    const out = summarizeEvents([
      { type: 'session', version: 0, id: 'k', createdAt: 1, delegationDepth: 0 },
      ev('turn/start', 0, 1, { turn: 1 }),
      ev('step/start', 1, 2, { turn: 1, step: 1 }),
      ev('assistant/chunk', 2, 3, { turn: 1, step: 1, chunk: { type: 'text-delta', index: 0, text: 'c' } }),
      ev('user/message', 3, 4, { id: 'u', role: 'user', content: [{ type: 'text', text: 'hi' }] }),
      // packed chunk 行（无斜杠的裸标签）同样跳过
      { type: 'text-chunks', seq0: 4, time0: 5, data: { turn: 1, step: 1, index: 0, dt: [], texts: ['a'] } }
    ]);
    expect(out).toEqual([]);
  });

  test('截尾 50 条', () => {
    const evts = Array.from({ length: 60 }, (_, i) => assistantMessage([{ type: 'text', text: `m${i}` }], i));
    const out = summarizeEvents(evts);
    expect(out).toHaveLength(50);
    expect(out[49].label).toBe('m59');
  });

  test('非法输入容忍（非数组/坏元素/缺 data）', () => {
    expect(summarizeEvents(null)).toEqual([]);
    expect(summarizeEvents([null, undefined, { }, { type: 'assistant/message' }])).toEqual([]);
  });
});

describe('输出键集合与 pi 版一致性（前端零改动关键）', () => {
  const PI_KEYS = ['ts', 'type', 'label', 'detail'];

  test('dsh 每个输出对象的键都来自 pi 键表', () => {
    const out = summarizeEvents([
      assistantMessage([
        { type: 'text', text: 'hello' },
        { type: 'tool-call', id: 'c', name: 'bash', arguments: '{"command":"ls"}' }
      ], 1),
      toolResult('ok-text', false, 2),
      ev('turn/end', 9, 3, { turn: 1, reason: { kind: 'completed' } })
    ]);
    for (const entry of out) {
      for (const k of Object.keys(entry)) expect(PI_KEYS).toContain(k);
    }
  });

  test('dsh 与 pi 的输出键并集一致', () => {
    const dshOut = summarizeEvents([
      assistantMessage([
        { type: 'text', text: 'hello' },
        { type: 'tool-call', id: 'c', name: 'bash', arguments: '{"command":"ls"}' }
      ], 1),
      toolResult('ok-text', false, 2),
      ev('turn/end', 9, 3, { turn: 1, reason: { kind: 'completed' } })
    ]);
    const piOut = piSummarizeEvents([
      { type: 'message', timestamp: 1, message: { role: 'assistant', content: [{ type: 'text', text: 'hello' }] } },
      { type: 'message', timestamp: 2, message: { role: 'assistant', content: [{ type: 'toolCall', name: 'bash', arguments: { command: 'ls' } }] } },
      { type: 'message', message: { role: 'toolResult', isError: false, content: [{ type: 'text', text: 'ok-text' }] } }
    ]);
    const union = (arr) => [...new Set(arr.flatMap((e) => Object.keys(e)))].sort();
    expect(union(dshOut)).toEqual(union(piOut));
    expect(union(dshOut)).toEqual([...PI_KEYS].sort());
  });
});
