'use strict';
jest.mock('../../../src/services/fileManager', () => ({
  getTaskDir: (id) => `/app/data/tasks/${id}`
}));
jest.mock('../../../src/services/configManager', () => ({
  getSkillName: () => 'faq-analysis'
}));
const PiEngine = require('../../../src/services/agentEngine/PiEngine');

const engine = new PiEngine();

function ndjson(events) { return events.map((e) => JSON.stringify(e)).join('\n') + '\n'; }

const okStream = ndjson([
  { type: 'session', version: 3, id: 'faq:t1:1-abc', cwd: '/x' },
  { type: 'agent_start' },
  { type: 'turn_end', toolResults: [] },
  { type: 'agent_end', willRetry: false, messages: [
    { role: 'user', content: [{ type: 'text', text: 'q' }] },
    { role: 'assistant', stopReason: 'stop', content: [
      { type: 'thinking', thinking: 'hmm' },
      { type: 'text', text: 'DONE ' },
      { type: 'text', text: 'OK' }
    ] }
  ] },
  { type: 'agent_settled' }
]);

describe('PiEngine.parseCliResult', () => {
  test('成功流：ok + 文本块拼接 + sessionId', () => {
    const r = engine.parseCliResult(okStream);
    expect(r.ok).toBe(true);
    expect(r.finalText).toBe('DONE OK');
    expect(r.sessionId).toBe('faq:t1:1-abc');
    expect(r.stopReason).toBe('stop');
  });

  test('失败流（stopReason=error）：ok=false 且带 errorMessage', () => {
    const r = engine.parseCliResult(ndjson([
      { type: 'session', id: 's1' },
      { type: 'agent_end', willRetry: false, messages: [
        { role: 'assistant', stopReason: 'error', errorMessage: '401: {"code":"AuthenticationError"}', content: [] }
      ] }
    ]));
    expect(r.ok).toBe(false);
    expect(r.error).toMatch(/401/);
  });

  test('无 agent_end：ok=false', () => {
    expect(engine.parseCliResult(ndjson([{ type: 'session', id: 's' }])).ok).toBe(false);
  });

  test('空输出：ok=false', () => {
    expect(engine.parseCliResult('').ok).toBe(false);
  });

  test('messages 非数组：不抛错且 ok=false', () => {
    expect(engine.parseCliResult(ndjson([{ type: 'session', id: 's' }, { type: 'agent_end', messages: null }])).ok).toBe(false);
  });

  test('content 非数组：不抛错且 finalText 为空串', () => {
    const r = engine.parseCliResult(ndjson([
      { type: 'session', id: 's' },
      { type: 'agent_end', messages: [{ role: 'assistant', stopReason: 'stop', content: 'str' }] }
    ]));
    expect(r.ok).toBe(true);
    expect(r.finalText).toBe('');
  });
});

describe('PiEngine.buildCommand', () => {
  test('timeout 包裹 + 关键 flag + cwd 选项', () => {
    const { cmd, args, options } = engine.buildCommand(
      { id: 'a', model: 'volcengine-agent-plan/deepseek-v4-flash', thinking: 'high', timeout: 900 },
      't1',
      'faq:t1:1-abc'
    );
    expect(cmd).toBe('timeout');
    expect(args[0]).toBe('900');
    expect(args[1]).toBe('pi');
    expect(args).toContain('--mode'); expect(args).toContain('json');
    expect(args).toContain('--provider'); expect(args).toContain('volcengine-agent-plan');
    expect(args).toContain('--model'); expect(args).toContain('deepseek-v4-flash');
    expect(args).toContain('--session-id'); expect(args).toContain('faq:t1:1-abc');
    expect(args).toContain('--no-context-files');
    expect(args).toContain('--approve');
    expect(options.cwd).toBe('/app/data/tasks/t1');
  });

  test('thinking adaptive 映射为 high（pi 不支持 adaptive）', () => {
    const { args } = engine.buildCommand(
      { id: 'a', model: 'p/m', thinking: 'adaptive', timeout: 60 }, 't2', 'k'
    );
    const i = args.indexOf('--thinking');
    expect(args[i + 1]).toBe('high');
  });

  test('model 无 "/" 抛错', () => {
    expect(() => engine.buildCommand({ id: 'a', model: 'noprovider', timeout: 60 }, 't3', 'k')).toThrow(/model 配置非法/);
  });
});

describe('PiEngine.getRestartRecoveryStrategy', () => {
  test('immediate', () => expect(engine.getRestartRecoveryStrategy()).toBe('immediate'));
});
