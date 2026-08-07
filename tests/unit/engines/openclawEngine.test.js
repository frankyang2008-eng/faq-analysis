'use strict';
jest.mock('../../../src/services/openclawRunner', () => ({
  buildCommand: jest.fn(() => ({ cmd: 'openclaw', args: ['agent'] })),
  safeRunAnalysis: jest.fn(async () => {}),
  nudgeAgent: jest.fn(async () => {}),
  decideTerminalState: jest.fn(() => ({ terminal: 'completed', patch: {}, releaseSlot: 'complete' }))
}));
const { getEngine } = require('../../../src/services/agentEngine');
const openclawRunner = require('../../../src/services/openclawRunner');

describe('getEngine + OpenClawEngine', () => {
  test('默认与显式 openclaw 都返回 openclaw 引擎', () => {
    expect(getEngine('openclaw')).toBe(getEngine());
    expect(getEngine(undefined).name).toBe('openclaw');
  });

  test('未知引擎名抛错', () => {
    expect(() => getEngine('bogus')).toThrow(/unknown engine/);
  });

  test('buildCommand 委托 openclawRunner（taskId 透传）', () => {
    const engine = getEngine('openclaw');
    const r = engine.buildCommand({ id: 'a' }, 'task-1', 'faq:task-1:1');
    expect(openclawRunner.buildCommand).toHaveBeenCalledWith('task-1', { id: 'a' }, 'faq:task-1:1');
    expect(r.cmd).toBe('openclaw');
  });

  test('parseCliResult：status ok 解析通过', () => {
    const engine = getEngine('openclaw');
    const r = engine.parseCliResult(JSON.stringify({ status: 'ok', result: { finalAssistantVisibleText: 'x' } }));
    expect(r.ok).toBe(true);
  });

  test('parseCliResult：非 ok / 坏 JSON 返回 ok:false', () => {
    const engine = getEngine('openclaw');
    expect(engine.parseCliResult(JSON.stringify({ status: 'error' })).ok).toBe(false);
    expect(engine.parseCliResult('not json').ok).toBe(false);
  });

  test('getRestartRecoveryStrategy 为 recheck', () => {
    expect(getEngine('openclaw').getRestartRecoveryStrategy()).toBe('recheck');
  });
});
